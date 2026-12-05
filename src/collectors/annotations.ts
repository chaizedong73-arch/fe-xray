import type { BoundingRect, RawDomSnapshotNode, RuntimeLogEntry, UiAnnotation } from '../types.js';

function intersectionArea(a: BoundingRect, b: BoundingRect): number {
  const x1 = Math.max(a.x, b.x);
  const y1 = Math.max(a.y, b.y);
  const x2 = Math.min(a.x + a.width, b.x + b.width);
  const y2 = Math.min(a.y + a.height, b.y + b.height);
  if (x2 <= x1 || y2 <= y1) return 0;
  return (x2 - x1) * (y2 - y1);
}

function parsePx(raw: string): number {
  const n = Number.parseFloat(raw);
  return Number.isFinite(n) ? n : 0;
}

const SVG_SHAPE_TAGS = new Set([
  'path',
  'circle',
  'rect',
  'line',
  'polyline',
  'polygon',
  'ellipse',
  'g',
  'defs',
  'use',
]);

function isVisuallyHiddenSrOnly(node: RawDomSnapshotNode): boolean {
  return (
    node.rect.width <= 1 &&
    node.rect.height <= 1 &&
    node.styles.position === 'absolute' &&
    node.styles.overflowX === 'hidden'
  );
}

/**
 * Computes non-destructive visual/layout annotations on top of full DOM nodes.
 * Annotations highlight probable bugs without dropping or hiding any raw snapshot data.
 */
export function computeAnnotations(
  nodes: RawDomSnapshotNode[],
  viewport: { width: number; height: number },
  runtimeLogs: RuntimeLogEntry[] = [],
): UiAnnotation[] {
  const annotations: UiAnnotation[] = [];

  for (const log of runtimeLogs) {
    if (log.level === 'error' || log.level === 'exception') {
      annotations.push({
        kind: 'runtime-error',
        severity: 'error',
        selector: 'window',
        message: log.text.slice(0, 300),
      });
    }
  }

  // Group siblings by parentId to detect unexpected collisions/clipping between peers.
  const byParent = new Map<number | null, RawDomSnapshotNode[]>();
  for (const node of nodes) {
    const group = byParent.get(node.parentId) ?? [];
    group.push(node);
    byParent.set(node.parentId, group);
  }

  for (const node of nodes) {
    const { rect, styles } = node;
    if (SVG_SHAPE_TAGS.has(node.tag) || isVisuallyHiddenSrOnly(node)) continue;

    if (node.isBrokenImage) {
      annotations.push({
        kind: 'broken-image',
        severity: 'error',
        selector: node.selector,
        message: 'Image failed to load (naturalWidth === 0)',
        rect,
      });
    }

    if (node.isInteractive && (rect.width === 0 || rect.height === 0)) {
      annotations.push({
        kind: 'zero-size-interactive',
        severity: 'error',
        selector: node.selector,
        message: `Interactive <${node.tag}> has zero rendered area (${rect.width}x${rect.height})`,
        rect,
      });
    }

    if (
      node.scrollWidth > node.clientWidth + 2 &&
      styles.overflowX !== 'visible' &&
      styles.overflowX !== 'auto' &&
      styles.overflowX !== 'scroll'
    ) {
      annotations.push({
        kind: 'horizontal-overflow',
        severity: 'warn',
        selector: node.selector,
        message: `Horizontal clip/overflow: scrollWidth=${node.scrollWidth} > clientWidth=${node.clientWidth}`,
        rect,
        details: { scrollWidth: node.scrollWidth, clientWidth: node.clientWidth },
      });
    }

    if (
      node.scrollHeight > node.clientHeight + 2 &&
      styles.overflowY !== 'visible' &&
      styles.overflowY !== 'auto' &&
      styles.overflowY !== 'scroll'
    ) {
      annotations.push({
        kind: 'vertical-clip',
        severity: 'warn',
        selector: node.selector,
        message: `Vertical clip: scrollHeight=${node.scrollHeight} > clientHeight=${node.clientHeight}`,
        rect,
        details: { scrollHeight: node.scrollHeight, clientHeight: node.clientHeight },
      });
    }

    if (
      rect.width > 0 &&
      rect.height > 0 &&
      (rect.x + rect.width > viewport.width + 2 || rect.y + rect.height > viewport.height + 2) &&
      styles.position !== 'fixed'
    ) {
      annotations.push({
        kind: 'viewport-overflow',
        severity: 'info',
        selector: node.selector,
        message: `Element extends beyond viewport (${Math.round(rect.x + rect.width)}x${Math.round(rect.y + rect.height)} vs ${viewport.width}x${viewport.height})`,
        rect,
      });
    }

    const fontSize = parsePx(styles.fontSize);
    const lineHeight = parsePx(styles.lineHeight) || fontSize * 1.4;

    if (fontSize > 0 && fontSize < 12 && node.directText.length > 0) {
      annotations.push({
        kind: 'small-font',
        severity: 'warn',
        selector: node.selector,
        message: `Small text (${styles.fontSize}): "${node.directText.slice(0, 30)}"`,
        rect,
      });
    }

    const lowerFamily = styles.fontFamily.toLowerCase();
    if (node.directText.length > 0 && (lowerFamily.includes('simsun') || lowerFamily.includes('宋体'))) {
      annotations.push({
        kind: 'font-fallback',
        severity: 'warn',
        selector: node.selector,
        message: `Fallback to jagged SimSun/宋体 font detected (${styles.fontFamily})`,
        rect,
      });
    }

    // Short label wrapping unexpectedly (e.g. a 2-8 char brand title or button wrapping vertically).
    if (
      node.directText.length > 0 &&
      node.directText.length <= 10 &&
      !node.directText.includes('\n') &&
      styles.whiteSpace !== 'pre' &&
      lineHeight > 0 &&
      rect.height >= lineHeight * 1.8 &&
      rect.width < 96 &&
      node.tag !== 'svg'
    ) {
      annotations.push({
        kind: 'unexpected-wrap',
        severity: 'warn',
        selector: node.selector,
        message: `Short label "${node.directText}" likely wrapped onto multiple lines (height=${Math.round(rect.height)}px, lineHeight=${Math.round(lineHeight)}px, width=${Math.round(rect.width)}px)`,
        rect,
      });
    }

    if (node.isInteractive && node.text.length === 0 && !node.ariaLabel) {
      annotations.push({
        kind: 'missing-a11y-label',
        severity: 'info',
        selector: node.selector,
        message: `Interactive <${node.tag}> has no visible text or aria-label`,
        rect,
      });
    }
  }

  // Sibling bounding-box overlap detection (catches clipped Logos/headers covered by next sibling).
  for (const siblings of byParent.values()) {
    if (siblings.length < 2) continue;
    for (let i = 0; i < siblings.length; i++) {
      const a = siblings[i]!;
      if (SVG_SHAPE_TAGS.has(a.tag) || isVisuallyHiddenSrOnly(a)) continue;
      const areaA = a.rect.width * a.rect.height;
      if (areaA <= 0) continue;
      for (let j = i + 1; j < siblings.length; j++) {
        const b = siblings[j]!;
        if (SVG_SHAPE_TAGS.has(b.tag) || isVisuallyHiddenSrOnly(b)) continue;
        const areaB = b.rect.width * b.rect.height;
        if (areaB <= 0) continue;
        // Skip intentionally positioned overlays/toasts/menus.
        if (a.styles.position === 'fixed' || b.styles.position === 'fixed') continue;
        if (a.styles.position === 'absolute' || b.styles.position === 'absolute') continue;
        const overlap = intersectionArea(a.rect, b.rect);
        if (overlap <= 0) continue;
        const ratio = overlap / Math.min(areaA, areaB);
        if (ratio >= 0.12) {
          annotations.push({
            kind: 'sibling-overlap',
            severity: 'error',
            selector: a.selector,
            message: `Sibling layout overlap (${Math.round(ratio * 100)}%): ${a.selector} collides with ${b.selector}`,
            rect: a.rect,
            details: { otherSelector: b.selector, overlapRatio: Number(ratio.toFixed(2)) },
          });
        }
      }
    }
  }

  return annotations;
}
