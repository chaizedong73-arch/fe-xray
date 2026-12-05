import { describe, expect, it } from 'vitest';
import { dedupeRuleDeclarations, extractCssVarNames, inspectCssCascade } from '../src/index.js';
import type { CdpClient } from '../src/index.js';

describe('dedupeRuleDeclarations', () => {
  it('keeps an earlier !important declaration over a later normal one in the same rule', () => {
    const out = dedupeRuleDeclarations([
      { name: 'color', value: 'red', important: true },
      { name: 'color', value: 'blue' },
    ]);
    expect(out).toEqual([{ name: 'color', value: 'red', overloaded: false, important: true }]);
  });

  it('lets a later declaration win when it is at least as important', () => {
    expect(
      dedupeRuleDeclarations([
        { name: 'color', value: 'red' },
        { name: 'color', value: 'blue' },
      ])[0]?.value,
    ).toBe('blue');
    expect(
      dedupeRuleDeclarations([
        { name: 'color', value: 'red', important: true },
        { name: 'color', value: 'green', important: true },
      ])[0]?.value,
    ).toBe('green');
    expect(
      dedupeRuleDeclarations([
        { name: 'color', value: 'red' },
        { name: 'color', value: 'green', important: true },
      ])[0]?.value,
    ).toBe('green');
  });

  it('skips disabled, empty, and custom-property declarations', () => {
    expect(
      dedupeRuleDeclarations([
        { name: 'color', value: 'red', disabled: true },
        { name: 'margin', value: '' },
        { name: '--x', value: '1px' },
      ]),
    ).toEqual([]);
  });
});

describe('extractCssVarNames', () => {
  it('parses plain, whitespace-padded, and nested fallback var() references', () => {
    expect(extractCssVarNames('var(--accent)')).toEqual(['--accent']);
    expect(extractCssVarNames('var( --token )')).toEqual(['--token']);
    expect(extractCssVarNames('var(  --spacing-md  , 4px)')).toEqual(['--spacing-md']);
    expect(extractCssVarNames('var(--a, var(--b, 12px))')).toEqual(['--a', '--b']);
    expect(extractCssVarNames('calc(var(--x) + var( --y ))')).toEqual(['--x', '--y']);
    expect(extractCssVarNames('var(--a) var(--a)')).toEqual(['--a']);
    expect(extractCssVarNames('12px solid red')).toEqual([]);
  });
});

describe('inspectCssCascade', () => {
  it('resolves whitespace / nested tokens and preserves in-rule !important precedence end-to-end', async () => {
    const fake = {
      async send(method: string): Promise<unknown> {
        switch (method) {
          case 'DOM.getDocument':
            return { root: { nodeId: 1 } };
          case 'DOM.querySelector':
            return { nodeId: 2 };
          case 'CSS.getComputedStyleForNode':
            return {
              computedStyle: [
                { name: 'color', value: 'rgb(255, 0, 0)' },
                { name: '--token', value: '#123456' },
                { name: '--a', value: '4px' },
                { name: '--b', value: '8px' },
              ],
            };
          case 'CSS.getMatchedStylesForNode':
            return {
              matchedCSSRules: [
                {
                  rule: {
                    origin: 'regular',
                    selectorList: { text: '.btn' },
                    style: {
                      cssProperties: [
                        { name: 'color', value: 'red', important: true },
                        { name: 'color', value: 'blue' },
                        { name: 'background-color', value: 'var( --token )' },
                        { name: 'padding', value: 'var(--a, var(--b, 12px))' },
                      ],
                    },
                  },
                },
              ],
            };
          default:
            throw new Error(`unexpected ${method}`);
        }
      },
    } as unknown as CdpClient;

    const res = await inspectCssCascade(fake, '.btn');
    const colors = res.matchedRules[0]!.declarations.filter((d) => d.name === 'color');
    expect(colors).toEqual([{ name: 'color', value: 'red', overloaded: false, important: true }]);
    expect(res.resolvedTokens).toEqual({ '--token': '#123456', '--a': '4px', '--b': '8px' });
  });
});
