import { describe, expect, it } from 'vitest';
import { annotationIdentity, diffSnapshots } from '../src/diff/layout-diff.js';
import type { RawDomSnapshotNode, SnapshotReport, UiAnnotation } from '../src/types.js';

function makeNode(selector: string, rect: { x: number; y: number; width: number; height: number }): RawDomSnapshotNode {
  return {
    id: 0,
    parentId: null,
    tag: 'div',
    className: '',
    text: selector,
    directText: selector,
    selector,
    rect,
    scrollWidth: rect.width,
    clientWidth: rect.width,
    scrollHeight: rect.height,
    clientHeight: rect.height,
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
      color: 'rgb(0,0,0)',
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

function report(nodes: RawDomSnapshotNode[], annotations: UiAnnotation[]): SnapshotReport {
  return {
    capturedAt: '2026-12-04T00:00:00Z',
    url: 'http://127.0.0.1/',
    title: 'test',
    viewport: { width: 1280, height: 800, devicePixelRatio: 1 },
    totalDomCount: nodes.length,
    visibleNodeCount: nodes.length,
    nodes,
    annotations,
    runtimeErrors: [],
  };
}

describe('diffSnapshots', () => {
  it('verifies resolved issues and detects sibling displacement regressions', () => {
    const before = report(
      [
        makeNode('#brand', { x: 16, y: 20, width: 22, height: 40 }),
        makeNode('#sidebar-item', { x: 16, y: 64, width: 180, height: 32 }),
      ],
      [{ kind: 'unexpected-wrap', severity: 'warn', selector: '#brand', message: 'wrapped' }],
    );

    const after = report(
      [
        makeNode('#brand', { x: 16, y: 20, width: 48, height: 22 }),
        makeNode('#sidebar-item', { x: 16, y: 74, width: 180, height: 32 }),
      ],
      [],
    );

    const diff = diffSnapshots(before, after);
    expect(diff.resolvedAnnotations).toHaveLength(1);
    expect(diff.newAnnotations).toHaveLength(0);
    expect(diff.layoutChanges).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ selector: '#brand', kind: 'resized' }),
        expect.objectContaining({ selector: '#sidebar-item', kind: 'moved' }),
      ]),
    );
  });

  it('reports a replaced runtime error as resolved + introduced (not persisted)', () => {
    const errA: UiAnnotation = { kind: 'runtime-error', severity: 'error', selector: 'window', message: 'TypeError: a is undefined' };
    const errB: UiAnnotation = { kind: 'runtime-error', severity: 'error', selector: 'window', message: 'ReferenceError: b is not defined' };
    const diff = diffSnapshots(report([], [errA]), report([], [errB]));
    expect(diff.resolvedAnnotations).toEqual([errA]);
    expect(diff.newAnnotations).toEqual([errB]);
    expect(diff.persistingAnnotations).toHaveLength(0);
  });

  it('keeps the same runtime error persisting regardless of whitespace noise (case is significant)', () => {
    const a: UiAnnotation = { kind: 'runtime-error', severity: 'error', selector: 'window', message: 'TypeError:  boom' };
    const b: UiAnnotation = { ...a, message: ' TypeError: boom	' };
    const diff = diffSnapshots(report([], [a]), report([], [b]));
    expect(diff.persistingAnnotations).toHaveLength(1);
    expect(diff.resolvedAnnotations).toHaveLength(0);
    expect(diff.newAnnotations).toHaveLength(0);
  });

  it('does not collapse overlaps of one element with two distinct siblings', () => {
    const ov = (other: string): UiAnnotation => ({
      kind: 'sibling-overlap',
      severity: 'error',
      selector: '#a',
      message: `#a collides with ${other}`,
      details: { otherSelector: other, overlapRatio: 0.5 },
    });
    const before = report([], [ov('#b'), ov('#c')]);
    const fixedB = report([], [ov('#c')]);
    const d1 = diffSnapshots(before, fixedB);
    expect(d1.resolvedAnnotations.map((a) => a.details?.otherSelector)).toEqual(['#b']);
    expect(d1.persistingAnnotations.map((a) => a.details?.otherSelector)).toEqual(['#c']);

    const swapped = report([], [ov('#c'), ov('#d')]);
    const d2 = diffSnapshots(before, swapped);
    expect(d2.resolvedAnnotations.map((a) => a.details?.otherSelector)).toEqual(['#b']);
    expect(d2.newAnnotations.map((a) => a.details?.otherSelector)).toEqual(['#d']);
  });

  it('preserves duplicate counts for identical annotations', () => {
    const err: UiAnnotation = { kind: 'runtime-error', severity: 'error', selector: 'window', message: 'boom' };
    const twoToOne = diffSnapshots(report([], [err, err]), report([], [err]));
    expect(twoToOne.persistingAnnotations).toHaveLength(1);
    expect(twoToOne.resolvedAnnotations).toHaveLength(1);
    const oneToThree = diffSnapshots(report([], [err]), report([], [err, err, err]));
    expect(oneToThree.persistingAnnotations).toHaveLength(1);
    expect(oneToThree.newAnnotations).toHaveLength(2);
  });

  it('treats an overlap pair symmetrically (A<->B equals B<->A)', () => {
    expect(
      annotationIdentity({ kind: 'sibling-overlap', severity: 'error', selector: '#a', message: 'x', details: { otherSelector: '#b' } }),
    ).toBe(
      annotationIdentity({ kind: 'sibling-overlap', severity: 'error', selector: '#b', message: 'y', details: { otherSelector: '#a' } }),
    );
  });
});
