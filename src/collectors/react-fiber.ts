import type { CdpClient } from '../cdp/client.js';
import type { ReactFrame } from '../types.js';
import { BROWSER_SELECTOR_HELPER } from './dom-helpers.js';

/**
 * Generates an in-page snippet that resolves a DOM element's React 18/19 Fiber stack
 * without requiring pre-injected globals or dev-tool extensions.
 */
export function buildReactFiberExpression(selector: string): string {
  return `(() => {
    ${BROWSER_SELECTOR_HELPER}
    const start = queryDeepSelector(${JSON.stringify(selector)});
    if (!start) return [];

    function findFiber(node) {
      let cur = node;
      while (cur) {
        const key = Object.keys(cur).find(
          (k) => k.startsWith('__reactFiber$') || k.startsWith('__reactInternalInstance$'),
        );
        if (key) return cur[key];
        cur = cur.parentElement || (cur.getRootNode && cur.getRootNode().host) || null;
      }
      return null;
    }

    function componentName(type) {
      if (!type) return null;
      if (typeof type === 'string') return null;
      if (typeof type === 'function') return type.displayName || type.name || 'Anonymous';
      if (typeof type === 'object') {
        if (type.displayName) return type.displayName;
        if (type.render) return type.render.displayName || type.render.name || 'ForwardRef';
        if (type.type) return componentName(type.type) || 'Memo';
      }
      return null;
    }

    function parseDebugStack(stack) {
      if (typeof stack !== 'string') return undefined;
      for (const line of stack.split('\\n').slice(1)) {
        const clean = line.trim();
        if (!clean || clean.includes('node_modules')) continue;
        const m = clean.match(/(?:\\(|@|\\s)(https?:\\/\\/[^\\s)]+|file:\\/\\/\\/[^\\s)]+|[A-Za-z]:\\\\[^\\s)]+|\\/[^\\s)]+):(\\d+):(\\d+)/);
        if (m) {
          let file = m[1];
          file = file.replace(/^https?:\\/\\/[^/]+\\//, '').split('?')[0];
          return file + ':' + m[2] + ':' + m[3];
        }
      }
      return undefined;
    }

    function summarizeProps(raw) {
      if (!raw || typeof raw !== 'object') return undefined;
      const out = {};
      let count = 0;
      for (const [k, v] of Object.entries(raw)) {
        if (k === 'children' || k === 'ref' || k.startsWith('__')) continue;
        if (typeof v === 'function') continue;
        if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean' || v === null) {
          out[k] = typeof v === 'string' && v.length > 80 ? v.slice(0, 80) + '...' : v;
          count++;
        } else if (Array.isArray(v)) {
          out[k] = '[Array(' + v.length + ')]';
          count++;
        }
        if (count >= 6) break;
      }
      return count > 0 ? out : undefined;
    }

    const fiber = findFiber(start);
    if (!fiber) return [];

    const frames = [];
    let cur = fiber;
    while (cur && frames.length < 15) {
      const name = componentName(cur.type);
      if (name) {
        let source;
        if (cur._debugSource && cur._debugSource.fileName) {
          source = cur._debugSource.fileName + ':' + cur._debugSource.lineNumber + (cur._debugSource.columnNumber ? ':' + cur._debugSource.columnNumber : '');
        } else if (cur._debugStack && cur._debugStack.stack) {
          source = parseDebugStack(cur._debugStack.stack);
        } else if (cur._debugOwner && cur._debugOwner._debugStack && cur._debugOwner._debugStack.stack) {
          source = parseDebugStack(cur._debugOwner._debugStack.stack);
        }
        frames.push({
          component: name,
          source,
          props: summarizeProps(cur.memoizedProps),
        });
      }
      cur = cur.return;
    }
    return frames;
  })()`;
}

export async function inspectReactFiber(cdp: CdpClient, selector: string): Promise<ReactFrame[]> {
  try {
    return (await cdp.evaluate<ReactFrame[]>(buildReactFiberExpression(selector))) ?? [];
  } catch {
    return [];
  }
}
