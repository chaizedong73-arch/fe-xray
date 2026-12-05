import type { CdpClient } from '../cdp/client.js';
import type { RawDomSnapshotNode, SnapshotReport } from '../types.js';
import { computeAnnotations } from './annotations.js';
import { BROWSER_SELECTOR_HELPER } from './dom-helpers.js';

export interface SnapshotOptions {
  /** Optional CSS selector to scope DOM inspection (defaults to full document). */
  scope?: string;
  /** Default true: full-fidelity visual verification always captures screenshot unless disabled. */
  includeScreenshot?: boolean;
}

interface RawCollectResult {
  url: string;
  title: string;
  viewport: { width: number; height: number; devicePixelRatio: number };
  totalDomCount: number;
  nodes: RawDomSnapshotNode[];
}

function buildCollectExpression(scopeSelector?: string): string {
  return `(() => {
    ${BROWSER_SELECTOR_HELPER}
    const rootEl = ${scopeSelector ? `queryDeepSelector(${JSON.stringify(scopeSelector)})` : 'document.documentElement'};
    if (!rootEl) throw new Error('Scope selector matched no element');
    const visibleEls = [];
    const elToIndex = new Map();
    const walkList = [];
    function collectTree(node) {
      if (!node || node.nodeType !== 1) return;
      if (node.id === '__fe_xray_picker_host') return;
      walkList.push(node);
      if (node.shadowRoot) {
        for (const child of node.shadowRoot.children) collectTree(child);
      }
      for (const child of node.children) collectTree(child);
    }
    collectTree(rootEl);

    const interactiveTags = new Set(['BUTTON', 'A', 'INPUT', 'SELECT', 'TEXTAREA', 'SUMMARY']);
    for (const el of walkList) {
      const st = getComputedStyle(el);
      if (st.display === 'none' || st.visibility === 'hidden') continue;
      const r = el.getBoundingClientRect();
      const tag = el.tagName;
      const role = el.getAttribute('role') || undefined;
      const isInteractive = interactiveTags.has(tag) || role === 'button' || role === 'link' || el.hasAttribute('tabindex');
      if (r.width === 0 && r.height === 0 && !isInteractive) continue;

      const idx = visibleEls.length;
      elToIndex.set(el, idx);
      let parentId = null;
      let p = el.parentElement || (el.getRootNode && el.getRootNode().host) || null;
      while (p) {
        if (elToIndex.has(p)) { parentId = elToIndex.get(p); break; }
        p = p.parentElement || (p.getRootNode && p.getRootNode().host) || null;
      }

      const directText = [...el.childNodes]
        .filter((n) => n.nodeType === 3)
        .map((n) => n.textContent.trim())
        .filter(Boolean)
        .join(' ');

      visibleEls.push({
        id: idx,
        parentId,
        tag: tag.toLowerCase(),
        domId: el.id || undefined,
        className: typeof el.className === 'string' ? el.className : '',
        role,
        ariaLabel: el.getAttribute('aria-label') || undefined,
        text: (el.innerText || el.textContent || '').trim().replace(/\\s+/g, ' ').slice(0, 140),
        directText: directText.slice(0, 140),
        selector: buildSelector(el),
        rect: {
          x: Math.round(r.x * 10) / 10,
          y: Math.round(r.y * 10) / 10,
          width: Math.round(r.width * 10) / 10,
          height: Math.round(r.height * 10) / 10,
        },
        scrollWidth: el.scrollWidth,
        clientWidth: el.clientWidth,
        scrollHeight: el.scrollHeight,
        clientHeight: el.clientHeight,
        isInteractive,
        isBrokenImage: tag === 'IMG' ? (!el.complete || el.naturalWidth === 0) : undefined,
        styles: {
          display: st.display,
          position: st.position,
          overflow: st.overflow,
          overflowX: st.overflowX,
          overflowY: st.overflowY,
          fontSize: st.fontSize,
          lineHeight: st.lineHeight,
          fontFamily: st.fontFamily,
          color: st.color,
          backgroundColor: st.backgroundColor,
          padding: st.padding,
          margin: st.margin,
          gap: st.gap,
          zIndex: st.zIndex,
          opacity: st.opacity,
          whiteSpace: st.whiteSpace,
        },
      });
    }

    return {
      url: location.href,
      title: document.title,
      viewport: {
        width: window.innerWidth,
        height: window.innerHeight,
        devicePixelRatio: window.devicePixelRatio || 1,
      },
      totalDomCount: walkList.length,
      nodes: visibleEls,
    };
  })()`;
}

export async function captureSnapshot(
  cdp: CdpClient,
  options: SnapshotOptions = {},
): Promise<SnapshotReport> {
  const includeScreenshot = options.includeScreenshot !== false;
  const raw = await cdp.evaluate<RawCollectResult>(buildCollectExpression(options.scope));
  const runtimeErrors = cdp.getRuntimeLogs();
  const annotations = computeAnnotations(raw.nodes, raw.viewport, runtimeErrors);

  let screenshotBase64: string | undefined;
  if (includeScreenshot) {
    const shot = await cdp.send<{ data: string }>('Page.captureScreenshot', { format: 'png' });
    screenshotBase64 = shot.data;
  }

  return {
    capturedAt: new Date().toISOString(),
    url: raw.url,
    title: raw.title,
    viewport: raw.viewport,
    totalDomCount: raw.totalDomCount,
    visibleNodeCount: raw.nodes.length,
    nodes: raw.nodes,
    annotations,
    runtimeErrors,
    screenshotBase64,
  };
}
