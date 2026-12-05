import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { isUnsafeRoot, probeRepository } from '../src/index.js';

const tempDirs: string[] = [];
afterEach(() => {
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

function makeFixture(): { root: string; repo: string; outside: string } {
  const root = mkdtempSync(join(tmpdir(), 'fe-xray-probe-'));
  tempDirs.push(root);
  const repo = join(root, 'repo');
  const outside = join(root, 'outside-secret');
  mkdirSync(join(repo, 'src', 'components'), { recursive: true });
  mkdirSync(outside, { recursive: true });
  writeFileSync(join(repo, 'package.json'), JSON.stringify({ dependencies: { react: '^19.0.0' }, scripts: { dev: 'vite' } }));
  writeFileSync(join(repo, 'src', 'components', 'App.tsx'), 'export const App = () => null;\n');
  writeFileSync(join(outside, 'id_rsa.ts'), 'secret\n');
  return { root, repo, outside };
}

describe('probeRepository path safety', () => {
  it('scans a valid src_subdir inside the repository', () => {
    const { repo } = makeFixture();
    const res = probeRepository(repo, { srcSubdir: 'src' });
    expect(res.scan_root).toBe(join(realpathSync.native(repo), 'src'));
    expect(res.languages['.tsx']).toBe(1);
    expect(res.frontend_frameworks.some((f) => f.startsWith('React'))).toBe(true);
  });

  it('rejects ../ traversal in src_subdir', () => {
    const { repo } = makeFixture();
    expect(() => probeRepository(repo, { srcSubdir: '../outside-secret' })).toThrow(/escapes repo_path/);
    expect(() => probeRepository(repo, { srcSubdir: 'src/../../outside-secret' })).toThrow(/escapes repo_path/);
    expect(() => probeRepository(repo, { srcSubdir: '..' })).toThrow(/escapes repo_path/);
  });

  it('rejects absolute src_subdir values', () => {
    const { repo, outside } = makeFixture();
    expect(() => probeRepository(repo, { srcSubdir: outside })).toThrow(/relative path/);
    expect(() => probeRepository(repo, { srcSubdir: join(repo, 'src') })).toThrow(/relative path/);
    if (process.platform === 'win32') {
      expect(() => probeRepository(repo, { srcSubdir: 'C:secret' })).toThrow(/relative path/);
      expect(() => probeRepository(repo, { srcSubdir: '\\\\server\\share' })).toThrow(/relative path/);
    } else {
      expect(() => probeRepository(repo, { srcSubdir: '/etc' })).toThrow(/relative path/);
    }
  });

  it('rejects missing paths with explicit errors', () => {
    const { repo, root } = makeFixture();
    expect(() => probeRepository(join(root, 'does-not-exist'))).toThrow(/does not exist/);
    expect(() => probeRepository(repo, { srcSubdir: 'nope' })).toThrow(/src_subdir does not exist/);
  });

  it('rejects symlink / junction escapes out of the repository', () => {
    const { repo, outside } = makeFixture();
    const link = join(repo, 'escape-link');
    try {
      symlinkSync(outside, link, process.platform === 'win32' ? 'junction' : 'dir');
    } catch {
      return; // symlinks unsupported on this filesystem
    }
    expect(() => probeRepository(repo, { srcSubdir: 'escape-link' })).toThrow(/outside repo_path/);
  });

  it('rejects filesystem roots, home, and sensitive directories plus descendants', () => {
    const fsRoot = process.platform === 'win32' ? 'C:\\' : '/';
    expect(isUnsafeRoot(fsRoot)).toMatch(/filesystem root/);
    expect(isUnsafeRoot(homedir())).toMatch(/home directory/);
    for (const sub of ['.ssh', '.aws', '.gnupg']) {
      expect(isUnsafeRoot(join(homedir(), sub))).toMatch(/Refusing sensitive/);
      expect(isUnsafeRoot(join(homedir(), sub, 'nested', 'dir'))).toMatch(/Refusing sensitive/);
      expect(() => probeRepository(join(homedir(), sub, 'repo'))).toThrow(/Refusing/);
    }
    if (process.platform === 'win32') {
      const sysRoot = process.env.SystemRoot || 'C:\\Windows';
      expect(isUnsafeRoot(sysRoot)).toMatch(/Refusing/);
      expect(isUnsafeRoot(join(sysRoot, 'System32'))).toMatch(/Refusing/);
      expect(isUnsafeRoot('c:\\program files\\SomeApp')).toMatch(/Refusing/);
      expect(() => probeRepository(join(sysRoot, 'System32'))).toThrow(/Refusing/);
    } else {
      for (const p of ['/etc', '/etc/ssh', '/proc/self', '/sys/kernel']) expect(isUnsafeRoot(p)).toMatch(/Refusing/);
      expect(() => probeRepository('/etc')).toThrow(/Refusing/);
    }
    // Broad personal folders are refused themselves but specific repos below them are allowed.
    expect(isUnsafeRoot(join(homedir(), 'Desktop'))).toMatch(/Refusing/);
    expect(isUnsafeRoot(join(homedir(), 'Desktop', 'my-repo'))).toBeNull();
    const { repo } = makeFixture();
    expect(isUnsafeRoot(repo)).toBeNull();
  });
});
