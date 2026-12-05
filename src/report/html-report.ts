import type {
  AnnotationSeverity,
  BoundingRect,
  ElementInspection,
  PickBundleResult,
  QueuedElementInspection,
  RawDomSnapshotNode,
  SnapshotReport,
  UiAnnotation,
  UiDiffResult,
} from '../types.js';

export interface HtmlReportInput {
  snapshot: SnapshotReport;
  inspections?: ElementInspection[];
  diff?: UiDiffResult;
  beforeSnapshot?: SnapshotReport;
  pickBundle?: PickBundleResult;
}

function escapeScriptJson(value: unknown): string {
  return JSON.stringify(value)
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/&/g, '\\u0026');
}

function escapeHtml(raw: string): string {
  return raw
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/** Strict offline CSP: no network, inline styles/scripts only, data: images only. */
export const REPORT_CSP =
  "default-src 'none'; img-src data:; style-src 'unsafe-inline'; script-src 'unsafe-inline';";

const BASE64_RE = /^[A-Za-z0-9+/=\s]+$/;
const SEVERITIES = new Set<AnnotationSeverity>(['error', 'warn', 'info']);

type Loose = Record<string, unknown>;

function asObj(v: unknown): Loose {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Loose) : {};
}
function asArr(v: unknown): unknown[] {
  return Array.isArray(v) ? v : [];
}
function asStr(v: unknown): string {
  return v === undefined || v === null ? '' : String(v);
}
function asNum(v: unknown, fallback = 0): number {
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
}

/** Whitelist severities (`warning` is normalized to `warn`), falling back to `info`. */
export function sanitizeSeverity(v: unknown): AnnotationSeverity {
  if (v === 'warning') return 'warn';
  return SEVERITIES.has(v as AnnotationSeverity) ? (v as AnnotationSeverity) : 'info';
}

/** Returns the screenshot only if it is plain base64; anything else is dropped. */
export function sanitizeScreenshot(v: unknown): string | undefined {
  if (typeof v !== 'string' || v.length === 0 || !BASE64_RE.test(v)) return undefined;
  return v.replace(/\s+/g, '');
}

function sanitizeRect(v: unknown): BoundingRect | undefined {
  if (!v || typeof v !== 'object') return undefined;
  const r = v as Loose;
  return { x: asNum(r.x), y: asNum(r.y), width: asNum(r.width), height: asNum(r.height) };
}

function sanitizeAnnotation(v: unknown): UiAnnotation {
  const a = asObj(v);
  return {
    kind: asStr(a.kind) as UiAnnotation['kind'],
    severity: sanitizeSeverity(a.severity),
    selector: asStr(a.selector),
    message: asStr(a.message),
    rect: sanitizeRect(a.rect),
    details: a.details && typeof a.details === 'object' ? (a.details as Record<string, unknown>) : undefined,
  };
}

function sanitizeSnapshot(v: unknown): SnapshotReport {
  const s = asObj(v);
  const vp = asObj(s.viewport);
  return {
    ...(s as unknown as SnapshotReport),
    capturedAt: asStr(s.capturedAt),
    url: asStr(s.url),
    title: asStr(s.title),
    viewport: {
      width: asNum(vp.width, 1280),
      height: asNum(vp.height, 800),
      devicePixelRatio: asNum(vp.devicePixelRatio, 1),
    },
    totalDomCount: asNum(s.totalDomCount),
    visibleNodeCount: asNum(s.visibleNodeCount),
    nodes: asArr(s.nodes).map((n) => {
      const o = asObj(n);
      return { ...(o as unknown as RawDomSnapshotNode), rect: sanitizeRect(o.rect) ?? { x: 0, y: 0, width: 0, height: 0 } };
    }),
    annotations: asArr(s.annotations).map(sanitizeAnnotation),
    runtimeErrors: asArr(s.runtimeErrors) as SnapshotReport['runtimeErrors'],
    screenshotBase64: sanitizeScreenshot(s.screenshotBase64),
  };
}

function sanitizeInspection<T extends ElementInspection>(v: unknown): T {
  const o = asObj(v);
  const out = { ...(o as unknown as T), rect: sanitizeRect(o.rect) ?? { x: 0, y: 0, width: 0, height: 0 } } as T & {
    index?: number;
  };
  out.screenshotBase64 = sanitizeScreenshot(o.screenshotBase64);
  if ('index' in o) out.index = asNum(o.index);
  return out;
}

/**
 * Sanitize report input (which may come from external, untrusted snapshot JSON files):
 * whitelists severities, coerces numeric rect/index fields, and drops non-base64 screenshots.
 */
export function sanitizeReportInput(input: HtmlReportInput): HtmlReportInput {
  const diff = input.diff
    ? {
        ...input.diff,
        summary: asStr(input.diff.summary),
        resolvedAnnotations: asArr(input.diff.resolvedAnnotations).map(sanitizeAnnotation),
        newAnnotations: asArr(input.diff.newAnnotations).map(sanitizeAnnotation),
        persistingAnnotations: asArr(input.diff.persistingAnnotations).map(sanitizeAnnotation),
        layoutChanges: asArr(input.diff.layoutChanges) as UiDiffResult['layoutChanges'],
      }
    : undefined;
  return {
    snapshot: sanitizeSnapshot(input.snapshot),
    inspections: asArr(input.inspections).map((i) => sanitizeInspection<ElementInspection>(i)),
    diff,
    beforeSnapshot: input.beforeSnapshot ? sanitizeSnapshot(input.beforeSnapshot) : undefined,
    pickBundle: input.pickBundle
      ? {
          ...input.pickBundle,
          url: asStr(input.pickBundle.url),
          title: asStr(input.pickBundle.title),
          items: asArr(input.pickBundle.items).map((i) => sanitizeInspection<QueuedElementInspection>(i)),
        }
      : undefined,
  };
}

/**
 * Generates a self-contained interactive single-file HTML visual diagnostic report.
 * Zero external CDN dependencies: embeds screenshot PNGs and JSON data inline.
 */
export function buildHtmlReport(rawInput: HtmlReportInput): string {
  const input = sanitizeReportInput(rawInput);
  const payload = escapeScriptJson({
    snapshot: input.snapshot,
    inspections: input.inspections ?? [],
    diff: input.diff ?? null,
    beforeSnapshot: input.beforeSnapshot ?? null,
    pickBundle: input.pickBundle ?? null,
  });

  const title = escapeHtml(input.snapshot.title || input.snapshot.url || 'fe-xray Report');

  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta http-equiv="Content-Security-Policy" content="${REPORT_CSP}" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>fe-xray 诊断报告 · ${title}</title>
<style>
  :root {
    --bg: #f6f7f9;
    --surface: #ffffff;
    --surface-2: #f1f3f6;
    --border: #e2e6ed;
    --ink: #111827;
    --ink-2: #4b5563;
    --ink-3: #6b7280;
    --accent: #2563eb;
    --accent-soft: rgba(37,99,235,0.10);
    --err: #dc2626;
    --err-soft: rgba(220,38,38,0.10);
    --warn: #d97706;
    --warn-soft: rgba(217,119,6,0.12);
    --ok: #059669;
    --ok-soft: rgba(5,150,105,0.12);
    --mono: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  }
  [data-theme="dark"] {
    --bg: #0b0f17;
    --surface: #131925;
    --surface-2: #1b2333;
    --border: #283347;
    --ink: #f3f4f6;
    --ink-2: #cbd5e1;
    --ink-3: #94a3b8;
    --accent: #60a5fa;
    --accent-soft: rgba(96,165,250,0.14);
    --err: #f87171;
    --err-soft: rgba(248,113,113,0.14);
    --warn: #fbbf24;
    --warn-soft: rgba(251,191,36,0.14);
    --ok: #34d399;
    --ok-soft: rgba(52,211,153,0.14);
  }
  * { box-sizing: border-box; }
  body {
    margin: 0;
    background: var(--bg);
    color: var(--ink);
    font: 13.5px/1.5 "Segoe UI Variable", "Segoe UI", "Microsoft YaHei UI", system-ui, sans-serif;
    height: 100vh;
    display: flex;
    flex-direction: column;
    overflow: hidden;
  }
  header {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
    padding: 10px 16px;
    background: var(--surface);
    border-bottom: 1px solid var(--border);
    flex-shrink: 0;
  }
  .brand { display: flex; align-items: center; gap: 10px; min-width: 0; }
  .logo {
    width: 26px; height: 26px; border-radius: 7px;
    background: linear-gradient(135deg, #2563eb, #0ea5e9);
    color: #fff; font-weight: 700; font-size: 13px;
    display: flex; align-items: center; justify-content: center; flex-shrink: 0;
  }
  .meta-title { font-weight: 600; font-size: 14px; white-space: nowrap; }
  .meta-sub { font-size: 12px; color: var(--ink-3); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .toolbar { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
  .pill {
    display: inline-flex; align-items: center; gap: 5px;
    padding: 4px 10px; border-radius: 999px; font-size: 12px; font-weight: 500;
    border: 1px solid var(--border); background: var(--surface-2); color: var(--ink-2);
    cursor: pointer; user-select: none;
  }
  .pill.active { background: var(--accent-soft); border-color: var(--accent); color: var(--accent); }
  .pill.err { background: var(--err-soft); border-color: transparent; color: var(--err); }
  .pill.warn { background: var(--warn-soft); border-color: transparent; color: var(--warn); }
  .pill.ok { background: var(--ok-soft); border-color: transparent; color: var(--ok); }
  main {
    flex: 1;
    min-height: 0;
    display: grid;
    grid-template-columns: minmax(420px, 1.35fr) minmax(360px, 1fr);
  }
  .canvas-pane {
    padding: 16px;
    overflow: auto;
    display: flex;
    flex-direction: column;
    gap: 12px;
    border-right: 1px solid var(--border);
  }
  .canvas-controls { display: flex; align-items: center; justify-content: space-between; gap: 8px; flex-wrap: wrap; }
  .stage-wrap {
    position: relative;
    background: var(--surface);
    border: 1px solid var(--border);
    border-radius: 10px;
    overflow: hidden;
    box-shadow: 0 4px 18px rgba(0,0,0,0.06);
    align-self: flex-start;
    max-width: 100%;
  }
  .stage { position: relative; display: inline-block; max-width: 100%; }
  .stage img { display: block; width: 100%; height: auto; }
  .overlay-box {
    position: absolute;
    border: 2px solid var(--err);
    background: rgba(220,38,38,0.10);
    border-radius: 3px;
    cursor: pointer;
    transition: transform 80ms ease, box-shadow 80ms ease;
  }
  .overlay-box.warn { border-color: var(--warn); background: rgba(217,119,6,0.10); }
  .overlay-box.info { border-color: var(--accent); background: rgba(37,99,235,0.08); }
  .overlay-box.selected { box-shadow: 0 0 0 3px var(--accent); z-index: 5; }
  .overlay-tag {
    position: absolute; top: -16px; left: -2px;
    background: var(--err); color: #fff; font-size: 10px; font-weight: 700;
    padding: 1px 5px; border-radius: 4px; white-space: nowrap;
  }
  .overlay-tag .tag-text { display: none; margin-left: 3px; }
  .overlay-box:hover, .overlay-box.selected { z-index: 20; }
  .overlay-box:hover .overlay-tag .tag-text,
  .overlay-box.selected .overlay-tag .tag-text { display: inline; }
  .overlay-box.warn .overlay-tag { background: var(--warn); }
  .overlay-box.info .overlay-tag { background: var(--accent); }
  .diff-grid { display: grid; grid-template-columns: 1fr 1fr; gap: 12px; width: 100%; }
  .diff-card { background: var(--surface); border: 1px solid var(--border); border-radius: 10px; padding: 8px; }
  .diff-card h4 { margin: 0 0 6px; font-size: 12px; color: var(--ink-2); }
  .diff-card img { width: 100%; border-radius: 6px; border: 1px solid var(--border); }

  .inspector-pane {
    display: flex;
    flex-direction: column;
    min-height: 0;
    background: var(--surface);
  }
  .tabs {
    display: flex;
    border-bottom: 1px solid var(--border);
    padding: 0 12px;
    gap: 4px;
    flex-shrink: 0;
  }
  .tab {
    padding: 10px 12px;
    font-size: 13px;
    font-weight: 500;
    color: var(--ink-3);
    border: none;
    background: none;
    cursor: pointer;
    border-bottom: 2px solid transparent;
  }
  .tab.active { color: var(--accent); border-bottom-color: var(--accent); }
  .tab-body { flex: 1; min-height: 0; overflow: auto; padding: 14px; display: flex; flex-direction: column; gap: 10px; }
  .card {
    border: 1px solid var(--border);
    background: var(--surface-2);
    border-radius: 10px;
    padding: 10px 12px;
    cursor: pointer;
    transition: border-color 120ms ease;
  }
  .card:hover, .card.selected { border-color: var(--accent); }
  .card-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; margin-bottom: 4px; }
  .kind { font-weight: 600; font-size: 13px; }
  .msg { color: var(--ink-2); font-size: 13px; word-break: break-word; }
  .code-line {
    margin-top: 6px; padding: 5px 8px; border-radius: 6px;
    background: var(--surface); border: 1px solid var(--border);
    font-family: var(--mono); font-size: 11.5px; color: var(--ink-2);
    word-break: break-all;
  }
  .detail-section { border-top: 1px solid var(--border); padding-top: 10px; margin-top: 6px; }
  .detail-title { font-size: 12px; font-weight: 600; color: var(--ink-3); text-transform: uppercase; letter-spacing: 0.03em; margin-bottom: 6px; }
  .decl { font-family: var(--mono); font-size: 11.5px; padding: 2px 0; }
  .decl.overloaded { text-decoration: line-through; opacity: 0.55; }
  .search-input {
    width: 100%; padding: 7px 10px; border-radius: 8px;
    border: 1px solid var(--border); background: var(--surface-2); color: var(--ink);
    font-size: 13px; outline: none;
  }
  .search-input:focus { border-color: var(--accent); }
  .btn-copy {
    border: 1px solid var(--border); background: var(--surface); color: var(--ink);
    border-radius: 6px; padding: 4px 8px; font-size: 11.5px; cursor: pointer;
  }
  .btn-copy:hover { border-color: var(--accent); color: var(--accent); }
  @media (max-width: 960px) {
    main { grid-template-columns: 1fr; grid-template-rows: 1fr 1fr; }
    .canvas-pane { border-right: none; border-bottom: 1px solid var(--border); }
  }
</style>
</head>
<body>
  <header>
    <div class="brand">
      <div class="logo">X</div>
      <div style="min-width:0">
        <div class="meta-title">fe-xray 可视化诊断报告 · <span id="pageTitle"></span></div>
        <div class="meta-sub" id="pageMeta"></div>
      </div>
    </div>
    <div class="toolbar" id="summaryBadges"></div>
  </header>

  <main>
    <section class="canvas-pane">
      <div class="canvas-controls">
        <div class="toolbar" id="severityFilters"></div>
        <div class="toolbar" id="viewModes"></div>
      </div>
      <div id="stageContainer"></div>
    </section>

    <aside class="inspector-pane">
      <div class="tabs" id="tabsBar"></div>
      <div class="tab-body" id="tabBody"></div>
    </aside>
  </main>

  <script id="xray-data" type="application/json">${payload}</script>
  <script>
    const SEVERITIES = ['error', 'warn', 'info'];
    const BASE64_RE = /^[A-Za-z0-9+/=\\s]+$/;

    function sev(v) {
      if (v === 'warning') return 'warn';
      return SEVERITIES.includes(v) ? v : 'info';
    }
    function num(v, fallback) {
      const n = Number(v);
      return Number.isFinite(n) ? n : (fallback === undefined ? 0 : fallback);
    }
    function str(v) {
      return v === undefined || v === null ? '' : String(v);
    }
    function arr(v) {
      return Array.isArray(v) ? v : [];
    }
    function obj(v) {
      return v && typeof v === 'object' && !Array.isArray(v) ? v : {};
    }
    function safeB64(v) {
      return typeof v === 'string' && v.length > 0 && BASE64_RE.test(v) ? v.replace(/\\s+/g, '') : '';
    }
    /** HTML-escape helper (kept for any string that must be embedded as markup; rendering uses textContent). */
    function esc(s) {
      return String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
    }
    function normRect(r) {
      if (!r || typeof r !== 'object') return null;
      return { x: num(r.x), y: num(r.y), width: num(r.width), height: num(r.height) };
    }
    function normAnn(a) {
      const o = obj(a);
      return { kind: str(o.kind), severity: sev(o.severity), selector: str(o.selector), message: str(o.message), rect: normRect(o.rect) };
    }
    function normDecl(d) {
      const o = obj(d);
      return { name: str(o.name), value: str(o.value), overloaded: o.overloaded === true, important: o.important === true };
    }
    function normInspection(d) {
      const o = obj(d);
      const tokens = {};
      for (const [k, v] of Object.entries(obj(o.resolvedTokens))) tokens[str(k)] = str(v);
      return {
        selector: str(o.selector),
        tag: str(o.tag),
        index: num(o.index),
        comment: o.comment === undefined || o.comment === null ? '' : str(o.comment),
        reactStack: arr(o.reactStack).map((f) => ({ component: str(obj(f).component), source: obj(f).source ? str(obj(f).source) : '' })),
        matchedRules: arr(o.matchedRules).map((r) => ({ selector: str(obj(r).selector), declarations: arr(obj(r).declarations).map(normDecl) })),
        resolvedTokens: tokens,
      };
    }
    function normNode(n) {
      const o = obj(n);
      const st = obj(o.styles);
      return {
        tag: str(o.tag), selector: str(o.selector), directText: str(o.directText), className: str(o.className),
        rect: normRect(o.rect) || { x: 0, y: 0, width: 0, height: 0 },
        styles: { fontSize: str(st.fontSize), fontFamily: str(st.fontFamily), display: str(st.display) },
      };
    }
    function normSnapshot(s) {
      if (!s || typeof s !== 'object') return null;
      const vp = obj(s.viewport);
      return {
        title: str(s.title), url: str(s.url), capturedAt: str(s.capturedAt),
        viewport: { width: num(vp.width, 1280) || 1280, height: num(vp.height, 800) || 800 },
        visibleNodeCount: num(s.visibleNodeCount), totalDomCount: num(s.totalDomCount),
        annotations: arr(s.annotations).map(normAnn),
        nodes: arr(s.nodes).map(normNode),
        screenshotBase64: safeB64(s.screenshotBase64),
      };
    }
    function normDiff(d) {
      if (!d || typeof d !== 'object') return null;
      return {
        summary: str(d.summary),
        resolvedAnnotations: arr(d.resolvedAnnotations).map(normAnn),
        newAnnotations: arr(d.newAnnotations).map(normAnn),
        persistingAnnotations: arr(d.persistingAnnotations).map(normAnn),
        layoutChanges: arr(d.layoutChanges).map((c) => ({ kind: str(obj(c).kind), selector: str(obj(c).selector), before: obj(c).before ?? null, after: obj(c).after ?? null })),
      };
    }

    const RAW = JSON.parse(document.getElementById('xray-data').textContent);
    const snap = normSnapshot(RAW.snapshot) || normSnapshot({});
    const diff = normDiff(RAW.diff);
    const beforeSnap = normSnapshot(RAW.beforeSnapshot);
    const pickBundle = RAW.pickBundle && typeof RAW.pickBundle === 'object'
      ? { items: arr(RAW.pickBundle.items).map(normInspection) }
      : null;
    const inspections = arr(RAW.inspections).map(normInspection);

    const state = {
      theme: 'light',
      tab: diff ? 'diff' : 'annotations',
      severity: 'all',
      viewMode: 'annotated',
      selectedIdx: 0,
      domFilter: '',
    };

    const inspectBySelector = new Map();
    for (const item of inspections) inspectBySelector.set(item.selector, item);
    if (pickBundle) {
      for (const item of pickBundle.items) inspectBySelector.set(item.selector, item);
    }

    /** Safe DOM builder: text is always assigned via textContent, attributes via setAttribute. */
    function h(tag, attrs, ...children) {
      const el = document.createElement(tag);
      for (const [k, v] of Object.entries(attrs || {})) {
        if (v === undefined || v === null || v === false) continue;
        if (k === 'class') el.className = String(v);
        else if (k === 'text') el.textContent = String(v);
        else if (k === 'style') {
          for (const [sk, sv] of Object.entries(v)) el.style.setProperty(sk, String(sv));
        } else if (k === 'onclick' || k === 'oninput') el.addEventListener(k.slice(2), v);
        else if (/^(data-[a-z-]+|id|placeholder|value|title|alt|type)$/.test(k)) el.setAttribute(k, String(v));
      }
      for (const c of children.flat()) {
        if (c === null || c === undefined || c === false || c === '') continue;
        el.append(c instanceof Node ? c : document.createTextNode(String(c)));
      }
      return el;
    }
    function screenshotImg(b64) {
      const img = document.createElement('img');
      const clean = safeB64(b64);
      if (clean) img.src = 'data:image/png;base64,' + clean;
      img.alt = 'screenshot';
      return img;
    }
    function pill(cls, text) {
      return h('span', { class: 'pill ' + cls, text });
    }
    function sevPillClass(s) {
      return s === 'error' ? 'err' : s === 'warn' ? 'warn' : '';
    }

    function renderHeader() {
      document.getElementById('pageTitle').textContent = snap.title || 'Untitled';
      document.getElementById('pageMeta').textContent =
        snap.url + ' · ' + snap.viewport.width + '×' + snap.viewport.height +
        ' · 可见节点 ' + snap.visibleNodeCount + '/' + snap.totalDomCount + ' · ' + snap.capturedAt;

      const errCount = snap.annotations.filter((a) => a.severity === 'error').length;
      const warnCount = snap.annotations.filter((a) => a.severity === 'warn').length;
      const infoCount = snap.annotations.filter((a) => a.severity === 'info').length;

      const themeBtn = h('button', {
        class: 'pill',
        id: 'themeBtn',
        text: state.theme === 'light' ? '深色主题' : '浅色主题',
        onclick: () => {
          state.theme = state.theme === 'light' ? 'dark' : 'light';
          document.documentElement.setAttribute('data-theme', state.theme);
          renderHeader();
        },
      });
      document.getElementById('summaryBadges').replaceChildren(
        pill('err', '错误 ' + errCount),
        pill('warn', '警告 ' + warnCount),
        pill('', '提示 ' + infoCount),
        diff ? pill('ok', '已解决 ' + diff.resolvedAnnotations.length) : null,
        themeBtn,
      );
    }

    function filteredAnnotations() {
      return snap.annotations.filter((a) => state.severity === 'all' || a.severity === state.severity);
    }

    function renderStage() {
      const labels = { all: '全部标注', error: '仅错误', warn: '仅警告', info: '仅提示' };
      document.getElementById('severityFilters').replaceChildren(
        ...['all', 'error', 'warn', 'info'].map((s) =>
          h('button', {
            class: 'pill ' + (state.severity === s ? 'active' : ''),
            'data-sev': s,
            text: labels[s],
            onclick: () => { state.severity = s; state.selectedIdx = 0; renderAll(); },
          }),
        ),
      );

      const modes = diff && beforeSnap && beforeSnap.screenshotBase64
        ? [['annotated', '当前标注图'], ['side-by-side', '改前/改后对比']]
        : [['annotated', '当前标注图'], ['raw', '纯净原图']];
      document.getElementById('viewModes').replaceChildren(
        ...modes.map(([k, label]) =>
          h('button', {
            class: 'pill ' + (state.viewMode === k ? 'active' : ''),
            'data-mode': k,
            text: label,
            onclick: () => { state.viewMode = k; renderStage(); },
          }),
        ),
      );

      const stage = document.getElementById('stageContainer');
      if (state.viewMode === 'side-by-side' && beforeSnap && beforeSnap.screenshotBase64) {
        stage.replaceChildren(
          h('div', { class: 'diff-grid' },
            h('div', { class: 'diff-card' }, h('h4', { text: 'Before（改前）· 标注 ' + beforeSnap.annotations.length + ' 项' }), screenshotImg(beforeSnap.screenshotBase64)),
            h('div', { class: 'diff-card' }, h('h4', { text: 'After（改后）· 标注 ' + snap.annotations.length + ' 项' }), screenshotImg(snap.screenshotBase64)),
          ),
        );
        return;
      }

      if (!snap.screenshotBase64) {
        stage.replaceChildren(h('div', { class: 'card', text: '当前快照未包含截图（--no-screenshot）。' }));
        return;
      }

      const anns = filteredAnnotations();
      const vw = snap.viewport.width || 1280;
      const vh = snap.viewport.height || 800;
      const boxes = state.viewMode === 'annotated'
        ? anns.map((a, idx) => {
            if (!a.rect || (a.rect.width === 0 && a.rect.height === 0)) return null;
            const left = (a.rect.x / vw) * 100;
            const top = (a.rect.y / vh) * 100;
            const width = Math.max(0.4, (a.rect.width / vw) * 100);
            const height = Math.max(0.4, (a.rect.height / vh) * 100);
            return h('div', {
              class: 'overlay-box ' + a.severity + (idx === state.selectedIdx ? ' selected' : ''),
              'data-idx': idx,
              style: { left: left + '%', top: top + '%', width: width + '%', height: height + '%' },
              onclick: () => { state.selectedIdx = idx; state.tab = 'annotations'; renderAll(); },
            }, h('span', { class: 'overlay-tag' }, '#' + (idx + 1), h('span', { class: 'tag-text', text: a.kind })));
          })
        : [];

      stage.replaceChildren(
        h('div', { class: 'stage-wrap' }, h('div', { class: 'stage' }, screenshotImg(snap.screenshotBase64), ...boxes)),
      );
    }

    function renderInspectionBlock(detail) {
      if (!detail) return null;
      const section = h('div', { class: 'detail-section' });
      if (detail.reactStack.length) {
        section.append(
          h('div', { class: 'detail-title', text: 'React 组件源码栈' }),
          ...detail.reactStack.slice(0, 6).map((f) =>
            h('div', { class: 'code-line', text: '<' + f.component + ' />' + (f.source ? ' · ' + f.source : '') }),
          ),
        );
      }
      if (detail.matchedRules.length) {
        section.append(
          h('div', { class: 'detail-title', style: { 'margin-top': '8px' }, text: 'CSS 层叠规则（划掉为被覆盖）' }),
          ...detail.matchedRules.slice(0, 5).map((r) =>
            h('div', { class: 'code-line' },
              h('b', { text: r.selector }),
              ...r.declarations.slice(0, 5).map((d) =>
                h('div', { class: 'decl ' + (d.overloaded ? 'overloaded' : ''), text: d.name + ': ' + d.value + (d.important ? ' !important' : '') }),
              ),
            ),
          ),
        );
      }
      const tokenEntries = Object.entries(detail.resolvedTokens);
      if (tokenEntries.length) {
        section.append(
          h('div', { class: 'detail-title', style: { 'margin-top': '8px' }, text: 'Design Tokens' }),
          h('div', { class: 'code-line' }, ...tokenEntries.map(([k, v]) => h('div', { text: k + ': ' + v }))),
        );
      }
      return section;
    }

    function copyText(text, btn) {
      navigator.clipboard?.writeText(text).then(() => {
        const prev = btn.textContent;
        btn.textContent = '已复制 √';
        setTimeout(() => (btn.textContent = prev), 1200);
      });
    }

    function renderTabs() {
      const tabs = [
        ['annotations', '问题标注 (' + snap.annotations.length + ')'],
        ['dom', '全量节点 (' + snap.visibleNodeCount + ')'],
        ...(pickBundle ? [['pick', '人工点选 (' + pickBundle.items.length + ')']] : []),
        ...(diff ? [['diff', '回归 Diff']] : []),
      ];
      document.getElementById('tabsBar').replaceChildren(
        ...tabs.map(([k, label]) =>
          h('button', {
            class: 'tab ' + (state.tab === k ? 'active' : ''),
            'data-tab': k,
            text: label,
            onclick: () => { state.tab = k; renderTabs(); renderTabBody(); },
          }),
        ),
      );
    }

    function buildPrompt(a) {
      const d = inspectBySelector.get(a.selector);
      return [
        '请修复以下前端问题：',
        '- 类型: ' + a.kind + ' (' + a.severity + ')',
        '- 描述: ' + a.message,
        '- 选择器: ' + a.selector,
        a.rect ? '- 位置尺寸: ' + JSON.stringify(a.rect) : '',
        d && d.reactStack.length ? '- React组件: ' + d.reactStack.map((f) => f.component + (f.source ? '(' + f.source + ')' : '')).join(' <- ') : '',
      ].filter(Boolean).join(String.fromCharCode(10));
    }

    function renderTabBody() {
      const body = document.getElementById('tabBody');
      if (state.tab === 'annotations') {
        const anns = filteredAnnotations();
        if (!anns.length) {
          body.replaceChildren(h('div', { class: 'card', text: '当前筛选条件下无标注问题（可切换全量节点检查）。' }));
          return;
        }
        body.replaceChildren(
          ...anns.map((a, idx) => {
            const rectText = a.rect ? 'x:' + a.rect.x + ' y:' + a.rect.y + ' w:' + a.rect.width + ' h:' + a.rect.height : '';
            const copyBtn = h('button', { class: 'btn-copy', 'data-copy-idx': idx, text: '复制提示词' });
            copyBtn.addEventListener('click', (e) => { e.stopPropagation(); copyText(buildPrompt(a), copyBtn); });
            return h('div', {
              class: idx === state.selectedIdx ? 'card selected' : 'card',
              'data-idx': idx,
              onclick: (e) => {
                if (e.target.closest && e.target.closest('button')) return;
                state.selectedIdx = idx;
                renderAll();
              },
            },
              h('div', { class: 'card-head' },
                h('span', { class: 'kind', text: '#' + (idx + 1) + ' ' + a.kind }),
                h('span', { style: { display: 'flex', gap: '6px', 'align-items': 'center' } },
                  h('span', { class: 'pill ' + sevPillClass(a.severity), text: a.severity }),
                  copyBtn,
                ),
              ),
              h('div', { class: 'msg', text: a.message }),
              h('div', { class: 'code-line', text: a.selector + (rectText ? ' · ' + rectText : '') }),
              idx === state.selectedIdx ? renderInspectionBlock(inspectBySelector.get(a.selector)) : null,
            );
          }),
        );
        return;
      }

      if (state.tab === 'dom') {
        const q = state.domFilter.trim().toLowerCase();
        const nodes = q
          ? snap.nodes.filter((n) => n.selector.toLowerCase().includes(q) || n.directText.toLowerCase().includes(q) || n.className.toLowerCase().includes(q))
          : snap.nodes;
        const input = h('input', { class: 'search-input', id: 'domSearch', placeholder: '过滤 selector / 文本 / className…' });
        input.value = state.domFilter;
        input.addEventListener('input', () => { state.domFilter = input.value; renderTabBody(); const next = document.getElementById('domSearch'); if (next) next.focus(); });
        body.replaceChildren(
          input,
          ...nodes.slice(0, 150).map((n) =>
            h('div', { class: 'card' },
              h('div', { class: 'card-head' },
                h('span', { class: 'kind', text: '<' + n.tag + '>' }),
                h('span', { class: 'meta-sub', text: Math.round(n.rect.width) + '×' + Math.round(n.rect.height) + ' @ ' + Math.round(n.rect.x) + ',' + Math.round(n.rect.y) }),
              ),
              n.directText ? h('div', { class: 'msg', text: '"' + n.directText + '"' }) : null,
              h('div', { class: 'code-line' },
                h('div', { text: n.selector }),
                h('div', { text: 'font: ' + n.styles.fontSize + ' ' + n.styles.fontFamily.split(',')[0] + ' · display: ' + n.styles.display }),
              ),
            ),
          ),
        );
        return;
      }

      if (state.tab === 'pick' && pickBundle) {
        body.replaceChildren(
          ...pickBundle.items.map((it) =>
            h('div', { class: 'card' },
              h('div', { class: 'card-head' }, h('span', { class: 'kind', text: '#' + it.index + ' <' + it.tag + '>' })),
              it.comment ? h('div', { class: 'msg', text: '用户备注: ' + it.comment }) : null,
              h('div', { class: 'code-line', text: it.selector }),
              renderInspectionBlock(it),
            ),
          ),
        );
        return;
      }

      if (state.tab === 'diff' && diff) {
        body.replaceChildren(
          h('div', { class: 'card' }, h('div', { class: 'kind', text: diff.summary })),
          ...diff.resolvedAnnotations.map((a) =>
            h('div', { class: 'card' }, pill('ok', '已解决'), ' ', h('b', { text: a.kind }), h('div', { class: 'msg', text: a.message })),
          ),
          ...diff.newAnnotations.map((a) =>
            h('div', { class: 'card' }, pill('err', '新增回归'), ' ', h('b', { text: a.kind }), h('div', { class: 'msg', text: a.message })),
          ),
          ...diff.layoutChanges.slice(0, 60).map((c) =>
            h('div', { class: 'card' },
              h('div', { class: 'card-head' }, h('span', { class: 'kind', text: c.kind })),
              h('div', { class: 'code-line' },
                h('div', { text: c.selector }),
                h('div', { text: 'before: ' + JSON.stringify(c.before) }),
                h('div', { text: 'after: ' + JSON.stringify(c.after) }),
              ),
            ),
          ),
        );
      }
    }

    function renderAll() {
      renderHeader();
      renderStage();
      renderTabs();
      renderTabBody();
    }

    renderAll();
  </script>
</body>
</html>`;
}
