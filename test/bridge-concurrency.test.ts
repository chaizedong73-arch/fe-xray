import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { hostname, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { LOCK_PROTOCOL, LocalAgentBridge, isProcessAlive } from '../src/index.js';

/**
 * Multi-process races against the shared agent-bridge.json. Child processes load the compiled
 * `dist/index.js` (built before `pnpm test`, same as the MCP stdio tests) and start on a shared
 * wall-clock barrier so their read-modify-write cycles genuinely overlap.
 */

const DIST_INDEX = resolve('dist/index.js');
const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

const WORKER_SRC = `
const [distUrl, bridgeDir, mode, arg, startAt, count] = process.argv.slice(2);
const { LocalAgentBridge } = await import(distUrl);
const bridge = new LocalAgentBridge({ bridgeDir });
while (Date.now() < Number(startAt)) { /* spin on barrier */ }
const out = [];
try {
  if (mode === 'redeem') {
    const r = bridge.redeemCode({ code: arg, agentName: 'racer-' + process.pid });
    out.push({ ok: r.ok, error: r.ok ? undefined : r.error, agent_id: r.ok ? r.agent_id : undefined });
  } else if (mode === 'heartbeat') {
    for (let i = 0; i < Number(count); i++) {
      const r = bridge.heartbeat({ agentId: arg, summary: 'beat ' + i });
      out.push({ ok: r.ok, error: r.ok ? undefined : r.error });
    }
  } else if (mode === 'revoke') {
    const r = bridge.revokeAgent(arg);
    out.push({ ok: r.ok });
  } else if (mode === 'issue') {
    for (let i = 0; i < Number(count); i++) out.push({ ok: true, code: bridge.issueCode(600).code });
  }
} catch (err) {
  out.push({ ok: false, error: 'thrown', message: String(err && err.message || err) });
}
process.stdout.write(JSON.stringify(out));
`;

type WorkerResult = Array<{ ok: boolean; error?: string; message?: string; agent_id?: string; code?: string }>;

function runWorker(script: string, args: string[]): Promise<WorkerResult> {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(process.execPath, [script, ...args], { stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => (stdout += d));
    child.stderr.on('data', (d) => (stderr += d));
    child.on('error', reject);
    child.on('exit', (code) => {
      if (code !== 0) return reject(new Error(`worker exited ${code}: ${stderr}`));
      try {
        resolvePromise(JSON.parse(stdout) as WorkerResult);
      } catch (err) {
        reject(new Error(`bad worker output: ${stdout} ${stderr} ${(err as Error).message}`));
      }
    });
  });
}

function setup(): { bridgeDir: string; script: string; distUrl: string } {
  const bridgeDir = makeTempDir('fe-xray-race-');
  const scriptDir = makeTempDir('fe-xray-race-worker-');
  const script = join(scriptDir, 'worker.mjs');
  writeFileSync(script, WORKER_SRC, 'utf8');
  return { bridgeDir, script, distUrl: pathToFileURL(DIST_INDEX).href };
}

describe.skipIf(!existsSync(DIST_INDEX))('cross-process state lock', () => {
  it('lets exactly one of many parallel processes redeem the same one-time code', async () => {
    const { bridgeDir, script, distUrl } = setup();
    const bridge = new LocalAgentBridge({ bridgeDir });
    const { code } = bridge.issueCode(600);
    const startAt = String(Date.now() + 1200);

    const results = (await Promise.all(
      Array.from({ length: 8 }, () => runWorker(script, [distUrl, bridgeDir, 'redeem', code, startAt, '1'])),
    )).flat();

    const winners = results.filter((r) => r.ok);
    expect(winners, JSON.stringify(results)).toHaveLength(1);
    expect(results.filter((r) => !r.ok).every((r) => r.error === 'code_already_used')).toBe(true);

    const status = bridge.getStatus();
    expect(status.agents).toHaveLength(1);
    expect(status.agents[0]?.agent_id).toBe(winners[0]?.agent_id);
    expect(existsSync(bridge.lockFile)).toBe(false);
    expect(readdirSync(bridgeDir).filter((f) => f.endsWith('.tmp'))).toHaveLength(0);
  }, 30_000);

  it('never loses a revocation racing concurrent heartbeats', async () => {
    const { bridgeDir, script, distUrl } = setup();
    const bridge = new LocalAgentBridge({ bridgeDir });
    const { code } = bridge.issueCode(600);
    const conn = bridge.redeemCode({ code, agentName: 'victim' });
    if (!conn.ok) throw new Error('pairing failed');
    const startAt = String(Date.now() + 1200);

    const heartbeats = Array.from({ length: 4 }, () =>
      runWorker(script, [distUrl, bridgeDir, 'heartbeat', conn.agent_id, startAt, '25']),
    );
    const revoker = runWorker(script, [distUrl, bridgeDir, 'revoke', conn.agent_id, String(Number(startAt) + 40), '1']);
    const [hbResults, revokeResult] = await Promise.all([Promise.all(heartbeats), revoker]);

    expect(revokeResult[0]?.ok).toBe(true);
    expect(hbResults.flat().every((r) => r.ok || r.error === 'agent_revoked')).toBe(true);

    const raw = JSON.parse(readFileSync(bridge.stateFile, 'utf8')) as {
      agents: Record<string, { revoked: boolean; status: string }>;
    };
    expect(raw.agents[conn.agent_id]?.revoked).toBe(true);
    expect(raw.agents[conn.agent_id]?.status).toBe('revoked');
    expect(bridge.verifyAgent(conn.agent_id).ok).toBe(false);
    expect(bridge.heartbeat({ agentId: conn.agent_id }).ok).toBe(false);
  }, 30_000);

  it('does not lose concurrently issued codes (no lost updates)', async () => {
    const { bridgeDir, script, distUrl } = setup();
    const bridge = new LocalAgentBridge({ bridgeDir });
    const startAt = String(Date.now() + 1200);
    const results = (await Promise.all(
      Array.from({ length: 6 }, () => runWorker(script, [distUrl, bridgeDir, 'issue', '-', startAt, '5'])),
    )).flat();
    expect(results.every((r) => r.ok)).toBe(true);
    const codes = new Set(results.map((r) => r.code));
    expect(codes.size).toBe(30);
    const active = bridge.getStatus().active_codes.map((c) => c.code);
    for (const c of codes) expect(active).toContain(c);
  }, 30_000);

  it('many processes racing to reclaim one stale (dead-PID) lock still serialize every write', async () => {
    const { bridgeDir, script, distUrl } = setup();
    const bridge = new LocalAgentBridge({ bridgeDir });
    bridge.issueCode(600);
    let deadPid = 4_200_000;
    while (isProcessAlive(deadPid)) deadPid++;
    writeFileSync(
      bridge.lockFile,
      JSON.stringify({ protocol: LOCK_PROTOCOL, token: '0'.repeat(32), pid: deadPid, host: hostname(), acquired_at: Date.now() }),
    );
    const startAt = String(Date.now() + 1200);
    const results = (await Promise.all(
      Array.from({ length: 6 }, () => runWorker(script, [distUrl, bridgeDir, 'issue', '-', startAt, '5'])),
    )).flat();
    expect(results.every((r) => r.ok), JSON.stringify(results)).toBe(true);
    const codes = new Set(results.map((r) => r.code));
    expect(codes.size).toBe(30);
    const active = bridge.getStatus().active_codes.map((c) => c.code);
    for (const c of codes) expect(active).toContain(c);
    expect(active).toHaveLength(31);
    expect(existsSync(bridge.lockFile)).toBe(false);
    expect(readdirSync(bridgeDir).filter((f) => f.includes('.reclaim') || f.includes('.init.') || f.endsWith('.tmp'))).toHaveLength(0);
  }, 30_000);
});
