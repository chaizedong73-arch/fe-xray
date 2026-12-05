import { randomBytes } from 'node:crypto';
import type { CdpClient } from '../cdp/client.js';
import { BROWSER_SELECTOR_HELPER } from '../collectors/dom-helpers.js';
import type { PickQueueItem } from '../types.js';

/** Global symbol key under which the active in-page picker session is registered. */
export const PICKER_SESSION_KEY = 'fe-xray.picker.active';

/** Expression that cancels any active in-page picker session (idempotent, safe when none is active). */
export function buildCancelPickerExpression(): string {
  return `(() => {
    const s = window[Symbol.for(${JSON.stringify(PICKER_SESSION_KEY)})];
    if (s && typeof s.cancel === 'function') { s.cancel('external'); return true; }
    return false;
  })()`;
}

export interface PickOverlayOptions {
  /** True allows selecting & annotating multiple elements before exporting; false resolves on first click. */
  multi?: boolean;
  timeoutMs?: number;
}

/**
 * Injects an isolated Shadow DOM point-and-pick overlay into the live page.
 * Completely independent of host React / CSS (zero dual-React conflicts).
 * Supports single-click mode or queued multi-element selection with inline comments.
 */
export async function pickQueueInteractively(
  cdp: CdpClient,
  options: PickOverlayOptions = {},
): Promise<PickQueueItem[]> {
  const multi = options.multi !== false;
  const timeoutMs = Math.max(500, options.timeoutMs ?? 120_000);
  const token = randomBytes(8).toString('hex');

  const expr = `new Promise((resolve) => {
    const SESSION_KEY = Symbol.for(${JSON.stringify(PICKER_SESSION_KEY)});
    const previous = window[SESSION_KEY];
    if (previous && typeof previous.cancel === 'function') {
      try { previous.cancel('superseded'); } catch (_) { /* ignore */ }
    }
    const sessionToken = ${JSON.stringify(token)};
    let settled = false;

    // Keep a direct reference to the host we create; never look it up (or remove anything) by id.
    const host = document.createElement('div');
    host.setAttribute('data-fe-xray-picker', sessionToken);
    host.style.cssText = 'position:fixed;inset:0;z-index:2147483647;pointer-events:none;';
    const shadow = host.attachShadow({ mode: 'open' });

    const style = document.createElement('style');
    style.textContent = \`
      * { box-sizing: border-box; font-family: "Segoe UI", "Microsoft YaHei", system-ui, sans-serif; }
      .hover-box { position: fixed; border: 2px solid #2563eb; background: rgba(37,99,235,0.12); border-radius: 4px; pointer-events: none; transition: all 35ms ease-out; display: none; }
      .pin-box { position: fixed; border: 2px solid #e11d48; background: rgba(225,29,72,0.10); border-radius: 4px; pointer-events: none; }
      .pin-badge { position: absolute; top: -10px; left: -10px; width: 20px; height: 20px; border-radius: 999px; background: #e11d48; color: #fff; font-size: 11px; font-weight: 700; display: flex; align-items: center; justify-content: center; box-shadow: 0 2px 6px rgba(0,0,0,0.3); }
      .panel { position: fixed; bottom: 16px; left: 50%; transform: translateX(-50%); width: min(560px, calc(100vw - 24px)); background: rgba(15,23,42,0.95); color: #f8fafc; border: 1px solid rgba(255,255,255,0.14); border-radius: 12px; padding: 10px 12px; box-shadow: 0 12px 32px rgba(0,0,0,0.35); pointer-events: auto; backdrop-filter: blur(8px); }
      .row { display: flex; align-items: center; gap: 8px; justify-content: space-between; }
      .status { font-size: 12px; color: #cbd5e1; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; flex: 1; }
      .btn { border: 1px solid rgba(255,255,255,0.18); background: rgba(255,255,255,0.08); color: #f8fafc; border-radius: 7px; padding: 5px 10px; font-size: 12px; cursor: pointer; }
      .btn:hover { background: rgba(255,255,255,0.16); }
      .btn.primary { background: #2563eb; border-color: #3b82f6; font-weight: 600; }
      .btn.primary:hover { background: #1d4ed8; }
      .btn:disabled { opacity: 0.4; cursor: not-allowed; }
      .queue { margin-top: 8px; max-height: 150px; overflow-y: auto; display: flex; flex-direction: column; gap: 6px; }
      .item { display: flex; align-items: center; gap: 6px; background: rgba(255,255,255,0.06); border-radius: 8px; padding: 5px 8px; }
      .item-num { width: 18px; height: 18px; border-radius: 999px; background: #e11d48; color: #fff; font-size: 11px; font-weight: 700; display: flex; align-items: center; justify-content: center; flex-shrink: 0; }
      .item-sel { font-size: 11px; color: #93c5fd; max-width: 170px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
      .item-input { flex: 1; min-width: 0; background: rgba(15,23,42,0.7); border: 1px solid rgba(255,255,255,0.15); color: #f8fafc; border-radius: 6px; padding: 3px 7px; font-size: 12px; outline: none; }
      .item-input:focus { border-color: #60a5fa; }
    \`;

    const hoverBox = document.createElement('div');
    hoverBox.className = 'hover-box';
    const pinsLayer = document.createElement('div');
    const panel = document.createElement('div');
    panel.className = 'panel';

    const topRow = document.createElement('div');
    topRow.className = 'row';
    const statusEl = document.createElement('div');
    statusEl.className = 'status';
    statusEl.textContent = ${multi ? "'fe-xray 队列点选: 点击任意元素加入清单，可加备注'" : "'fe-xray 点选: 点击任意元素检查 (Esc 取消)'"};

    const actions = document.createElement('div');
    actions.className = 'row';
    const undoBtn = document.createElement('button');
    undoBtn.className = 'btn';
    undoBtn.textContent = '撤销';
    const cancelBtn = document.createElement('button');
    cancelBtn.className = 'btn';
    cancelBtn.textContent = '取消';
    const doneBtn = document.createElement('button');
    doneBtn.className = 'btn primary';
    doneBtn.textContent = '导出 (0)';
    if (!${multi}) {
      undoBtn.style.display = 'none';
      doneBtn.style.display = 'none';
    }
    actions.append(undoBtn, cancelBtn, doneBtn);
    topRow.append(statusEl, actions);

    const queueEl = document.createElement('div');
    queueEl.className = 'queue';
    panel.append(topRow, queueEl);
    shadow.append(style, pinsLayer, hoverBox, panel);
    document.documentElement.append(host);

    ${BROWSER_SELECTOR_HELPER}

    const queue = [];

    function renderPins() {
      pinsLayer.replaceChildren();
      queueEl.replaceChildren();
      doneBtn.textContent = '导出 (' + queue.length + ')';
      doneBtn.disabled = queue.length === 0;
      undoBtn.disabled = queue.length === 0;

      queue.forEach((entry, idx) => {
        const target = queryDeepSelector(entry.selector);
        if (target) {
          const r = target.getBoundingClientRect();
          const pin = document.createElement('div');
          pin.className = 'pin-box';
          pin.style.left = r.left + 'px';
          pin.style.top = r.top + 'px';
          pin.style.width = r.width + 'px';
          pin.style.height = r.height + 'px';
          const badge = document.createElement('div');
          badge.className = 'pin-badge';
          badge.textContent = String(idx + 1);
          pin.append(badge);
          pinsLayer.append(pin);
        }

        const row = document.createElement('div');
        row.className = 'item';
        const num = document.createElement('span');
        num.className = 'item-num';
        num.textContent = String(idx + 1);
        const sel = document.createElement('span');
        sel.className = 'item-sel';
        sel.textContent = entry.selector;
        sel.title = entry.selector;
        const input = document.createElement('input');
        input.className = 'item-input';
        input.placeholder = '备注问题（可选）...';
        input.value = entry.comment || '';
        input.addEventListener('input', () => { entry.comment = input.value.trim() || undefined; });
        row.append(num, sel, input);
        queueEl.append(row);
      });
    }

    let current = null;
    const isInsidePanel = (e) => {
      const path = e.composedPath ? e.composedPath() : [];
      return path.includes(panel);
    };

    let deadlineTimer = null;
    const cleanup = () => {
      window.removeEventListener('mousemove', onMove, true);
      window.removeEventListener('click', onClick, true);
      window.removeEventListener('keydown', onKey, true);
      if (deadlineTimer !== null) { clearTimeout(deadlineTimer); deadlineTimer = null; }
      if (host.isConnected) host.remove();
      if (window[SESSION_KEY] === session) {
        try { delete window[SESSION_KEY]; } catch (_) { window[SESSION_KEY] = undefined; }
      }
    };

    const finish = (items) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(items.map((it, i) => ({ index: i + 1, selector: it.selector, comment: it.comment })));
    };

    const session = {
      token: sessionToken,
      cancel: (_reason) => finish([]),
    };
    try {
      Object.defineProperty(window, SESSION_KEY, { value: session, configurable: true, writable: true, enumerable: false });
    } catch (_) {
      window[SESSION_KEY] = session;
    }

    undoBtn.addEventListener('click', () => {
      queue.pop();
      renderPins();
    });
    cancelBtn.addEventListener('click', () => finish([]));
    doneBtn.addEventListener('click', () => finish(queue));

    const onMove = (e) => {
      if (isInsidePanel(e)) {
        hoverBox.style.display = 'none';
        return;
      }
      const prevVis = host.style.display;
      host.style.display = 'none';
      const target = deepElementFromPoint(e.clientX, e.clientY);
      host.style.display = prevVis;
      if (!target || target === document.documentElement) {
        hoverBox.style.display = 'none';
        return;
      }
      current = target;
      const r = target.getBoundingClientRect();
      hoverBox.style.display = 'block';
      hoverBox.style.left = r.left + 'px';
      hoverBox.style.top = r.top + 'px';
      hoverBox.style.width = r.width + 'px';
      hoverBox.style.height = r.height + 'px';
      statusEl.textContent = buildSelector(target) + ' (' + Math.round(r.width) + 'x' + Math.round(r.height) + ')';
    };

    const onClick = (e) => {
      if (isInsidePanel(e)) return;
      e.preventDefault();
      e.stopPropagation();
      const target = current || deepElementFromPoint(e.clientX, e.clientY);
      if (!target) return;
      const selector = buildSelector(target);
      if (!${multi}) {
        finish([{ selector }]);
        return;
      }
      queue.push({ selector });
      renderPins();
      const inputs = queueEl.querySelectorAll('input');
      const lastInput = inputs[inputs.length - 1];
      if (lastInput) lastInput.focus();
    };

    const onKey = (e) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        finish([]);
      } else if (e.key === 'Enter' && (e.ctrlKey || e.metaKey) && queue.length > 0) {
        e.preventDefault();
        finish(queue);
      }
    };

    renderPins();
    window.addEventListener('mousemove', onMove, true);
    window.addEventListener('click', onClick, true);
    window.addEventListener('keydown', onKey, true);
    deadlineTimer = setTimeout(() => session.cancel('timeout'), ${timeoutMs});
  })`;

  try {
    const res = await cdp.send<{ result?: { value?: PickQueueItem[] } }>(
      'Runtime.evaluate',
      { expression: expr, returnByValue: true, awaitPromise: true },
      // The in-page deadline normally settles first; this is a safety net for a hung page.
      timeoutMs + 5_000,
    );
    return res.result?.value ?? [];
  } catch (error) {
    await cdp.evaluate(buildCancelPickerExpression()).catch(() => undefined);
    throw error;
  }
}

/** Backward-compatible single-element interactive picker helper. */
export async function pickElementInteractively(
  cdp: CdpClient,
  timeoutMs = 60_000,
): Promise<string | null> {
  const items = await pickQueueInteractively(cdp, { multi: false, timeoutMs });
  return items[0]?.selector ?? null;
}
