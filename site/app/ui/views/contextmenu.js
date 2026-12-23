// View 'contextmenu' (docs/V2-PLAN.md §3.5.13): the menu of a file, or of the selected files. Owner: W3-ACTIONS.
// Renders the kit's `.menu` for store.popover = {kind:'context', anchor?: rect, args:{ids, anchor:{x, y}}}. Opened by a
// right-click, a long press (touch), Shift+F10 or the Menu key on a row or tile of the results, a card on Home and the
// inspector; the ⋯ button of a row sets the popover itself (views/results.js). A file that is part of the selection
// stands for the whole selection. Items whose capability is false are hidden (data-cap); what they do goes through
// ui/actions.js and the search controller.
import { applyCapabilities } from '../../engine/contract.js';
import { openFile, copyText } from './preview/_common.js';
import { opensInTab } from './preview/_inspector.js';
import { controller } from './preview/_search.js';
import { dirOf } from './folders/_model.js';
import { quickLookName } from '../keys.js';
import { BIN, FILE_MANAGER, shownPath } from '../words.js';

export const KEYS = [{ combo: 'Shift+F10', scope: 'list', label: 'File menu' }];

// Home's saved searches and tags carry data-id too: only its file cards count
const FILE_SEL = '#view-results [role="option"][data-id], #view-home .hcard[data-id]';
/** Inside the inspector these keep the browser's own menu (paste, spelling, player controls, links). */
const OWN_MENU = 'input, textarea, select, [contenteditable="true"], a[href], audio, video';
const LONG_PRESS_MS = 500;
const LONG_PRESS_SLOP = 10;
const OPEN_MAX = 5;

/** The ids a context menu acts on: the selection when it contains `id`, else just `id`. */
export function targetIds(selection, id) {
  const sel = selection instanceof Set ? selection : new Set(selection || []);
  return sel.has(id) && sel.size > 1 ? [...sel] : [id];
}

const NAME_NOISE = new Set(['copy', 'final', 'the', 'and', 'or', 'not', 'at', 'of', 'to', 'in', 'on', 'for', 'a', 'an']);

/**
 * The search behind "Find similar names": the words of a file name without its extension, numbers and filler, any of
 * them (files that share more of them rank first). "Invoice_March_2026.pdf" → "name:invoice OR name:march",
 * "IMG_4821.JPG" → "name:img". A name of numbers alone is looked up by its first number.
 */
export function similarQuery(name) {
  const s = String(name || '');
  const dot = s.lastIndexOf('.');
  const stem = (dot > 0 && s.length - dot <= 8 ? s.slice(0, dot) : s).normalize('NFC');
  const pieces = stem.replace(/(\p{Ll})(\p{Lu})/gu, '$1 $2').match(/[\p{L}\p{M}]+|\p{N}+/gu) || [];
  const words = [];
  for (const p of pieces) {
    const w = p.toLowerCase();
    if (/^\p{N}/u.test(w) || NAME_NOISE.has(w) || words.includes(w)) continue;
    if (w.length < 2 && !/[\u3040-\u30ff\u3400-\u9fff\uac00-\ud7af]/.test(w)) continue;
    words.push(w);
  }
  const use = words.length ? words.slice(0, 4) : pieces.slice(0, 1).map((p) => p.toLowerCase());
  return use.map((w) => `name:${w}`).join(' OR ');
}

/** The search behind "Show everything in <folder>" for a file's folder path, or null at the top of the disk. */
export function folderQuery(folder) {
  const name = String(folder || '').split('/').filter(Boolean).pop();
  return name ? { name, q: `in:"${name.replace(/"/g, '')}"` } : null;
}

/** Where a file is on the Mac: its folder is an absolute path there. '' when unknown. */
export function pathOf(file) {
  if (!file) return '';
  if (file.path) return file.path;
  return String(file.folder || '').startsWith('/') && file.name ? `${file.folder.replace(/\/$/, '')}/${file.name}` : '';
}

/**
 * Menu items for the given ids: [{act, label, icon, cap?, key?, danger?} | {sep}]; items with a `cap` the engine does not
 * have are hidden when rendered. `file` (Hit, FileDetail or null while unknown) names the folder and decides between
 * "Open in new tab" and "Download" in the browser.
 */
export function menuItems(ids, caps = {}, file = null, mac = true) {
  const many = ids.length > 1;
  const native = Boolean(caps.openWithDefaultApp);
  const folder = !many && file ? folderQuery(file.folder) : null;
  const open = native ? { label: many ? `Open ${Math.min(ids.length, OPEN_MAX)} files` : 'Open', icon: 'open' }
    : !file ? { label: 'Open', icon: 'open' }
      : opensInTab(file) ? { label: 'Open in new tab', icon: 'open' } : { label: 'Download', icon: 'download' };
  return [
    // a browser lets one click open one tab
    many && !native ? null : { act: 'open', ...open, key: many ? '' : mac ? '↩' : 'Enter' },
    many ? null : { act: 'quicklook', label: quickLookName(caps), icon: 'eye', key: 'Space' },
    { act: 'reveal', label: `Show in ${FILE_MANAGER}`, icon: 'reveal', cap: 'revealInFileManager', key: many ? '' : mac ? '⌘↩' : 'Ctrl+Enter' },
    { sep: true },
    { act: 'tag', label: 'Tag…', icon: 'tag', key: 'T' },
    { act: 'rename', label: 'Rename…', icon: 'sparkle', cap: 'renameFiles', key: 'R' },
    { act: 'move', label: 'Move…', icon: 'folder', cap: 'moveFiles', key: 'M' },
    { act: 'trash', label: caps.siftTrash && !caps.systemTrash ? 'Move to Sift Trash' : `Move to ${BIN}`, icon: 'trash', cap: 'organize', danger: true, key: mac ? '⌘⌫' : 'Del' },
    { sep: true },
    // only the Mac has real paths; the browser never learns them
    { act: 'copypath', label: many ? `Copy ${ids.length} paths` : 'Copy path', icon: 'copy', cap: 'revealInFileManager' },
    folder ? { act: 'folder', label: `Show everything in ${folder.name}`, icon: 'arrow-right' } : null,
    !many && file && similarQuery(file.name) ? { act: 'similar', label: 'Find similar names', icon: 'search' } : null,
  ].filter(Boolean);
}

export function mount(ctx) {
  const { dom, store, engine, actions, keys } = ctx;
  const h = dom.h;
  const root = dom.slot('contextmenu');
  if (!root) return () => {};
  dom.clear(root);
  let menu = null;
  let restore = null;
  let marked = [];
  let token = 0;

  // ---------------------------------------------------------------- open and close
  const close = () => {
    token += 1;
    if (!menu) return;
    menu.remove();
    menu = null;
    for (const el of marked) el.removeAttribute('data-context');
    marked = [];
    document.removeEventListener('mousedown', onDown, true);
    document.removeEventListener('wheel', onWheel, true);
    globalThis.removeEventListener('blur', dismiss);
    globalThis.removeEventListener('resize', dismiss);
    const r = restore; restore = null;
    if (r && r.isConnected && typeof r.focus === 'function') { try { r.focus({ preventScroll: true }); } catch { /* ignore */ } }
  };
  function dismiss() { const p = store.get('popover'); if (p && p.kind === 'context') store.set({ popover: null }); }
  /** A click beside the menu only closes it, as on the Mac: what is under the pointer does not get it. */
  function onDown(ev) {
    if (!menu || menu.contains(ev.target)) return;
    dismiss();
    if (ev.button !== 0) return;
    ev.preventDefault();                                  // no focus for what is under the pointer either
    ev.stopPropagation();
    const stop = (e) => { e.stopPropagation(); e.preventDefault(); off(); };
    const up = () => setTimeout(off, 0);
    const off = () => { document.removeEventListener('click', stop, true); document.removeEventListener('mouseup', up, true); };
    document.addEventListener('click', stop, true);
    document.addEventListener('mouseup', up, true);
  }
  function onWheel(ev) { if (menu && !menu.contains(ev.target)) dismiss(); }

  /** What the page already knows about a file: a hit of the results or a card on Home. */
  function known(id) {
    const res = store.get('result');
    const hit = ((res && res.hits) || []).find((x) => x.id === id);
    if (hit) return hit;
    for (const v of Object.values(store.get('home') || {})) {
      const x = Array.isArray(v) ? v.find((y) => y && y.id === id && y.name && y.folder !== undefined) : null;
      if (x) return x;
    }
    return null;
  }

  const say = (text, e) => { if (!e || (e.code !== 'E_CANCELLED' && e.code !== 'E_SUPERSEDED')) actions.toast(text); };

  async function copyPaths(ids, file) {
    let paths = ids.map((id) => pathOf(ids.length === 1 ? file : known(id)));
    if (paths.some((p) => !p)) {
      const files = await Promise.all(ids.map((id, i) => (paths[i] ? null : engine.getFile(id).catch(() => null))));
      paths = paths.map((p, i) => p || pathOf(files[i]));
    }
    paths = paths.filter(Boolean).map((p) => shownPath(p));
    if (paths.length && await copyText(paths.join('\n'))) say(paths.length === 1 ? 'Path copied' : `${ctx.fmt.count(paths.length)} paths copied`);
    else say("Couldn't copy the path.");
  }

  async function run(act, ids, file, anchor) {
    dismiss();
    const caps = engine.capabilities || {};
    const first = ids[0];
    switch (act) {
      case 'open': for (const id of ids.slice(0, OPEN_MAX)) await openFile(ctx, id, id === first ? file : null); break;
      case 'quicklook':
        if (caps.quickLook) { try { await engine.quickLook(first); } catch (e) { say(`Couldn't show the file: ${ctx.fmt.errorLabel(e && e.code)}`, e); } } else store.set({ previewId: first, quicklook: first });
        break;
      case 'reveal':
        for (const id of ids.slice(0, OPEN_MAX)) {
          try { await engine.reveal(id); } catch (e) { say(`Couldn't show the file: ${ctx.fmt.errorLabel(e && e.code)}`, e); break; }
        }
        break;
      case 'tag': actions.tag(ids, anchor); break;
      case 'rename': actions.rename(ids, anchor); break;
      case 'move': actions.move(ids); break;
      case 'trash': actions.trash(ids, anchor); break;
      case 'copypath': await copyPaths(ids, file); break;
      case 'folder': {
        const f = folderQuery(file && file.folder);
        if (!f) break;
        if (typeof engine.browseFolder !== 'function' || typeof file.relPath !== 'string') { controller(ctx).setQuery(f.q); break; }
        controller(ctx).openFolder({ rootId: file.rootId, rel: dirOf(file.relPath), deep: true }).catch(() => controller(ctx).setQuery(f.q));
        break;
      }
      case 'similar': { const q = similarQuery(file && file.name); if (q) controller(ctx).setQuery(q); break; }
      default: break;
    }
  }

  function fill(ids, file, p) {
    const caps = engine.capabilities || {};
    dom.clear(menu);
    if (ids.length > 1) menu.appendChild(h('div', { class: 'menu-label', role: 'presentation' }, `${ctx.fmt.count(ids.length)} files`));
    for (const it of menuItems(ids, caps, file, keys.isMac)) {
      if (it.sep) { menu.appendChild(h('div', { class: 'menu-sep', role: 'separator' })); continue; }
      menu.appendChild(h('button', { type: 'button', role: 'menuitem', class: ['menu-item', it.danger && 'danger'], 'data-act': it.act,
        'data-cap': it.cap || null, tabindex: '-1', title: it.act === 'folder' ? it.label : null, onclick: () => run(it.act, ids, file, p.anchor || pointRect(p.args.anchor)) },
      dom.icon(it.icon), h('span', { class: 'menu-text' }, it.label), it.key ? h('span', { class: 'menu-key', 'aria-hidden': 'true' }, it.key) : null));
    }
    applyCapabilities(menu, caps);
    // no separator at an end or next to another one once the hidden items are gone
    let last = null;
    for (const k of [...menu.children].filter((x) => !x.hidden)) {
      const sep = k.classList.contains('menu-sep');
      if (sep && (!last || last.classList.contains('menu-sep') || last.classList.contains('menu-label'))) k.hidden = true;
      else last = k;
    }
    if (last && last.classList.contains('menu-sep')) last.hidden = true;
  }

  function render(p) {
    close();
    const args = p.args || {};
    const ids = (args.ids || []).map(Number).filter((n) => Number.isInteger(n) && n > 0);
    if (!ids.length) return;
    const my = token;
    restore = document.activeElement;
    const file = known(ids[0]);
    const at = { ...p, args };
    menu = h('div', { class: 'menu ctx-menu', role: 'menu', 'aria-label': ids.length > 1 ? `${ids.length} files` : 'File', tabindex: '-1' });
    fill(ids, file, at);
    menu.addEventListener('keydown', onKey);
    menu.addEventListener('pointermove', onHover);
    menu.addEventListener('contextmenu', (ev) => ev.preventDefault());
    root.appendChild(menu);
    place(menu, p.anchor, args.anchor);
    // the file it is about, when that is not simply the selection (a ring, as in the Finder)
    const sel = store.get('selection') || new Set();
    if (ids.length === 1 && !sel.has(ids[0])) {
      marked = [...document.querySelectorAll(`#view-results [role="option"][data-id="${ids[0]}"], #view-home .hcard[data-id="${ids[0]}"]`)];
      for (const el of marked) el.setAttribute('data-context', '');
    }
    document.addEventListener('mousedown', onDown, true);
    document.addEventListener('wheel', onWheel, { capture: true, passive: true });
    globalThis.addEventListener('blur', dismiss);
    globalThis.addEventListener('resize', dismiss);
    const firstItem = items()[0];
    if (firstItem) firstItem.focus({ preventScroll: true });
    // a file the page knows nothing about yet: its folder and type arrive a moment later
    if (!file && ids.length === 1) {
      engine.getFile(ids[0]).then((f) => {
        if (my !== token || !menu || !f) return;
        const i = items().indexOf(document.activeElement);
        fill(ids, f, at);
        place(menu, p.anchor, args.anchor);
        const it = items()[Math.max(0, i)];
        if (it) it.focus({ preventScroll: true });
      }).catch(() => { /* the items that need no details stay */ });
    }
  }

  // ---------------------------------------------------------------- inside the menu
  function items() { return menu ? [...menu.querySelectorAll('.menu-item')].filter((b) => !b.hidden && !b.disabled) : []; }
  /** One highlight at a time: the pointer moves the focus, the arrow keys silence the pointer's hover until it moves. */
  function onHover(ev) {
    menu.classList.remove('by-keys');
    const b = ev.target.closest('.menu-item');
    if (b && b !== document.activeElement && !b.disabled) b.focus({ preventScroll: true });
  }
  function onKey(ev) {
    const list = items();
    const n = list.length;
    if (!n) return;
    const i = list.indexOf(document.activeElement);
    let to = -1;
    if (ev.key === 'ArrowDown') to = (i + 1) % n;
    else if (ev.key === 'ArrowUp') to = (Math.max(i, 0) - 1 + n) % n;
    else if (ev.key === 'Home' || ev.key === 'PageUp') to = 0;
    else if (ev.key === 'End' || ev.key === 'PageDown') to = n - 1;
    else if (ev.key === 'Tab') { ev.preventDefault(); dismiss(); return; } else if (ev.key.length === 1 && ev.key !== ' ' && !ev.metaKey && !ev.ctrlKey && !ev.altKey) {
      // first letter of an item, from the current one on
      const c = ev.key.toLowerCase();
      for (let k = 1; k <= n && to < 0; k++) if (list[(i + k + n) % n].querySelector('.menu-text').textContent.toLowerCase().startsWith(c)) to = (i + k + n) % n;
      if (to < 0) return;
    } else return;
    ev.preventDefault();
    ev.stopPropagation();
    menu.classList.add('by-keys');
    list[to].focus({ preventScroll: true });
  }

  /** At the pointer, or hanging from the button that opened it (right edges aligned); turned over near an edge. */
  function place(el, rect, point) {
    const vw = globalThis.innerWidth || 1200;
    const vh = globalThis.innerHeight || 800;
    const w = el.offsetWidth, ht = el.offsetHeight;             // layout size: the entrance animation scales the box
    let x, y, ox = 'left', oy = 'top';
    if (rect && rect.width > 0) {
      x = rect.right - w; ox = 'right';
      if (x < 8) { x = rect.left; ox = 'left'; }
      y = rect.bottom + 4;
      if (y + ht > vh - 8 && rect.top - 4 - ht >= 8) { y = rect.top - 4 - ht; oy = 'bottom'; }
    } else {
      const pt = point || (rect ? { x: rect.left, y: rect.top } : { x: (vw - w) / 2, y: (vh - ht) / 2 });
      x = Number(pt.x) || 0; y = Number(pt.y) || 0;
      if (x + w > vw - 8) { x -= w; ox = 'right'; }
      if (y + ht > vh - 8 && y - ht >= 8) { y -= ht; oy = 'bottom'; }
    }
    el.style.left = `${Math.round(Math.max(8, Math.min(x, vw - w - 8)))}px`;
    el.style.top = `${Math.round(Math.max(8, Math.min(y, vh - ht - 8)))}px`;
    el.style.setProperty('--origin', `${oy} ${ox}`);
  }

  function sync() {
    const p = store.get('popover');
    if (p && p.kind === 'context') render(p);
    else close();
  }

  // ---------------------------------------------------------------- what opens it
  const pointRect = (pt) => (pt ? { left: pt.x, top: pt.y, right: pt.x, bottom: pt.y, width: 0, height: 0 } : null);

  /**
   * The files a place on the page stands for: {ids, el} or null. In the inspector a finger opens the menu on the head
   * and the media only: held on text it selects words.
   */
  function targetAt(node, touch = false) {
    const t = node && node.closest ? node : node && node.parentElement;
    if (!t) return null;
    const el = t.closest(FILE_SEL);
    if (el) {
      const id = Number(el.getAttribute('data-id'));
      return Number.isInteger(id) && id > 0 ? { ids: targetIds(store.get('selection'), id), el } : null;
    }
    const pane = t.closest('#view-preview');
    if (!pane || t.closest(OWN_MENU) || (touch && !t.closest('.pv-head, .pv-mediaslot, .pv-stack'))) return null;
    const sel = [...(store.get('selection') || [])];
    if (sel.length > 1 && pane.querySelector('.pv-multi')) return { ids: sel, el: pane };
    const id = Number(store.get('previewId'));
    return Number.isInteger(id) && id > 0 && pane.querySelector('.pv-head') ? { ids: [id], el: pane } : null;
  }
  /** Text the user marked in the inspector: right-clicking it is about the text (copy, look up). */
  function onMarkedText(node) {
    const s = globalThis.getSelection ? globalThis.getSelection() : null;
    return Boolean(s && !s.isCollapsed && String(s).trim() && node && node.closest && node.closest('#view-preview') && s.containsNode(node, true));
  }
  function open(target, point) {
    let pt = point;
    if (!pt) {
      const r = (target.el.id === 'view-preview' ? target.el.querySelector('.pv-title, .pv-head') || target.el : target.el).getBoundingClientRect();
      pt = target.el.id === 'view-preview' ? { x: r.left, y: r.bottom + 4 } : { x: r.left + Math.min(56, r.width / 2), y: r.top + r.height / 2 };
    }
    store.set({ popover: { kind: 'context', anchor: pointRect(pt), args: { ids: target.ids, anchor: pt } } });
  }

  const onContext = (ev) => {
    if (menu && press && press.fired) { ev.preventDefault(); return; }       // the long press already opened it
    if (ev.shiftKey && ev.altKey) return;                 // escape hatch: the browser's own menu
    const target = targetAt(ev.target, ev.pointerType === 'touch');
    if (!target || onMarkedText(ev.target)) return;
    ev.preventDefault();
    if (press) press.fired = true;                        // Android sends contextmenu for a long press itself
    open(target, { x: ev.clientX, y: ev.clientY });
  };
  const fromKeyboard = (ev) => {
    const t = ev && ev.target;
    if (!t || !t.closest || t.closest('.menu')) return false;
    let target = targetAt(t);
    if (!target && t.closest('#view-results')) {
      const el = document.querySelector('#results-list .active[data-id]') || document.querySelector('#results-list [aria-selected="true"][data-id]');
      target = targetAt(el);
    }
    if (!target) return false;
    open(target, null);
    return true;
  };
  const onMenuKey = (ev) => { if (ev.key === 'ContextMenu' && fromKeyboard(ev)) ev.preventDefault(); };

  // A long press (iOS sends no contextmenu event): 500 ms without moving. Its touchend is swallowed, or the click made
  // from it would close the menu again and pick the row under the finger.
  let press = null;
  const endPress = () => { if (press) clearTimeout(press.timer); press = null; };
  const onTouchStart = (ev) => {
    endPress();
    if (ev.touches.length !== 1 || (menu && menu.contains(ev.target))) return;
    const target = targetAt(ev.target, true);
    if (!target) return;
    const { clientX: x, clientY: y } = ev.touches[0];
    const my = { x, y, fired: false, timer: null };
    my.timer = setTimeout(() => {
      if (press !== my || my.fired || onMarkedText(ev.target)) return;
      my.fired = true;
      open(target, { x, y });
    }, LONG_PRESS_MS);
    press = my;
  };
  const onTouchMove = (ev) => {
    const t = ev.touches[0];
    if (press && !press.fired && t && Math.hypot(t.clientX - press.x, t.clientY - press.y) > LONG_PRESS_SLOP) endPress();
  };
  const onTouchEnd = (ev) => { if (press && press.fired && ev.cancelable) ev.preventDefault(); endPress(); };

  document.addEventListener('contextmenu', onContext);
  document.addEventListener('keydown', onMenuKey);
  document.addEventListener('touchstart', onTouchStart, { passive: true });
  document.addEventListener('touchmove', onTouchMove, { passive: true });
  document.addEventListener('touchend', onTouchEnd, { passive: false });
  document.addEventListener('touchcancel', endPress);
  const offKey = keys.register('Shift+F10', (ev) => fromKeyboard(ev), { scope: 'list', label: 'File menu', owner: 'W3-ACTIONS' });
  const off = store.on('popover', sync);
  sync();
  return () => {
    off(); offKey(); endPress();
    document.removeEventListener('contextmenu', onContext);
    document.removeEventListener('keydown', onMenuKey);
    document.removeEventListener('touchstart', onTouchStart);
    document.removeEventListener('touchmove', onTouchMove);
    document.removeEventListener('touchend', onTouchEnd);
    document.removeEventListener('touchcancel', endPress);
    close();
    dom.clear(root);
  };
}
