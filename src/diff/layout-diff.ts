import type { RawDomSnapshotNode, SnapshotReport, UiAnnotation, UiDiffChange, UiDiffResult } from '../types.js';

/** Identity normalization: collapse whitespace only (case and full length are preserved). */
function normalizeText(value: unknown): string {
  return String(value ?? '')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Stable identity for an annotation. Besides `kind + selector` it includes per-kind identity
 * fields so distinct issues on the same selector (e.g. two different runtime errors on `window`,
 * or overlaps with two different siblings) are never collapsed into one.
 */
export function annotationIdentity(a: UiAnnotation): string {
  const base = `${a.kind}::${a.selector}`;
  const details = (a.details ?? {}) as Record<string, unknown>;
  switch (a.kind) {
    case 'runtime-error': {
      const source = details.source ?? details.url ?? '';
      return `${base}::${normalizeText(a.message)}::${normalizeText(source)}`;
    }
    case 'sibling-overlap': {
      const other = String(details.otherSelector ?? '');
      const pair = [a.selector, other].sort().join('<->');
      return `${a.kind}::${pair}`;
    }
    case 'font-fallback':
    case 'broken-image':
    case 'missing-a11y-label':
      return `${base}::${normalizeText(a.message)}`;
    default:
      return base;
  }
}

function groupByIdentity(list: UiAnnotation[]): Map<string, UiAnnotation[]> {
  const map = new Map<string, UiAnnotation[]>();
  for (const a of list) {
    const key = annotationIdentity(a);
    const bucket = map.get(key);
    if (bucket) bucket.push(a);
    else map.set(key, [a]);
  }
  return map;
}

function movedOrResized(before: RawDomSnapshotNode, after: RawDomSnapshotNode, thresholdPx = 2): UiDiffChange | null {
  const dx = Math.abs(after.rect.x - before.rect.x);
  const dy = Math.abs(after.rect.y - before.rect.y);
  const dw = Math.abs(after.rect.width - before.rect.width);
  const dh = Math.abs(after.rect.height - before.rect.height);

  if (dw > thresholdPx || dh > thresholdPx) {
    return {
      selector: after.selector,
      kind: 'resized',
      before: { rect: before.rect },
      after: { rect: after.rect },
    };
  }
  if (dx > thresholdPx || dy > thresholdPx) {
    return {
      selector: after.selector,
      kind: 'moved',
      before: { rect: before.rect },
      after: { rect: after.rect },
    };
  }
  return null;
}

export function diffSnapshots(before: SnapshotReport, after: SnapshotReport): UiDiffResult {
  const beforeAnns = groupByIdentity(before.annotations ?? []);
  const afterAnns = groupByIdentity(after.annotations ?? []);

  const resolvedAnnotations: UiAnnotation[] = [];
  const persistingAnnotations: UiAnnotation[] = [];
  const newAnnotations: UiAnnotation[] = [];

  // Multiset comparison: duplicate counts are preserved (2 identical errors -> 1 means 1 resolved).
  for (const [k, bList] of beforeAnns) {
    const aList = afterAnns.get(k) ?? [];
    const common = Math.min(bList.length, aList.length);
    persistingAnnotations.push(...aList.slice(0, common));
    resolvedAnnotations.push(...bList.slice(common));
  }
  for (const [k, aList] of afterAnns) {
    const bCount = beforeAnns.get(k)?.length ?? 0;
    if (aList.length > bCount) newAnnotations.push(...aList.slice(bCount));
  }

  const beforeNodes = new Map<string, RawDomSnapshotNode>();
  for (const n of before.nodes) {
    if (!beforeNodes.has(n.selector)) beforeNodes.set(n.selector, n);
  }
  const afterNodes = new Map<string, RawDomSnapshotNode>();
  for (const n of after.nodes) {
    if (!afterNodes.has(n.selector)) afterNodes.set(n.selector, n);
  }

  const layoutChanges: UiDiffChange[] = [];

  for (const [sel, bNode] of beforeNodes) {
    const aNode = afterNodes.get(sel);
    if (!aNode) {
      layoutChanges.push({ selector: sel, kind: 'removed', before: { text: bNode.directText, rect: bNode.rect } });
      continue;
    }
    const geo = movedOrResized(bNode, aNode);
    if (geo) layoutChanges.push(geo);
    if (bNode.directText !== aNode.directText) {
      layoutChanges.push({
        selector: sel,
        kind: 'text-changed',
        before: { text: bNode.directText },
        after: { text: aNode.directText },
      });
    }
    if (
      bNode.styles.fontSize !== aNode.styles.fontSize ||
      bNode.styles.color !== aNode.styles.color ||
      bNode.styles.backgroundColor !== aNode.styles.backgroundColor ||
      bNode.styles.display !== aNode.styles.display
    ) {
      layoutChanges.push({
        selector: sel,
        kind: 'style-changed',
        before: {
          fontSize: bNode.styles.fontSize,
          color: bNode.styles.color,
          backgroundColor: bNode.styles.backgroundColor,
          display: bNode.styles.display,
        },
        after: {
          fontSize: aNode.styles.fontSize,
          color: aNode.styles.color,
          backgroundColor: aNode.styles.backgroundColor,
          display: aNode.styles.display,
        },
      });
    }
  }

  for (const [sel, aNode] of afterNodes) {
    if (!beforeNodes.has(sel)) {
      layoutChanges.push({ selector: sel, kind: 'added', after: { text: aNode.directText, rect: aNode.rect } });
    }
  }

  const summary =
    `Resolved ${resolvedAnnotations.length} issue(s), ` +
    `${newAnnotations.length} new issue(s), ` +
    `${persistingAnnotations.length} persisting issue(s), ` +
    `${layoutChanges.length} layout/DOM change(s).`;

  return {
    resolvedAnnotations,
    newAnnotations,
    persistingAnnotations,
    layoutChanges,
    summary,
  };
}
