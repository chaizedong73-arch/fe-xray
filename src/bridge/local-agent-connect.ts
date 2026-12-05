import { randomBytes } from 'node:crypto';
import {
  linkSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { homedir, hostname } from 'node:os';
import { join, resolve } from 'node:path';

export const PROTOCOL_VERSION = 'local-agent-connect-v1';
export const DEFAULT_APP_ID = 'fe-xray';
export const DEFAULT_APP_NAME = 'fe-xray';
export const DEFAULT_TOOL_PREFIX = 'xray';
export const DEFAULT_CODE_PREFIX = 'FXR';
export const DEFAULT_TTL_SECONDS = 1800;

export const DEFAULT_CAPABILITIES = [
  'xray_agent_check_code',
  'xray_agent_connect',
  'xray_probe_repo',
  'xray_agent_heartbeat',
  'xray_snapshot',
  'xray_inspect',
  'xray_interact',
  'xray_diff',
  'xray_pick',
] as const;

const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

/** Accepts legacy/interoperable 12-hex tokens and new 32-hex (128-bit) tokens. */
export const AGENT_ID_PATTERN = /^agt_[0-9a-f]{12,64}$/;
/** Expired or redeemed codes older than this are pruned on every write. */
export const CODE_RETENTION_SECONDS = 86_400;
/**
 * Grace window for UNPARSEABLE lock files only (guards a non-atomic partial write by a fallback writer).
 * Locks with a valid payload are never reclaimed by age: only a provably dead same-host owner loses its lock.
 */
export const STALE_LOCK_MS = 10_000;
export const DEFAULT_LOCK_TIMEOUT_MS = 8_000;
/** Marker written into every lock payload so cooperating runtimes recognize the protocol. */
export const LOCK_PROTOCOL = 'local-agent-connect-v1-lock';

/** JSON payload stored inside `agent-bridge.json.lock` by every cooperative writer. */
export interface LockPayload {
  protocol: string;
  token: string;
  pid: number;
  host: string;
  acquired_at: number;
}

export interface LockSnapshot {
  payload?: LockPayload;
  mtimeMs: number;
  /** True when the lock exists but could not be read right now (e.g. Windows sharing violation). */
  transient?: boolean;
}

/** Same-host liveness probe (`process.kill(pid, 0)`); EPERM means the process exists. */
export function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

function parseLockPayload(raw: string): LockPayload | undefined {
  try {
    const p = JSON.parse(raw) as Partial<LockPayload>;
    if (
      p &&
      typeof p === 'object' &&
      typeof p.token === 'string' &&
      p.token.length > 0 &&
      typeof p.pid === 'number' &&
      typeof p.host === 'string' &&
      typeof p.acquired_at === 'number' &&
      Number.isFinite(p.acquired_at)
    ) {
      return p as LockPayload;
    }
  } catch {
    /* empty or partial payload (writer between create and write) */
  }
  return undefined;
}

/**
 * Snapshot the lock at `path`. Uses `lstatSync` so a dangling symlink is reported as an existing,
 * corrupt lock (never as "released"), which keeps waiters bounded by their deadline.
 */
function readLockSnapshot(path: string): LockSnapshot | null {
  let mtimeMs: number;
  try {
    mtimeMs = lstatSync(path).mtimeMs;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
    return { mtimeMs: Date.now(), transient: true };
  }
  try {
    return { payload: parseLockPayload(readFileSync(path, 'utf8')), mtimeMs };
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    // Entry exists but its target is gone (dangling symlink) or is not a file: corrupt, not released.
    if (code === 'ENOENT' || code === 'ELOOP' || code === 'EISDIR') return { mtimeMs };
    return { mtimeMs: Date.now(), transient: true };
  }
}

function sameLock(a: LockSnapshot, b: LockSnapshot | null): boolean {
  if (!b) return false;
  if (a.payload || b.payload) return Boolean(a.payload && b.payload && a.payload.token === b.payload.token);
  return Math.abs(a.mtimeMs - b.mtimeMs) < 1;
}

/** Raised when the shared bridge state cannot be read safely; callers must abort instead of resetting. */
export class BridgeStateError extends Error {
  readonly code = 'bridge_state_error';
  /** Machine-readable sub-reason, e.g. `lock_lost`, `lock_timeout`, `schema_invalid`. */
  readonly reason?: string;
  constructor(message: string, options?: { cause?: unknown; reason?: string }) {
    super(message, options?.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = 'BridgeStateError';
    this.reason = options?.reason;
  }
}

export function isValidAgentId(agentId: unknown): agentId is string {
  return typeof agentId === 'string' && AGENT_ID_PATTERN.test(agentId);
}

function nullProtoMap<T>(): Record<string, T> {
  return Object.create(null) as Record<string, T>;
}

function hasOwn(map: object, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(map, key);
}

function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

const isFiniteNum = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
const isNonEmptyString = (v: unknown): v is string => typeof v === 'string' && v.length > 0;
const isOptional = (v: unknown, check: (x: unknown) => boolean) => v === undefined || v === null || check(v);
/**
 * Agent timestamps: epoch numbers, or the local `YYYY-MM-DD HH:MM:SS` strings written by every existing
 * `local-agent-connect-v1` runtime (`AgentRecord` types them as `string | number`).
 */
const isTimestamp = (v: unknown) => isFiniteNum(v) || isNonEmptyString(v);

/** Field-by-field validation of a persisted `codes[key]` record (every required field present and typed). */
export function isValidCodeRecord(key: string, rec: unknown): boolean {
  return (
    isPlainObject(rec) &&
    isNonEmptyString(rec.code) &&
    rec.code === key &&
    isFiniteNum(rec.created_at) &&
    isFiniteNum(rec.expires_at) &&
    isFiniteNum(rec.ttl_seconds) &&
    rec.ttl_seconds > 0 &&
    typeof rec.redeemed === 'boolean' &&
    isOptional(rec.redeemed_at, isFiniteNum) &&
    isOptional(rec.redeemed_by, (v) => typeof v === 'string')
  );
}

/** Field-by-field validation of a persisted `agents[key]` record (every required field present and typed). */
export function isValidAgentRecord(key: string, rec: unknown): boolean {
  return (
    isPlainObject(rec) &&
    isNonEmptyString(rec.agent_id) &&
    rec.agent_id === key &&
    isNonEmptyString(rec.agent_name) &&
    isNonEmptyString(rec.agent_type) &&
    isNonEmptyString(rec.status) &&
    isTimestamp(rec.connected_at) &&
    isTimestamp(rec.last_seen) &&
    typeof rec.revoked === 'boolean' &&
    isOptional(rec.revoked_at, isFiniteNum) &&
    isOptional(rec.revoked_reason, (v) => typeof v === 'string') &&
    isOptional(rec.workspace_path, (v) => typeof v === 'string') &&
    isOptional(rec.project, (v) => typeof v === 'string') &&
    isOptional(rec.summary, (v) => typeof v === 'string') &&
    isOptional(rec.meta, isPlainObject) &&
    isOptional(rec.capabilities, (v) => Array.isArray(v) && v.every((c) => typeof c === 'string')) &&
    isOptional(rec.metadata, isPlainObject)
  );
}

export interface ConnectCodeRecord {
  code: string;
  created_at: number;
  expires_at: number;
  ttl_seconds: number;
  redeemed: boolean;
  redeemed_by?: string;
  redeemed_at?: number;
}

export interface AgentRecord {
  agent_id: string;
  agent_name: string;
  agent_type: string;
  workspace_path?: string;
  connected_at: string | number;
  last_seen: string | number;
  status: string;
  revoked: boolean;
  revoked_at?: number | null;
  revoked_reason?: string | null;
  project?: string;
  summary?: string;
  meta?: Record<string, unknown>;
}

export interface BridgeEventRecord {
  type: string;
  agent_id?: string;
  agent_name?: string;
  project?: string;
  timestamp: number;
  summary?: string;
  [key: string]: unknown;
}

export interface BridgeState {
  protocol_version: string;
  app_id: string;
  codes: Record<string, ConnectCodeRecord>;
  agents: Record<string, AgentRecord>;
  last_event: BridgeEventRecord | null;
}

export interface BridgeConfig {
  appId?: string;
  appName?: string;
  toolPrefix?: string;
  codePrefix?: string;
  bridgeDir?: string;
  capabilities?: readonly string[];
  /** Max time to wait for the state lock (default 8000ms). */
  lockTimeoutMs?: number;
  /** Grace window after which an UNPARSEABLE lock file is reclaimed (default 10000ms). Live holders are never preempted. */
  staleLockMs?: number;
}

function nowEpochSeconds(): number {
  return Math.floor(Date.now() / 1000);
}

function nowIsoLocal(epochSeconds: number): string {
  const dt = new Date(epochSeconds * 1000);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${dt.getFullYear()}-${pad(dt.getMonth() + 1)}-${pad(dt.getDate())} ${pad(dt.getHours())}:${pad(dt.getMinutes())}:${pad(dt.getSeconds())}`;
}

function randomCodeChunk(length: number): string {
  const bytes = randomBytes(length);
  let out = '';
  for (let i = 0; i < length; i++) {
    out += CODE_ALPHABET[bytes[i]! % CODE_ALPHABET.length];
  }
  return out;
}

/**
 * Resolve the zero-port shared state directory used by `local-agent-connect-v1`.
 * Windows defaults to `%LOCALAPPDATA%/<appId>`, POSIX to `$XDG_DATA_HOME/<appId>`.
 */
export function resolveBridgeDir(appId = DEFAULT_APP_ID, override?: string): string {
  const envKey = `${appId.toUpperCase().replace(/[^A-Z0-9]/g, '_')}_BRIDGE_DIR`;
  const raw =
    override ||
    process.env[envKey] ||
    process.env.LOCAL_AGENT_CONNECT_DIR;
  if (raw && raw.trim()) {
    return resolve(raw.trim());
  }
  if (process.platform === 'win32') {
    const base = process.env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local');
    return join(base, appId);
  }
  const base = process.env.XDG_DATA_HOME || join(homedir(), '.local', 'share');
  return join(base, appId);
}

/**
 * Zero-port agent pairing, verification, and `hello-ok` wakeup bridge implementing `local-agent-connect-v1`.
 */
export class LocalAgentBridge {
  readonly appId: string;
  readonly appName: string;
  readonly toolPrefix: string;
  readonly codePrefix: string;
  readonly bridgeDir: string;
  readonly stateFile: string;
  readonly capabilities: string[];
  readonly lockTimeoutMs: number;
  readonly staleLockMs: number;
  /** Token of the lock this instance currently holds (set only inside `withStateLock`). */
  private heldLockToken: string | undefined;

  constructor(config: BridgeConfig = {}) {
    this.lockTimeoutMs = config.lockTimeoutMs ?? DEFAULT_LOCK_TIMEOUT_MS;
    this.staleLockMs = config.staleLockMs ?? STALE_LOCK_MS;
    this.appId = config.appId ?? DEFAULT_APP_ID;
    this.appName = config.appName ?? DEFAULT_APP_NAME;
    this.toolPrefix = config.toolPrefix ?? DEFAULT_TOOL_PREFIX;
    this.codePrefix = (config.codePrefix ?? DEFAULT_CODE_PREFIX).toUpperCase();
    this.bridgeDir = resolveBridgeDir(this.appId, config.bridgeDir);
    this.stateFile = join(this.bridgeDir, 'agent-bridge.json');
    this.capabilities = [...(config.capabilities ?? DEFAULT_CAPABILITIES)];
  }

  private emptyState(): BridgeState {
    return {
      protocol_version: PROTOCOL_VERSION,
      app_id: this.appId,
      codes: nullProtoMap<ConnectCodeRecord>(),
      agents: nullProtoMap<AgentRecord>(),
      last_event: null,
    };
  }

  /**
   * Read and validate the shared state file.
   * Only a missing file (`ENOENT`) yields an empty state; every other failure throws
   * `BridgeStateError` so writers abort instead of clobbering agents and revocations.
   */
  private readState(): BridgeState {
    let raw: string;
    try {
      raw = readFileSync(this.stateFile, 'utf8');
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        return this.emptyState();
      }
      throw new BridgeStateError(
        `Cannot read bridge state ${this.stateFile}: ${(err as Error).message}`,
        { cause: err },
      );
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch (err) {
      throw new BridgeStateError(
        `Bridge state ${this.stateFile} is not valid JSON; refusing to overwrite it. Inspect or remove the file manually.`,
        { cause: err },
      );
    }
    if (!isPlainObject(parsed)) {
      throw new BridgeStateError(`Bridge state ${this.stateFile} has a malformed schema (expected object).`);
    }
    const bad = (what: string) =>
      new BridgeStateError(`Bridge state ${this.stateFile} has a malformed schema (${what}); refusing to overwrite it.`, {
        reason: 'schema_invalid',
      });
    const codesRaw = parsed.codes;
    const agentsRaw = parsed.agents;
    if (!isPlainObject(codesRaw)) throw bad('"codes" must be a present plain object');
    if (!isPlainObject(agentsRaw)) throw bad('"agents" must be a present plain object');
    if (parsed.protocol_version !== undefined && typeof parsed.protocol_version !== 'string') {
      throw bad('"protocol_version" must be a string');
    }
    if (parsed.app_id !== undefined && typeof parsed.app_id !== 'string') throw bad('"app_id" must be a string');
    if (parsed.last_event !== undefined && parsed.last_event !== null && !isPlainObject(parsed.last_event)) {
      throw bad('"last_event" must be null or an object');
    }
    const codes = nullProtoMap<ConnectCodeRecord>();
    for (const key of Object.keys(codesRaw)) {
      const rec = codesRaw[key];
      if (!isValidCodeRecord(key, rec)) throw bad(`code record ${JSON.stringify(key)}`);
      codes[key] = rec as unknown as ConnectCodeRecord;
    }
    const agents = nullProtoMap<AgentRecord>();
    for (const key of Object.keys(agentsRaw)) {
      const rec = agentsRaw[key];
      if (!isValidAgentRecord(key, rec)) throw bad(`agent record ${JSON.stringify(key)}`);
      agents[key] = rec as unknown as AgentRecord;
    }
    const lastEvent = parsed.last_event;
    return {
      protocol_version: typeof parsed.protocol_version === 'string' ? parsed.protocol_version : PROTOCOL_VERSION,
      app_id: typeof parsed.app_id === 'string' ? parsed.app_id : this.appId,
      codes,
      agents,
      last_event: isPlainObject(lastEvent) ? (lastEvent as BridgeEventRecord) : null,
    };
  }

  private pruneCodes(state: BridgeState, now: number): void {
    const cutoff = now - CODE_RETENTION_SECONDS;
    for (const key of Object.keys(state.codes)) {
      const rec = state.codes[key]!;
      const expiredLongAgo = rec.expires_at < cutoff;
      const redeemedLongAgo = rec.redeemed && (rec.redeemed_at ?? rec.created_at ?? 0) < cutoff;
      if (expiredLongAgo || redeemedLongAgo) delete state.codes[key];
    }
  }

  private writeState(state: BridgeState): void {
    const token = this.heldLockToken;
    if (!token) {
      throw new BridgeStateError(`Refusing to write ${this.stateFile} without holding the state lock (lock_lost).`, {
        reason: 'lock_lost',
      });
    }
    this.pruneCodes(state, nowEpochSeconds());
    mkdirSync(this.bridgeDir, { recursive: true, mode: 0o700 });
    const tmpFile = `${this.stateFile}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
    writeFileSync(tmpFile, JSON.stringify(state, null, 2), { encoding: 'utf8', mode: 0o600 });
    const discardTmp = () => {
      try {
        unlinkSync(tmpFile);
      } catch {
        /* best effort */
      }
    };
    for (let attempt = 0; ; attempt++) {
      // Pre-commit fencing (defense-in-depth): re-verify ownership immediately before EVERY rename
      // attempt, so a lock lost during a sharing-violation backoff can never be overwritten.
      if (!this.lockStillOwned(token)) {
        discardTmp();
        throw new BridgeStateError(
          `Bridge state lock ${this.lockFile} was removed or replaced before commit (lock_lost); aborting without writing.`,
          { reason: 'lock_lost' },
        );
      }
      try {
        renameSync(tmpFile, this.stateFile);
        return;
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        if ((code === 'EPERM' || code === 'EBUSY' || code === 'EACCES') && attempt < 20) {
          sleepSync(15 + attempt * 10);
          continue;
        }
        discardTmp();
        throw err;
      }
    }
  }

  /** True when `agent-bridge.json.lock` still carries `token` (transient read failures are retried). */
  private lockStillOwned(token: string): boolean {
    let current = readLockSnapshot(this.lockFile);
    for (let i = 0; i < 100 && current !== null && !current.payload && current.transient; i++) {
      sleepSync(5);
      current = readLockSnapshot(this.lockFile);
    }
    return current?.payload?.token === token;
  }

  /** Path of the exclusive cross-process lock file guarding read-modify-write cycles. */
  get lockFile(): string {
    return `${this.stateFile}.lock`;
  }

  /** Short-lived mutex serializing dead-owner lock reclaimers (`agent-bridge.json.lock.reclaim-mutex`). */
  get reclaimMutexFile(): string {
    return `${this.lockFile}.reclaim-mutex`;
  }

  /**
   * Decide whether an existing lock (or reclaim mutex) may be reclaimed. A live holder is NEVER preempted:
   * - valid payload, same host, owner PID provably dead -> reclaimable;
   * - valid payload, same host, owner alive -> never (waiters time out instead);
   * - valid payload, foreign host (PID not verifiable locally) -> never;
   * - unparseable / corrupt payload older than the `staleLockMs` grace window -> reclaimable.
   */
  isLockReclaimable(lock: LockSnapshot): boolean {
    if (lock.payload) {
      return lock.payload.host === hostname() && !isProcessAlive(lock.payload.pid);
    }
    if (lock.transient) return false;
    return Date.now() - lock.mtimeMs > this.staleLockMs;
  }

  /**
   * Atomically publish a complete JSON lock payload at `path`: write it to a unique sibling
   * `<path>.init.<pid>.<token>` file, then `linkSync(init, path)` (exclusive create; `EEXIST` when held),
   * so `path` holds valid JSON the instant it becomes visible. Returns false when another holder owns it.
   * Filesystems without hard links fail closed with `BridgeStateError` (`lock_atomic_create_unsupported`):
   * there is deliberately no non-atomic `O_CREAT | O_EXCL` empty-file fallback.
   */
  private publishLock(path: string, payload: LockPayload): boolean {
    const initPath = `${path}.init.${payload.pid}.${payload.token}`;
    const body = JSON.stringify(payload);
    try {
      writeFileSync(initPath, body, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
      try {
        linkSync(initPath, path);
        return true;
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        if (code === 'EEXIST' || code === 'EPERM' || code === 'EBUSY' || code === 'EACCES') return false;
        if (code === 'EXDEV' || code === 'ENOSYS' || code === 'ENOTSUP' || code === 'EOPNOTSUPP') {
          // No non-atomic empty-file fallback: a lock must contain valid JSON the instant it is visible.
          throw new BridgeStateError(
            `Cannot atomically create ${path}: the filesystem does not support hard links (${code}). ` +
              'local-agent-connect-v1 requires atomic hard-link lock publish (lock_atomic_create_unsupported).',
            { cause: err, reason: 'lock_atomic_create_unsupported' },
          );
        }
        throw err;
      }
    } finally {
      try {
        unlinkSync(initPath);
      } catch {
        /* never created or already removed */
      }
    }
  }

  /** Unlink `path`, retrying transient Windows sharing violations. Returns false if it was already gone. */
  private unlinkWithRetry(path: string, retries: number): boolean {
    for (let attempt = 0; ; attempt++) {
      try {
        unlinkSync(path);
        return true;
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        if (code === 'ENOENT') return false;
        if ((code === 'EPERM' || code === 'EBUSY' || code === 'EACCES') && attempt < retries) {
          sleepSync(Math.min(25, 2 + attempt * 2));
          continue;
        }
        throw err;
      }
    }
  }

  /**
   * Token-checked release: delete `path` only if it still carries `token`. A missing lock or a lock
   * with a different token (external tampering) is left untouched. Never renames the lock away.
   */
  private releaseOwnedLock(path: string, token: string): void {
    let current = readLockSnapshot(path);
    // A transient read failure (Windows sharing violation) yields no payload: retry before deciding.
    for (let i = 0; i < 100 && current !== null && !current.payload && current.transient; i++) {
      sleepSync(5);
      current = readLockSnapshot(path);
    }
    if (current?.payload?.token !== token) return;
    try {
      this.unlinkWithRetry(path, 200);
    } catch {
      /* lock stays owned by a now-exited process and is reclaimed as dead-PID */
    }
  }

  /**
   * Remove an abandoned lock observed as `observed`. Reclaimers serialize through
   * `reclaim-mutex` (published with the same atomic link protocol), re-read the lock under that
   * mutex, and unlink it only if it still carries the observed token AND its owner is provably dead
   * (or it is corrupt and past the grace window). A live holder's lock is never touched.
   */
  reclaimStaleLock(observed: LockSnapshot): boolean {
    const mutexPath = this.reclaimMutexFile;
    const mutexToken = randomBytes(16).toString('hex');
    const mutexPayload: LockPayload = {
      protocol: LOCK_PROTOCOL,
      token: mutexToken,
      pid: process.pid,
      host: hostname(),
      acquired_at: Date.now(),
    };
    if (!this.publishLock(mutexPath, mutexPayload)) {
      // Another reclaimer holds the mutex. Remove it only if its owner is provably dead (or it is corrupt).
      const held = readLockSnapshot(mutexPath);
      if (held && this.isLockReclaimable(held)) {
        const again = readLockSnapshot(mutexPath);
        if (again && sameLock(held, again) && this.isLockReclaimable(again)) {
          try {
            this.unlinkWithRetry(mutexPath, 20);
          } catch {
            /* retry on next attempt */
          }
        }
      }
      return false;
    }
    try {
      const current = readLockSnapshot(this.lockFile);
      if (!current || !sameLock(observed, current) || !this.isLockReclaimable(current)) return false;
      // Fencing: only act while we still own the mutex.
      if (readLockSnapshot(mutexPath)?.payload?.token !== mutexToken) return false;
      try {
        return this.unlinkWithRetry(this.lockFile, 20);
      } catch {
        return false;
      }
    } finally {
      this.releaseOwnedLock(mutexPath, mutexToken);
    }
  }

  /** Read the current lock file payload, or null when no lock is held. */
  readLock(): LockSnapshot | null {
    return readLockSnapshot(this.lockFile);
  }

  /**
   * Run `fn` while holding an exclusive cross-process lock (`agent-bridge.json.lock`).
   *
   * Cooperative protocol (shared with other `local-agent-connect-v1` runtimes):
   * 1. acquire by writing `{ protocol, token, pid, host, acquired_at }` to a unique
   *    `<lock>.init.<pid>.<token>` file and publishing it with `linkSync(init, lock)` (atomic exclusive
   *    create; the lock is complete JSON the instant it exists);
   * 2. never preempt a live holder: reclaim only a same-host lock whose PID is dead, or a corrupt lock
   *    older than `staleLockMs`, under `reclaim-mutex` with a token re-check; otherwise wait until
   *    `lockTimeoutMs` and fail;
   * 3. verify the lock token right before committing state (`lock_lost` aborts the write);
   * 4. release by re-reading the lock and unlinking it only if it still carries this token.
   */
  withStateLock<T>(fn: () => T): T {
    if (this.heldLockToken) {
      throw new BridgeStateError('withStateLock is not re-entrant.');
    }
    mkdirSync(this.bridgeDir, { recursive: true, mode: 0o700 });
    const lockPath = this.lockFile;
    const deadline = Date.now() + this.lockTimeoutMs;
    const token = randomBytes(16).toString('hex');
    let attempt = 0;
    let lastHolder: LockSnapshot | null = null;
    const timeout = () =>
      new BridgeStateError(
        `Timed out acquiring bridge state lock ${lockPath}` +
          (lastHolder?.payload ? ` (held by pid ${lastHolder.payload.pid} on ${lastHolder.payload.host})` : ''),
        { reason: 'lock_timeout' },
      );
    for (;;) {
      const payload: LockPayload = {
        protocol: LOCK_PROTOCOL,
        token,
        pid: process.pid,
        host: hostname(),
        acquired_at: Date.now(),
      };
      if (this.publishLock(lockPath, payload)) break;
      // Deadline first: no path (vanished lock, dangling symlink, failed reclaim) may spin past it.
      if (Date.now() > deadline) throw timeout();
      const current = readLockSnapshot(lockPath);
      lastHolder = current;
      if (current === null) continue; // released between publish and read
      if (this.isLockReclaimable(current) && this.reclaimStaleLock(current)) continue;
      sleepSync(Math.min(50, 2 + attempt * 3) + Math.floor(Math.random() * 5));
      attempt++;
    }
    this.heldLockToken = token;
    try {
      return fn();
    } finally {
      this.heldLockToken = undefined;
      this.releaseOwnedLock(lockPath, token);
    }
  }

  /**
   * Generate a one-time pairing code formatted as `<PREFIX>-XXXX-XXXX`.
   */
  issueCode(ttlSeconds = DEFAULT_TTL_SECONDS): {
    ok: true;
    protocol_version: string;
    app_id: string;
    code: string;
    ttl_seconds: number;
    created_at: number;
    expires_at: number;
    state_file: string;
  } {
    const ttl = Math.max(60, Math.min(86400, Math.floor(ttlSeconds)));
    return this.withStateLock(() => this.issueCodeLocked(ttl));
  }

  private issueCodeLocked(ttl: number) {
    const state = this.readState();
    const now = nowEpochSeconds();

    let code = `${this.codePrefix}-${randomCodeChunk(4)}-${randomCodeChunk(4)}`;
    while (hasOwn(state.codes, code)) {
      code = `${this.codePrefix}-${randomCodeChunk(4)}-${randomCodeChunk(4)}`;
    }

    const record: ConnectCodeRecord = {
      code,
      created_at: now,
      expires_at: now + ttl,
      ttl_seconds: ttl,
      redeemed: false,
    };
    state.codes[code] = record;
    this.writeState(state);

    return {
      ok: true as const,
      protocol_version: PROTOCOL_VERSION,
      app_id: this.appId,
      code,
      ttl_seconds: ttl,
      created_at: record.created_at,
      expires_at: record.expires_at,
      state_file: this.stateFile,
    };
  }

  /**
   * Validate a pairing code without consuming it.
   */
  checkCode(rawCode: string):
    | {
        ok: true;
        protocol_version: string;
        app_id: string;
        code: string;
        expires_at: number;
        expires_in_seconds: number;
        capabilities: string[];
      }
    | { ok: false; error: string; message: string; code?: string } {
    const code = String(rawCode ?? '').trim().toUpperCase();
    const state = this.readState();
    const rec = hasOwn(state.codes, code) ? state.codes[code] : undefined;
    if (!rec) {
      return { ok: false, error: 'invalid_code', message: 'Connect code not found.', code };
    }
    if (rec.redeemed) {
      return { ok: false, error: 'code_already_used', message: 'Connect code was already redeemed.', code };
    }
    const now = nowEpochSeconds();
    if (now > rec.expires_at) {
      return { ok: false, error: 'code_expired', message: 'Connect code has expired.', code };
    }
    return {
      ok: true,
      protocol_version: PROTOCOL_VERSION,
      app_id: this.appId,
      code,
      expires_at: rec.expires_at,
      expires_in_seconds: Math.max(0, Math.round(rec.expires_at - now)),
      capabilities: [...this.capabilities],
    };
  }

  /**
   * Atomically consume a one-time pairing code and register a connected agent identity (`agt_...`).
   */
  redeemCode(params: {
    code: string;
    agentName: string;
    agentType?: string;
    workspacePath?: string;
    meta?: Record<string, unknown>;
  }):
    | {
        ok: true;
        protocol_version: string;
        app_id: string;
        agent_id: string;
        agent_name: string;
        agent_type: string;
        workspace_path?: string;
        connected_at: number;
        capabilities: string[];
      }
    | { ok: false; error: string; message: string; code?: string } {
    return this.withStateLock(() => this.redeemCodeLocked(params));
  }

  private redeemCodeLocked(params: {
    code: string;
    agentName: string;
    agentType?: string;
    workspacePath?: string;
    meta?: Record<string, unknown>;
  }) {
    const code = String(params.code ?? '').trim().toUpperCase();
    const state = this.readState();
    const rec = hasOwn(state.codes, code) ? state.codes[code] : undefined;
    if (!rec) {
      return { ok: false as const, error: 'invalid_code', message: 'Connect code not found.', code };
    }
    if (rec.redeemed) {
      return { ok: false as const, error: 'code_already_used', message: 'Connect code was already redeemed.', code };
    }
    const now = nowEpochSeconds();
    if (now > rec.expires_at) {
      return { ok: false as const, error: 'code_expired', message: 'Connect code has expired.', code };
    }

    let agentId = `agt_${randomBytes(16).toString('hex')}`;
    while (hasOwn(state.agents, agentId)) {
      agentId = `agt_${randomBytes(16).toString('hex')}`;
    }
    const agentName = params.agentName.trim() || 'external-agent';
    const agentType = params.agentType?.trim() || 'custom';
    const workspacePath = params.workspacePath?.trim() || undefined;

    rec.redeemed = true;
    rec.redeemed_by = agentId;
    rec.redeemed_at = now;

    const agent: AgentRecord = {
      agent_id: agentId,
      agent_name: agentName,
      agent_type: agentType,
      workspace_path: workspacePath,
      connected_at: nowIsoLocal(now),
      last_seen: nowIsoLocal(now),
      status: 'connected',
      revoked: false,
      meta: params.meta,
    };
    state.agents[agentId] = agent;
    state.last_event = {
      type: 'agent.connected',
      agent_id: agentId,
      agent_name: agentName,
      timestamp: now,
      ts: now,
      at: nowIsoLocal(now),
      summary: `${agentName} (${agentType}) paired via one-time connect code.`,
    };
    this.writeState(state);

    return {
      ok: true as const,
      protocol_version: PROTOCOL_VERSION,
      app_id: this.appId,
      agent_id: agentId,
      agent_name: agentName,
      agent_type: agentType,
      workspace_path: workspacePath,
      connected_at: now,
      capabilities: [...this.capabilities],
    };
  }

  /**
   * Verify that an `agent_id` exists and has not been revoked.
   */
  verifyAgent(
    agentId?: string,
  ):
    | { ok: true; agent: AgentRecord }
    | { ok: false; error: string; message: string } {
    if (!agentId || !agentId.trim()) {
      return {
        ok: false,
        error: 'missing_agent_id',
        message: 'agent_id is required. Call xray_agent_connect first with a one-time connect code.',
      };
    }
    const id = agentId.trim();
    if (!isValidAgentId(id)) {
      return {
        ok: false,
        error: 'unknown_agent',
        message: 'Unknown or malformed agent_id. Call xray_agent_connect to pair.',
      };
    }
    let state: BridgeState;
    try {
      state = this.readState();
    } catch (err) {
      // Fail closed: an unreadable state file never authorizes an agent.
      return {
        ok: false,
        error: 'bridge_state_error',
        message: err instanceof Error ? err.message : String(err),
      };
    }
    const agent = hasOwn(state.agents, id) ? state.agents[id] : undefined;
    if (!agent || typeof agent !== 'object' || agent.agent_id !== id) {
      return {
        ok: false,
        error: 'unknown_agent',
        message: `Unknown agent_id: ${id}. Call xray_agent_connect to pair.`,
      };
    }
    if (agent.revoked) {
      return {
        ok: false,
        error: 'agent_revoked',
        message: `Agent ${id} has been revoked. Issue a new connect code to re-pair.`,
      };
    }
    return { ok: true, agent };
  }

  /**
   * Emit a lifecycle or tool-telemetry event into `agent-bridge.json` for desktop watchers.
   */
  emitEvent(params: {
    agentId: string;
    eventType: string;
    project?: string;
    summary?: string;
    status?: string;
    extra?: Record<string, unknown>;
  }):
    | { ok: true; event: BridgeEventRecord }
    | { ok: false; error: string; message: string } {
    const verified = this.verifyAgent(params.agentId);
    if (!verified.ok) return verified;
    return this.withStateLock(() => {
      // Re-verify under the lock so a concurrent revoke is never overwritten.
      const state = this.readState();
      const id = params.agentId.trim();
      const agent = hasOwn(state.agents, id) ? state.agents[id] : undefined;
      if (!agent) {
        return { ok: false as const, error: 'unknown_agent', message: `Unknown agent_id: ${id}` };
      }
      if (agent.revoked) {
        return {
          ok: false as const,
          error: 'agent_revoked',
          message: `Agent ${id} has been revoked. Issue a new connect code to re-pair.`,
        };
      }
      return this.emitEventLocked(state, agent, params);
    });
  }

  private emitEventLocked(
    state: BridgeState,
    agent: AgentRecord,
    params: {
      eventType: string;
      project?: string;
      summary?: string;
      status?: string;
      extra?: Record<string, unknown>;
    },
  ) {
    const now = nowEpochSeconds();
    agent.last_seen = nowIsoLocal(now);
    if (params.project) agent.project = params.project;
    if (params.status) agent.status = params.status;
    if (params.summary) agent.summary = params.summary;

    const event: BridgeEventRecord = {
      ...(params.extra ?? {}),
      type: params.eventType,
      agent_id: agent.agent_id,
      agent_name: agent.agent_name,
      project: params.project ?? agent.project,
      timestamp: now,
      ts: now,
      at: nowIsoLocal(now),
      summary: params.summary,
    };
    state.last_event = event;
    this.writeState(state);
    return { ok: true as const, event };
  }

  /**
   * Send a `hello-ok` wakeup / ready heartbeat from a connected external agent.
   */
  heartbeat(params: {
    agentId: string;
    project?: string;
    status?: string;
    summary?: string;
  }) {
    const emitted = this.emitEvent({
      agentId: params.agentId,
      eventType: 'hello-ok',
      project: params.project,
      status: params.status ?? 'ready',
      summary: params.summary ?? 'Agent ready for frontend X-Ray loop.',
    });
    if (!emitted.ok) return emitted;
    return {
      ok: true as const,
      protocol_version: PROTOCOL_VERSION,
      app_id: this.appId,
      event: emitted.event,
    };
  }

  /**
   * Revoke an agent token immediately so subsequent tool calls are rejected.
   */
  revokeAgent(agentId: string):
    | { ok: true; agent_id: string; revoked: true }
    | { ok: false; error: string; message: string } {
    const id = String(agentId ?? '').trim();
    if (!isValidAgentId(id)) {
      return { ok: false, error: 'unknown_agent', message: `Unknown or malformed agent_id: ${id}` };
    }
    return this.withStateLock(() => this.revokeAgentLocked(id));
  }

  private revokeAgentLocked(id: string) {
    const state = this.readState();
    const agent = hasOwn(state.agents, id) ? state.agents[id] : undefined;
    if (!agent) {
      return { ok: false as const, error: 'unknown_agent', message: `Unknown agent_id: ${id}` };
    }
    const now = nowEpochSeconds();
    agent.revoked = true;
    agent.status = 'revoked';
    agent.revoked_at = now;
    agent.revoked_reason = 'revoked_by_operator';
    agent.last_seen = nowIsoLocal(now);
    state.last_event = {
      type: 'agent.revoked',
      agent_id: agent.agent_id,
      agent_name: agent.agent_name,
      timestamp: now,
      ts: now,
      at: nowIsoLocal(now),
      summary: `Agent ${agent.agent_name} (${agent.agent_id}) was revoked.`,
    };
    this.writeState(state);
    return { ok: true as const, agent_id: id, revoked: true as const };
  }

  /**
   * Inspect current bridge pairing status, active codes, connected agents, and last wakeup event.
   */
  getStatus() {
    const state = this.readState();
    const now = nowEpochSeconds();
    const activeCodes = Object.values(state.codes).filter((c) => !c.redeemed && c.expires_at >= now);
    const agents = Object.values(state.agents);
    const activeAgents = agents.filter((a) => !a.revoked);

    return {
      ok: true as const,
      protocol_version: PROTOCOL_VERSION,
      app_id: this.appId,
      bridge_dir: this.bridgeDir,
      state_file: this.stateFile,
      active_codes: activeCodes,
      agents,
      active_agents: activeAgents,
      last_event: state.last_event,
    };
  }
}
