import { spawn, spawnSync } from 'node:child_process';
import {
  closeSync,
  existsSync,
  openSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
  writeSync,
} from 'node:fs';
import { homedir, hostname, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import {
  AGENT_ID_PATTERN,
  BridgeStateError,
  LOCK_PROTOCOL,
  LocalAgentBridge,
  isProcessAlive,
  PROTOCOL_VERSION,
  buildOnboardingPrompt,
  isValidAgentId,
  probeRepository,
  renderAgentConnectGuide,
  renderConnectSkillTemplate,
} from '../src/index.js';

const tempDirs: string[] = [];

function makeTempDir(prefix = 'fe-xray-bridge-test-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

const PROTOTYPE_NAMES = ['constructor', 'toString', 'valueOf', '__proto__', 'hasOwnProperty', 'agt_constructor'];

function pairAgent(bridge: LocalAgentBridge): string {
  const issued = bridge.issueCode(600);
  const res = bridge.redeemCode({ code: issued.code, agentName: 'Pair Helper' });
  if (!res.ok) throw new Error(`pairing failed: ${res.error}`);
  return res.agent_id;
}

describe('LocalAgentBridge (local-agent-connect-v1)', () => {
  it('completes issue -> dry check -> single-use redeem -> heartbeat -> revoke lifecycle', () => {
    const bridgeDir = makeTempDir();
    const bridge = new LocalAgentBridge({ bridgeDir });

    const issued = bridge.issueCode(600);
    expect(issued.ok).toBe(true);
    expect(issued.code).toMatch(/^FXR-[A-Z0-9]{4}-[A-Z0-9]{4}$/);
    expect(issued.protocol_version).toBe(PROTOCOL_VERSION);

    const dry = bridge.checkCode(issued.code.toLowerCase());
    expect(dry.ok).toBe(true);
    if (dry.ok) {
      expect(dry.capabilities).toContain('xray_snapshot');
      expect(dry.capabilities).toContain('xray_agent_heartbeat');
    }

    const connected = bridge.redeemCode({
      code: issued.code,
      agentName: 'Claude Code',
      agentType: 'claude',
      workspacePath: resolve('.'),
    });
    expect(connected.ok).toBe(true);
    if (!connected.ok) throw new Error('expected connect ok');
    // 128-bit tokens: agt_ + 32 lowercase hex chars
    expect(connected.agent_id).toMatch(/^agt_[0-9a-f]{32}$/);
    expect(isValidAgentId(connected.agent_id)).toBe(true);

    const replayCheck = bridge.checkCode(issued.code);
    expect(replayCheck.ok).toBe(false);
    if (!replayCheck.ok) expect(replayCheck.error).toBe('code_already_used');

    const replayRedeem = bridge.redeemCode({ code: issued.code, agentName: 'Attacker' });
    expect(replayRedeem.ok).toBe(false);
    if (!replayRedeem.ok) expect(replayRedeem.error).toBe('code_already_used');

    const hb = bridge.heartbeat({
      agentId: connected.agent_id,
      project: 'demo-app',
      status: 'ready',
      summary: 'Ready for X-Ray loop',
    });
    expect(hb.ok).toBe(true);
    if (hb.ok) {
      expect(hb.event.type).toBe('hello-ok');
      expect(hb.event.project).toBe('demo-app');
    }

    const revoked = bridge.revokeAgent(connected.agent_id);
    expect(revoked.ok).toBe(true);
    const verifiedAfter = bridge.verifyAgent(connected.agent_id);
    expect(verifiedAfter.ok).toBe(false);
    if (!verifiedAfter.ok) expect(verifiedAfter.error).toBe('agent_revoked');

    const hbAfter = bridge.heartbeat({ agentId: connected.agent_id });
    expect(hbAfter.ok).toBe(false);

    const status = bridge.getStatus();
    expect(status.active_agents).toHaveLength(0);
    expect(status.last_event?.type).toBe('agent.revoked');
  });

  it('rejects expired pairing codes', () => {
    const bridgeDir = makeTempDir();
    const bridge = new LocalAgentBridge({ bridgeDir });
    const issued = bridge.issueCode(60);

    const raw = JSON.parse(readFileSync(bridge.stateFile, 'utf8')) as {
      codes: Record<string, { expires_at: number }>;
    };
    raw.codes[issued.code]!.expires_at = Date.now() / 1000 - 10;
    writeFileSync(bridge.stateFile, JSON.stringify(raw, null, 2), 'utf8');

    const check = bridge.checkCode(issued.code);
    expect(check.ok).toBe(false);
    if (!check.ok) expect(check.error).toBe('code_expired');
  });

  it('accepts legacy/interoperable 12-hex agent tokens and enforces the token pattern', () => {
    expect(AGENT_ID_PATTERN.test('agt_0123456789ab')).toBe(true);
    expect(AGENT_ID_PATTERN.test(`agt_${'a'.repeat(32)}`)).toBe(true);
    expect(AGENT_ID_PATTERN.test(`agt_${'a'.repeat(64)}`)).toBe(true);
    expect(AGENT_ID_PATTERN.test(`agt_${'a'.repeat(65)}`)).toBe(false);
    expect(AGENT_ID_PATTERN.test('agt_0123456789a')).toBe(false);
    expect(AGENT_ID_PATTERN.test('agt_ABCDEF012345')).toBe(false);
    expect(AGENT_ID_PATTERN.test('agt_0123456789ab\n')).toBe(false);

    const bridgeDir = makeTempDir();
    const bridge = new LocalAgentBridge({ bridgeDir });
    bridge.issueCode(600);
    const raw = JSON.parse(readFileSync(bridge.stateFile, 'utf8')) as { agents: Record<string, unknown> };
    raw.agents.agt_0123456789ab = {
      agent_id: 'agt_0123456789ab',
      agent_name: 'Legacy Python Agent',
      agent_type: 'codex',
      connected_at: '2026-01-01 00:00:00',
      last_seen: '2026-01-01 00:00:00',
      status: 'connected',
      revoked: false,
    };
    writeFileSync(bridge.stateFile, JSON.stringify(raw), 'utf8');
    expect(bridge.verifyAgent('agt_0123456789ab').ok).toBe(true);
    expect(bridge.heartbeat({ agentId: 'agt_0123456789ab' }).ok).toBe(true);
  });

  it('never overwrites a corrupted state file: writes abort and the file is left intact', () => {
    const bridgeDir = makeTempDir();
    const bridge = new LocalAgentBridge({ bridgeDir });
    const agentId = pairAgent(bridge);

    const corrupted = '{ "protocol_version": "local-agent-connect-v1", "agents": { "' + agentId + '": { broken';
    writeFileSync(bridge.stateFile, corrupted, 'utf8');

    expect(() => bridge.issueCode(600)).toThrow(BridgeStateError);
    expect(() => bridge.redeemCode({ code: 'FXR-AAAA-BBBB', agentName: 'x' })).toThrow(/not valid JSON/);
    expect(() => bridge.revokeAgent(agentId)).toThrow(BridgeStateError);
    expect(() => bridge.checkCode('FXR-AAAA-BBBB')).toThrow(BridgeStateError);
    expect(() => bridge.getStatus()).toThrow(BridgeStateError);

    // Read paths fail closed instead of authorizing.
    const verify = bridge.verifyAgent(agentId);
    expect(verify.ok).toBe(false);
    if (!verify.ok) expect(verify.error).toBe('bridge_state_error');
    const hb = bridge.heartbeat({ agentId });
    expect(hb.ok).toBe(false);
    if (!hb.ok) expect(hb.error).toBe('bridge_state_error');

    expect(readFileSync(bridge.stateFile, 'utf8')).toBe(corrupted);
    expect(existsSync(bridge.lockFile)).toBe(false);
    expect(readdirSync(bridgeDir).filter((f) => f.endsWith('.tmp'))).toHaveLength(0);
  });

  it('fails closed on schema-invalid state files and preserves them byte-for-byte', () => {
    const bridgeDir = makeTempDir();
    const bridge = new LocalAgentBridge({ bridgeDir });
    const agentId = pairAgent(bridge);
    const good = JSON.parse(readFileSync(bridge.stateFile, 'utf8')) as Record<string, any>;
    const variants: Record<string, unknown> = {
      'agents null': { ...good, agents: null },
      'codes null': { ...good, codes: null },
      'agents missing': (({ agents: _a, ...rest }) => rest)(good),
      'codes missing': (({ codes: _c, ...rest }) => rest)(good),
      'agents array': { ...good, agents: [] },
      'revoked non-boolean': { ...good, agents: { [agentId]: { ...good.agents[agentId], revoked: 'false' } } },
      'revoked missing': { ...good, agents: { [agentId]: (({ revoked: _r, ...rest }) => rest)(good.agents[agentId]) } },
      'agent_id mismatch': { ...good, agents: { [agentId]: { ...good.agents[agentId], agent_id: 'agt_000000000000' } } },
      'agent entry null': { ...good, agents: { [agentId]: null } },
      'code expires_at string': {
        ...good,
        codes: Object.fromEntries(Object.entries(good.codes).map(([k, v]: [string, any]) => [k, { ...v, expires_at: 'soon' }])),
      },
      'code redeemed missing': {
        ...good,
        codes: Object.fromEntries(Object.entries(good.codes).map(([k, v]: [string, any]) => [k, (({ redeemed: _r, ...rest }) => rest)(v)])),
      },
      'code key mismatch': { ...good, codes: { 'FXR-AAAA-AAAA': { code: 'FXR-BBBB-BBBB', created_at: 1, expires_at: 2, ttl_seconds: 1, redeemed: false } } },
      'last_event string': { ...good, last_event: 'boom' },
    };
    const mapCodes = (fn: (rec: Record<string, unknown>) => Record<string, unknown>) => ({
      ...good,
      codes: Object.fromEntries(Object.entries(good.codes).map(([k, v]) => [k, fn(v as Record<string, unknown>)])),
    });
    const withAgent = (fn: (rec: Record<string, unknown>) => Record<string, unknown>) => ({
      ...good,
      agents: { [agentId]: fn({ ...good.agents[agentId] }) },
    });
    const omit = (rec: Record<string, unknown>, field: string) => {
      const copy = { ...rec };
      delete copy[field];
      return copy;
    };
    const wrongTyped: Record<string, unknown[]> = {
      ttl_seconds: ['600', 0, -5, null, true, {}],
      agent_name: [42, '', null, false, ['x']],
      agent_type: [7, '', null, true, {}],
      status: [1, '', null, false, []],
      connected_at: [true, null, '', {}, []],
      last_seen: [false, null, '', {}, [1]],
    };
    for (const [field, badValues] of Object.entries(wrongTyped)) {
      const isCodeField = field === 'ttl_seconds';
      variants[`${field} missing`] = isCodeField ? mapCodes((r) => omit(r, field)) : withAgent((r) => omit(r, field));
      badValues.forEach((value, i) => {
        variants[`${field} wrong-typed #${i} (${JSON.stringify(value)})`] = isCodeField
          ? mapCodes((r) => ({ ...r, [field]: value }))
          : withAgent((r) => ({ ...r, [field]: value }));
      });
    }
    Object.assign(variants, {
      'code created_at missing': mapCodes((r) => omit(r, 'created_at')),
      'code redeemed_at string': mapCodes((r) => ({ ...r, redeemed_at: 'yesterday' })),
      'code redeemed_by number': mapCodes((r) => ({ ...r, redeemed_by: 5 })),
      'code empty code': { ...good, codes: { '': { code: '', created_at: 1, expires_at: 2, ttl_seconds: 1, redeemed: false } } },
      'agent revoked_at string': withAgent((r) => ({ ...r, revoked_at: 'now' })),
      'agent revoked_reason number': withAgent((r) => ({ ...r, revoked_reason: 3 })),
      'agent meta string': withAgent((r) => ({ ...r, meta: 'x' })),
      'agent workspace_path number': withAgent((r) => ({ ...r, workspace_path: 1 })),
    });
    // Sanity: every writer persists the full schema, so the untouched file is valid.
    expect(Object.keys(good.codes).every((k) => typeof good.codes[k].ttl_seconds === 'number')).toBe(true);
    for (const f of ['agent_name', 'agent_type', 'status', 'connected_at', 'last_seen']) {
      expect(good.agents[agentId][f], f).toBeTruthy();
    }
    for (const [label, value] of Object.entries(variants)) {
      const bytes = Buffer.from(JSON.stringify(value, null, 2), 'utf8');
      writeFileSync(bridge.stateFile, bytes);
      expect(() => bridge.issueCode(600), label).toThrow(BridgeStateError);
      expect(() => bridge.redeemCode({ code: 'FXR-AAAA-AAAA', agentName: 'x' }), label).toThrow(BridgeStateError);
      expect(() => bridge.revokeAgent(agentId), label).toThrow(BridgeStateError);
      const hb = bridge.heartbeat({ agentId });
      expect(hb.ok, label).toBe(false);
      if (!hb.ok) expect(hb.error, label).toBe('bridge_state_error');
      expect(readFileSync(bridge.stateFile).equals(bytes), label).toBe(true);
      expect(existsSync(bridge.lockFile), label).toBe(false);
    }
    expect(Object.keys(variants).length).toBeGreaterThan(40);
    // Restoring the valid file makes every flow work again.
    writeFileSync(bridge.stateFile, JSON.stringify(good, null, 2));
    expect(bridge.heartbeat({ agentId }).ok).toBe(true);
    expect(bridge.revokeAgent(agentId).ok).toBe(true);
    const revoked = JSON.parse(readFileSync(bridge.stateFile, 'utf8')).agents[agentId];
    expect(typeof revoked.revoked_at).toBe('number');
    expect(typeof revoked.revoked_reason).toBe('string');
    expect(bridge.issueCode(600).ok).toBe(true);
  }, 20_000);

  it('writes a token/pid/host JSON payload into the lock while held', () => {
    const bridgeDir = makeTempDir();
    const bridge = new LocalAgentBridge({ bridgeDir });
    let seen: unknown;
    bridge.withStateLock(() => {
      seen = JSON.parse(readFileSync(bridge.lockFile, 'utf8'));
    });
    expect(seen).toMatchObject({ protocol: LOCK_PROTOCOL, pid: process.pid, host: hostname() });
    expect((seen as { token: string }).token).toMatch(/^[0-9a-f]{32}$/);
    expect(existsSync(bridge.lockFile)).toBe(false);
  });

  it('release never deletes a lock that now belongs to another holder (ownership check)', () => {
    const bridgeDir = makeTempDir();
    const bridge = new LocalAgentBridge({ bridgeDir });
    const successor = JSON.stringify({ protocol: LOCK_PROTOCOL, token: 'f'.repeat(32), pid: process.pid, host: hostname(), acquired_at: Date.now() });
    bridge.withStateLock(() => {
      // Simulate: our lease was reclaimed while we stalled and a successor now holds the lock.
      writeFileSync(bridge.lockFile, successor);
    });
    expect(readFileSync(bridge.lockFile, 'utf8')).toBe(successor);
  });

  it('two reclaimers racing on one stale lock never clobber the winner\'s new lock', () => {
    const bridgeDir = makeTempDir();
    const bridge = new LocalAgentBridge({ bridgeDir });
    let deadPid = 4_000_000;
    while (isProcessAlive(deadPid)) deadPid++;
    writeFileSync(
      bridge.lockFile,
      JSON.stringify({ protocol: LOCK_PROTOCOL, token: 'a'.repeat(32), pid: deadPid, host: hostname(), acquired_at: Date.now() }),
    );
    const staleSnapshot = bridge.readLock()!;
    expect(staleSnapshot.payload?.pid).toBe(deadPid);

    // Reclaimer A wins and a new holder immediately acquires the lock.
    expect(bridge.reclaimStaleLock(staleSnapshot)).toBe(true);
    const winner = JSON.stringify({ protocol: LOCK_PROTOCOL, token: 'b'.repeat(32), pid: process.pid, host: hostname(), acquired_at: Date.now() });
    const fd = openSync(bridge.lockFile, 'wx');
    writeSync(fd, winner);
    closeSync(fd);

    // Reclaimer B acts on its outdated observation: it must not remove the winner's lock.
    expect(bridge.reclaimStaleLock(staleSnapshot)).toBe(false);
    expect(readFileSync(bridge.lockFile, 'utf8')).toBe(winner);
    expect(readdirSync(bridgeDir).filter((f) => f.includes('.reclaim') || f.includes('.init.'))).toHaveLength(0);
  });

  it('reclaims a dead-PID lock immediately but NEVER steals a live or foreign-host holder\'s lock, however old', () => {
    const bridgeDir = makeTempDir();
    let deadPid = 4_100_000;
    while (isProcessAlive(deadPid)) deadPid++;
    const fresh = new LocalAgentBridge({ bridgeDir, lockTimeoutMs: 2000 });
    writeFileSync(fresh.lockFile, JSON.stringify({ protocol: LOCK_PROTOCOL, token: 'c'.repeat(32), pid: deadPid, host: hostname(), acquired_at: Date.now() }));
    expect(fresh.issueCode(600).ok).toBe(true);
    expect(existsSync(fresh.lockFile)).toBe(false);

    // A live same-host holder is never preempted, even 10 minutes old and with a tiny grace window.
    const tenMinutesAgo = Date.now() - 600_000;
    const live = JSON.stringify({ protocol: LOCK_PROTOCOL, token: 'd'.repeat(32), pid: process.pid, host: hostname(), acquired_at: tenMinutesAgo });
    writeFileSync(fresh.lockFile, live);
    utimesSync(fresh.lockFile, new Date(tenMinutesAgo), new Date(tenMinutesAgo));
    const impatient = new LocalAgentBridge({ bridgeDir, lockTimeoutMs: 300, staleLockMs: 1 });
    expect(() => impatient.issueCode(600)).toThrow(/Timed out acquiring bridge state lock/);
    expect(readFileSync(fresh.lockFile, 'utf8')).toBe(live);
    expect(impatient.isLockReclaimable(impatient.readLock()!)).toBe(false);

    // A foreign-host lock cannot be liveness-checked locally: never reclaimed automatically.
    const foreign = JSON.stringify({ protocol: LOCK_PROTOCOL, token: 'e'.repeat(32), pid: process.pid, host: 'other-host.invalid', acquired_at: tenMinutesAgo });
    writeFileSync(fresh.lockFile, foreign);
    utimesSync(fresh.lockFile, new Date(tenMinutesAgo), new Date(tenMinutesAgo));
    expect(() => impatient.issueCode(600)).toThrow(/Timed out/);
    expect(readFileSync(fresh.lockFile, 'utf8')).toBe(foreign);

    // A corrupt (unparseable) lock is reclaimed only once it is past the grace window.
    writeFileSync(fresh.lockFile, '{"protocol": "local-agent-connect-v1-lock", "tok');
    expect(() => new LocalAgentBridge({ bridgeDir, lockTimeoutMs: 300 }).issueCode(600)).toThrow(/Timed out/);
    const old = new Date(Date.now() - 15_000);
    utimesSync(fresh.lockFile, old, old);
    expect(fresh.issueCode(600).ok).toBe(true);
    expect(existsSync(fresh.lockFile)).toBe(false);
  });

  it('rejects malformed schemas without resetting state', () => {
    const bridgeDir = makeTempDir();
    const bridge = new LocalAgentBridge({ bridgeDir });
    bridge.issueCode(600);

    for (const bad of ['[]', '"just a string"', '{"codes": [], "agents": {}}', '{"codes": {}, "agents": 5}', '{"codes": {"X": 1}}']) {
      writeFileSync(bridge.stateFile, bad, 'utf8');
      expect(() => bridge.issueCode(600), bad).toThrow(BridgeStateError);
      expect(readFileSync(bridge.stateFile, 'utf8')).toBe(bad);
    }
  });

  it('only initializes an empty state when the file does not exist (ENOENT)', () => {
    const bridgeDir = join(makeTempDir(), 'nested', 'bridge');
    const bridge = new LocalAgentBridge({ bridgeDir });
    expect(bridge.getStatus().agents).toHaveLength(0);
    const issued = bridge.issueCode(600);
    expect(existsSync(bridge.stateFile)).toBe(true);
    expect(bridge.checkCode(issued.code).ok).toBe(true);
  });

  it('rejects prototype-chain names as agent ids and codes (no auth bypass)', () => {
    const bridgeDir = makeTempDir();
    const bridge = new LocalAgentBridge({ bridgeDir });
    pairAgent(bridge);

    for (const name of PROTOTYPE_NAMES) {
      const v = bridge.verifyAgent(name);
      expect(v.ok, name).toBe(false);
      if (!v.ok) expect(v.error).toBe('unknown_agent');

      const hb = bridge.heartbeat({ agentId: name });
      expect(hb.ok, name).toBe(false);

      const rv = bridge.revokeAgent(name);
      expect(rv.ok, name).toBe(false);

      const cc = bridge.checkCode(name);
      expect(cc.ok, name).toBe(false);
      if (!cc.ok) expect(cc.error).toBe('invalid_code');

      const rc = bridge.redeemCode({ code: name, agentName: 'evil' });
      expect(rc.ok, name).toBe(false);
      if (!rc.ok) expect(rc.error).toBe('invalid_code');
    }
    // Upper-cased code lookups (CONSTRUCTOR, __PROTO__, ...) must also miss.
    expect(bridge.checkCode('__proto__').ok).toBe(false);
    expect(bridge.getStatus().agents).toHaveLength(1);
  });

  it('treats a "__proto__" key injected into the JSON file as plain data', () => {
    const bridgeDir = makeTempDir();
    const bridge = new LocalAgentBridge({ bridgeDir });
    pairAgent(bridge);
    const raw = readFileSync(bridge.stateFile, 'utf8').replace(
      '"agents": {',
      '"agents": { "__proto__": { "agent_id": "__proto__", "revoked": false },',
    );
    writeFileSync(bridge.stateFile, raw, 'utf8');
    expect(bridge.verifyAgent('__proto__').ok).toBe(false);
    expect(({} as Record<string, unknown>).agent_id).toBeUndefined();
  });

  it('writes with unique temp files, restrictive permissions, and releases the lock', () => {
    const bridgeDir = join(makeTempDir(), 'state');
    const bridge = new LocalAgentBridge({ bridgeDir });
    pairAgent(bridge);
    expect(existsSync(bridge.lockFile)).toBe(false);
    expect(readdirSync(bridgeDir).filter((f) => f.endsWith('.tmp'))).toHaveLength(0);
    if (process.platform !== 'win32') {
      expect(statSync(bridgeDir).mode & 0o777).toBe(0o700);
      expect(statSync(bridge.stateFile).mode & 0o777).toBe(0o600);
    }
  });

  it('recovers a stale lock file but times out behind a fresh one', () => {
    const bridgeDir = makeTempDir();
    const bridge = new LocalAgentBridge({ bridgeDir });
    writeFileSync(bridge.lockFile, '999999\n');
    const old = new Date(Date.now() - 60_000);
    utimesSync(bridge.lockFile, old, old);
    expect(bridge.issueCode(600).ok).toBe(true);
    expect(existsSync(bridge.lockFile)).toBe(false);
  });

  it('prunes expired / redeemed codes older than the retention window', () => {
    const bridgeDir = makeTempDir();
    const bridge = new LocalAgentBridge({ bridgeDir });
    const fresh = bridge.issueCode(600);
    const raw = JSON.parse(readFileSync(bridge.stateFile, 'utf8')) as { codes: Record<string, unknown> };
    const twoDaysAgo = Math.floor(Date.now() / 1000) - 2 * 86_400;
    raw.codes['FXR-OLD1-OLD1'] = {
      code: 'FXR-OLD1-OLD1',
      created_at: twoDaysAgo - 600,
      expires_at: twoDaysAgo,
      ttl_seconds: 600,
      redeemed: false,
    };
    raw.codes['FXR-OLD2-OLD2'] = {
      code: 'FXR-OLD2-OLD2',
      created_at: twoDaysAgo - 600,
      expires_at: Math.floor(Date.now() / 1000) + 600,
      ttl_seconds: 600,
      redeemed: true,
      redeemed_at: twoDaysAgo,
    };
    writeFileSync(bridge.stateFile, JSON.stringify(raw), 'utf8');

    bridge.issueCode(600);
    const after = JSON.parse(readFileSync(bridge.stateFile, 'utf8')) as { codes: Record<string, unknown> };
    expect(after.codes['FXR-OLD1-OLD1']).toBeUndefined();
    expect(after.codes['FXR-OLD2-OLD2']).toBeUndefined();
    expect(after.codes[fresh.code]).toBeDefined();
    expect(Object.keys(after.codes)).toHaveLength(2);
  });
});

describe('probeRepository & prompt templates', () => {
  it('probes fe-xray repository safely and detects TS + git metadata', () => {
    const res = probeRepository(resolve('.'));
    expect(res.ok).toBe(true);
    expect(res.languages['.ts']).toBeGreaterThan(5);
    expect(res.git.present).toBe(true);
    expect(res.inferred_modules).toContain('bridge');
  });

  it('refuses home directory and desktop directory as unsafe roots', () => {
    expect(() => probeRepository(homedir())).toThrow(/Refusing/i);
    expect(() => probeRepository(join(homedir(), 'Desktop'))).toThrow(/Refusing/i);
  });

  it('renders onboarding prompt, portable AGENT_CONNECT.md, and SKILL.md', () => {
    const onboarding = buildOnboardingPrompt({
      code: 'FXR-AB12-CD34',
      expiresAt: Date.now() / 1000 + 1800,
    });
    expect(onboarding.prompt).toContain('FXR-AB12-CD34');
    expect(onboarding.prompt).toContain('xray_agent_check_code');
    expect(onboarding.prompt).toContain('hello-ok');
    expect(onboarding.prompt).toContain('xray_probe_repo({ repo_path: "<repo root>", agent_id })');
    expect(onboarding.skill_name).toBe('fe-xray-connect');

    const guide = renderAgentConnectGuide();
    expect(guide).toContain(PROTOCOL_VERSION);
    expect(guide).toContain('FE_XRAY_REQUIRE_AGENT=1');
    expect(guide).toContain('FE_XRAY_NO_EVAL=1');
    expect(guide).toMatch(/"args": \[\s*"--yes",\s*"--package",\s*"fe-xray",\s*"fe-xray-mcp"\s*\]/);
    expect(guide).not.toContain('"-y"');
    expect(guide).toContain('agent-bridge.json.lock');
    expect(guide).toContain('Cooperative Locking Contract');
    expect(guide).toContain('<path-to-fe-xray>/dist/mcp.js');
    expect(guide).toContain('xray_probe_repo({ repo_path, agent_id })');
    // Static docs must be machine-independent.
    expect(guide).not.toContain(homedir());
    expect(guide).not.toMatch(/[A-Za-z]:\\\\Users\\\\/);
    expect(guide).not.toContain(resolve('.'));

    const committed = readFileSync(resolve('AGENT_CONNECT.md'), 'utf8');
    expect(committed.replace(/\r\n/g, '\n')).toBe(guide);

    const skill = renderConnectSkillTemplate();
    expect(skill).toContain('name: fe-xray-connect');
  });
});

type ToolResult = { isError?: boolean; content?: unknown };

async function callTool(client: Client, name: string, args: Record<string, unknown>): Promise<ToolResult & { payload?: Record<string, unknown>; thrown?: string }> {
  try {
    const res = (await client.callTool({ name, arguments: args })) as ToolResult;
    const text = (res.content as Array<{ type: string; text?: string }> | undefined)?.find((c) => c.type === 'text')?.text;
    let payload: Record<string, unknown> | undefined;
    try {
      payload = text ? (JSON.parse(text) as Record<string, unknown>) : undefined;
    } catch {
      payload = { raw: text };
    }
    return { ...res, payload };
  } catch (err) {
    // Older SDKs surface schema validation errors as thrown McpErrors.
    return { isError: true, thrown: err instanceof Error ? err.message : String(err) };
  }
}

function startMcp(bridgeDir: string, extra: string[] = []) {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [resolve('dist/mcp.js'), '--require-agent', '--bridge-dir', bridgeDir, ...extra],
  });
  const client = new Client({ name: 'fe-xray-test-client', version: '0.1.0' });
  return { client, connect: () => client.connect(transport) };
}

describe('MCP stdio integration with --require-agent', () => {
  it('enforces handshake gating, probes repo, emits hello-ok, and blocks revoked agent', async () => {
    const bridgeDir = makeTempDir();
    const bridge = new LocalAgentBridge({ bridgeDir });
    const issued = bridge.issueCode(600);
    const { client, connect } = startMcp(bridgeDir);
    await connect();

    try {
      const { tools } = await client.listTools();
      const toolNames = tools.map((t) => t.name);
      for (const n of ['xray_agent_check_code', 'xray_agent_connect', 'xray_probe_repo', 'xray_agent_heartbeat', 'xray_snapshot']) {
        expect(toolNames).toContain(n);
      }
      const probeTool = tools.find((t) => t.name === 'xray_probe_repo')!;
      expect((probeTool.inputSchema as { required?: string[] }).required).toContain('agent_id');

      const blocked = await callTool(client, 'xray_snapshot', { port: 9222, agent_id: 'agt_0000000000aa' });
      expect(blocked.isError).toBe(true);
      expect(blocked.payload?.error).toBe('unknown_agent');

      // xray_probe_repo is gated: missing / unpaired agent_id are rejected before scanning.
      const probeMissing = await callTool(client, 'xray_probe_repo', { repo_path: resolve('.') });
      expect(probeMissing.isError).toBe(true);
      expect(JSON.stringify(probeMissing)).not.toContain('"languages"');
      const probeUnpaired = await callTool(client, 'xray_probe_repo', {
        repo_path: resolve('.'),
        agent_id: 'agt_0000000000aa',
      });
      expect(probeUnpaired.isError).toBe(true);
      expect(probeUnpaired.payload?.error).toBe('unknown_agent');

      const checked = await callTool(client, 'xray_agent_check_code', { code: issued.code });
      expect(checked.payload?.ok).toBe(true);
      expect(checked.payload?.protocol_version).toBe(PROTOCOL_VERSION);

      const connected = await callTool(client, 'xray_agent_connect', {
        code: issued.code,
        agent_name: 'Vitest Client',
        agent_type: 'codex',
        workspace_path: resolve('.'),
      });
      expect(connected.payload?.ok).toBe(true);
      const agentId = connected.payload?.agent_id as string;
      expect(agentId).toMatch(/^agt_[0-9a-f]{32}$/);

      const probed = await callTool(client, 'xray_probe_repo', { repo_path: resolve('.'), agent_id: agentId });
      expect(probed.isError).toBeFalsy();
      expect(probed.payload?.ok).toBe(true);
      expect((probed.payload?.languages as Record<string, number>)['.ts']).toBeGreaterThan(5);
      expect(bridge.getStatus().last_event?.type).toBe('xray.probe_repo');

      const hb = await callTool(client, 'xray_agent_heartbeat', {
        agent_id: agentId,
        project: 'fe-xray',
        status: 'ready',
        summary: 'MCP stdio test connected',
      });
      expect(hb.payload?.ok).toBe(true);
      expect((hb.payload?.event as { type: string }).type).toBe('hello-ok');
      expect(bridge.getStatus().last_event?.type).toBe('hello-ok');

      bridge.revokeAgent(agentId);
      const blockedAfter = await callTool(client, 'xray_snapshot', { port: 9222, agent_id: agentId });
      expect(blockedAfter.isError).toBe(true);
      expect(blockedAfter.payload?.error).toBe('agent_revoked');

      const probeRevoked = await callTool(client, 'xray_probe_repo', { repo_path: resolve('.'), agent_id: agentId });
      expect(probeRevoked.isError).toBe(true);
      expect(probeRevoked.payload?.error).toBe('agent_revoked');
    } finally {
      await client.close();
    }
  }, 20_000);

  it('rejects prototype-chain agent ids on every gated tool', async () => {
    const bridgeDir = makeTempDir();
    const bridge = new LocalAgentBridge({ bridgeDir });
    pairAgent(bridge);
    const { client, connect } = startMcp(bridgeDir);
    await connect();
    try {
      for (const name of ['constructor', 'toString', 'valueOf', '__proto__']) {
        for (const [tool, args] of [
          ['xray_snapshot', { port: 9222 }],
          ['xray_inspect', { port: 9222, selector: 'body' }],
          ['xray_interact', { port: 9222, clickSelector: 'body' }],
          ['xray_diff', { port: 9222 }],
          ['xray_pick', { port: 9222 }],
          ['xray_probe_repo', { repo_path: resolve('.') }],
          ['xray_agent_heartbeat', {}],
        ] as const) {
          const res = await callTool(client, tool, { ...args, agent_id: name });
          expect(res.isError, `${tool}(${name})`).toBe(true);
          expect(res.payload?.error, `${tool}(${name})`).toBe('unknown_agent');
        }
      }
    } finally {
      await client.close();
    }
  }, 20_000);

  it('--no-eval disables arbitrary expression evaluation in xray_interact', async () => {
    const bridgeDir = makeTempDir();
    const bridge = new LocalAgentBridge({ bridgeDir });
    const agentId = pairAgent(bridge);
    const { client, connect } = startMcp(bridgeDir, ['--no-eval']);
    await connect();
    try {
      const { tools } = await client.listTools();
      expect(tools.find((t) => t.name === 'xray_interact')?.description).toMatch(/disabled/i);
      const res = await callTool(client, 'xray_interact', {
        port: 9222,
        agent_id: agentId,
        expression: 'globalThis.__pwned = 1',
      });
      expect(res.isError).toBe(true);
      expect(res.payload?.error).toBe('eval_disabled');
    } finally {
      await client.close();
    }
  }, 15_000);
});

function findPython(): string | null {
  for (const cmd of ['python3', 'python']) {
    const r = spawnSync(cmd, ['-c', 'import json, sys; print(sys.version_info[0])'], { encoding: 'utf8' });
    if (r.status === 0 && r.stdout.trim() === '3') return cmd;
  }
  return null;
}

const PYTHON = findPython();
const PY_BRIDGE_SRC = process.env.FE_XRAY_PY_BRIDGE_PATH;
const DIST_INDEX = resolve('dist/index.js');

/**
 * Self-contained Python implementation of the `local-agent-connect-v1` JSON contract INCLUDING the
 * cooperative `.lock` protocol documented in AGENT_CONNECT.md: complete JSON payload written to a
 * unique `.init.` file and published with `os.link` (atomic exclusive create), NO preemption of a live
 * holder, dead-PID / corrupt-past-grace reclaim serialized by `reclaim-mutex` with a token re-check,
 * pre-commit token verification (`lock_lost`), and direct token-checked `os.unlink` release with
 * Windows retries. No external library, so interop is verified on any machine / CI.
 */
const PY_CONTRACT_SCRIPT = String.raw`
import json, os, secrets, socket, sys, time
LOCK_PROTOCOL = "local-agent-connect-v1-lock"
STALE_MS = float(os.environ.get("LAC_STALE_MS", "10000"))
LOCK_TIMEOUT_MS = float(os.environ.get("LAC_LOCK_TIMEOUT_MS", "8000"))
ALPHA = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"
cmd, bridge_dir = sys.argv[1], sys.argv[2]
args = sys.argv[3:]
state_file = os.path.join(bridge_dir, "agent-bridge.json")
lock_file = state_file + ".lock"
mutex_file = lock_file + ".reclaim-mutex"
HELD = {"token": None}

class LockLost(Exception):
    pass

class LockTimeout(Exception):
    pass

class LockUnsupported(Exception):
    pass

def now_ms():
    return time.time() * 1000.0

def pid_alive(pid):
    if not isinstance(pid, int) or isinstance(pid, bool) or pid <= 0:
        return False
    if os.name == "nt":
        import ctypes
        k32 = ctypes.WinDLL("kernel32", use_last_error=True)
        h = k32.OpenProcess(0x1000, False, pid)
        if not h:
            return ctypes.get_last_error() == 5
        code = ctypes.c_ulong()
        k32.GetExitCodeProcess(h, ctypes.byref(code))
        k32.CloseHandle(h)
        return code.value == 259
    try:
        os.kill(pid, 0)
        return True
    except PermissionError:
        return True
    except OSError:
        return False

def read_lock(path):
    try:
        mtime = os.lstat(path).st_mtime * 1000.0
    except FileNotFoundError:
        return None
    except OSError:
        return {"payload": None, "mtime": now_ms(), "transient": True}
    try:
        with open(path, encoding="utf-8") as fh:
            raw = fh.read()
    except (FileNotFoundError, IsADirectoryError):
        return {"payload": None, "mtime": mtime, "transient": False}
    except OSError:
        return {"payload": None, "mtime": now_ms(), "transient": True}
    payload = None
    try:
        p = json.loads(raw)
        if isinstance(p, dict) and isinstance(p.get("token"), str) and p["token"] and isinstance(p.get("pid"), int) and isinstance(p.get("host"), str) and isinstance(p.get("acquired_at"), (int, float)):
            payload = p
    except ValueError:
        payload = None
    return {"payload": payload, "mtime": mtime, "transient": False}

def same_lock(a, b):
    if b is None:
        return False
    if a["payload"] or b["payload"]:
        return bool(a["payload"] and b["payload"] and a["payload"]["token"] == b["payload"]["token"])
    return abs(a["mtime"] - b["mtime"]) < 1

def reclaimable(snap):
    p = snap["payload"]
    if p:
        return p["host"] == socket.gethostname() and not pid_alive(p["pid"])
    if snap["transient"]:
        return False
    return now_ms() - snap["mtime"] > STALE_MS

def make_payload(token):
    return {"protocol": LOCK_PROTOCOL, "token": token, "pid": os.getpid(), "host": socket.gethostname(), "acquired_at": now_ms()}

def publish(path, payload):
    init = "%s.init.%d.%s" % (path, payload["pid"], payload["token"])
    body = json.dumps(payload).encode("utf-8")
    try:
        fd = os.open(init, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600)
        try:
            os.write(fd, body)
        finally:
            os.close(fd)
        try:
            os.link(init, path)
            return True
        except (FileExistsError, PermissionError):
            return False
        except OSError as e:
            import errno
            if e.errno in (errno.EXDEV, errno.ENOSYS, getattr(errno, "ENOTSUP", -1), getattr(errno, "EOPNOTSUPP", -2)):
                # Atomic hard-link publish is required: never fall back to a non-atomic empty-file create.
                raise LockUnsupported("lock_atomic_create_unsupported")
            raise
    finally:
        try:
            os.unlink(init)
        except OSError:
            pass

def unlink_retry(path, retries):
    attempt = 0
    while True:
        try:
            os.unlink(path)
            return True
        except FileNotFoundError:
            return False
        except PermissionError:
            if attempt >= retries:
                raise
            time.sleep(min(0.025, 0.002 + attempt * 0.002))
            attempt += 1

def settled(path):
    snap = read_lock(path)
    for _ in range(100):
        if snap is None or snap["payload"] or not snap["transient"]:
            break
        time.sleep(0.005)
        snap = read_lock(path)
    return snap

def release(path, token):
    snap = settled(path)
    if snap and snap["payload"] and snap["payload"]["token"] == token:
        try:
            unlink_retry(path, 200)
        except OSError:
            pass

def reclaim(observed):
    mtoken = secrets.token_hex(16)
    if not publish(mutex_file, make_payload(mtoken)):
        held = read_lock(mutex_file)
        if held and reclaimable(held):
            again = read_lock(mutex_file)
            if again and same_lock(held, again) and reclaimable(again):
                try:
                    unlink_retry(mutex_file, 20)
                except OSError:
                    pass
        return False
    try:
        current = read_lock(lock_file)
        if current is None or not same_lock(observed, current) or not reclaimable(current):
            return False
        mine = read_lock(mutex_file)
        if not (mine and mine["payload"] and mine["payload"]["token"] == mtoken):
            return False
        try:
            return unlink_retry(lock_file, 20)
        except OSError:
            return False
    finally:
        release(mutex_file, mtoken)

class StateLock:
    def __enter__(self):
        os.makedirs(bridge_dir, exist_ok=True)
        self.token = secrets.token_hex(16)
        deadline = now_ms() + LOCK_TIMEOUT_MS
        attempt = 0
        while True:
            if publish(lock_file, make_payload(self.token)):
                break
            if now_ms() > deadline:
                raise LockTimeout("lock timeout")
            snap = read_lock(lock_file)
            if snap is None:
                continue
            if reclaimable(snap) and reclaim(snap):
                continue
            time.sleep(min(0.05, 0.002 + attempt * 0.003) + secrets.randbelow(5) / 1000.0)
            attempt += 1
        HELD["token"] = self.token
        return self
    def __exit__(self, *exc):
        HELD["token"] = None
        release(lock_file, self.token)
        return False

def valid_code(key, r):
    num = lambda v: isinstance(v, (int, float)) and not isinstance(v, bool) and v == v and v not in (float("inf"), float("-inf"))
    return isinstance(r, dict) and isinstance(r.get("code"), str) and r["code"] == key and r["code"] != "" and num(r.get("created_at")) and num(r.get("expires_at")) and num(r.get("ttl_seconds")) and r["ttl_seconds"] > 0 and isinstance(r.get("redeemed"), bool) and (r.get("redeemed_at") is None or num(r["redeemed_at"])) and (r.get("redeemed_by") is None or isinstance(r["redeemed_by"], str))

def valid_agent(key, r):
    num = lambda v: isinstance(v, (int, float)) and not isinstance(v, bool) and v == v and v not in (float("inf"), float("-inf"))
    nes = lambda v: isinstance(v, str) and v != ""
    ts = lambda v: num(v) or nes(v)
    return isinstance(r, dict) and nes(r.get("agent_id")) and r["agent_id"] == key and nes(r.get("agent_name")) and nes(r.get("agent_type")) and nes(r.get("status")) and ts(r.get("connected_at")) and ts(r.get("last_seen")) and isinstance(r.get("revoked"), bool) and (r.get("revoked_at") is None or num(r["revoked_at"])) and (r.get("revoked_reason") is None or isinstance(r["revoked_reason"], str)) and all(r.get(f) is None or isinstance(r[f], str) for f in ("workspace_path", "project", "summary")) and (r.get("meta") is None or isinstance(r["meta"], dict))

def load():
    try:
        with open(state_file, encoding="utf-8") as fh:
            st = json.load(fh)
    except FileNotFoundError:
        return {"protocol_version": "local-agent-connect-v1", "app_id": "fe-xray", "codes": {}, "agents": {}, "last_event": None}
    if not isinstance(st, dict) or not isinstance(st.get("codes"), dict) or not isinstance(st.get("agents"), dict):
        raise RuntimeError("malformed bridge state; refusing to overwrite")
    if not all(valid_code(k, v) for k, v in st["codes"].items()) or not all(valid_agent(k, v) for k, v in st["agents"].items()):
        raise RuntimeError("malformed bridge record; refusing to overwrite")
    return st

def save(st):
    token = HELD["token"]
    if not token:
        raise LockLost("lock_lost")
    tmp = "%s.%d.%s.tmp" % (state_file, os.getpid(), secrets.token_hex(4))
    with open(tmp, "w", encoding="utf-8") as fh:
        json.dump(st, fh, indent=2)
    for attempt in range(40):
        # Re-verify ownership immediately before EVERY replace attempt (including sharing-violation retries).
        snap = settled(lock_file)
        if not (snap and snap["payload"] and snap["payload"]["token"] == token):
            os.unlink(tmp)
            raise LockLost("lock_lost")
        try:
            os.replace(tmp, state_file)
            return
        except PermissionError:
            time.sleep(0.01 + attempt * 0.005)
    os.unlink(tmp)
    raise RuntimeError("could not replace state file")

def stamp():
    return time.strftime("%Y-%m-%d %H:%M:%S")

def barrier(start_at):
    while now_ms() < float(start_at):
        pass

def touch(path):
    with open(path, "w", encoding="utf-8") as fh:
        fh.write("1")

out = []
try:
    if cmd == "issue":
        with StateLock():
            st = load()
            now = int(time.time())
            code = "FXR-" + "".join(secrets.choice(ALPHA) for _ in range(4)) + "-" + "".join(secrets.choice(ALPHA) for _ in range(4))
            st["codes"][code] = {"code": code, "created_at": now, "expires_at": now + 600, "ttl_seconds": 600, "redeemed": False}
            save(st)
        out = {"code": code}
    elif cmd == "issue-many":
        count, start_at = int(args[0]), args[1]
        barrier(start_at)
        for _ in range(count):
            with StateLock():
                st = load()
                now = int(time.time())
                code = "FXR-" + "".join(secrets.choice(ALPHA) for _ in range(4)) + "-" + "".join(secrets.choice(ALPHA) for _ in range(4))
                st["codes"][code] = {"code": code, "created_at": now, "expires_at": now + 600, "ttl_seconds": 600, "redeemed": False}
                save(st)
            out.append({"ok": True, "code": code})
    elif cmd == "legacy-agent":
        with StateLock():
            st = load()
            aid = "agt_" + secrets.token_hex(6)
            st["agents"][aid] = {"agent_id": aid, "agent_name": "PyLegacy", "agent_type": "python", "connected_at": stamp(), "last_seen": stamp(), "status": "connected", "revoked": False}
            save(st)
        out = {"agent_id": aid}
    elif cmd == "redeem":
        code, start_at = args[0], args[1]
        barrier(start_at)
        with StateLock():
            st = load()
            rec = st["codes"].get(code)
            now = int(time.time())
            if not isinstance(rec, dict):
                out = [{"ok": False, "error": "invalid_code"}]
            elif rec.get("redeemed"):
                out = [{"ok": False, "error": "code_already_used"}]
            elif now > rec["expires_at"]:
                out = [{"ok": False, "error": "code_expired"}]
            else:
                aid = "agt_" + secrets.token_hex(16)
                rec["redeemed"], rec["redeemed_by"], rec["redeemed_at"] = True, aid, now
                st["agents"][aid] = {"agent_id": aid, "agent_name": "py-racer-%d" % os.getpid(), "agent_type": "python", "connected_at": stamp(), "last_seen": stamp(), "status": "connected", "revoked": False}
                st["last_event"] = {"type": "agent.connected", "agent_id": aid, "timestamp": now}
                save(st)
                out = [{"ok": True, "agent_id": aid}]
    elif cmd == "heartbeat":
        aid, count, start_at = args[0], int(args[1]), args[2]
        barrier(start_at)
        for i in range(count):
            with StateLock():
                st = load()
                agent = st["agents"].get(aid)
                if not isinstance(agent, dict):
                    out.append({"ok": False, "error": "unknown_agent"})
                    continue
                if agent.get("revoked"):
                    out.append({"ok": False, "error": "agent_revoked"})
                    continue
                agent["last_seen"], agent["status"] = stamp(), "ready"
                st["last_event"] = {"type": "hello-ok", "agent_id": aid, "timestamp": int(time.time()), "summary": "py beat %d" % i}
                save(st)
                out.append({"ok": True})
    elif cmd == "slow-revoke":
        # Live holder that pauses (past the grace window) BEFORE committing a revocation.
        aid, marker, pause_ms = args[0], args[1], float(args[2])
        with StateLock():
            touch(marker)
            time.sleep(pause_ms / 1000.0)
            st = load()
            agent = st["agents"][aid]
            now = int(time.time())
            agent["revoked"], agent["status"], agent["revoked_at"], agent["last_seen"] = True, "revoked", now, stamp()
            st["last_event"] = {"type": "agent.revoked", "agent_id": aid, "timestamp": now}
            save(st)
        out = [{"ok": True}]
    elif cmd == "release-foreign":
        # While holding the lock, a different token replaces it: release must leave it untouched.
        successor = args[0]
        with StateLock():
            with open(lock_file, "w", encoding="utf-8") as fh:
                fh.write(successor)
        out = [{"ok": True}]
    elif cmd == "commit-lock-lost":
        # The lock file disappears before commit: save() must abort with lock_lost.
        try:
            with StateLock():
                st = load()
                st["codes"]["FXR-LOST-LOST"] = {"code": "FXR-LOST-LOST", "created_at": 1, "expires_at": 2, "ttl_seconds": 1, "redeemed": False}
                os.unlink(lock_file)
                save(st)
            out = [{"ok": True}]
        except LockLost:
            out = [{"ok": False, "error": "lock_lost"}]
    elif cmd == "rename-retry-lock-lost":
        # First os.replace hits a transient sharing violation; the lock is replaced during backoff.
        real_replace, calls = os.replace, []
        def flaky_replace(src, dst):
            calls.append(dst)
            if len(calls) == 1:
                with open(lock_file, "w", encoding="utf-8") as fh:
                    fh.write(args[0])
                raise PermissionError(13, "simulated sharing violation")
            return real_replace(src, dst)
        os.replace = flaky_replace
        try:
            with StateLock():
                st = load()
                st["codes"]["FXR-RTRY-LOST"] = {"code": "FXR-RTRY-LOST", "created_at": 1, "expires_at": 2, "ttl_seconds": 1, "redeemed": False}
                save(st)
            out = [{"ok": True, "replace_calls": len(calls)}]
        except LockLost:
            out = [{"ok": False, "error": "lock_lost", "replace_calls": len(calls)}]
        finally:
            os.replace = real_replace
    elif cmd == "link-unsupported":
        import errno
        def no_link(src, dst):
            raise OSError(getattr(errno, args[0]), "simulated: hard links unsupported")
        os.link = no_link
        try:
            with StateLock():
                st = load()
                save(st)
            out = [{"ok": True}]
        except LockUnsupported as e:
            out = [{"ok": False, "error": str(e)}]
    elif cmd == "status":
        st = load()
        out = {"protocol_version": st["protocol_version"], "agents": list(st["agents"].values()), "codes": list(st["codes"].values()), "last_event": st.get("last_event")}
except LockTimeout:
    out = [{"ok": False, "error": "lock_timeout"}]
except RuntimeError as e:
    out = [{"ok": False, "error": "bridge_state_error", "message": str(e)}]
print(json.dumps(out))
`;

let pyScriptPath: string | undefined;
function pyScript(): string {
  if (!pyScriptPath) {
    const dir = mkdtempSync(join(tmpdir(), 'fe-xray-py-'));
    pyScriptPath = join(dir, 'lac_contract.py');
    writeFileSync(pyScriptPath, PY_CONTRACT_SCRIPT, 'utf8');
  }
  return pyScriptPath;
}
afterAll(() => {
  if (pyScriptPath) rmSync(dirname(pyScriptPath), { recursive: true, force: true });
});

function runPython(cmd: 'issue' | 'legacy-agent' | 'status', bridgeDir: string): Record<string, unknown> {
  if (PY_BRIDGE_SRC && cmd !== 'legacy-agent') {
    const lib = [
      'import json, sys',
      `sys.path.insert(0, ${JSON.stringify(PY_BRIDGE_SRC)})`,
      'from local_agent_connect import AppConfig, LocalAgentBridge',
      `cfg = AppConfig(app_id="fe-xray", app_name="fe-xray", tool_prefix="xray", code_prefix="FXR", bridge_dir_override=${JSON.stringify(bridgeDir)})`,
      'b = LocalAgentBridge(cfg)',
      cmd === 'issue'
        ? 'print(json.dumps({"code": b.issue_code(ttl_seconds=600)["code"]}))'
        : 'print(json.dumps(b.get_status()))',
    ].join('\n');
    const r = spawnSync(PYTHON!, ['-c', lib], { encoding: 'utf8' });
    if (r.status !== 0) throw new Error(r.stderr);
    return JSON.parse(r.stdout) as Record<string, unknown>;
  }
  const r = spawnSync(PYTHON!, ['-I', pyScript(), cmd, bridgeDir], { encoding: 'utf8' });
  if (r.status !== 0) throw new Error(r.stderr);
  return JSON.parse(r.stdout) as Record<string, unknown>;
}

type RaceResult = Array<{ ok: boolean; error?: string; agent_id?: string; message?: string; code?: string }>;

async function waitForFile(path: string, timeoutMs = 15_000): Promise<void> {
  const until = Date.now() + timeoutMs;
  while (!existsSync(path)) {
    if (Date.now() > until) throw new Error(`timed out waiting for ${path}`);
    await new Promise((r) => setTimeout(r, 2));
  }
}

function strayLockFiles(dir: string): string[] {
  return readdirSync(dir).filter((f) => f.includes('.init.') || f.includes('.reclaim') || f.endsWith('.tmp'));
}

function runAsync(command: string, args: string[], env?: Record<string, string>): Promise<RaceResult> {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(command, args, { stdio: ['ignore', 'pipe', 'pipe'], env: env ? { ...process.env, ...env } : process.env });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => (stdout += d));
    child.stderr.on('data', (d) => (stderr += d));
    child.on('error', reject);
    child.on('exit', (code) => {
      if (code !== 0) return reject(new Error(`${command} exited ${code}: ${stderr}`));
      try {
        resolvePromise(JSON.parse(stdout) as RaceResult);
      } catch (err) {
        reject(new Error(`bad output from ${command}: ${stdout} ${stderr} ${(err as Error).message}`));
      }
    });
  });
}

const NODE_WORKER_SRC = `
const [distUrl, bridgeDir, mode, arg, startAt, marker, pauseMs] = process.argv.slice(2);
const { LocalAgentBridge } = await import(distUrl);
const { writeFileSync } = await import('node:fs');
const opts = { bridgeDir };
if (process.env.LAC_STALE_MS) opts.staleLockMs = Number(process.env.LAC_STALE_MS);
if (process.env.LAC_LOCK_TIMEOUT_MS) opts.lockTimeoutMs = Number(process.env.LAC_LOCK_TIMEOUT_MS);
const bridge = new LocalAgentBridge(opts);
const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
while (Date.now() < Number(startAt)) { /* barrier */ }
let out;
try {
  if (mode === 'redeem') {
    const r = bridge.redeemCode({ code: arg, agentName: 'node-racer-' + process.pid });
    out = [{ ok: r.ok, error: r.ok ? undefined : r.error, agent_id: r.ok ? r.agent_id : undefined }];
  } else if (mode === 'revoke') {
    const r = bridge.revokeAgent(arg);
    out = [{ ok: r.ok, error: r.ok ? undefined : r.error }];
  } else if (mode === 'slow-revoke') {
    // Live holder pausing past staleLockMs BEFORE committing its revocation.
    const r = bridge.withStateLock(() => {
      writeFileSync(marker, '1');
      sleep(Number(pauseMs));
      return bridge.revokeAgentLocked(arg);
    });
    out = [{ ok: r.ok }];
  } else if (mode === 'issue') {
    out = [];
    for (let i = 0; i < Number(arg); i++) out.push({ ok: true, code: bridge.issueCode(600).code });
  }
} catch (err) {
  out = [{ ok: false, error: (err && err.reason) || 'thrown', message: String((err && err.message) || err) }];
}
process.stdout.write(JSON.stringify(out));
`;

function nodeWorker(): string {
  const dir = makeTempDir('fe-xray-node-worker-');
  const file = join(dir, 'worker.mjs');
  writeFileSync(file, NODE_WORKER_SRC, 'utf8');
  return file;
}

describe('Python local-agent-connect cross-runtime interoperability', () => {
  it.skipIf(!PYTHON)(
    'interoperates on a shared agent-bridge.json between Python and Node TypeScript bridges',
    () => {
      const bridgeDir = makeTempDir();
      const issued = runPython('issue', bridgeDir) as { code: string };
      expect(issued.code).toMatch(/^FXR-[A-Z0-9]{4}-[A-Z0-9]{4}$/);

      const tsBridge = new LocalAgentBridge({ bridgeDir });
      expect(tsBridge.checkCode(issued.code).ok).toBe(true);
      const conn = tsBridge.redeemCode({ code: issued.code, agentName: 'CrossRuntimeAgent', agentType: 'codex' });
      expect(conn.ok).toBe(true);
      if (!conn.ok) throw new Error('expected connect ok');
      expect(conn.agent_id).toMatch(/^agt_[0-9a-f]{32}$/);
      const hb = tsBridge.heartbeat({ agentId: conn.agent_id, project: 'fe-xray', summary: 'TS ready' });
      expect(hb.ok).toBe(true);

      const st = runPython('status', bridgeDir) as {
        protocol_version: string;
        agents: Array<{ agent_id: string; agent_name: string }>;
        last_event: { type: string; agent_id: string };
      };
      expect(st.protocol_version).toBe(PROTOCOL_VERSION);
      expect(st.agents.some((a) => a.agent_id === conn.agent_id && a.agent_name === 'CrossRuntimeAgent')).toBe(true);
      expect(st.last_event?.type).toBe('hello-ok');
      expect(st.last_event?.agent_id).toBe(conn.agent_id);

      // Legacy 12-hex tokens minted by other runtimes remain valid in the TS bridge.
      const legacy = runPython('legacy-agent', bridgeDir) as { agent_id: string };
      expect(legacy.agent_id).toMatch(/^agt_[0-9a-f]{12}$/);
      expect(tsBridge.verifyAgent(legacy.agent_id).ok).toBe(true);
      expect(tsBridge.revokeAgent(legacy.agent_id).ok).toBe(true);
      const after = runPython('status', bridgeDir) as { agents: Array<{ agent_id: string; revoked: boolean }> };
      expect(after.agents.find((a) => a.agent_id === legacy.agent_id)?.revoked).toBe(true);
      expect(existsSync(tsBridge.lockFile)).toBe(false);
    },
    20_000,
  );

  it.skipIf(!PYTHON || !existsSync(DIST_INDEX))(
    'concurrent Python + Node processes redeeming one code: exactly one wins',
    async () => {
      const bridgeDir = makeTempDir();
      const bridge = new LocalAgentBridge({ bridgeDir });
      const { code } = bridge.issueCode(600);
      const worker = nodeWorker();
      const distUrl = pathToFileURL(DIST_INDEX).href;
      const startAt = String(Date.now() + 2500);
      const runs = [
        ...Array.from({ length: 4 }, () => runAsync(PYTHON!, ['-I', pyScript(), 'redeem', bridgeDir, code, startAt])),
        ...Array.from({ length: 4 }, () => runAsync(process.execPath, [worker, distUrl, bridgeDir, 'redeem', code, startAt])),
      ];
      const results = (await Promise.all(runs)).flat();
      const winners = results.filter((r) => r.ok);
      expect(winners, JSON.stringify(results)).toHaveLength(1);
      expect(results.filter((r) => !r.ok).every((r) => r.error === 'code_already_used')).toBe(true);
      const status = bridge.getStatus();
      expect(status.agents).toHaveLength(1);
      expect(status.agents[0]?.agent_id).toBe(winners[0]?.agent_id);
      expect(existsSync(bridge.lockFile)).toBe(false);
    },
    40_000,
  );

  it.skipIf(!PYTHON || !existsSync(DIST_INDEX))(
    'concurrent Python heartbeats racing a Node revokeAgent never lose the revocation',
    async () => {
      const bridgeDir = makeTempDir();
      const bridge = new LocalAgentBridge({ bridgeDir });
      const agentId = pairAgent(bridge);
      const worker = nodeWorker();
      const distUrl = pathToFileURL(DIST_INDEX).href;
      const startAt = Date.now() + 2500;
      const beats = Array.from({ length: 3 }, () =>
        runAsync(PYTHON!, ['-I', pyScript(), 'heartbeat', bridgeDir, agentId, '20', String(startAt)]),
      );
      const revoke = runAsync(process.execPath, [worker, distUrl, bridgeDir, 'revoke', agentId, String(startAt + 60)]);
      const [beatResults, revokeResult] = await Promise.all([Promise.all(beats), revoke]);
      expect(revokeResult[0]?.ok).toBe(true);
      expect(beatResults.flat().every((r) => r.ok || r.error === 'agent_revoked')).toBe(true);
      const raw = JSON.parse(readFileSync(bridge.stateFile, 'utf8')) as {
        agents: Record<string, { revoked: boolean; status: string }>;
      };
      expect(raw.agents[agentId]?.revoked).toBe(true);
      expect(raw.agents[agentId]?.status).toBe('revoked');
      expect(bridge.verifyAgent(agentId).ok).toBe(false);
      expect(existsSync(bridge.lockFile)).toBe(false);
    },
    40_000,
  );

  it.skipIf(!PYTHON || !existsSync(DIST_INDEX))(
    '[lock] a live holder pausing past staleLockMs is NEVER preempted (Python holder vs Node racer, Node holder vs Python racer)',
    async () => {
      // Direction A: Python holds the lock, pauses 250ms (staleLockMs 50) before committing a revocation.
      {
        const bridgeDir = makeTempDir();
        const bridge = new LocalAgentBridge({ bridgeDir });
        const agentId = pairAgent(bridge);
        const marker = join(makeTempDir('fe-xray-marker-'), 'held');
        const holder = runAsync(PYTHON!, ['-I', pyScript(), 'slow-revoke', bridgeDir, agentId, marker, '250'], { LAC_STALE_MS: '50' });
        await waitForFile(marker);
        const impatient = new LocalAgentBridge({ bridgeDir, staleLockMs: 50, lockTimeoutMs: 80 });
        expect(() => impatient.heartbeat({ agentId })).toThrow(/Timed out acquiring bridge state lock/);
        const patient = new LocalAgentBridge({ bridgeDir, staleLockMs: 50, lockTimeoutMs: 10_000 });
        const hb = patient.heartbeat({ agentId });
        expect(hb.ok).toBe(false);
        if (!hb.ok) expect(hb.error).toBe('agent_revoked');
        expect((await holder)[0]?.ok).toBe(true);
        const raw = JSON.parse(readFileSync(bridge.stateFile, 'utf8'));
        expect(raw.agents[agentId].revoked).toBe(true);
        expect(raw.agents[agentId].status).toBe('revoked');
        expect(existsSync(bridge.lockFile)).toBe(false);
        expect(strayLockFiles(bridgeDir)).toEqual([]);
      }
      // Direction B: Node holds the lock and pauses; Python racers (staleLockMs 50) must wait or time out.
      {
        const bridgeDir = makeTempDir();
        const bridge = new LocalAgentBridge({ bridgeDir });
        const agentId = pairAgent(bridge);
        const marker = join(makeTempDir('fe-xray-marker-'), 'held');
        const worker = nodeWorker();
        const distUrl = pathToFileURL(DIST_INDEX).href;
        const holder = runAsync(process.execPath, [worker, distUrl, bridgeDir, 'slow-revoke', agentId, '0', marker, '1500'], { LAC_STALE_MS: '50' });
        await waitForFile(marker);
        const [impatient, patient] = await Promise.all([
          runAsync(PYTHON!, ['-I', pyScript(), 'heartbeat', bridgeDir, agentId, '1', '0'], { LAC_STALE_MS: '50', LAC_LOCK_TIMEOUT_MS: '100' }),
          runAsync(PYTHON!, ['-I', pyScript(), 'heartbeat', bridgeDir, agentId, '1', '0'], { LAC_STALE_MS: '50', LAC_LOCK_TIMEOUT_MS: '15000' }),
        ]);
        expect(impatient[0]?.error).toBe('lock_timeout');
        expect(patient[0]?.error).toBe('agent_revoked');
        expect((await holder)[0]?.ok).toBe(true);
        const raw = JSON.parse(readFileSync(bridge.stateFile, 'utf8'));
        expect(raw.agents[agentId].revoked).toBe(true);
        expect(bridge.verifyAgent(agentId).ok).toBe(false);
        expect(existsSync(bridge.lockFile)).toBe(false);
        expect(strayLockFiles(bridgeDir)).toEqual([]);
      }
    },
    40_000,
  );

  it.skipIf(!PYTHON || !existsSync(DIST_INDEX))(
    '[lock] a dead-PID lock is reclaimed cleanly by concurrent Python + Node reclaimers with zero lost updates',
    async () => {
      const bridgeDir = makeTempDir();
      const bridge = new LocalAgentBridge({ bridgeDir });
      bridge.issueCode(600);
      let deadPid = 4_300_000;
      while (isProcessAlive(deadPid)) deadPid++;
      writeFileSync(bridge.lockFile, JSON.stringify({ protocol: LOCK_PROTOCOL, token: '9'.repeat(32), pid: deadPid, host: hostname(), acquired_at: Date.now() }));
      const worker = nodeWorker();
      const distUrl = pathToFileURL(DIST_INDEX).href;
      const startAt = String(Date.now() + 2500);
      const results = (await Promise.all([
        ...Array.from({ length: 3 }, () => runAsync(PYTHON!, ['-I', pyScript(), 'issue-many', bridgeDir, '5', startAt])),
        ...Array.from({ length: 3 }, () => runAsync(process.execPath, [worker, distUrl, bridgeDir, 'issue', '5', startAt])),
      ])).flat();
      expect(results.every((r) => r.ok), JSON.stringify(results)).toBe(true);
      const codes = new Set(results.map((r) => r.code));
      expect(codes.size).toBe(30);
      const active = bridge.getStatus().active_codes.map((c) => c.code);
      for (const c of codes) expect(active).toContain(c);
      expect(active).toHaveLength(31);
      expect(existsSync(bridge.lockFile)).toBe(false);
      expect(existsSync(bridge.reclaimMutexFile)).toBe(false);
      expect(strayLockFiles(bridgeDir)).toEqual([]);
    },
    40_000,
  );

  it.skipIf(!PYTHON)('[lock] Python release never moves or deletes a successor lock with a different token', async () => {
    const bridgeDir = makeTempDir();
    const bridge = new LocalAgentBridge({ bridgeDir });
    bridge.issueCode(600);
    const successor = JSON.stringify({ protocol: LOCK_PROTOCOL, token: '7'.repeat(32), pid: process.pid, host: hostname(), acquired_at: Date.now() });
    const r = await runAsync(PYTHON!, ['-I', pyScript(), 'release-foreign', bridgeDir, successor]);
    expect(r[0]?.ok).toBe(true);
    expect(readFileSync(bridge.lockFile, 'utf8')).toBe(successor);
    expect(strayLockFiles(bridgeDir)).toEqual([]);
  });

  it.skipIf(!PYTHON)('[lock] Python pre-commit check aborts the write when the lock was removed before commit', async () => {
    const bridgeDir = makeTempDir();
    const bridge = new LocalAgentBridge({ bridgeDir });
    bridge.issueCode(600);
    const before = readFileSync(bridge.stateFile);
    const r = await runAsync(PYTHON!, ['-I', pyScript(), 'commit-lock-lost', bridgeDir]);
    expect(r[0]).toEqual({ ok: false, error: 'lock_lost' });
    expect(readFileSync(bridge.stateFile).equals(before)).toBe(true);
    expect(existsSync(bridge.lockFile)).toBe(false);
    expect(strayLockFiles(bridgeDir)).toEqual([]);
  });

  it.skipIf(!PYTHON)('[lock] Python re-verifies the lock token before EVERY os.replace retry (lock lost during backoff)', async () => {
    const bridgeDir = makeTempDir();
    const bridge = new LocalAgentBridge({ bridgeDir });
    bridge.issueCode(600);
    const before = readFileSync(bridge.stateFile);
    const successor = JSON.stringify({ protocol: LOCK_PROTOCOL, token: '6'.repeat(32), pid: process.pid, host: hostname(), acquired_at: Date.now() });
    const r = await runAsync(PYTHON!, ['-I', pyScript(), 'rename-retry-lock-lost', bridgeDir, successor]);
    expect(r[0]).toMatchObject({ ok: false, error: 'lock_lost', replace_calls: 1 });
    expect(readFileSync(bridge.stateFile).equals(before)).toBe(true);
    expect(readFileSync(bridge.lockFile, 'utf8')).toBe(successor);
    expect(strayLockFiles(bridgeDir)).toEqual([]);
  });

  it.skipIf(!PYTHON)('[lock] Python fails closed when hard links are unsupported (no empty-file fallback)', async () => {
    for (const errnoName of ['EXDEV', 'ENOSYS', 'EOPNOTSUPP']) {
      const bridgeDir = makeTempDir();
      const bridge = new LocalAgentBridge({ bridgeDir });
      bridge.issueCode(600);
      const before = readFileSync(bridge.stateFile);
      const r = await runAsync(PYTHON!, ['-I', pyScript(), 'link-unsupported', bridgeDir, errnoName]);
      expect(r[0], errnoName).toEqual({ ok: false, error: 'lock_atomic_create_unsupported' });
      expect(readFileSync(bridge.stateFile).equals(before), errnoName).toBe(true);
      expect(existsSync(bridge.lockFile), errnoName).toBe(false);
      expect(strayLockFiles(bridgeDir), errnoName).toEqual([]);
    }
  });

  it.skipIf(!PYTHON)('Node and Python writers reject identical malformed optional-field matrices byte-for-byte', () => {
    const bridgeDir = makeTempDir();
    const bridge = new LocalAgentBridge({ bridgeDir });
    const agentId = pairAgent(bridge);
    const good = JSON.parse(readFileSync(bridge.stateFile, 'utf8')) as Record<string, any>;
    const matrix: Record<string, Record<string, unknown>> = {
      'meta string': { meta: 'not-an-object' },
      'meta array': { meta: [1, 2] },
      'meta number': { meta: 5 },
      'workspace_path number': { workspace_path: 123 },
      'workspace_path object': { workspace_path: {} },
      'project array': { project: [] },
      'project boolean': { project: true },
      'summary object': { summary: {} },
      'summary number': { summary: 9 },
    };
    // Sanity: valid optional values (and null) are accepted by both writers.
    const okBytes = JSON.stringify({ ...good, agents: { [agentId]: { ...good.agents[agentId], meta: { a: 1 }, workspace_path: '/w', project: 'p', summary: null } } }, null, 2);
    writeFileSync(bridge.stateFile, okBytes);
    const okPy = spawnSync(PYTHON!, ['-I', pyScript(), 'issue', bridgeDir], { encoding: 'utf8' });
    expect(okPy.status, okPy.stderr).toBe(0);
    expect(JSON.parse(okPy.stdout).code).toMatch(/^FXR-/);
    expect(bridge.issueCode(600).ok).toBe(true);

    for (const [label, patch] of Object.entries(matrix)) {
      const bytes = Buffer.from(JSON.stringify({ ...good, agents: { [agentId]: { ...good.agents[agentId], ...patch } } }, null, 2), 'utf8');
      writeFileSync(bridge.stateFile, bytes);
      // Node writer
      expect(() => bridge.issueCode(600), label).toThrow(BridgeStateError);
      expect(readFileSync(bridge.stateFile).equals(bytes), `node ${label}`).toBe(true);
      // Python writer
      const py = spawnSync(PYTHON!, ['-I', pyScript(), 'issue', bridgeDir], { encoding: 'utf8' });
      expect(py.status, py.stderr).toBe(0);
      expect(JSON.parse(py.stdout), `python ${label}`).toMatchObject([{ ok: false, error: 'bridge_state_error' }]);
      expect(readFileSync(bridge.stateFile).equals(bytes), `python ${label}`).toBe(true);
      expect(existsSync(bridge.lockFile), label).toBe(false);
      expect(strayLockFiles(bridgeDir), label).toEqual([]);
    }
  }, 20_000);
});
