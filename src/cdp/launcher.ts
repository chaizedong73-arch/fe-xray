import { spawn, type ChildProcess } from 'node:child_process';
import { accessSync, constants as fsConstants, existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { delimiter, isAbsolute, join, resolve } from 'node:path';
import type { CdpTargetInfo } from '../types.js';
import { CdpClient } from './client.js';
import { listCdpTargets } from './targets.js';

export interface LaunchBrowserOptions {
  url: string;
  port?: number;
  headless?: boolean;
  windowSize?: { width: number; height: number };
  timeoutMs?: number;
  /** Allow `file:` URLs (disabled by default). */
  allowFileUrl?: boolean;
  /** Explicit browser executable (absolute path or bare name resolved via PATH). */
  browserPath?: string;
}

export interface LaunchElectronOptions {
  appPath: string;
  electronBinary?: string;
  port?: number;
  extraArgs?: string[];
  timeoutMs?: number;
}

export interface LaunchedTargetSession {
  port: number;
  targets: CdpTargetInfo[];
  close: () => Promise<void>;
}

export interface ResolvedElectronBinary {
  /** Executable spawned directly with `shell: false`. */
  bin: string;
  /** Arguments prepended before the app directory (e.g. `cli.js` when run via `process.execPath`). */
  prefixArgs: string[];
  /** Always false: fe-xray never launches through a shell. */
  shell: false;
}

/** Loopback-only remote debugging switch passed to every launch. */
export const REMOTE_DEBUGGING_ADDRESS_ARG = '--remote-debugging-address=127.0.0.1';

export async function findFreePort(): Promise<number> {
  return new Promise((resolvePort, rejectPort) => {
    const srv = createServer();
    srv.unref();
    srv.on('error', rejectPort);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      srv.close((err) => (err ? rejectPort(err) : resolvePort(port)));
    });
  });
}

function isExecutableFile(p: string): boolean {
  try {
    if (!statSync(p).isFile()) return false;
    accessSync(p, process.platform === 'win32' ? fsConstants.F_OK : fsConstants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * Locate a bare executable name by scanning `PATH` (never relative to CWD).
 * On Windows only `.exe` / `.com` are considered because fe-xray never spawns through a shell.
 */
export function findExecutableOnPath(name: string, envPath = process.env.PATH ?? process.env.Path ?? ''): string | null {
  if (!name || name.includes('/') || name.includes('\\')) return null;
  const exts =
    process.platform === 'win32'
      ? /\.(exe|com)$/i.test(name)
        ? ['']
        : ['.exe', '.com']
      : [''];
  for (const dir of envPath.split(delimiter)) {
    const trimmed = dir.trim().replace(/^"(.*)"$/, '$1');
    if (!trimmed || !isAbsolute(trimmed)) continue;
    for (const ext of exts) {
      const candidate = join(trimmed, name + ext);
      if (isExecutableFile(candidate)) return candidate;
    }
  }
  return null;
}

function resolveExecutable(candidate: string): string | null {
  if (!candidate) return null;
  if (isAbsolute(candidate)) return isExecutableFile(candidate) ? candidate : null;
  return findExecutableOnPath(candidate);
}

export function findBrowserExecutable(explicit?: string): string {
  for (const fromEnv of [
    explicit,
    process.env.FE_XRAY_BROWSER_PATH,
    process.env.FE_XRAY_CHROME_PATH,
    process.env.CHROME_PATH,
  ]) {
    if (!fromEnv) continue;
    const found = resolveExecutable(fromEnv);
    if (found) return found;
  }

  const candidates =
    process.platform === 'win32'
      ? [
          join(process.env.ProgramFiles || 'C:\\Program Files', 'Google', 'Chrome', 'Application', 'chrome.exe'),
          join(process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)', 'Google', 'Chrome', 'Application', 'chrome.exe'),
          ...(process.env.LOCALAPPDATA
            ? [join(process.env.LOCALAPPDATA, 'Google', 'Chrome', 'Application', 'chrome.exe')]
            : []),
          join(process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)', 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
          join(process.env.ProgramFiles || 'C:\\Program Files', 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
          'chrome.exe',
          'msedge.exe',
        ]
      : process.platform === 'darwin'
        ? [
            '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
            '/Applications/Chromium.app/Contents/MacOS/Chromium',
            '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
            'google-chrome',
            'chromium',
          ]
        : [
            'google-chrome',
            'google-chrome-stable',
            'chromium',
            'chromium-browser',
            'microsoft-edge',
            'microsoft-edge-stable',
          ];

  for (const candidate of candidates) {
    const found = resolveExecutable(candidate);
    if (found) return found;
  }
  throw new Error(
    'Could not locate Chrome, Chromium, or Edge executable. Set FE_XRAY_BROWSER_PATH (or CHROME_PATH) or launch manually with --remote-debugging-port.',
  );
}

/**
 * Validate a launch URL: only `http:`/`https:` (plus `file:` when explicitly allowed),
 * and never a string that Chromium could parse as a command-line switch.
 */
export function validateLaunchUrl(raw: string, options: { allowFileUrl?: boolean } = {}): string {
  if (typeof raw !== 'string' || !raw.trim()) {
    throw new Error('Launch URL is required');
  }
  const trimmed = raw.trim();
  if (trimmed.startsWith('-')) {
    throw new Error(`Refusing launch URL that looks like a command-line flag: ${trimmed}`);
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`Invalid launch URL: ${trimmed}`);
  }
  const allowed = new Set(['http:', 'https:']);
  if (options.allowFileUrl) allowed.add('file:');
  if (!allowed.has(parsed.protocol)) {
    throw new Error(
      `Refusing launch URL protocol "${parsed.protocol}". Allowed: ${[...allowed].join(', ')}${
        parsed.protocol === 'file:' ? ' (pass allowFileUrl: true to permit file: URLs)' : ''
      }`,
    );
  }
  return parsed.href;
}

function electronFromPackage(absDir: string): string | null {
  const pkgDir = join(absDir, 'node_modules', 'electron');
  try {
    const rel = readFileSync(join(pkgDir, 'path.txt'), 'utf8').trim();
    if (rel) {
      const full = join(pkgDir, 'dist', rel);
      if (isExecutableFile(full)) return full;
    }
  } catch {
    /* fall through to well-known locations */
  }
  const known =
    process.platform === 'win32'
      ? [join(pkgDir, 'dist', 'electron.exe')]
      : process.platform === 'darwin'
        ? [join(pkgDir, 'dist', 'Electron.app', 'Contents', 'MacOS', 'Electron')]
        : [join(pkgDir, 'dist', 'electron')];
  for (const k of known) {
    if (isExecutableFile(k)) return k;
  }
  return null;
}

/**
 * Resolve how to launch Electron without a shell: a direct `electron` executable,
 * or `node_modules/electron/cli.js` run via `process.execPath`.
 */
export function resolveElectronBinary(appDir: string, explicit?: string): ResolvedElectronBinary {
  if (explicit) {
    if (/\.(cmd|bat|ps1)$/i.test(explicit)) {
      throw new Error(
        `Refusing shell-script Electron launcher "${explicit}"; pass the electron executable (electron.exe / electron) instead.`,
      );
    }
    if (/\.(c?js|mjs)$/i.test(explicit) && existsSync(explicit)) {
      return { bin: process.execPath, prefixArgs: [resolve(explicit)], shell: false };
    }
    const found = resolveExecutable(explicit);
    if (!found) throw new Error(`Electron binary not found or not executable: ${explicit}`);
    return { bin: found, prefixArgs: [], shell: false };
  }
  const absDir = resolve(appDir);
  const direct = electronFromPackage(absDir);
  if (direct) return { bin: direct, prefixArgs: [], shell: false };
  const cli = join(absDir, 'node_modules', 'electron', 'cli.js');
  if (existsSync(cli)) return { bin: process.execPath, prefixArgs: [cli], shell: false };
  const onPath = findExecutableOnPath('electron');
  if (onPath) return { bin: onPath, prefixArgs: [], shell: false };
  throw new Error(
    `Could not locate Electron for ${absDir}. Install electron in the app (node_modules/electron) or pass electronBinary.`,
  );
}

interface GuardedChild {
  proc: ChildProcess;
  /** Rejects if the child emits `error` or exits before `markReady()` is called. */
  failure: Promise<never>;
  markReady: () => void;
}

/** Spawn with `shell: false` and convert `error` / early `exit` into a rejection instead of a host crash. */
export function spawnGuarded(
  bin: string,
  args: string[],
  options: { cwd?: string; env?: NodeJS.ProcessEnv } = {},
): GuardedChild {
  let ready = false;
  let rejectFailure: (err: Error) => void = () => {};
  const failure = new Promise<never>((_, reject) => {
    rejectFailure = reject;
  });
  failure.catch(() => {
    /* observed via Promise.race; avoid unhandled rejection after success */
  });
  const proc = spawn(bin, args, {
    cwd: options.cwd,
    env: options.env,
    shell: false,
    stdio: 'ignore',
    windowsHide: true,
  });
  proc.on('error', (err) => {
    if (!ready) rejectFailure(new Error(`Failed to start ${bin}: ${err.message}`));
  });
  proc.once('exit', (code, signal) => {
    if (!ready) rejectFailure(new Error(`${bin} exited before CDP became ready (code=${code}, signal=${signal})`));
  });
  return {
    proc,
    failure,
    markReady: () => {
      ready = true;
    },
  };
}

async function waitForCdpTargets(
  port: number,
  matchUrl: string | undefined,
  timeoutMs: number,
): Promise<CdpTargetInfo[]> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const remaining = deadline - Date.now();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), Math.max(1, Math.min(remaining, 2000)));
    try {
      const targets = await listCdpTargets({ port, signal: controller.signal });
      if (targets.length > 0) {
        if (!matchUrl) return targets;
        const matching = targets.filter((t) => urlMatches(t.url, matchUrl));
        if (matching.length > 0) {
          return [...matching, ...targets.filter((t) => !matching.includes(t))];
        }
      }
    } catch {
      /* waiting for CDP socket */
    } finally {
      clearTimeout(timer);
    }
    const pause = Math.min(250, deadline - Date.now());
    if (pause > 0) await new Promise((r) => setTimeout(r, pause));
  }
  throw new Error(`Timed out waiting for CDP targets on 127.0.0.1:${port}`);
}

function urlMatches(actual: string, expected: string): boolean {
  if (actual.includes(expected)) return true;
  try {
    return new URL(actual).href === new URL(expected).href;
  } catch {
    return false;
  }
}

async function terminateProcess(proc: ChildProcess, tempDir?: string): Promise<void> {
  if (proc.exitCode === null && proc.signalCode === null && proc.pid !== undefined) {
    try {
      proc.kill();
    } catch {
      /* already gone */
    }
    await new Promise<void>((resolveWait) => {
      const timer = setTimeout(resolveWait, 2000);
      proc.once('exit', () => {
        clearTimeout(timer);
        resolveWait();
      });
    });
  }
  if (tempDir) {
    for (let attempt = 0; attempt < 5; attempt++) {
      try {
        rmSync(tempDir, { recursive: true, force: true });
        break;
      } catch {
        /* Windows profile file locks linger briefly after exit */
        await new Promise((r) => setTimeout(r, 200));
      }
    }
  }
}

/**
 * Wait until the primary page target has a fully loaded document, bounded by one absolute
 * `deadline` (epoch ms) shared by connect, CDP domain init and every evaluate call.
 * Rejects with an explicit timeout error instead of silently succeeding.
 */
export async function waitForDocumentReady(
  targets: CdpTargetInfo[],
  deadline: number,
  expectedUrl?: string,
): Promise<void> {
  const page = targets.find((t) => t.type === 'page') ?? targets[0];
  if (!page?.webSocketDebuggerUrl) return;
  let expectedOrigin: string | undefined;
  try {
    const origin = expectedUrl ? new URL(expectedUrl).origin : undefined;
    expectedOrigin = origin && origin !== 'null' ? origin : undefined;
  } catch {
    expectedOrigin = undefined;
  }
  const remaining = () => deadline - Date.now();
  const timeoutError = () => new Error(`Timed out waiting for document to become ready at ${page.url || page.webSocketDebuggerUrl}`);
  if (remaining() <= 0) throw timeoutError();
  let cdp: CdpClient;
  try {
    cdp = await CdpClient.connect(page.webSocketDebuggerUrl, Math.max(1, remaining()));
  } catch (err) {
    if (remaining() <= 0) throw timeoutError();
    throw err;
  }
  const check =
    `document.readyState === 'complete' && Boolean(document.body) && location.href !== 'about:blank'` +
    (expectedOrigin ? ` && location.origin === ${JSON.stringify(expectedOrigin)}` : '');
  try {
    while (remaining() > 0) {
      const ready = await cdp
        .evaluate<boolean>(check, false, Math.max(1, Math.min(2000, remaining())))
        .catch(() => false);
      if (ready === true) return;
      const pause = Math.min(100, remaining());
      if (pause > 0) await new Promise((r) => setTimeout(r, pause));
    }
    throw timeoutError();
  } finally {
    await cdp.close();
  }
}

/** Build the Chromium argv (loopback-only remote debugging, URL after a `--` switch terminator). */
export function buildBrowserLaunchArgs(opts: {
  url: string;
  port: number;
  userDataDir: string;
  windowSize?: { width: number; height: number };
  headless?: boolean;
  noSandbox?: boolean;
}): string[] {
  const size = opts.windowSize ?? { width: 1280, height: 800 };
  return [
    ...(opts.headless !== false ? ['--headless=new', '--disable-gpu'] : []),
    ...(opts.noSandbox ? ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage'] : []),
    REMOTE_DEBUGGING_ADDRESS_ARG,
    `--remote-debugging-port=${opts.port}`,
    `--user-data-dir=${opts.userDataDir}`,
    `--window-size=${size.width},${size.height}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--',
    opts.url,
  ];
}

/** Build the Electron argv (loopback-only remote debugging). */
export function buildElectronLaunchArgs(opts: { prefixArgs?: string[]; port: number; extraArgs?: string[] }): string[] {
  return [
    ...(opts.prefixArgs ?? []),
    '.',
    REMOTE_DEBUGGING_ADDRESS_ARG,
    `--remote-debugging-port=${opts.port}`,
    ...(opts.extraArgs ?? []),
  ];
}

export async function launchBrowserSession(
  options: LaunchBrowserOptions,
): Promise<LaunchedTargetSession> {
  const url = validateLaunchUrl(options.url, { allowFileUrl: options.allowFileUrl });
  const browser = findBrowserExecutable(options.browserPath);
  const port = options.port ?? (await findFreePort());
  const size = options.windowSize ?? { width: 1280, height: 800 };
  const timeoutMs = options.timeoutMs ?? 20_000;
  const tempProfile = mkdtempSync(join(tmpdir(), 'fe-xray-chrome-'));

  const args = buildBrowserLaunchArgs({
    url,
    port,
    userDataDir: tempProfile,
    windowSize: size,
    headless: options.headless,
    noSandbox: process.env.FE_XRAY_NO_SANDBOX === '1',
  });

  let child: GuardedChild;
  try {
    child = spawnGuarded(browser, args);
  } catch (error) {
    rmSync(tempProfile, { recursive: true, force: true });
    throw error;
  }
  const startedAt = Date.now();
  try {
    const targets = await Promise.race([waitForCdpTargets(port, url, timeoutMs), child.failure]);
    await Promise.race([waitForDocumentReady(targets, startedAt + timeoutMs, url), child.failure]);
    child.markReady();
    return {
      port,
      targets,
      close: () => terminateProcess(child.proc, tempProfile),
    };
  } catch (error) {
    child.markReady();
    await terminateProcess(child.proc, tempProfile);
    throw error;
  }
}

export async function launchElectronSession(
  options: LaunchElectronOptions,
): Promise<LaunchedTargetSession> {
  const absApp = resolve(options.appPath);
  const { bin, prefixArgs } = resolveElectronBinary(absApp, options.electronBinary);
  const port = options.port ?? (await findFreePort());
  const timeoutMs = options.timeoutMs ?? 25_000;

  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;

  const args = buildElectronLaunchArgs({ prefixArgs, port, extraArgs: options.extraArgs });
  const child = spawnGuarded(bin, args, { cwd: absApp, env });
  const startedAt = Date.now();
  try {
    const targets = await Promise.race([waitForCdpTargets(port, undefined, timeoutMs), child.failure]);
    await Promise.race([waitForDocumentReady(targets, startedAt + timeoutMs), child.failure]);
    child.markReady();
    return {
      port,
      targets,
      close: () => terminateProcess(child.proc),
    };
  } catch (error) {
    child.markReady();
    await terminateProcess(child.proc);
    throw error;
  }
}
