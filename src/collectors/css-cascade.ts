import type { CdpClient } from '../cdp/client.js';
import type { CssDeclarationTrace, CssRuleMatch } from '../types.js';
import { BROWSER_SELECTOR_HELPER } from './dom-helpers.js';

interface CdpMatchedStylesResponse {
  inlineStyle?: {
    cssProperties: Array<{ name: string; value: string; important?: boolean; disabled?: boolean; parsedOk?: boolean }>;
  };
  matchedCSSRules?: Array<{
    rule: {
      origin: string;
      selectorList: { text: string };
      styleSheetId?: string;
      style: {
        cssProperties: Array<{
          name: string;
          value: string;
          important?: boolean;
          disabled?: boolean;
        }>;
        range?: { startLine: number };
      };
    };
  }>;
  inherited?: Array<{
    inlineStyle?: { cssProperties: Array<{ name: string; value: string; important?: boolean }> };
    matchedCSSRules?: Array<{
      rule: {
        origin: string;
        selectorList: { text: string };
        style: {
          cssProperties: Array<{ name: string; value: string; important?: boolean }>;
        };
      };
    }>;
  }>;
}

const KEY_CSS_PROPERTIES = new Set([
  'display',
  'position',
  'width',
  'height',
  'min-width',
  'max-width',
  'min-height',
  'max-height',
  'padding',
  'padding-top',
  'padding-right',
  'padding-bottom',
  'padding-left',
  'margin',
  'margin-top',
  'margin-right',
  'margin-bottom',
  'margin-left',
  'gap',
  'row-gap',
  'column-gap',
  'flex',
  'flex-direction',
  'flex-shrink',
  'flex-grow',
  'align-items',
  'justify-content',
  'overflow',
  'overflow-x',
  'overflow-y',
  'white-space',
  'text-overflow',
  'font-family',
  'font-size',
  'line-height',
  'font-weight',
  'color',
  'background-color',
  'border-radius',
  'z-index',
]);

/**
 * Extract every custom property referenced through `var(...)`, tolerating whitespace
 * (`var( --token )`) and nested fallbacks (`var(--a, var(--b, 12px))`).
 */
export function extractCssVarNames(value: string): string[] {
  const names: string[] = [];
  const re = /var\(\s*(--[^\s,()]+)\s*[,)]/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(value)) !== null) {
    if (!names.includes(m[1]!)) names.push(m[1]!);
  }
  return names;
}

/**
 * Collapse duplicate declarations of one rule while preserving `!important` precedence:
 * a later declaration only replaces an earlier one if it is at least as important.
 */
export function dedupeRuleDeclarations(
  props: Array<{ name: string; value: string; important?: boolean; disabled?: boolean; parsedOk?: boolean }>,
): CssDeclarationTrace[] {
  const perProp = new Map<string, CssDeclarationTrace>();
  for (const p of props) {
    if (p.disabled || p.parsedOk === false || !p.value || p.name.startsWith('--')) continue;
    const prev = perProp.get(p.name);
    if (prev?.important && !p.important) continue;
    perProp.set(p.name, { name: p.name, value: p.value, overloaded: false, important: p.important });
  }
  return [...perProp.values()];
}

export interface CssCascadeDetails {
  computedStyles: Record<string, string>;
  resolvedTokens: Record<string, string>;
  matchedRules: CssRuleMatch[];
}

async function resolveDomNodeId(cdp: CdpClient, selector: string): Promise<number> {
  if (!selector.includes(' >>> ')) {
    const { root } = await cdp.send<{ root: { nodeId: number } }>('DOM.getDocument', { depth: 1 });
    const { nodeId } = await cdp.send<{ nodeId: number }>('DOM.querySelector', {
      nodeId: root.nodeId,
      selector,
    });
    return nodeId;
  }

  await cdp.send('DOM.getDocument', { depth: -1, pierce: true });
  const evalRes = await cdp.send<{ result: { objectId?: string } }>('Runtime.evaluate', {
    expression: `(() => { ${BROWSER_SELECTOR_HELPER} return queryDeepSelector(${JSON.stringify(selector)}); })()`,
    returnByValue: false,
  });
  const objectId = evalRes.result.objectId;
  if (!objectId) return 0;
  try {
    const { nodeId } = await cdp.send<{ nodeId: number }>('DOM.requestNode', { objectId });
    return nodeId;
  } finally {
    await cdp.send('Runtime.releaseObject', { objectId }).catch(() => {});
  }
}

export async function inspectCssCascade(cdp: CdpClient, selector: string): Promise<CssCascadeDetails> {
  const nodeId = await resolveDomNodeId(cdp, selector);
  if (!nodeId) throw new Error(`Element not found for selector: ${selector}`);

  const [{ computedStyle }, matched] = await Promise.all([
    cdp.send<{ computedStyle: Array<{ name: string; value: string }> }>('CSS.getComputedStyleForNode', {
      nodeId,
    }),
    cdp.send<CdpMatchedStylesResponse>('CSS.getMatchedStylesForNode', { nodeId }),
  ]);

  const computedMap: Record<string, string> = {};
  const customVars: Record<string, string> = {};
  for (const prop of computedStyle) {
    if (prop.name.startsWith('--')) {
      customVars[prop.name] = prop.value;
    } else if (KEY_CSS_PROPERTIES.has(prop.name)) {
      computedMap[prop.name] = prop.value;
    }
  }

  // Mark CSS cascade precedence: inline style > later matched author rules > earlier rules.
  const rawRules: CssRuleMatch[] = [];
  const inlineDecls = dedupeRuleDeclarations(matched.inlineStyle?.cssProperties ?? []);
  if (inlineDecls.length) {
    rawRules.push({
      selector: '[inline style]',
      origin: 'inline',
      declarations: inlineDecls,
    });
  }

  // CDP returns matchedCSSRules from lowest specificity/order to highest; reverse so winners come first.
  const cssRules = [...(matched.matchedCSSRules ?? [])].reverse();
  for (const item of cssRules) {
    if (item.rule.origin === 'user-agent') continue;
    const declarations = dedupeRuleDeclarations(item.rule.style.cssProperties);
    if (declarations.length === 0) continue;
    rawRules.push({
      selector: item.rule.selectorList.text,
      origin: item.rule.origin,
      line: item.rule.style.range ? item.rule.style.range.startLine + 1 : undefined,
      declarations,
    });
  }

  // Compute [overloaded] flags across winner-first rules (respecting !important precedence).
  const wonImportant = new Set<string>();
  const wonNormal = new Set<string>();
  for (const rule of rawRules) {
    for (const decl of rule.declarations) {
      if (decl.important && !wonImportant.has(decl.name)) wonImportant.add(decl.name);
    }
  }
  for (const rule of rawRules) {
    for (const decl of rule.declarations) {
      if (wonImportant.has(decl.name)) {
        if (!decl.important) decl.overloaded = true;
        else if (wonNormal.has(`!${decl.name}`)) decl.overloaded = true;
        else wonNormal.add(`!${decl.name}`);
      } else if (wonNormal.has(decl.name)) {
        decl.overloaded = true;
      } else {
        wonNormal.add(decl.name);
      }
    }
  }

  // Resolve referenced var(--token) entries so AI sees both token name and concrete value.
  const resolvedTokens: Record<string, string> = {};
  for (const rule of rawRules) {
    for (const decl of rule.declarations) {
      for (const varName of extractCssVarNames(decl.value)) {
        if (customVars[varName] !== undefined) {
          resolvedTokens[varName] = customVars[varName];
        }
      }
    }
  }

  return {
    computedStyles: computedMap,
    resolvedTokens,
    matchedRules: rawRules.slice(0, 20),
  };
}
