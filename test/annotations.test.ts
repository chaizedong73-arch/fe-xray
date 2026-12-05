import { describe, expect, it } from 'vitest';
import { computeAnnotations } from '../src/collectors/annotations.js';
import type { RawDomSnapshotNode } from '../src/types.js';

function node(overrides: Partial<RawDomSnapshotNode>): RawDomSnapshotNode {
  return {
    id: 0,
    parentId: 0,
    tag: 'div',
    className: '',
    text: '',
    directText: '',
    selector: 'div',
    rect: { x: 0, y: 0, width: 100, height: 24 },
    scrollWidth: 100,
    clientWidth: 100,
    scrollHeight: 24,
    clientHeight: 24,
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
    ...overrides,
  };
}

describe('computeAnnotations', () => {
  it('detects sibling overlap such as a header logo clipped by the next nav pill', () => {
    const nodes = [
      node({ id: 1, parentId: 0, selector: '#brand-header', rect: { x: 16, y: 28, width: 180, height: 32 } }),
      node({ id: 2, parentId: 0, selector: '#nav-home', rect: { x: 8, y: 50, width: 200, height: 34 } }),
    ];
    const anns = computeAnnotations(nodes, { width: 1280, height: 800 });
    expect(anns.some((a) => a.kind === 'sibling-overlap' && a.selector === '#brand-header')).toBe(true);
  });

  it('detects unexpected vertical wrapping of a short title/label', () => {
    const nodes = [
      node({
        id: 1,
        selector: '#brand-title',
        directText: '日新',
        text: '日新',
        rect: { x: 60, y: 20, width: 22, height: 40 },
        styles: { ...node({}).styles, fontSize: '14px', lineHeight: '20px' },
      }),
    ];
    const anns = computeAnnotations(nodes, { width: 1280, height: 800 });
    expect(anns.some((a) => a.kind === 'unexpected-wrap' && a.selector === '#brand-title')).toBe(true);
  });

  it('flags horizontal clipping, small fonts, SimSun fallback, broken images, and runtime errors', () => {
    const nodes = [
      node({
        id: 1,
        selector: '#clipped',
        scrollWidth: 220,
        clientWidth: 120,
        styles: { ...node({}).styles, overflowX: 'hidden', fontSize: '10.5px', fontFamily: 'SimSun' },
        directText: '项目',
      }),
      node({
        id: 2,
        tag: 'img',
        selector: '#logo-img',
        isBrokenImage: true,
      }),
      node({
        id: 3,
        tag: 'button',
        selector: '#icon-btn',
        isInteractive: true,
        rect: { x: 10, y: 10, width: 0, height: 0 },
      }),
    ];
    const anns = computeAnnotations(nodes, { width: 1280, height: 800 }, [
      { level: 'exception', text: 'TypeError: boom', timestamp: '2026-12-04T00:00:00Z' },
    ]);
    const kinds = new Set(anns.map((a) => a.kind));
    expect(kinds.has('horizontal-overflow')).toBe(true);
    expect(kinds.has('small-font')).toBe(true);
    expect(kinds.has('font-fallback')).toBe(true);
    expect(kinds.has('broken-image')).toBe(true);
    expect(kinds.has('zero-size-interactive')).toBe(true);
    expect(kinds.has('runtime-error')).toBe(true);
  });

  it('ignores SVG child shape overlap and 1x1 sr-only overflow false positives', () => {
    const nodes = [
      node({ id: 1, parentId: 0, tag: 'path', selector: 'svg > path:nth-of-type(1)', rect: { x: 10, y: 10, width: 8, height: 8 } }),
      node({ id: 2, parentId: 0, tag: 'path', selector: 'svg > path:nth-of-type(2)', rect: { x: 10, y: 10, width: 8, height: 8 } }),
      node({
        id: 3,
        parentId: 0,
        tag: 'p',
        selector: '#sr-only',
        rect: { x: 0, y: 0, width: 1, height: 1 },
        scrollWidth: 80,
        clientWidth: 1,
        scrollHeight: 20,
        clientHeight: 1,
        styles: { ...node({}).styles, position: 'absolute', overflowX: 'hidden', overflowY: 'hidden' },
      }),
    ];
    expect(computeAnnotations(nodes, { width: 1280, height: 800 })).toEqual([]);
  });
});
