/**
 * Shared in-page helpers injected via Runtime.evaluate to produce stable selectors
 * and pierce open Shadow DOM boundaries using `>>>`.
 */
export const BROWSER_SELECTOR_HELPER = `
function __xrayBuildLocalSelector(el, maxDepth) {
  const parts = [];
  let cur = el;
  let depth = 0;
  while (cur && cur.nodeType === 1 && depth < maxDepth) {
    let part = cur.tagName.toLowerCase();
    if (cur.id) {
      parts.unshift('#' + CSS.escape(cur.id));
      break;
    }
    // Direct children of a ShadowRoot have no parentElement; use the ShadowRoot's children instead.
    const parentNode = cur.parentElement || (cur.parentNode && cur.parentNode.nodeType === 11 ? cur.parentNode : null);
    if (parentNode) {
      const sameTag = [...parentNode.children].filter((c) => c.tagName === cur.tagName);
      if (sameTag.length > 1) {
        part += ':nth-of-type(' + (sameTag.indexOf(cur) + 1) + ')';
      }
    }
    parts.unshift(part);
    cur = cur.parentElement;
    depth++;
  }
  return parts.join(' > ');
}

function buildSelector(el) {
  if (!el || el.nodeType !== 1) return '';
  const root = el.getRootNode ? el.getRootNode() : document;
  const host = root && root.nodeType === 11 && root.host ? root.host : null;
  const prefix = host ? buildSelector(host) + ' >>> ' : '';
  if (el.id) {
    const idSel = prefix + '#' + CSS.escape(el.id);
    if (queryDeepSelector(idSel) === el) return idSel;
  }
  let best = '';
  for (const maxDepth of [6, 64]) {
    const sel = prefix + __xrayBuildLocalSelector(el, maxDepth);
    if (!best) best = sel;
    if (queryDeepSelector(sel) === el) return sel;
  }
  return best;
}

function __xrayQueryInScope(scope, segment) {
  if (!scope || scope.nodeType !== 11) return scope.querySelector(segment);
  // Inside a ShadowRoot, ':scope >' cannot anchor a selector to the root's direct children,
  // so prefer the match whose top-most compound sits directly under the ShadowRoot.
  const all = scope.querySelectorAll(segment);
  if (all.length <= 1 || segment.charAt(0) === '#') return all[0] || null;
  const hops = segment.split(' > ').length - 1;
  for (const candidate of all) {
    let anchor = candidate;
    for (let i = 0; i < hops && anchor; i++) anchor = anchor.parentElement;
    if (anchor && anchor.parentNode === scope) return candidate;
  }
  return all[0];
}

function queryDeepSelector(selector) {
  if (!selector || typeof selector !== 'string') return null;
  const segments = selector.split(' >>> ').map((s) => s.trim()).filter(Boolean);
  if (segments.length === 0) return null;
  let scope = document;
  let found = null;
  for (let i = 0; i < segments.length; i++) {
    try {
      found = __xrayQueryInScope(scope, segments[i]);
    } catch (_) {
      return null;
    }
    if (!found) return null;
    if (i < segments.length - 1) {
      if (!found.shadowRoot) return null;
      scope = found.shadowRoot;
    }
  }
  return found;
}

function deepElementFromPoint(x, y) {
  let el = document.elementFromPoint(x, y);
  while (el && el.shadowRoot && el.shadowRoot.elementFromPoint) {
    const inner = el.shadowRoot.elementFromPoint(x, y);
    if (!inner || inner === el) break;
    el = inner;
  }
  return el;
}
`;

export function buildClickSelectorExpression(selector: string): string {
  return `(() => {
    ${BROWSER_SELECTOR_HELPER}
    const el = queryDeepSelector(${JSON.stringify(selector)});
    if (!el) throw new Error('Element not found: ' + ${JSON.stringify(selector)});
    el.click();
    return 'clicked';
  })()`;
}
