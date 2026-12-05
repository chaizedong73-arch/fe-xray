import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { hostname, tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

type FsHooks = {
  linkSync?: (existing: string, target: string) => void;
  renameSync?: (from: string, to: string) => void;
};
const hooks = vi.hoisted(() => ({}) as FsHooks);

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return {
    ...actual,
    linkSync: (existing: string, target: string) => (hooks.linkSync ? hooks.linkSync(existing, target) : actual.linkSync(existing, target)),
    renameSync: (from: string, to: string) => (hooks.renameSync ? hooks.renameSync(from, to) : actual.renameSync(from, to)),
  };
});

const { BridgeStateError, LOCK_PROTOCOL, LocalAgentBridge } = await import('../src/index.js');
const realFs = await vi.importActual<typeof import('node:fs')>('node:fs');

const dirs: string[] = [];
function makeBridge() {
  const bridgeDir = mkdtempSync(join(tmpdir(), 'fe-xray-lock-boundary-'));
  dirs.push(bridgeDir);
  return { bridgeDir, bridge: new LocalAgentBridge({ bridgeDir }) };
}
const stray = (dir: string) => readdirSync(dir).filter((f) => f.includes('.init.') || f.includes('.reclaim') || f.endsWith('.tmp'));
const errno = (code: string) => Object.assign(new Error(`simulated ${code}`), { code });

beforeEach(() => {
  delete hooks.linkSync;
  delete hooks.renameSync;
});
afterEach(() => {
  delete hooks.linkSync;
  delete hooks.renameSync;
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

describe('lock boundary micro-patches', () => {
  it.each(['EXDEV', 'ENOSYS', 'ENOTSUP', 'EOPNOTSUPP'])(
    'unsupported hard links (%s) fail closed with BridgeStateError and leave no empty lock or .init file',
    (code) => {
      const { bridgeDir, bridge } = makeBridge();
      bridge.issueCode(600);
      const before = readFileSync(bridge.stateFile);
      hooks.linkSync = () => {
        throw errno(code);
      };
      let caught: unknown;
      try {
        bridge.issueCode(600);
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(BridgeStateError);
      expect((caught as InstanceType<typeof BridgeStateError>).reason).toBe('lock_atomic_create_unsupported');
      expect(existsSync(bridge.lockFile)).toBe(false);
      expect(stray(bridgeDir)).toEqual([]);
      expect(readFileSync(bridge.stateFile).equals(before)).toBe(true);
      // Normal operation resumes once hard links work again.
      delete hooks.linkSync;
      expect(bridge.issueCode(600).ok).toBe(true);
    },
  );

  it.each(['EPERM', 'EBUSY'])(
    're-verifies the lock token before EVERY rename retry: lock replaced during %s backoff -> lock_lost, no overwrite',
    (code) => {
      const { bridgeDir, bridge } = makeBridge();
      bridge.issueCode(600);
      const before = readFileSync(bridge.stateFile);
      const successor = JSON.stringify({ protocol: LOCK_PROTOCOL, token: '5'.repeat(32), pid: process.pid, host: hostname(), acquired_at: Date.now() });
      const stateRenames: string[] = [];
      hooks.renameSync = (from, to) => {
        if (to === bridge.stateFile) {
          stateRenames.push(from);
          if (stateRenames.length === 1) {
            // Another holder takes over the lock while we back off from a transient sharing violation.
            realFs.unlinkSync(bridge.lockFile);
            realFs.writeFileSync(bridge.lockFile, successor);
            throw errno(code);
          }
        }
        return realFs.renameSync(from, to);
      };
      let caught: unknown;
      try {
        bridge.issueCode(600);
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(BridgeStateError);
      expect((caught as InstanceType<typeof BridgeStateError>).reason).toBe('lock_lost');
      expect(stateRenames).toHaveLength(1); // retry #2 never reached renameSync
      expect(readFileSync(bridge.stateFile).equals(before)).toBe(true);
      expect(existsSync(stateRenames[0]!)).toBe(false); // temp file cleaned up
      expect(stray(bridgeDir)).toEqual([]);
      expect(readFileSync(bridge.lockFile, 'utf8')).toBe(successor); // foreign lock left untouched
    },
  );

  it('lock removed during backoff before retry #2 also aborts with lock_lost', () => {
    const { bridgeDir, bridge } = makeBridge();
    bridge.issueCode(600);
    const before = readFileSync(bridge.stateFile);
    let calls = 0;
    hooks.renameSync = (from, to) => {
      if (to === bridge.stateFile && ++calls === 1) {
        realFs.unlinkSync(bridge.lockFile);
        throw errno('EPERM');
      }
      return realFs.renameSync(from, to);
    };
    expect(() => bridge.issueCode(600)).toThrow(/lock_lost/);
    expect(calls).toBe(1);
    expect(readFileSync(bridge.stateFile).equals(before)).toBe(true);
    expect(existsSync(bridge.lockFile)).toBe(false);
    expect(stray(bridgeDir)).toEqual([]);
  });
});
