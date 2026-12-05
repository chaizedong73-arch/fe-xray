import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { buildHtmlReport } from '../src/report/html-report.js';
import { findFreePort, resolveElectronBinary } from '../src/cdp/launcher.js';
import { diffSnapshots } from '../src/diff/layout-diff.js';
import type { RawDomSnapshotNode, SnapshotReport } from '../src/types.js';

function sampleNode(selector: string, x: number, y: number): RawDomSnapshotNode {
  return {
    id: 0,
    parentId: null,
    tag: 'div',
    className: 'test-el',
    text: 'hello',
    directText: 'hello',
    selector,
    rect: { x, y, width: 100, height: 32 },
    scrollWidth: 100,
    clientWidth: 100,
    scrollHeight: 32,
    clientHeight: 32,
    isInteractive: false,
    styles: {
      display: 'block',
      position: 'static',
      overflow: 'visible',
      overflowX: 'visible',
      overflowY: 'visible',
      fontSize: '14px',
      lineHeight: '20px',
      fontFamily: 'Segoe UI',
      color: 'rgb(17,24,39)',
      backgroundColor: 'rgba(0,0,0,0)',
      padding: '0px',
      margin: '0px',
      gap: 'normal',
      zIndex: 'auto',
      opacity: '1',
      whiteSpace: 'normal',
    },
  };
}

describe('buildHtmlReport', () => {
  it('renders self-contained HTML with escaped script JSON, annotations, and diff', () => {
    const before: SnapshotReport = {
      capturedAt: '2026-12-04T00:00:00Z',
      url: 'http://127.0.0.1/</script>',
      title: '测试报告',
      viewport: { width: 1280, height: 800, devicePixelRatio: 1 },
      totalDomCount: 10,
      visibleNodeCount: 1,
      nodes: [sampleNode('#logo', 10, 20)],
      annotations: [
        { kind: 'unexpected-wrap', severity: 'warn', selector: '#logo', message: 'wrapped' },
      ],
      runtimeErrors: [],
      screenshotBase64: 'iVBORw0KGgo=',
    };
    const after: SnapshotReport = {
      ...before,
      nodes: [sampleNode('#logo', 10, 24)],
      annotations: [],
    };
    const diff = diffSnapshots(before, after);
    const html = buildHtmlReport({ snapshot: after, beforeSnapshot: before, diff });

    expect(html).toContain('<!doctype html>');
    expect(html).not.toContain('</script>"');
    expect(html).toContain('\\u003c/script\\u003e');
    expect(html).toContain('id="xray-data"');
    expect(html).toContain('fe-xray 可视化诊断报告');
  });
});

describe('launcher helpers', () => {
  it('finds an available ephemeral loopback port', async () => {
    const port = await findFreePort();
    expect(port).toBeGreaterThan(1024);
    expect(port).toBeLessThan(65536);
  });

  it('resolves electron in a self-contained project fixture without a shell', () => {
    const app = mkdtempSync(join(tmpdir(), 'fe-xray-electron-app-'));
    try {
      mkdirSync(join(app, 'node_modules', 'electron'), { recursive: true });
      writeFileSync(join(app, 'node_modules', 'electron', 'cli.js'), '');
      const resolved = resolveElectronBinary(app);
      expect(resolved.shell).toBe(false);
      expect(resolved.prefixArgs[0]?.toLowerCase()).toContain('electron');
    } finally {
      rmSync(app, { recursive: true, force: true });
    }
  });
});
