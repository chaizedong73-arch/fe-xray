import type { CdpTargetInfo } from '../types.js';

export interface TargetFilter {
  browserUrl?: string;
  port?: number;
  match?: string;
  allowRemote?: boolean;
  /** Caller-supplied abort signal (e.g. remaining launch deadline). */
  signal?: AbortSignal;
  /** Per-request timeout for target discovery (default 5000ms). */
  timeoutMs?: number;
}

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);

export function isLoopbackHost(hostname: string): boolean {
  return LOOPBACK_HOSTS.has(hostname.toLowerCase());
}

function combineSignals(signals: Array<AbortSignal | undefined>): { signal: AbortSignal; dispose: () => void } {
  const controller = new AbortController();
  const cleanups: Array<() => void> = [];
  for (const s of signals) {
    if (!s) continue;
    if (s.aborted) {
      controller.abort(s.reason);
      break;
    }
    const onAbort = () => controller.abort(s.reason);
    s.addEventListener('abort', onAbort, { once: true });
    cleanups.push(() => s.removeEventListener('abort', onAbort));
  }
  return { signal: controller.signal, dispose: () => cleanups.forEach((fn) => fn()) };
}

/**
 * Ensure a target's `webSocketDebuggerUrl` is a `ws:`/`wss:` URL on a loopback host.
 */
export function isLoopbackWebSocketUrl(raw: string | undefined): boolean {
  if (!raw) return false;
  try {
    const url = new URL(raw);
    return (url.protocol === 'ws:' || url.protocol === 'wss:') && isLoopbackHost(url.hostname);
  } catch {
    return false;
  }
}

export function normalizeBrowserUrl(options: { browserUrl?: string; port?: number; allowRemote?: boolean }): string {
  const raw = options.browserUrl ?? `http://127.0.0.1:${options.port ?? 9222}`;
  const url = new URL(raw);
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error(`Unsupported CDP browserUrl protocol: ${url.protocol}`);
  }
  if (!isLoopbackHost(url.hostname) && !options.allowRemote) {
    throw new Error(`Refusing non-loopback CDP endpoint "${url.host}" without allowRemote`);
  }
  return url.origin;
}

/**
 * Discovers inspectable CDP page/webview targets.
 * Deliberately uses /json/list over HTTP rather than Target.getDevToolsTarget,
 * which avoids known Electron CDP compatibility failures.
 */
export async function listCdpTargets(options: TargetFilter = {}): Promise<CdpTargetInfo[]> {
  const origin = normalizeBrowserUrl(options);
  const timeout = AbortSignal.timeout(options.timeoutMs ?? 5000);
  const { signal, dispose } = combineSignals([options.signal, timeout]);
  let raw: CdpTargetInfo[];
  try {
    let res = await fetch(`${origin}/json/list`, { redirect: 'error', signal });
    if (!res.ok) res = await fetch(`${origin}/json`, { redirect: 'error', signal });
    if (!res.ok) {
      throw new Error(`Failed to list CDP targets from ${origin}: HTTP ${res.status}`);
    }
    raw = (await res.json()) as CdpTargetInfo[];
  } finally {
    dispose();
  }
  if (!Array.isArray(raw)) {
    throw new Error(`Unexpected CDP target list payload from ${origin}`);
  }
  if (!options.allowRemote) {
    const remote = raw.filter((item) => item && item.webSocketDebuggerUrl && !isLoopbackWebSocketUrl(item.webSocketDebuggerUrl));
    if (remote.length > 0) {
      throw new Error(
        `Refusing CDP targets with non-loopback webSocketDebuggerUrl (${remote
          .map((t) => t.webSocketDebuggerUrl)
          .join(', ')}) without allowRemote`,
      );
    }
  }
  return raw.filter((item) => {
    if (!item || typeof item !== 'object' || typeof item.url !== 'string') return false;
    if (!item.webSocketDebuggerUrl) return false;
    if (item.url.startsWith('devtools://') || item.url.startsWith('chrome-extension://')) return false;
    return item.type === 'page' || item.type === 'webview';
  });
}

export async function pickCdpTarget(options: TargetFilter = {}): Promise<CdpTargetInfo> {
  const targets = await listCdpTargets(options);
  if (targets.length === 0) {
    throw new Error(
      `No inspectable page or webview targets found at ${normalizeBrowserUrl(options)}. ` +
        'Ensure Chromium or Electron was started with --remote-debugging-port.',
    );
  }
  if (options.match) {
    const q = options.match.toLowerCase();
    const matched = targets.find(
      (t) => t.id === options.match || t.url.toLowerCase().includes(q) || t.title.toLowerCase().includes(q),
    );
    if (!matched) {
      throw new Error(
        `No CDP target matching "${options.match}". Available: ${targets.map((t) => `${t.type}:${t.title || t.url}`).join(', ')}`,
      );
    }
    return matched;
  }
  return targets.find((t) => t.type === 'page') ?? targets[0]!;
}
