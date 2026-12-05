import { describe, expect, it } from 'vitest';
import {
  REPORT_CSP,
  buildHtmlReport,
  parseCoordinate,
  resolveSelectorAtPoint,
  sanitizeReportInput,
  sanitizeScreenshot,
  sanitizeSeverity,
} from '../src/index.js';
import type { CdpClient, SnapshotReport } from '../src/index.js';

const XSS = '"><img src=x onerror="window.__xss=1">\'<script>window.__xss=2</script>';

function maliciousSnapshot(): SnapshotReport {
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
        severity: `error" onclick="window.__xss=3` as never,
        selector: XSS,
        message: XSS,
        rect: { x: `1" onmouseover="window.__xss=4` as never, y: '2;background:url(x)' as never, width: 10, height: 10 },
      },
    ],
    runtimeErrors: [],
    screenshotBase64: `iVBORw0KGgo=" onerror="window.__xss=5`,
  };
}

function extractPayload(html: string): Record<string, unknown> {
  const m = html.match(/<script id="xray-data" type="application\/json">([\s\S]*?)<\/script>/);
  if (!m) throw new Error('payload missing');
  return JSON.parse(m[1]!) as Record<string, unknown>;
}

describe('HTML report XSS hardening', () => {
  it('embeds a strict offline CSP', () => {
    const html = buildHtmlReport({ snapshot: maliciousSnapshot() });
    expect(REPORT_CSP).toBe("default-src 'none'; img-src data:; style-src 'unsafe-inline'; script-src 'unsafe-inline';");
    expect(html).toContain(`<meta http-equiv="Content-Security-Policy" content="${REPORT_CSP}" />`);
  });

  it('never emits raw attacker markup outside the JSON data island', () => {
    const html = buildHtmlReport({ snapshot: maliciousSnapshot() });
    const withoutData = html.replace(/<script id="xray-data"[\s\S]*?<\/script>/, '');
    expect(withoutData).not.toContain('<img src=x');
    expect(withoutData).not.toContain('<script>window.__xss');
    expect(withoutData).not.toMatch(/onerror="window/);
    // The title is HTML-escaped including single quotes.
    expect(html).toContain('&quot;&gt;&lt;img src=x onerror=&quot;window.__xss=1&quot;&gt;&#39;');
    // The data island cannot break out of its <script> element.
    const island = html.match(/<script id="xray-data" type="application\/json">([\s\S]*?)<\/script>/)![1]!;
    expect(island).not.toMatch(/[<>]/);
  });

  it('sanitizes severity, rect/index numbers, and screenshots in the embedded data', () => {
    const html = buildHtmlReport({
      snapshot: maliciousSnapshot(),
      pickBundle: {
        capturedAt: 'now',
        url: 'u',
        title: 't',
        items: [
          {
            index: `1" onclick="x` as never,
            selector: XSS,
            tag: XSS,
            rect: { x: NaN, y: Infinity, width: '5' as never, height: 5 },
            text: XSS,
            computedStyles: {},
            resolvedTokens: {},
            matchedRules: [],
            reactStack: [],
            comment: XSS,
            screenshotBase64: 'AAAA"><script>',
          },
        ],
      },
    });
    const data = extractPayload(html) as {
      snapshot: { annotations: Array<{ severity: string; rect: Record<string, number> }>; screenshotBase64?: string };
      pickBundle: { items: Array<{ index: number; rect: Record<string, number>; screenshotBase64?: string }> };
    };
    expect(data.snapshot.annotations[0]!.severity).toBe('info');
    expect(data.snapshot.annotations[0]!.rect).toEqual({ x: 0, y: 0, width: 10, height: 10 });
    expect(data.snapshot.screenshotBase64).toBeUndefined();
    expect(data.pickBundle.items[0]!.index).toBe(0);
    expect(data.pickBundle.items[0]!.rect).toEqual({ x: 0, y: 0, width: 5, height: 5 });
    expect(data.pickBundle.items[0]!.screenshotBase64).toBeUndefined();
  });

  it('whitelists severities and validates base64 screenshots', () => {
    expect(sanitizeSeverity('error')).toBe('error');
    expect(sanitizeSeverity('warn')).toBe('warn');
    expect(sanitizeSeverity('warning')).toBe('warn');
    expect(sanitizeSeverity('info')).toBe('info');
    expect(sanitizeSeverity('error" onclick="x')).toBe('info');
    expect(sanitizeSeverity(undefined)).toBe('info');
    expect(sanitizeScreenshot('iVBORw0KGgo=')).toBe('iVBORw0KGgo=');
    expect(sanitizeScreenshot('iVBO Rw0K\nGgo=')).toBe('iVBORw0KGgo=');
    expect(sanitizeScreenshot('x" onerror="alert(1)')).toBeUndefined();
    expect(sanitizeScreenshot('')).toBeUndefined();
    expect(sanitizeScreenshot(42)).toBeUndefined();
  });

  it('keeps sanitized input structurally intact for legitimate reports', () => {
    const ok = sanitizeReportInput({
      snapshot: { ...maliciousSnapshot(), screenshotBase64: 'iVBORw0KGgo=', annotations: [] },
    });
    expect(ok.snapshot.screenshotBase64).toBe('iVBORw0KGgo=');
    expect(ok.snapshot.viewport.width).toBe(1280);
  });

  it('client renders via DOM APIs only (no innerHTML, no string-built img tags)', () => {
    const html = buildHtmlReport({ snapshot: maliciousSnapshot() });
    expect(html).not.toContain('innerHTML');
    expect(html).not.toContain('<img src="data:image/png;base64,\' +');
    expect(html).toContain("document.createElement('img')");
    expect(html).toContain(".replace(/'/g, '&#39;')");
  });
});

describe('finite coordinate validation', () => {
  it('parseCoordinate rejects NaN / Infinity / empty input', () => {
    expect(parseCoordinate(undefined, 'x')).toBeUndefined();
    expect(parseCoordinate('12.5', 'x')).toBe(12.5);
    expect(() => parseCoordinate('abc', 'x')).toThrow(/finite/);
    expect(() => parseCoordinate('NaN', 'x')).toThrow(/finite/);
    expect(() => parseCoordinate('Infinity', 'y')).toThrow(/finite/);
    expect(() => parseCoordinate('', 'y')).toThrow(/finite/);
    expect(() => parseCoordinate(true, 'y')).toThrow(/finite/);
  });

  it('resolveSelectorAtPoint rejects non-finite coordinates before touching CDP', async () => {
    let called = false;
    const cdp = { evaluate: async () => { called = true; return 'body'; } } as unknown as CdpClient;
    await expect(resolveSelectorAtPoint(cdp, NaN, 10)).rejects.toThrow(/finite/);
    await expect(resolveSelectorAtPoint(cdp, 10, Infinity)).rejects.toThrow(/finite/);
    expect(called).toBe(false);
    await expect(resolveSelectorAtPoint(cdp, 10, 20)).resolves.toBe('body');
  });
});
