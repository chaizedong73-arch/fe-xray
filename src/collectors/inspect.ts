import type { CdpClient } from '../cdp/client.js';
import type {
  BoundingRect,
  ElementInspection,
  PickBundleResult,
  PickQueueItem,
  QueuedElementInspection,
} from '../types.js';
import { inspectCssCascade } from './css-cascade.js';
import { BROWSER_SELECTOR_HELPER } from './dom-helpers.js';
import { inspectReactFiber } from './react-fiber.js';

export interface InspectOptions {
  selector?: string;
  point?: { x: number; y: number };
  includeScreenshot?: boolean;
}

interface ElementMeta {
  selector: string;
  tag: string;
  rect: BoundingRect;
  text: string;
}

/** Parse a CLI coordinate flag, rejecting NaN / Infinity / non-numeric input. */
export function parseCoordinate(raw: string | boolean | undefined, name: string): number | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw !== 'string' || raw.trim() === '') {
    throw new Error(`--${name} requires a finite number`);
  }
  const value = Number(raw);
  if (!Number.isFinite(value)) {
    throw new Error(`--${name} must be a finite number (got "${raw}")`);
  }
  return value;
}

export async function resolveSelectorAtPoint(cdp: CdpClient, x: number, y: number): Promise<string> {
  if (typeof x !== 'number' || typeof y !== 'number' || !Number.isFinite(x) || !Number.isFinite(y)) {
    throw new Error(`Invalid inspection point (${String(x)}, ${String(y)}): coordinates must be finite numbers`);
  }
  const selector = await cdp.evaluate<string | null>(`(() => {
    ${BROWSER_SELECTOR_HELPER}
    const el = deepElementFromPoint(${JSON.stringify(x)}, ${JSON.stringify(y)});
    if (!el) return null;
    return buildSelector(el);
  })()`);
  if (!selector) throw new Error(`No element found at (${x}, ${y})`);
  return selector;
}

export async function inspectElement(
  cdp: CdpClient,
  options: InspectOptions,
): Promise<ElementInspection> {
  let selector = options.selector;
  if (!selector && options.point) {
    selector = await resolveSelectorAtPoint(cdp, options.point.x, options.point.y);
  }
  if (!selector) {
    throw new Error('inspectElement requires either selector or point');
  }

  const meta = await cdp.evaluate<ElementMeta | null>(`(() => {
    ${BROWSER_SELECTOR_HELPER}
    const el = queryDeepSelector(${JSON.stringify(selector)});
    if (!el) return null;
    const r = el.getBoundingClientRect();
    return {
      selector: ${JSON.stringify(selector)},
      tag: el.tagName.toLowerCase(),
      rect: { x: Math.round(r.x), y: Math.round(r.y), width: Math.round(r.width), height: Math.round(r.height) },
      text: (el.innerText || el.textContent || '').trim().replace(/\\s+/g, ' ').slice(0, 300),
    };
  })()`);
  if (!meta) throw new Error(`Selector matched no element: ${selector}`);

  const [cascade, reactStack] = await Promise.all([
    inspectCssCascade(cdp, selector),
    inspectReactFiber(cdp, selector),
  ]);

  let screenshotBase64: string | undefined;
  if (options.includeScreenshot !== false && meta.rect.width > 0 && meta.rect.height > 0) {
    const pad = 16;
    const shot = await cdp.send<{ data: string }>('Page.captureScreenshot', {
      format: 'png',
      clip: {
        x: Math.max(0, meta.rect.x - pad),
        y: Math.max(0, meta.rect.y - pad),
        width: meta.rect.width + pad * 2,
        height: meta.rect.height + pad * 2,
        scale: 1,
      },
    });
    screenshotBase64 = shot.data;
  }

  return {
    selector: meta.selector,
    tag: meta.tag,
    rect: meta.rect,
    text: meta.text,
    computedStyles: cascade.computedStyles,
    resolvedTokens: cascade.resolvedTokens,
    matchedRules: cascade.matchedRules,
    reactStack,
    screenshotBase64,
  };
}

export async function inspectPickQueue(
  cdp: CdpClient,
  items: PickQueueItem[],
  includeScreenshot = true,
): Promise<PickBundleResult> {
  const pageInfo = await cdp.evaluate<{ url: string; title: string }>(
    `({ url: location.href, title: document.title })`,
  );
  const inspected: QueuedElementInspection[] = [];
  // Picked items come from the page world (untrusted): never reuse their `index` (it feeds
  // artifact filenames like pick-<index>.png) and require string selectors / comments.
  const list = Array.isArray(items) ? items : [];
  for (let i = 0; i < list.length; i++) {
    const item = list[i] as Partial<PickQueueItem> | undefined;
    if (!item || typeof item.selector !== 'string' || item.selector.length === 0) {
      throw new Error(`Invalid pick queue item at position ${i + 1}: selector must be a non-empty string`);
    }
    const detail = await inspectElement(cdp, {
      selector: item.selector,
      includeScreenshot,
    });
    inspected.push({
      ...detail,
      index: i + 1,
      comment: typeof item.comment === 'string' ? item.comment : undefined,
    });
  }
  return {
    capturedAt: new Date().toISOString(),
    url: pageInfo.url,
    title: pageInfo.title,
    items: inspected,
  };
}
