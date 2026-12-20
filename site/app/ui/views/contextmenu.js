// View 'contextmenu' (docs/V2-PLAN.md §3.5.13): the right-click menu for files. Basic wave-1 version by W1-SHELL;
// W3-ACTIONS extends it (long-press, more items, inspector). Renders a `.menu` for
// store.popover = {kind:'context', args:{ids, anchor:{x, y}}} with Open · Quick Look · Tag… · Rename… · Move… ·
// Trash · Reveal. Items whose capability is false are hidden (data-cap); the actions go through ui/actions.js.
// Right-click (or Shift+F10 / the Menu key) on a file row or tile in results or Home opens it for that file, or for
// the whole selection when the file is part of it.
import { applyCapabilities } from '../../engine/contract.js';
import { openFile } from './preview/_common.js';
import * as quicklookView from './quicklook.js';

export const KEYS = [{ combo: 'Shift+F10', scope: 'list', label: 'File menu' }];

const FILE_SEL = '#view-results [data-id], #view-home [data-id]';

/** The ids a context menu acts on: the selection when it contains `id`, else just `id`. */
export function targetIds(selection, id) {
  const sel = selection instanceof Set ? selection : new Set(selection || []);
  return sel.has(id) && sel.size > 1 ? [...sel] : [id];
}

/** Menu items for the given ids: [{act, label, icon, cap, danger?, sep?}] (filtered later by capability). */
export function menuItems(ids, caps = {}) {
  const many = ids.length > 1;
  const trashLabel = caps.siftTrash && !caps.systemTrash ? 'Move to Sift Trash' : 'Move to Trash';
  return [
    { act: 'open', label: many ? `Open ${Math.min(ids.length, 5)} files` : 'Open', icon: 'open' },
    { act: 'quicklook', label: 'Quick Look', icon: 'eye', key: 'Space', single: true },
    { sep: true },
    { act: 'tag', label: 'Tag…', icon: 'tag', key: 'T' },
    { act: 'rename', label: 'Rename…', icon: 'sparkle', cap: 'renameFiles', key: 'R' },
    { act: 'move', label: 'Move…', icon: 'folder', cap: 'moveFiles', key: 'M' },
    { act: 'reveal', label: 'Show in Finder', icon: 'reveal', cap: 'revealInFileManager' },
    { sep: true },
    { act: 'trash', label: trashLabel, icon: 'trash', cap: 'organize', danger: true },
  ].filter((it) => !(it.single && many));
}

export function mount(ctx) {
  const { dom, store, engine, actions, keys } = ctx;
  const h = dom.h;
  const root = dom.slot('contextmenu');
  if (!root) return () => {};
  dom.clear(root);
  let menu = null;
  let restore = null;

  const close = () => {
    if (!menu) return;
    menu.remove();
    menu = null;
    document.removeEventListener('mousedown', onDown, true);
    globalThis.removeEventListener('blur', onBlur);
    globalThis.removeEventListener('resize', onBlur);
    const r = restore; restore = null;
    if (r && r.isConnected && typeof r.focus === 'function') { try { r.focus({ preventScroll: true }); } catch { /* ignore */ } }
  };
  const dismiss = () => { const p = store.get('popover'); if (p && p.kind === 'context') store.set({ popover: null }); };
  function onDown(ev) { if (menu && !menu.contains(ev.target)) dismiss(); }
  function onBlur() { dismiss(); }

  async function run(act, ids, anchorEl) {
    dismiss();
    const caps = engine.capabilities || {};
    const first = ids[0];
    switch (act) {
      case 'open': for (const id of ids.slice(0, 5)) await openFile(ctx, id).catch(() => {}); break;
      case 'quicklook':
        if (caps.quickLook) { Promise.resolve().then(() => engine.quickLook(first)).catch(() => {}); break; }
        // wave 1: while the quicklook view is still the W1 stub (STUB), only the preview opens, so the next Esc is
        // not spent on an invisible Quick Look
        store.set(quicklookView.STUB ? { previewId: first } : { previewId: first, quicklook: first });
        break;
      case 'tag': actions.tag(ids, anchorEl); break;
      case 'rename': actions.rename(ids, anchorEl); break;
      case 'move': actions.move(ids); break;
      case 'trash': actions.trash(ids, anchorEl); break;
      case 'reveal':
        for (const id of ids.slice(0, 5)) { try { await engine.reveal(id); } catch (e) { if (e && e.code !== 'E_CANCELLED') { actions.toast(`Couldn't show the file: ${ctx.fmt.errorLabel(e.code)}`); break; } } }
        break;
      default: break;
    }
  }

  function render(p) {
    close();
    const args = p.args || {};
    const ids = (args.ids || []).map(Number).filter((n) => Number.isInteger(n) && n > 0);
    if (!ids.length) return;
    restore = document.activeElement;
    const caps = engine.capabilities || {};
    const anchor = args.anchor || p.anchor || null;
    const items = menuItems(ids, caps);
    menu = h('div', { class: 'menu ctx-menu', role: 'menu', 'aria-label': ids.length > 1 ? `${ids.length} files` : 'File', tabindex: '-1' });
    for (const it of items) {
      if (it.sep) { menu.appendChild(h('div', { class: 'menu-sep', role: 'separator' })); continue; }
      const b = h('button', { type: 'button', role: 'menuitem', class: ['menu-item', it.danger && 'danger'], 'data-act': it.act,
        'data-cap': it.cap || null, tabindex: '-1' }, dom.icon(it.icon), h('span', null, it.label), it.key ? h('span', { class: 'menu-key' }, it.key) : null);
      b.addEventListener('click', () => run(it.act, ids, menu ? menu.getBoundingClientRect() : null));
      menu.appendChild(b);
    }
    applyCapabilities(menu, caps);
    // drop leading, trailing and doubled separators left by hidden items
    const kids = [...menu.children];
    let prevSep = true;
    for (const k of kids) {
      const isSep = k.classList.contains('menu-sep');
      if (k.hidden) continue;
      if (isSep && prevSep) k.hidden = true;
      prevSep = isSep ? true : false;
    }
    const vis = [...menu.children].filter((k) => !k.hidden);
    if (vis.length && vis[vis.length - 1].classList.contains('menu-sep')) vis[vis.length - 1].hidden = true;
    menu.addEventListener('keydown', onKey);
    root.appendChild(menu);
    place(menu, anchor);
    document.addEventListener('mousedown', onDown, true);
    globalThis.addEventListener('blur', onBlur);
    globalThis.addEventListener('resize', onBlur);
    const firstItem = menu.querySelector('.menu-item:not([hidden])');
    if (firstItem) firstItem.focus({ preventScroll: true });
  }

  function items() { return menu ? [...menu.querySelectorAll('.menu-item')].filter((b) => !b.hidden && !b.disabled) : []; }
  function onKey(ev) {
    const list = items();
    const i = list.indexOf(document.activeElement);
    if (ev.key === 'ArrowDown' || ev.key === 'ArrowUp') {
      ev.preventDefault();
      const n = list.length;
      if (!n) return;
      const next = ev.key === 'ArrowDown' ? (i + 1 + n) % n : (i - 1 + n) % n;
      list[next].focus();
    } else if (ev.key === 'Home' || ev.key === 'End') {
      ev.preventDefault();
      const t = ev.key === 'Home' ? list[0] : list[list.length - 1];
      if (t) t.focus();
    } else if (ev.key === 'Tab') {
      ev.preventDefault();
      dismiss();
    }
  }

  function place(el, anchor) {
    const vw = globalThis.innerWidth || 1200;
    const vh = globalThis.innerHeight || 800;
    const r = el.getBoundingClientRect();
    let x = anchor ? Number(anchor.x ?? anchor.left ?? 0) : (vw - r.width) / 2;
    let y = anchor ? Number(anchor.y ?? anchor.bottom ?? anchor.top ?? 0) : (vh - r.height) / 2;
    let ox = 'left', oy = 'top';
    if (x + r.width > vw - 8) { x = Math.max(8, x - r.width); ox = 'right'; }
    if (y + r.height > vh - 8) { y = Math.max(8, y - r.height); oy = 'bottom'; }
    el.style.left = `${Math.round(x)}px`;
    el.style.top = `${Math.round(y)}px`;
    el.style.setProperty('--origin', `${oy} ${ox}`);
  }

  function sync() {
    const p = store.get('popover');
    if (p && p.kind === 'context') render(p);
    else close();
  }

  /** Open the menu for the file element `el` at a point. */
  function openFor(el, point) {
    const id = Number(el.getAttribute('data-id'));
    if (!Number.isInteger(id) || id <= 0) return false;
    const ids = targetIds(store.get('selection'), id);
    const anchor = point || (() => { const r = el.getBoundingClientRect(); return { x: r.left + Math.min(24, r.width / 2), y: r.top + r.height / 2 }; })();
    store.set({ popover: { kind: 'context', anchor: { left: anchor.x, top: anchor.y, right: anchor.x, bottom: anchor.y, width: 0, height: 0 }, args: { ids, anchor } } });
    return true;
  }

  const onContext = (ev) => {
    if (ev.shiftKey && ev.altKey) return;                 // escape hatch: the browser's own menu
    const el = ev.target && ev.target.closest ? ev.target.closest(FILE_SEL) : null;
    if (!el) return;
    if (openFor(el, { x: ev.clientX, y: ev.clientY })) ev.preventDefault();
  };
  document.addEventListener('contextmenu', onContext);
  const fromKeyboard = (ev) => {
    const t = ev && ev.target;
    const el = t && t.closest ? (t.closest(FILE_SEL) || (t.querySelector && t.querySelector('[aria-selected="true"][data-id], .active[data-id]'))) : null;
    if (!el) return false;
    return openFor(el, null);
  };
  const onMenuKey = (ev) => { if (ev.key === 'ContextMenu' && fromKeyboard(ev)) ev.preventDefault(); };
  document.addEventListener('keydown', onMenuKey);
  const offKey = keys.register('Shift+F10', (ev) => fromKeyboard(ev), { scope: 'list', label: 'File menu', owner: 'W1-SHELL' });
  const off = store.on('popover', sync);
  sync();
  return () => { off(); offKey(); document.removeEventListener('contextmenu', onContext); document.removeEventListener('keydown', onMenuKey); close(); dom.clear(root); };
}
