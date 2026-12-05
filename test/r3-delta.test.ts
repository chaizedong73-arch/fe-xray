import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { afterEach, describe, expect, it } from 'vitest';
import { WebSocketServer } from 'ws';
import {
  BoundedLruMap,
  MAX_MCP_BASELINES,
  NPX_MCP_ARGS,
  diffSnapshots,
  inspectCssCascade,
  inspectPickQueue,
  probeRepository,
  renderAgentConnectGuide,
  waitForDocumentReady,
} from '../src/index.js';
import type { CdpClient, PickQueueItem, SnapshotReport, UiAnnotation } from '../src/index.js';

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

/** Fake CDP client for inspect / css-cascade unit tests. */
function fakeCdp(matched: unknown, onEvaluate?: (expr: string) => unknown): CdpClient {
  return {
    async send(method: string): Promise<unknown> {
      switch (method) {
        case 'DOM.getDocument':
          return { root: { nodeId: 1 } };
        case 'DOM.querySelector':
          return { nodeId: 2 };
        case 'CSS.getComputedStyleForNode':
          return { computedStyle: [] };
        case 'CSS.getMatchedStylesForNode':
          return matched;
        case 'Runtime.evaluate':
          return { result: { value: null } };
        default:
          return {};
      }
    },
    async evaluate(expr: string) {
      return onEvaluate ? onEvaluate(expr) : null;
    },
  } as unknown as CdpClient;
}

describe('[P1-4] npx invocation names the package, and the packed tarball runs', () => {
  it('uses `npx --yes --package fe-xray fe-xray-mcp` matching package.json name + bin', () => {
    const pkg = JSON.parse(readFileSync(resolve('package.json'), 'utf8')) as { name: string; bin: Record<string, string> };
    expect([...NPX_MCP_ARGS]).toEqual(['--yes', '--package', 'fe-xray', 'fe-xray-mcp']);
    expect(NPX_MCP_ARGS[2]).toBe(pkg.name);
    expect(pkg.bin[NPX_MCP_ARGS[3]]).toBe('./dist/mcp.js');
    for (const doc of ['AGENT_CONNECT.md', 'README.md', 'skills/fe-xray/SKILL.md']) {
      const text = readFileSync(resolve(doc), 'utf8');
      expect(text, doc).not.toContain(['npx', '-y', 'fe-xray-mcp'].join(' '));
      expect(text, doc).not.toMatch(/"-y",\s*"fe-xray-mcp"/);
    }
    expect(readFileSync(resolve('AGENT_CONNECT.md'), 'utf8').replace(/\r\n/g, '\n')).toBe(renderAgentConnectGuide());
  });

  it.skipIf(!existsSync(resolve('dist/mcp.js')))(
    'packs into an isolated temp dir and the unpacked bin starts as an MCP server (no registry access)',
    async () => {
      const out = tmp('fe-xray-pack-');
      const npmCli = [
        join(dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js'),
        join(dirname(process.execPath), '..', 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js'),
      ].find((p) => existsSync(p));
      // --ignore-scripts: dist is already built for this test run; prepack would rebuild it mid-suite.
      const packArgs = ['pack', '--ignore-scripts', '--json', '--pack-destination', out];
      const packed = npmCli
        ? spawnSync(process.execPath, [npmCli, ...packArgs], { encoding: 'utf8' })
        : spawnSync('npm', packArgs, { encoding: 'utf8', shell: process.platform === 'win32' });
      expect(packed.status, packed.stderr).toBe(0);
      const info = JSON.parse(packed.stdout) as Array<{ filename: string; files: Array<{ path: string }> }>;
      const files = info[0]!.files.map((f) => f.path);
      expect(files.filter((f) => f.endsWith('.map'))).toEqual([]);
      expect(files).toContain('dist/mcp.js');
      expect(files).toContain('AGENT_CONNECT.md');

      const tgz = readdirSync(out).find((f) => f.endsWith('.tgz'))!;
      const untar = spawnSync('tar', ['-xzf', tgz], { cwd: out, encoding: 'utf8' });
      expect(untar.status, untar.stderr).toBe(0);
      const pkgDir = join(out, 'package');
      const packedPkg = JSON.parse(readFileSync(join(pkgDir, 'package.json'), 'utf8')) as { name: string; bin: Record<string, string> };
      expect(packedPkg.name).toBe('fe-xray');
      expect(packedPkg.bin['fe-xray-mcp']).toBe('./dist/mcp.js');
      expect(readFileSync(join(pkgDir, 'AGENT_CONNECT.md'), 'utf8').replace(/\r\n/g, '\n')).toBe(renderAgentConnectGuide());

      // Provide dependencies locally (link to this checkout's node_modules) instead of installing.
      symlinkSync(resolve('node_modules'), join(pkgDir, 'node_modules'), process.platform === 'win32' ? 'junction' : 'dir');
      const bridgeDir = tmp('fe-xray-pack-bridge-');
      const transport = new StdioClientTransport({
        command: process.execPath,
        args: [join(pkgDir, packedPkg.bin['fe-xray-mcp']!), '--bridge-dir', bridgeDir],
      });
      const client = new Client({ name: 'pack-smoke', version: '0.0.0' });
      await client.connect(transport);
      try {
        const { tools } = await client.listTools();
        expect(tools.map((t) => t.name)).toContain('xray_probe_repo');
      } finally {
        await client.close();
      }
    },
    60_000,
  );
});

describe('[P2-5] inspectPickQueue ignores untrusted page-world index values', () => {
  it('normalizes malicious indexes to sequential positions and validates selectors', async () => {
    const cdp = {
      async send(method: string): Promise<unknown> {
        if (method === 'DOM.getDocument') return { root: { nodeId: 1 } };
        if (method === 'DOM.querySelector') return { nodeId: 2 };
        if (method === 'CSS.getComputedStyleForNode') return { computedStyle: [] };
        if (method === 'CSS.getMatchedStylesForNode') return {};
        if (method === 'Runtime.evaluate') return { result: { value: [] } };
        return {};
      },
      async evaluate(expr: string) {
        if (expr.includes('location.href')) return { url: 'http://x/', title: 't' };
        return { selector: '#a', tag: 'div', rect: { x: 0, y: 0, width: 0, height: 0 }, text: '' };
      },
    } as unknown as CdpClient;
    const items = [
      { index: '../../evil' as unknown as number, selector: '#a', comment: 'c1' },
      { index: 99, selector: '#b', comment: { toString: () => 'x' } as unknown as string },
    ] satisfies PickQueueItem[];
    const bundle = await inspectPickQueue(cdp, items, false);
    expect(bundle.items.map((i) => i.index)).toEqual([1, 2]);
    expect(bundle.items[1]!.comment).toBeUndefined();
    await expect(
      inspectPickQueue(cdp, [{ index: 1, selector: { evil: true } as unknown as string }], false),
    ).rejects.toThrow(/selector must be a non-empty string/);
  });
});

describe('[P2-6] probeRepository languages map is prototype-safe', () => {
  it('counts extensionless files named constructor / toString / __proto__ safely', () => {
    const repo = join(tmp('fe-xray-proto-repo-'), 'repo');
    mkdirSync(join(repo, 'src'), { recursive: true });
    for (const name of ['constructor', 'toString', '__proto__', 'hasOwnProperty']) {
      writeFileSync(join(repo, 'src', name), 'x');
    }
    writeFileSync(join(repo, 'src', 'a.ts'), 'export {};');
    const res = probeRepository(repo);
    expect(res.languages['.ts']).toBe(1);
    expect(Object.prototype.hasOwnProperty.call(res.languages, 'constructor')).toBe(true);
    expect(res.languages['constructor']).toBe(1);
    expect(res.languages['tostring']).toBe(1);
    expect(res.languages['hasownproperty']).toBe(1);
    expect(Object.getOwnPropertyDescriptor(res.languages, '__proto__')?.value).toBe(1);
    expect(Object.values(res.languages).every((n) => typeof n === 'number' && Number.isFinite(n))).toBe(true);
    expect(JSON.parse(JSON.stringify(res.languages))).toEqual(res.languages);
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
  });
});

describe('[P2-7] document-ready wait honors one absolute deadline', () => {
  it('rejects cleanly when CDP is reachable but the document never becomes ready', async () => {
    const wss = new WebSocketServer({ port: 0, host: '127.0.0.1' });
    cleanups.push(() => wss.close());
    await new Promise<void>((r) => wss.once('listening', () => r()));
    const port = (wss.address() as AddressInfo).port;
    let evaluations = 0;
    wss.on('connection', (sock) => {
      sock.on('message', (raw) => {
        const msg = JSON.parse(raw.toString()) as { id: number; method: string };
        if (msg.method === 'Runtime.evaluate') {
          evaluations++;
          sock.send(JSON.stringify({ id: msg.id, result: { result: { value: false } } }));
        } else {
          sock.send(JSON.stringify({ id: msg.id, result: {} }));
        }
      });
    });
    const started = Date.now();
    await expect(
      waitForDocumentReady(
        [{ id: '1', type: 'page', title: 'never', url: 'http://127.0.0.1/', webSocketDebuggerUrl: `ws://127.0.0.1:${port}/devtools/page/1` }],
        Date.now() + 800,
      ),
    ).rejects.toThrow(/Timed out waiting for document to become ready/);
    const elapsed = Date.now() - started;
    expect(elapsed).toBeGreaterThanOrEqual(700);
    expect(elapsed).toBeLessThan(2500);
    expect(evaluations).toBeGreaterThan(0);
  });

  it('bounds a hung evaluate by the remaining deadline', async () => {
    const wss = new WebSocketServer({ port: 0, host: '127.0.0.1' });
    cleanups.push(() => wss.close());
    await new Promise<void>((r) => wss.once('listening', () => r()));
    const port = (wss.address() as AddressInfo).port;
    wss.on('connection', (sock) => {
      sock.on('message', (raw) => {
        const msg = JSON.parse(raw.toString()) as { id: number; method: string };
        if (msg.method !== 'Runtime.evaluate') sock.send(JSON.stringify({ id: msg.id, result: {} }));
        /* evaluate never answers */
      });
    });
    const started = Date.now();
    await expect(
      waitForDocumentReady(
        [{ id: '1', type: 'page', title: 'hung', url: 'http://127.0.0.1/', webSocketDebuggerUrl: `ws://127.0.0.1:${port}/devtools/page/1` }],
        Date.now() + 700,
      ),
    ).rejects.toThrow(/Timed out/);
    expect(Date.now() - started).toBeLessThan(2500);
  });

  it('fails fast when the deadline is already exhausted', async () => {
    const srv: Server = createServer();
    cleanups.push(() => srv.close());
    await expect(
      waitForDocumentReady(
        [{ id: '1', type: 'page', title: 'x', url: 'http://127.0.0.1/', webSocketDebuggerUrl: 'ws://127.0.0.1:9/devtools/page/1' }],
        Date.now() - 1,
      ),
    ).rejects.toThrow(/Timed out/);
  });
});

describe('[P2-8] inline style declarations share filtering and !important dedup', () => {
  it('dedups duplicate inline declarations, keeps earlier !important, drops invalid/disabled', async () => {
    const res = await inspectCssCascade(
      fakeCdp({
        inlineStyle: {
          cssProperties: [
            { name: 'color', value: 'red', important: true },
            { name: 'color', value: 'blue' },
            { name: 'margin', value: '1px' },
            { name: 'margin', value: '2px' },
            { name: 'padding', value: 'oops', parsedOk: false },
            { name: 'width', value: '10px', disabled: true },
            { name: '--tok', value: '1px' },
          ],
        },
      }),
      '#el',
    );
    const inline = res.matchedRules.find((r) => r.selector === '[inline style]')!;
    expect(inline.declarations).toEqual([
      { name: 'color', value: 'red', overloaded: false, important: true },
      { name: 'margin', value: '2px', overloaded: false, important: undefined },
    ]);
  });

  it('omits the inline rule when no effective declarations remain', async () => {
    const res = await inspectCssCascade(
      fakeCdp({ inlineStyle: { cssProperties: [{ name: 'padding', value: 'bad', parsedOk: false }] } }),
      '#el',
    );
    expect(res.matchedRules.find((r) => r.selector === '[inline style]')).toBeUndefined();
  });
});

function snap(annotations: UiAnnotation[]): SnapshotReport {
  return {
    capturedAt: 't',
    url: 'u',
    title: 't',
    viewport: { width: 1, height: 1, devicePixelRatio: 1 },
    totalDomCount: 0,
    visibleNodeCount: 0,
    nodes: [],
    annotations,
    runtimeErrors: [],
  };
}

describe('[P2-9] runtime-error identity keeps case and full length', () => {
  const err = (message: string): UiAnnotation => ({ kind: 'runtime-error', severity: 'error', selector: 'window', message });

  it('treats case-different errors as distinct (resolved + introduced)', () => {
    const d = diffSnapshots(snap([err('TypeError: Foo')]), snap([err('TypeError: foo')]));
    expect(d.resolvedAnnotations).toHaveLength(1);
    expect(d.newAnnotations).toHaveLength(1);
    expect(d.persistingAnnotations).toHaveLength(0);
  });

  it('treats errors differing only after char 300 as distinct', () => {
    const prefix = 'E'.repeat(320);
    const d = diffSnapshots(snap([err(prefix + ' alpha')]), snap([err(prefix + ' beta')]));
    expect(d.resolvedAnnotations).toHaveLength(1);
    expect(d.newAnnotations).toHaveLength(1);
  });

  it('still collapses whitespace-only differences', () => {
    const d = diffSnapshots(snap([err('TypeError:   Foo\n')]), snap([err('TypeError: Foo')]));
    expect(d.persistingAnnotations).toHaveLength(1);
  });
});

describe('[P2-9] MCP baselines LRU', () => {
  it('evicts the oldest baseline once more than MAX_MCP_BASELINES are saved', () => {
    expect(MAX_MCP_BASELINES).toBe(20);
    const lru = new BoundedLruMap<string, number>(MAX_MCP_BASELINES);
    for (let i = 0; i < 21; i++) lru.set(`b${i}`, i);
    expect(lru.size).toBe(20);
    expect(lru.has('b0')).toBe(false);
    expect(lru.get('b20')).toBe(20);
  });

  it('refreshes recency on get and on re-save', () => {
    const lru = new BoundedLruMap<string, number>(3);
    lru.set('a', 1).set('b', 2).set('c', 3);
    expect(lru.get('a')).toBe(1);
    lru.set('d', 4);
    expect(lru.keys()).toEqual(['c', 'a', 'd']);
    lru.set('c', 30);
    lru.set('e', 5);
    expect(lru.keys()).toEqual(['d', 'c', 'e']);
    expect(() => new BoundedLruMap(0)).toThrow();
  });
});
