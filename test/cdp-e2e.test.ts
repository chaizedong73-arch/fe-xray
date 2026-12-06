import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { describe, expect, it } from 'vitest';
import {
  CdpClient,
  LocalAgentBridge,
  buildCancelPickerExpression,
  buildHtmlReport,
  captureSnapshot,
  findBrowserExecutable,
  findFreePort,
  diffSnapshots,
  inspectElement,
  inspectPickQueue,
  launchBrowserSession,
  pickCdpTarget,
  pickQueueInteractively,
} from '../src/index.js';

import type { SnapshotReport } from '../src/index.js';

function maliciousSnapshot(): SnapshotReport {
  const XSS = `"><img src=x onerror="window.__xss=1">'<script>window.__xss=2</script>`;
  return {
    capturedAt: XSS,
    url: 'http://127.0.0.1/' + XSS,
    title: XSS,
    viewport: { width: 1280, height: 800, devicePixelRatio: 1 },
    totalDomCount: 1,
    visibleNodeCount: 1,
    nodes: [],
    annotations: [
      {
        kind: XSS as never,
        severity: 'error" onclick="window.__xss=3' as never,
        selector: XSS,
        message: XSS,
        rect: { x: '1" onmouseover="window.__xss=4' as never, y: 2, width: 10, height: 10 },
      },
    ],
    runtimeErrors: [],
    screenshotBase64: 'iVBORw0KGgo=" onerror="window.__xss=5',
  };
}

/**
 * Cross-platform browser discovery: FE_XRAY_CHROME_PATH / FE_XRAY_BROWSER_PATH / CHROME_PATH,
 * then PATH lookup and standard OS install locations (see findBrowserExecutable).
 */
function discoverChrome(): string | null {
  try {
    return findBrowserExecutable();
  } catch {
    return null;
  }
}

const CHROME = discoverChrome();
const BROWSER_E2E_REQUIRED = process.env.CI === 'true' || process.env.FE_XRAY_REQUIRE_BROWSER_E2E === '1';
const NO_CHROME = !CHROME;

describe('browser availability', () => {
  it.runIf(BROWSER_E2E_REQUIRED)('finds a Chrome/Chromium/Edge executable when browser E2E is required', () => {
    expect(
      CHROME,
      'No browser found. Set FE_XRAY_CHROME_PATH (or CHROME_PATH) — browser E2E must not silently skip in CI.',
    ).toBeTruthy();
  });
});

async function serveHtml(html: string): Promise<{ url: string; close: () => void }> {
  const srv = createServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(html);
  });
  const port = await new Promise<number>((r) =>
    srv.listen(0, '127.0.0.1', () => r((srv.address() as { port: number }).port)),
  );
  return { url: `http://127.0.0.1:${port}/`, close: () => srv.close() };
}

describe('CDP live browser integration', () => {
  it.skipIf(NO_CHROME)(
    'captures full snapshot, annotations, CSS [overloaded] rules, and React 19 _debugStack over CDP',
    async () => {
      const html = `<!doctype html>
      <html>
        <head>
          <style>
            :root { --accent: #2563eb; }
            .btn { color: red; padding: 4px; }
            #target-btn.btn { color: var(--accent); padding: 8px 12px; }
          </style>
        </head>
        <body>
          <div id="layout" style="width: 300px;">
            <div id="brand-box" style="height: 24px;">Logo</div>
            <div id="covered-box" style="margin-top: -12px; height: 24px;">Home</div>
            <button id="target-btn" class="btn">Click</button>
          </div>
          <script>
            const btn = document.getElementById('target-btn');
            btn.__reactFiber$test = {
              type: function BrandButton() {},
              memoizedProps: { variant: 'primary' },
              _debugStack: { stack: 'Error\\n    at BrandButton (http://127.0.0.1:3000/src/BrandButton.tsx:42:9)' },
              return: {
                type: function Sidebar() {},
                memoizedProps: { collapsed: false },
                _debugSource: { fileName: 'src/Sidebar.tsx', lineNumber: 18, columnNumber: 3 },
                return: null
              }
            };
          </script>
        </body>
      </html>`;

      const srv = createServer((_req, res) => {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(html);
      });
      const port = await new Promise<number>((resolve) => {
        srv.listen(0, '127.0.0.1', () => resolve((srv.address() as { port: number }).port));
      });

      const tmpChrome = mkdtempSync(join(tmpdir(), 'fe-xray-e2e-'));
      const debugPort = await findFreePort();
      const chrome = spawn(
        CHROME!,
        [
          '--headless=new',
          '--disable-gpu',
          ...(process.env.FE_XRAY_NO_SANDBOX === '1'
            ? ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage']
            : []),
          '--remote-debugging-address=127.0.0.1',
          `--remote-debugging-port=${debugPort}`,
          `--user-data-dir=${tmpChrome}`,
          `http://127.0.0.1:${port}/`,
        ],
        { stdio: 'ignore' },
      );

      try {
        let target;
        for (let i = 0; i < 80; i++) {
          await new Promise((r) => setTimeout(r, 250));
          try {
            target = await pickCdpTarget({ port: debugPort, match: `127.0.0.1:${port}` });
            if (target) break;
          } catch {
            /* wait for Chrome */
          }
        }
        expect(target).toBeDefined();

        const cdp = await CdpClient.connect(target!.webSocketDebuggerUrl!);
        try {
          for (let i = 0; i < 50; i++) {
            const ready = await cdp
              .evaluate<boolean>(`document.readyState === 'complete' && Boolean(document.getElementById('target-btn'))`)
              .catch(() => false);
            if (ready) break;
            await new Promise((r) => setTimeout(r, 100));
          }
          const snap = await captureSnapshot(cdp);
          expect(snap.visibleNodeCount).toBeGreaterThan(3);
          expect(snap.screenshotBase64?.length).toBeGreaterThan(100);
          expect(snap.annotations.some((a) => a.kind === 'sibling-overlap')).toBe(true);

          const detail = await inspectElement(cdp, { selector: '#target-btn' });
          expect(detail.resolvedTokens['--accent']).toBe('#2563eb');
          expect(detail.reactStack.map((f) => f.component)).toEqual(['BrandButton', 'Sidebar']);
          expect(detail.reactStack[0]?.source).toContain('BrandButton.tsx:42:9');
          expect(detail.reactStack[1]?.source).toBe('src/Sidebar.tsx:18:3');

          const redDecl = detail.matchedRules
            .flatMap((r) => r.declarations)
            .find((d) => d.name === 'color' && d.value === 'red');
          expect(redDecl?.overloaded).toBe(true);

          // Simulate fixing the margin overlap and verify diffSnapshots catches the fix.
          await cdp.evaluate(`document.getElementById('covered-box').style.marginTop = '4px'`);
          const after = await captureSnapshot(cdp, { includeScreenshot: false });
          const diff = diffSnapshots(snap, after);
          expect(diff.resolvedAnnotations.some((a) => a.kind === 'sibling-overlap')).toBe(true);

          // Test multi-element Shadow DOM queue picker via CDP mouse clicks.
          const pickPromise = pickQueueInteractively(cdp, { multi: true, timeoutMs: 10_000 });
          await new Promise((r) => setTimeout(r, 150));
          const btnRect = await cdp.evaluate<{ x: number; y: number }>(
            `(() => { const r = document.getElementById('target-btn').getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()`,
          );
          await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: btnRect.x, y: btnRect.y });
          await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: btnRect.x, y: btnRect.y, button: 'left', clickCount: 1 });
          await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: btnRect.x, y: btnRect.y, button: 'left', clickCount: 1 });
          await new Promise((r) => setTimeout(r, 100));
          // Finish via Ctrl+Enter inside overlay.
          await cdp.evaluate(`window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', ctrlKey: true, bubbles: true }))`);
          const queue = await pickPromise;
          expect(queue).toHaveLength(1);
          expect(queue[0]?.selector).toBe('#target-btn');
          const bundle = await inspectPickQueue(cdp, queue, false);
          expect(bundle.items[0]?.reactStack[0]?.component).toBe('BrandButton');
        } finally {
          await cdp.close();
        }
      } finally {
        chrome.kill();
        srv.close();
        try {
          rmSync(tmpChrome, { recursive: true, force: true });
        } catch {
          /* ignore locked temp files */
        }
      }
    },
    30_000,
  );

  it.skipIf(NO_CHROME)(
    'launchBrowserSession automatically picks a free port and connects cleanly',
    async () => {
      const srv = createServer((_req, res) => {
        res.writeHead(200, { 'Content-Type': 'text/html' });
        res.end('<html><body><button id="ok">OK</button></body></html>');
      });
      const port = await new Promise<number>((r) =>
        srv.listen(0, '127.0.0.1', () => r((srv.address() as { port: number }).port)),
      );
      const session = await launchBrowserSession({ url: `http://127.0.0.1:${port}/`, headless: true, browserPath: CHROME! });
      try {
        expect(session.targets.length).toBeGreaterThan(0);
        const cdp = await CdpClient.connect(session.targets[0]!.webSocketDebuggerUrl!);
        try {
          const snap = await captureSnapshot(cdp, { includeScreenshot: false });
          expect(snap.nodes.some((n) => n.selector === '#ok')).toBe(true);
        } finally {
          await cdp.close();
        }
      } finally {
        await session.close();
        srv.close();
      }
    },
    30_000,
  );

  it.skipIf(NO_CHROME)(
    'pierces open Shadow DOM (>>> selectors) and runs full MCP -> UI fix -> xray_diff loop',
    async () => {
      const html = `<!doctype html>
      <html>
        <body>
          <div id="layout" style="width: 320px;">
            <div id="header-box" style="height: 24px;">Title</div>
            <div id="overlap-b" style="margin-top: -10px; height: 24px; color: red;">Status</div>
            <div id="shadow-host"></div>
          </div>
          <script>
            const host = document.getElementById('shadow-host');
            host.__reactFiber$test = {
              type: function ShadowCard() {},
              memoizedProps: { title: 'Card' },
              _debugSource: { fileName: 'src/ShadowCard.tsx', lineNumber: 12, columnNumber: 5 },
              return: null
            };
            const shadow = host.attachShadow({ mode: 'open' });
            shadow.innerHTML = '<style>.sbtn { color: gray; } #shadow-btn.sbtn { color: green; padding: 6px; }</style><button id="shadow-btn" class="sbtn">Inner</button>';
          </script>
        </body>
      </html>`;

      const srv = createServer((_req, res) => {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(html);
      });
      const srvPort = await new Promise<number>((r) =>
        srv.listen(0, '127.0.0.1', () => r((srv.address() as { port: number }).port)),
      );
      const session = await launchBrowserSession({ url: `http://127.0.0.1:${srvPort}/`, headless: true, browserPath: CHROME! });
      const bridgeDir = mkdtempSync(join(tmpdir(), 'fe-xray-loop-'));
      const bridge = new LocalAgentBridge({ bridgeDir });
      const issued = bridge.issueCode(600);

      const transport = new StdioClientTransport({
        command: process.execPath,
        args: [resolve('dist/mcp.js'), '--require-agent', '--bridge-dir', bridgeDir],
      });
      const client = new Client({ name: 'fe-xray-e2e-loop', version: '0.1.0' });

      try {
        await client.connect(transport);
        const conn = await client.callTool({
          name: 'xray_agent_connect',
          arguments: { code: issued.code, agent_name: 'LoopTester', agent_type: 'claude', workspace_path: resolve('.') },
        });
        const agentId = (JSON.parse((conn.content as Array<{ text: string }>)[0]!.text) as { agent_id: string }).agent_id;

        const snapRes = await client.callTool({
          name: 'xray_snapshot',
          arguments: { port: session.port, agent_id: agentId, saveBaselineAs: 'before' },
        });
        const snapJson = JSON.parse((snapRes.content as Array<{ text: string }>)[0]!.text) as {
          annotations: Array<{ kind: string }>;
          nodes: Array<{ selector: string }>;
        };
        expect(snapJson.annotations.some((a) => a.kind === 'sibling-overlap')).toBe(true);
        expect(snapJson.nodes.some((n) => n.selector === '#shadow-host >>> #shadow-btn')).toBe(true);

        const inspectShadow = await client.callTool({
          name: 'xray_inspect',
          arguments: { port: session.port, agent_id: agentId, selector: '#shadow-host >>> #shadow-btn', includeScreenshot: false },
        });
        const shadowDetail = JSON.parse((inspectShadow.content as Array<{ text: string }>)[0]!.text) as {
          reactStack: Array<{ component: string }>;
          matchedRules: Array<{ declarations: Array<{ name: string; value: string; overloaded: boolean }> }>;
        };
        expect(shadowDetail.reactStack[0]?.component).toBe('ShadowCard');
        const overriddenGray = shadowDetail.matchedRules
          .flatMap((r) => r.declarations)
          .find((d) => d.name === 'color' && d.value === 'gray');
        expect(overriddenGray?.overloaded).toBe(true);

        // Fix layout defect via xray_interact and confirm resolution with xray_diff
        await client.callTool({
          name: 'xray_interact',
          arguments: {
            port: session.port,
            agent_id: agentId,
            expression: "document.getElementById('overlap-b').style.marginTop = '8px'",
          },
        });
        const diffRes = await client.callTool({
          name: 'xray_diff',
          arguments: { port: session.port, agent_id: agentId, baselineName: 'before' },
        });
        const diffJson = JSON.parse((diffRes.content as Array<{ text: string }>)[0]!.text) as {
          resolvedAnnotations: Array<{ kind: string }>;
          newAnnotations: Array<{ kind: string }>;
        };
        expect(diffJson.resolvedAnnotations.some((a) => a.kind === 'sibling-overlap')).toBe(true);
        expect(diffJson.newAnnotations).toHaveLength(0);
        expect(bridge.getStatus().last_event?.type).toBe('xray.diff');
      } finally {
        await client.close();
        await session.close();
        srv.close();
        rmSync(bridgeDir, { recursive: true, force: true });
      }
    },
    35_000,
  );

  it.skipIf(NO_CHROME)(
    'picker cleans up after timeout / re-entry and never touches host elements sharing its old id',
    async () => {
      const page = await serveHtml(`<!doctype html><html><body>
        <div id="__fe_xray_picker_host">host-owned element</div>
        <button id="counter" style="width:120px;height:40px" onclick="window.__clicks=(window.__clicks||0)+1">count</button>
      </body></html>`);
      const session = await launchBrowserSession({ url: page.url, headless: true, browserPath: CHROME! });
      const cdp = await CdpClient.connect(session.targets[0]!.webSocketDebuggerUrl!);
      const clickCounter = async () => {
        const r = await cdp.evaluate<{ x: number; y: number }>(
          `(() => { const b = document.getElementById('counter').getBoundingClientRect(); return { x: b.left + b.width / 2, y: b.top + b.height / 2 }; })()`,
        );
        await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: r.x, y: r.y });
        await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: r.x, y: r.y, button: 'left', clickCount: 1 });
        await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: r.x, y: r.y, button: 'left', clickCount: 1 });
        await new Promise((res) => setTimeout(res, 50));
        return cdp.evaluate<number>('window.__clicks || 0');
      };
      try {
        // (a) In-page timeout settles the pick and removes all capture listeners.
        const timedOut = await pickQueueInteractively(cdp, { multi: true, timeoutMs: 600 });
        expect(timedOut).toEqual([]);
        expect(await cdp.evaluate<number>(`document.querySelectorAll('[data-fe-xray-picker]').length`)).toBe(0);
        expect(await cdp.evaluate<string>(`document.getElementById('__fe_xray_picker_host')?.textContent`)).toBe(
          'host-owned element',
        );
        expect(await clickCounter()).toBe(1);

        // (b) Re-entering pick cancels the previous session; only one overlay ever exists.
        const first = pickQueueInteractively(cdp, { multi: true, timeoutMs: 20_000 });
        await new Promise((r) => setTimeout(r, 150));
        const second = pickQueueInteractively(cdp, { multi: true, timeoutMs: 20_000 });
        expect(await first).toEqual([]);
        await new Promise((r) => setTimeout(r, 150));
        expect(await cdp.evaluate<number>(`document.querySelectorAll('[data-fe-xray-picker]').length`)).toBe(1);
        expect(await cdp.evaluate<boolean>(buildCancelPickerExpression())).toBe(true);
        expect(await second).toEqual([]);
        expect(await cdp.evaluate<number>(`document.querySelectorAll('[data-fe-xray-picker]').length`)).toBe(0);
        expect(await cdp.evaluate<boolean>(`Boolean(window[Symbol.for('fe-xray.picker.active')])`)).toBe(false);
        expect(await cdp.evaluate<string>(`document.getElementById('__fe_xray_picker_host')?.textContent`)).toBe(
          'host-owned element',
        );
        expect(await clickCounter()).toBe(2);
      } finally {
        await cdp.close();
        await session.close();
        page.close();
      }
    },
    40_000,
  );

  it.skipIf(NO_CHROME)(
    'builds distinct selectors for same-tag ShadowRoot direct children and inspects/diffs the second sibling',
    async () => {
      const page = await serveHtml(`<!doctype html><html><body>
        <div id="host"></div>
        <script>
          const root = document.getElementById('host').attachShadow({ mode: 'open' });
          root.innerHTML = '<style>.item{display:block;height:20px}</style>' +
            '<section><div class="item">deep-1</div><div class="item">deep-2</div></section>' +
            '<div class="item">top-1</div><div class="item">top-2</div>';
        </script>
      </body></html>`);
      const session = await launchBrowserSession({ url: page.url, headless: true, browserPath: CHROME! });
      const cdp = await CdpClient.connect(session.targets[0]!.webSocketDebuggerUrl!);
      try {
        const snap = await captureSnapshot(cdp, { includeScreenshot: false });
        const top1 = snap.nodes.find((n) => n.directText === 'top-1');
        const top2 = snap.nodes.find((n) => n.directText === 'top-2');
        const deep2 = snap.nodes.find((n) => n.directText === 'deep-2');
        expect(top1 && top2 && deep2).toBeTruthy();
        const selectors = new Set(snap.nodes.filter((n) => n.selector.includes('>>>')).map((n) => n.selector));
        expect(selectors.has(top1!.selector) && selectors.has(top2!.selector)).toBe(true);
        expect(top1!.selector).not.toBe(top2!.selector);
        expect(top2!.selector).not.toBe(deep2!.selector);
        expect(top2!.selector.startsWith('#host >>> ')).toBe(true);

        const detail = await inspectElement(cdp, { selector: top2!.selector, includeScreenshot: false });
        expect(detail.text).toBe('top-2');
        const deepDetail = await inspectElement(cdp, { selector: deep2!.selector, includeScreenshot: false });
        expect(deepDetail.text).toBe('deep-2');

        await cdp.evaluate(`(() => { const r = document.getElementById('host').shadowRoot; r.lastElementChild.textContent = 'top-2-changed'; })()`);
        const after = await captureSnapshot(cdp, { includeScreenshot: false });
        const diff = diffSnapshots(snap, after);
        const textChanges = diff.layoutChanges.filter((c) => c.kind === 'text-changed');
        expect(textChanges.map((c) => c.selector)).toEqual([top2!.selector]);
      } finally {
        await cdp.close();
        await session.close();
        page.close();
      }
    },
    40_000,
  );

  it.skipIf(NO_CHROME)(
    'renders a malicious HTML report without executing injected markup',
    async () => {
      const snapshot = maliciousSnapshot();
      snapshot.annotations.push({
        kind: 'runtime-error',
        severity: 'warn',
        selector: '<svg onload="window.__xss=6">',
        message: '<iframe srcdoc="<script>parent.__xss=7</script>">',
        rect: { x: 10, y: 10, width: 50, height: 20 },
      });
      const html = buildHtmlReport({
        snapshot: { ...snapshot, screenshotBase64: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=' },
        beforeSnapshot: snapshot,
        diff: diffSnapshots(snapshot, { ...snapshot, annotations: [] }),
      });
      const page = await serveHtml(html);
      const session = await launchBrowserSession({ url: page.url, headless: true, browserPath: CHROME! });
      const cdp = await CdpClient.connect(session.targets[0]!.webSocketDebuggerUrl!);
      try {
        await new Promise((r) => setTimeout(r, 300));
        // Exercise every tab so all render paths run.
        for (const tab of ['annotations', 'dom', 'diff']) {
          await cdp.evaluate(`document.querySelector('[data-tab="${tab}"]')?.click()`);
        }
        await cdp.evaluate(`document.querySelector('.overlay-box')?.click()`);
        await new Promise((r) => setTimeout(r, 200));
        const result = await cdp.evaluate<{ xss: unknown; handlers: string[]; badTags: number; scripts: number; cards: number; text: string; imgs: string[] }>(`(() => {
          const all = [...document.querySelectorAll('*')];
          return {
            xss: window.__xss,
            handlers: all.filter((el) => [...el.attributes].some((a) => a.name.startsWith('on'))).map((el) => el.outerHTML.slice(0, 200)),
            badTags: document.querySelectorAll('body img[onerror], body svg, body iframe').length,
            scripts: document.querySelectorAll('script').length,
            cards: document.querySelectorAll('.card').length,
            text: document.body.innerText,
            imgs: [...document.querySelectorAll('img')].map((i) => i.getAttribute('src').slice(0, 22)),
          };
        })()`);
        expect(result.xss).toBeUndefined();
        expect(result.handlers).toEqual([]);
        expect(result.badTags).toBe(0);
        expect(result.scripts).toBe(2); // data island + report client only
        expect(result.cards).toBeGreaterThan(0);
        expect(result.text).toContain('<svg onload="window.__xss=6">');
        expect(result.imgs.every((src) => src === 'data:image/png;base64,')).toBe(true);
      } finally {
        await cdp.close();
        await session.close();
        page.close();
      }
    },
    40_000,
  );
});
