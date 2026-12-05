import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  REMOTE_DEBUGGING_ADDRESS_ARG,
  buildBrowserLaunchArgs,
  buildElectronLaunchArgs,
  findExecutableOnPath,
  launchBrowserSession,
  launchElectronSession,
  resolveElectronBinary,
  spawnGuarded,
  validateLaunchUrl,
} from '../src/index.js';

const tempDirs: string[] = [];
afterEach(() => {
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});
function tmp(prefix: string): string {
  const d = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(d);
  return d;
}

function makeFakeExecutable(dir: string, name: string): string {
  const file = join(dir, process.platform === 'win32' ? `${name}.exe` : name);
  writeFileSync(file, process.platform === 'win32' ? 'MZ' : '#!/bin/sh\nexit 0\n');
  if (process.platform !== 'win32') chmodSync(file, 0o755);
  return file;
}

describe('validateLaunchUrl', () => {
  it('accepts http/https URLs', () => {
    expect(validateLaunchUrl('http://127.0.0.1:5173')).toBe('http://127.0.0.1:5173/');
    expect(validateLaunchUrl('https://example.com/app?x=1')).toBe('https://example.com/app?x=1');
  });

  it('rejects flag injection, javascript:, data:, and unauthorized file: URLs', () => {
    expect(() => validateLaunchUrl('--remote-allow-origins=*')).toThrow(/command-line flag/);
    expect(() => validateLaunchUrl('-flag')).toThrow(/command-line flag/);
    expect(() => validateLaunchUrl('  --user-data-dir=/tmp/x')).toThrow(/command-line flag/);
    expect(() => validateLaunchUrl('javascript:alert(1)')).toThrow(/protocol/);
    expect(() => validateLaunchUrl('data:text/html,<script>alert(1)</script>')).toThrow(/protocol/);
    expect(() => validateLaunchUrl('chrome://settings')).toThrow(/protocol/);
    expect(() => validateLaunchUrl('file:///etc/passwd')).toThrow(/allowFileUrl/);
    expect(() => validateLaunchUrl('not a url')).toThrow(/Invalid launch URL/);
    expect(() => validateLaunchUrl('')).toThrow();
  });

  it('allows file: only with explicit allowFileUrl', () => {
    expect(validateLaunchUrl('file:///tmp/index.html', { allowFileUrl: true })).toBe('file:///tmp/index.html');
  });

  it('launchBrowserSession rejects bad URLs before spawning anything', async () => {
    await expect(launchBrowserSession({ url: '--disable-web-security' })).rejects.toThrow(/command-line flag/);
    await expect(launchBrowserSession({ url: 'javascript:alert(1)' })).rejects.toThrow(/protocol/);
    await expect(launchBrowserSession({ url: 'file:///etc/passwd' })).rejects.toThrow(/allowFileUrl/);
  });
});

describe('launch argv', () => {
  it('binds remote debugging to loopback for browser launches and terminates switches before the URL', () => {
    const args = buildBrowserLaunchArgs({ url: 'http://127.0.0.1:3000/', port: 9333, userDataDir: '/tmp/p' });
    expect(args).toContain('--remote-debugging-address=127.0.0.1');
    expect(REMOTE_DEBUGGING_ADDRESS_ARG).toBe('--remote-debugging-address=127.0.0.1');
    expect(args).toContain('--remote-debugging-port=9333');
    expect(args.at(-2)).toBe('--');
    expect(args.at(-1)).toBe('http://127.0.0.1:3000/');
  });

  it('binds remote debugging to loopback for Electron launches', () => {
    const args = buildElectronLaunchArgs({ prefixArgs: ['cli.js'], port: 9444, extraArgs: ['--foo'] });
    expect(args).toEqual(['cli.js', '.', '--remote-debugging-address=127.0.0.1', '--remote-debugging-port=9444', '--foo']);
  });
});

describe('findExecutableOnPath', () => {
  it('finds bare executable names only via PATH directories', () => {
    const binDir = tmp('fe-xray-path-');
    const exe = makeFakeExecutable(binDir, 'fake-chromium');
    const otherDir = tmp('fe-xray-path-other-');
    expect(findExecutableOnPath('fake-chromium', [otherDir, binDir].join(delimiter))).toBe(exe);
    expect(findExecutableOnPath('fake-chromium', otherDir)).toBeNull();
    expect(findExecutableOnPath('definitely-not-a-browser-xyz', binDir)).toBeNull();
  });

  it('never resolves relative to the current working directory', () => {
    const cwdDir = tmp('fe-xray-cwd-');
    makeFakeExecutable(cwdDir, 'cwd-browser');
    const prev = process.cwd();
    process.chdir(cwdDir);
    try {
      expect(findExecutableOnPath('cwd-browser', '')).toBeNull();
      expect(findExecutableOnPath('cwd-browser', '.')).toBeNull();
    } finally {
      process.chdir(prev);
    }
    expect(findExecutableOnPath('./cwd-browser', cwdDir)).toBeNull();
  });

  it.skipIf(process.platform === 'win32')('ignores non-executable files on POSIX', () => {
    const binDir = tmp('fe-xray-noexec-');
    writeFileSync(join(binDir, 'not-exec'), 'x');
    chmodSync(join(binDir, 'not-exec'), 0o644);
    expect(findExecutableOnPath('not-exec', binDir)).toBeNull();
  });

  it.skipIf(process.platform !== 'win32')('ignores .cmd/.bat shims on Windows (no shell launches)', () => {
    const binDir = tmp('fe-xray-cmd-');
    writeFileSync(join(binDir, 'shim.cmd'), '@echo off');
    expect(findExecutableOnPath('shim', binDir)).toBeNull();
  });
});

describe('resolveElectronBinary', () => {
  it('runs node_modules/electron/cli.js via process.execPath without a shell', () => {
    const app = tmp('fe-xray-electron-');
    mkdirSync(join(app, 'node_modules', 'electron'), { recursive: true });
    writeFileSync(join(app, 'node_modules', 'electron', 'cli.js'), '');
    const r = resolveElectronBinary(app);
    expect(r.shell).toBe(false);
    expect(r.bin).toBe(process.execPath);
    expect(r.prefixArgs).toEqual([join(app, 'node_modules', 'electron', 'cli.js')]);
  });

  it('prefers the direct electron executable from path.txt', () => {
    const app = tmp('fe-xray-electron-direct-');
    const pkg = join(app, 'node_modules', 'electron');
    mkdirSync(join(pkg, 'dist'), { recursive: true });
    const exeName = process.platform === 'win32' ? 'electron.exe' : 'electron';
    writeFileSync(join(pkg, 'path.txt'), exeName);
    const exe = makeFakeExecutable(join(pkg, 'dist'), 'electron');
    const r = resolveElectronBinary(app);
    expect(r).toEqual({ bin: exe, prefixArgs: [], shell: false });
  });

  it('refuses shell-script launchers and missing binaries', () => {
    const app = tmp('fe-xray-electron-none-');
    expect(() => resolveElectronBinary(app, join(app, 'node_modules', '.bin', 'electron.cmd'))).toThrow(/shell-script/);
    expect(() => resolveElectronBinary(app, join(app, 'missing-electron.exe'))).toThrow(/not found/);
  });
});

describe('process lifecycle', () => {
  it('converts a missing-binary spawn error into a rejection (no unhandled error event)', async () => {
    const missing = join(tmp('fe-xray-missing-'), process.platform === 'win32' ? 'nope.exe' : 'nope');
    const child = spawnGuarded(missing, []);
    await expect(child.failure).rejects.toThrow(/Failed to start|exited before/);
  });

  it('rejects when the launched process exits before CDP is ready and cleans up', async () => {
    const app = tmp('fe-xray-early-exit-');
    // node '.' in an empty dir exits immediately with an error.
    const started = Date.now();
    await expect(
      launchElectronSession({ appPath: app, electronBinary: process.execPath, timeoutMs: 15_000 }),
    ).rejects.toThrow(/exited before CDP became ready/);
    expect(Date.now() - started).toBeLessThan(10_000);
  }, 20_000);
});
