import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { hostname, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { WebSocketServer, type WebSocket as WsSocket } from 'ws';
import { BridgeStateError, CdpClient, LOCK_PROTOCOL, LocalAgentBridge, isProcessAlive } from '../src/index.js';

const DIST_INDEX = resolve('dist/index.js');
const cleanups: Array<() => void> = [];
afterEach(() => {
  while (cleanups.length > 0) {
    try {
      cleanups.pop()!();
    } catch {
      /* ignore */
    }
  }
});

function tmp(prefix: string): string {
  const d = mkdtempSync(join(tmpdir(), prefix));
  cleanups.push(() => rmSync(d, { recursive: true, force: true }));
  return d;
}

function strayLockFiles(dir: string): string[] {
  return readdirSync(dir).filter((f) => f.includes('.init.') || f.includes('.reclaim') || f.endsWith('.tmp'));
}

function deadPid(start: number): number {
  let pid = start;
  while (isProcessAlive(pid)) pid++;
  return pid;
}

function pair(bridge: LocalAgentBridge): string {
  const { code } = bridge.issueCode(600);
  const r = bridge.redeemCode({ code, agentName: 'r4' });
  if (!r.ok) throw new Error(r.error);
  return r.agent_id;
}

/** Internal hooks reached only by these regression tests. */
type BridgeInternals = { issueCodeLocked(ttl: number): unknown; revokeAgentLocked(id: string): { ok: boolean } };

const HOLDER_SRC = `
const [distUrl, bridgeDir, agentId, marker, pauseMs] = process.argv.slice(2);
const { LocalAgentBridge } = await import(distUrl);
const { writeFileSync } = await import('node:fs');
const bridge = new LocalAgentBridge({ bridgeDir, staleLockMs: 50 });
const r = bridge.withStateLock(() => {
  writeFileSync(marker, '1');
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Number(pauseMs));
  return bridge.revokeAgentLocked(agentId);
});
process.stdout.write(JSON.stringify(r));
`;

function runHolder(args: string[]): Promise<{ ok: boolean }> {
  const dir = tmp('fe-xray-r4-holder-');
  const script = join(dir, 'holder.mjs');
  writeFileSync(script, HOLDER_SRC, 'utf8');
  return new Promise((res, rej) => {
    const child = spawn(process.execPath, [script, ...args], { stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    child.stdout.on('data', (d) => (out += d));
    child.stderr.on('data', (d) => (err += d));
    child.on('exit', (code) => (code === 0 ? res(JSON.parse(out)) : rej(new Error(err))));
  });
}

async function waitForFile(path: string): Promise<void> {
  const until = Date.now() + 15_000;
  while (!existsSync(path)) {
    if (Date.now() > until) throw new Error(`timed out waiting for ${path}`);
    await new Promise((r) => setTimeout(r, 2));
  }
}

describe('[R4-2] lock: live holders are never preempted', () => {
  it.skipIf(!existsSync(DIST_INDEX))(
    'a live holder pausing 250ms with staleLockMs 50 keeps its lock; racers time out or wait and see its revocation',
    async () => {
      const bridgeDir = tmp('fe-xray-r4-live-');
      const bridge = new LocalAgentBridge({ bridgeDir });
      const agentId = pair(bridge);
      const marker = join(tmp('fe-xray-r4-marker-'), 'held');
      const holder = runHolder([pathToFileURL(DIST_INDEX).href, bridgeDir, agentId, marker, '250']);
      await waitForFile(marker);

      const heldToken = bridge.readLock()?.payload?.token;
      expect(heldToken).toMatch(/^[0-9a-f]{32}$/);
      const impatient = new LocalAgentBridge({ bridgeDir, staleLockMs: 50, lockTimeoutMs: 80 });
      let thrown: unknown;
      try {
        impatient.heartbeat({ agentId });
      } catch (err) {
        thrown = err;
      }
      expect(thrown).toBeInstanceOf(BridgeStateError);
      expect((thrown as BridgeStateError).reason).toBe('lock_timeout');
      // The holder's lock is still exactly the one it published.
      expect(bridge.readLock()?.payload?.token).toBe(heldToken);

      const patient = new LocalAgentBridge({ bridgeDir, staleLockMs: 50, lockTimeoutMs: 10_000 });
      const hb = patient.heartbeat({ agentId });
      expect(hb.ok).toBe(false);
      if (!hb.ok) expect(hb.error).toBe('agent_revoked');
      expect((await holder).ok).toBe(true);

      const raw = JSON.parse(readFileSync(bridge.stateFile, 'utf8'));
      expect(raw.agents[agentId].revoked).toBe(true);
      expect(raw.agents[agentId].status).toBe('revoked');
      expect(existsSync(bridge.lockFile)).toBe(false);
      expect(strayLockFiles(bridgeDir)).toEqual([]);
    },
    30_000,
  );

  it('publishes the lock atomically via a complete .init. file and leaves no init file behind', () => {
    const bridgeDir = tmp('fe-xray-r4-init-');
    const bridge = new LocalAgentBridge({ bridgeDir });
    let seen: unknown;
    let during: string[] = [];
    bridge.withStateLock(() => {
      seen = JSON.parse(readFileSync(bridge.lockFile, 'utf8'));
      during = strayLockFiles(bridgeDir);
    });
    expect(seen).toMatchObject({ protocol: LOCK_PROTOCOL, pid: process.pid, host: hostname() });
    expect(during).toEqual([]);
    expect(existsSync(bridge.lockFile)).toBe(false);
  });

  it('never preempts a live reclaim-mutex holder, but clears a dead-PID reclaim-mutex', () => {
    const bridgeDir = tmp('fe-xray-r4-mutex-');
    const bridge = new LocalAgentBridge({ bridgeDir, lockTimeoutMs: 300, staleLockMs: 1 });
    bridge.issueCode(600);
    const deadLock = JSON.stringify({ protocol: LOCK_PROTOCOL, token: '1'.repeat(32), pid: deadPid(4_400_000), host: hostname(), acquired_at: Date.now() });
    writeFileSync(bridge.lockFile, deadLock);
    const old = new Date(Date.now() - 600_000);

    const liveMutex = JSON.stringify({ protocol: LOCK_PROTOCOL, token: '2'.repeat(32), pid: process.pid, host: hostname(), acquired_at: old.getTime() });
    writeFileSync(bridge.reclaimMutexFile, liveMutex);
    utimesSync(bridge.reclaimMutexFile, old, old);
    expect(() => bridge.issueCode(600)).toThrow(/Timed out/);
    expect(readFileSync(bridge.reclaimMutexFile, 'utf8')).toBe(liveMutex);
    expect(readFileSync(bridge.lockFile, 'utf8')).toBe(deadLock);

    writeFileSync(
      bridge.reclaimMutexFile,
      JSON.stringify({ protocol: LOCK_PROTOCOL, token: '3'.repeat(32), pid: deadPid(4_500_000), host: hostname(), acquired_at: Date.now() }),
    );
    const patient = new LocalAgentBridge({ bridgeDir, lockTimeoutMs: 3000 });
    expect(patient.issueCode(600).ok).toBe(true);
    expect(existsSync(bridge.lockFile)).toBe(false);
    expect(existsSync(bridge.reclaimMutexFile)).toBe(false);
    expect(strayLockFiles(bridgeDir)).toEqual([]);
  });

  it('release with a different token on disk never moves or deletes the successor lock', () => {
    const bridgeDir = tmp('fe-xray-r4-release-');
    const bridge = new LocalAgentBridge({ bridgeDir });
    const successor = JSON.stringify({ protocol: LOCK_PROTOCOL, token: 'f'.repeat(32), pid: process.pid, host: hostname(), acquired_at: Date.now() });
    bridge.withStateLock(() => {
      writeFileSync(bridge.lockFile, successor);
    });
    expect(readFileSync(bridge.lockFile, 'utf8')).toBe(successor);
    expect(strayLockFiles(bridgeDir)).toEqual([]);
    // Missing lock at release time: nothing is created or touched.
    rmSync(bridge.lockFile);
    bridge.withStateLock(() => rmSync(bridge.lockFile));
    expect(existsSync(bridge.lockFile)).toBe(false);
  });

  it('pre-commit fencing aborts with lock_lost when the lock was removed or replaced before commit', () => {
    const bridgeDir = tmp('fe-xray-r4-fence-');
    const bridge = new LocalAgentBridge({ bridgeDir });
    const agentId = pair(bridge);
    const before = readFileSync(bridge.stateFile);
    const internals = bridge as unknown as BridgeInternals;

    for (const tamper of [
      () => rmSync(bridge.lockFile),
      () => writeFileSync(bridge.lockFile, JSON.stringify({ protocol: LOCK_PROTOCOL, token: 'e'.repeat(32), pid: process.pid, host: hostname(), acquired_at: Date.now() })),
    ]) {
      let thrown: unknown;
      try {
        bridge.withStateLock(() => {
          tamper();
          return internals.revokeAgentLocked(agentId);
        });
      } catch (err) {
        thrown = err;
      }
      expect(thrown).toBeInstanceOf(BridgeStateError);
      expect((thrown as BridgeStateError).reason).toBe('lock_lost');
      expect(readFileSync(bridge.stateFile).equals(before)).toBe(true);
      expect(strayLockFiles(bridgeDir)).toEqual([]);
      rmSync(bridge.lockFile, { force: true });
    }
    expect(() => internals.issueCodeLocked(600)).toThrow(/lock_lost/);
    expect(bridge.verifyAgent(agentId).ok).toBe(true);
  });
});

describe('[R4-4] dangling symlink lock cannot bypass the timeout deadline', () => {
  it('times out promptly instead of spinning forever', (ctx) => {
    const bridgeDir = tmp('fe-xray-r4-symlink-');
    const bridge = new LocalAgentBridge({ bridgeDir, lockTimeoutMs: 300 });
    try {
      symlinkSync(join(bridgeDir, 'does-not-exist'), bridge.lockFile, 'file');
    } catch {
      ctx.skip(); // OS denies symlink creation (e.g. Windows without Developer Mode)
      return;
    }
    const snap = bridge.readLock();
    expect(snap).not.toBeNull();
    expect(snap?.payload).toBeUndefined();
    const started = Date.now();
    expect(() => bridge.issueCode(600)).toThrow(/Timed out acquiring bridge state lock/);
    expect(Date.now() - started).toBeLessThan(3000);
  });
});

describe('[R4-3] CdpClient.connect honors one absolute deadline across handshake + domain enable', () => {
  it('rejects close to the budget when a domain-enable request hangs, and closes the socket', async () => {
    const wss = new WebSocketServer({ port: 0, host: '127.0.0.1' });
    cleanups.push(() => wss.close());
    await new Promise<void>((r) => wss.once('listening', () => r()));
    const port = (wss.address() as AddressInfo).port;
    let serverSocket: WsSocket | undefined;
    const closed = new Promise<void>((r) => {
      wss.on('connection', (sock) => {
        serverSocket = sock;
        sock.on('close', () => r());
        sock.on('message', (raw) => {
          const msg = JSON.parse(raw.toString()) as { id: number; method: string };
          if (msg.method !== 'DOM.enable') sock.send(JSON.stringify({ id: msg.id, result: {} }));
          /* DOM.enable never answers */
        });
      });
    });
    const started = Date.now();
    await expect(CdpClient.connect(`ws://127.0.0.1:${port}/devtools/page/1`, 350)).rejects.toThrow(/timed out/i);
    const elapsed = Date.now() - started;
    expect(elapsed).toBeGreaterThanOrEqual(300);
    expect(elapsed).toBeLessThan(900);
    await Promise.race([closed, new Promise((_, rej) => setTimeout(() => rej(new Error('socket not closed')), 2000))]);
    expect(serverSocket).toBeDefined();
  });

  it('fails fast without connecting when the budget is already exhausted', async () => {
    await expect(CdpClient.connect('ws://127.0.0.1:9/devtools/page/1', 0)).rejects.toThrow(/Timed out/);
  });
});
