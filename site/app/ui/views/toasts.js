// View 'toasts' (docs/V2-PLAN.md §3.5.13): transient messages with an optional action, bottom-centre over the content
// and above the selection capsule. Owner: W3-ACTIONS (was P12).
//
// This module also hosts the small "layer kit" every P12 view shares (§4 gives P12 no separate helper module and
// ui/views/ may only hold the fixed view list): the mounted ctx, modal sheet and popover frames with focus
// handling, formatting with fallbacks, error wording and a few DOM helpers. Nothing here touches the DOM at import
// time (the module is also imported by node --test).
import { BLOCKED, ONLINE_ONLY } from '../words.js';
import { closeMenu } from './preview/_common.js';

export const KEYS = [];

// ------------------------------------------------------------------------------------------------ shared ctx
let CTX = null;
const ctxWaiters = [];
/** Remember the app ctx (called by every P12 view's mount; idempotent). */
export function bind(ctx) {
  if (ctx && !CTX) { CTX = ctx; while (ctxWaiters.length) ctxWaiters.shift()(ctx); }
  return CTX;
}
/** The app ctx ({engine, store, keys, dom, fmt, actions}) once any P12 view mounted, else null. */
export function getCtx() { return CTX; }
/** Resolves with the ctx as soon as it is known. */
export function whenCtx() { return CTX ? Promise.resolve(CTX) : new Promise((r) => ctxWaiters.push(r)); }

// ------------------------------------------------------------------------------------------------ formatting
// ui/format.js belongs to P11 and starts as a stub returning String(x). These fallbacks keep the sheets readable
// until (and only while) format.js is still the stub; once P11's real functions exist they are used unchanged.
const ERROR_LABELS = {
  E_ENCRYPTED: 'password-protected', E_CORRUPT: 'damaged', E_UNSUPPORTED_FORMAT: 'not supported',
  E_CODEC: 'codec not supported in this browser', E_TOO_LARGE: 'too large', E_TIMEOUT: 'took too long',
  get E_DATALESS() { return ONLINE_ONLY; }, E_IO: "couldn't open",
};
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
export const local = {
  bytes(n) {
    if (n == null || !Number.isFinite(Number(n))) return '';
    let v = Number(n);
    if (v < 1000) return `${v} bytes`;
    const units = ['KB', 'MB', 'GB', 'TB'];
    let i = -1;
    while (v >= 1000 && i < units.length - 1) { v /= 1000; i += 1; }
    const s = v < 10 ? v.toFixed(1).replace(/\.0$/, '') : String(Math.round(v));
    return `${s} ${units[i]}`;
  },
  count(n) { return Math.round(Number(n) || 0).toLocaleString('en-US'); },
  eta(sec) {
    if (sec == null || !Number.isFinite(Number(sec))) return '';
    const s = Number(sec);
    if (s < 90) return '≈ 1 min';
    if (s < 3600 * 1.5) return `≈ ${Math.round(s / 60)} min`;
    return `≈ ${Math.round(s / 3600)} h`;
  },
  relDate(ts, now = Date.now() / 1000) {
    if (ts == null) return '';
    const d = now - ts;
    if (d < 60) return 'just now';
    if (d < 3600) return `${Math.floor(d / 60)} min ago`;
    if (d < 86400) return `${Math.floor(d / 3600)} h ago`;
    if (d < 2 * 86400) return 'yesterday';
    const t = new Date(ts * 1000);
    return `${t.getDate()} ${MONTHS[t.getMonth()]} ${t.getFullYear()}`;
  },
  errorLabel(code) { return ERROR_LABELS[code] || String(code || '').replace(/^E_/, '').toLowerCase().replace(/_/g, ' '); },
};
const isStub = (fmt) => !fmt || typeof fmt.count !== 'function' || fmt.count(1234) === '1234';
/** Formatting functions: ctx.fmt when implemented, else the local fallbacks. */
export function fx(fmt) {
  const stub = isStub(fmt);
  const pick = (name) => (stub || typeof fmt[name] !== 'function' ? local[name] : fmt[name]);
  return {
    bytes: pick('bytes'), count: pick('count'), eta: pick('eta'), relDate: pick('relDate'),
    errorLabel: (code) => {
      const v = !stub && typeof fmt.errorLabel === 'function' ? fmt.errorLabel(code) : null;
      return v && v !== String(code) ? v : local.errorLabel(code);
    },
  };
}
/** "1 file" / "3 files". */
export function plural(n, one, many) { return `${local.count(n)} ${n === 1 ? one : (many || one + 's')}`; }
export function day(ts) { const t = new Date(ts * 1000); return `${t.getDate()} ${MONTHS[t.getMonth()]}`; }

// ------------------------------------------------------------------------------------------------ errors
/** Plain-language message for a SiftError (falls back to its own message). */
export function errorText(e) {
  const code = e && e.code;
  const d = (e && e.details) || {};
  switch (code) {
    case 'E_CONFLICT':
      if (d.reason === 'inside_root') return `This folder is already searchable as part of ${d.name || 'another folder'}.`;
      if (d.reason === 'same_root') return 'This folder is already in Sift.';
      if (d.reason === 'batch_running') return 'Sift is still finishing the last change. Try again in a moment.';
      if (d.reason === 'name_exists') return 'That name is already used.';
      return (e && e.message) || 'That conflicts with something that already exists.';
    case 'E_PLAN_STALE': return 'The files changed since this preview. Look at the new preview and try again.';
    case 'E_FILE_CHANGED': return 'A file changed since the preview, so Sift left it alone.';
    case 'E_PLAN_TOO_BIG': return 'That is more than 5,000 files at once. Select fewer files.';
    case 'E_UNSUPPORTED': return "This isn't available in this version of Sift.";
    case 'E_TCC_DENIED': return `${BLOCKED} to this folder.`;
    case 'E_PERMISSION': return 'The browser did not allow access to the folder.';
    case 'E_OFFLINE': return 'The drive with these files is not connected.';
    case 'E_NO_SPACE': return 'The disk is full.';
    case 'E_QUOTA': return 'The browser storage for Sift is full.';
    case 'E_DOWNLOAD': return (typeof navigator !== 'undefined' && navigator.onLine === false)
      ? "You're offline. This needs a one-time download; try again when connected." : 'The download stopped: connection lost.';
    case 'E_HASH_MISMATCH': return "The download didn't match the expected file, so it was discarded.";
    case 'E_READONLY_INDEX': return 'This index was made by a newer version of Sift, so it is read-only.';
    case 'E_INTERNAL': return 'Something went wrong inside Sift. Your files were not changed.';
    default: return (e && e.message) || 'Something went wrong.';
  }
}
/** Errors that mean "the user cancelled / nothing to say". */
export function quiet(e) { return e && (e.code === 'E_CANCELLED' || e.code === 'E_SUPERSEDED' || e.name === 'AbortError'); }

// ------------------------------------------------------------------------------------------------ queries
/**
 * Run a query from a P12 view (Activity [Show]) and close the sheet. SPEC-GAP: §3.14 gives `q/pills/text` to P11
 * and offers no "run this query" action, so this calls P11's search controller (`views/preview/_search.js`
 * `controller(ctx).setQuery`); without it, it falls back to setting q/text like pasted raw syntax.
 */
export async function runQuery(store, q) {
  store.set({ sheet: null, popover: null });
  // P11's search controller (one per store) runs the search and updates q/pills/text the way typing would.
  try {
    const c = getCtx();
    const mod = await import('./preview/_search.js');
    if (c && c.store === store && mod && typeof mod.controller === 'function') { await mod.controller(c).setQuery(q); return; }
  } catch (e) { if (!quiet(e) && !(e && e.code)) console.warn('runQuery', e); }
  store.set({ pills: [], text: q, q });
}

// ------------------------------------------------------------------------------------------------ DOM helpers
/** el.append() that skips null/undefined/false and flattens arrays (native append would print "null"). */
export function put(el, ...kids) {
  for (const k of kids.flat(Infinity)) if (k !== null && k !== undefined && k !== false) el.append(k);
  return el;
}
const FOCUSABLE = 'a[href], button:not([disabled]), input:not([disabled]):not([type="hidden"]), select:not([disabled]), textarea:not([disabled]), summary, [tabindex]:not([tabindex="-1"])';
function visible(el) { return !el.hidden && !el.closest('[hidden]') && el.getClientRects().length > 0; }
export function focusables(root) { return [...root.querySelectorAll(FOCUSABLE)].filter(visible); }

/** Keep Tab inside `box`. Returns an uninstall function. */
export function trapFocus(box) {
  const onKey = (ev) => {
    if (ev.key !== 'Tab') return;
    const f = focusables(box);
    if (!f.length) { ev.preventDefault(); box.focus(); return; }
    const first = f[0], last = f[f.length - 1];
    if (ev.shiftKey && (document.activeElement === first || !box.contains(document.activeElement))) { ev.preventDefault(); last.focus(); }
    else if (!ev.shiftKey && (document.activeElement === last || !box.contains(document.activeElement))) { ev.preventDefault(); first.focus(); }
  };
  box.addEventListener('keydown', onKey);
  return () => box.removeEventListener('keydown', onKey);
}

function focusInitial(box) {
  const want = box.querySelector('[data-autofocus]');
  const el = want && visible(want) ? want : (focusables(box.querySelector('.sheet-body, .pop-body') || box)[0] || box);
  try { el.focus({ preventScroll: true }); } catch { /* detached */ }
  if (el.select && el.tagName === 'INPUT' && el.dataset.select !== undefined) el.select();
}

/** True when `el` is a text-entry control (keys there keep their native meaning). */
export function typingIn(el) {
  if (!el || !el.tagName) return false;
  const tag = el.tagName.toLowerCase();
  if (tag === 'textarea' || tag === 'select' || el.isContentEditable) return true;
  return tag === 'input' && !['checkbox', 'radio', 'button', 'submit', 'range', 'file'].includes((el.type || '').toLowerCase());
}

let idSeq = 0;
export function uid(prefix = 'p12') { idSeq += 1; return `${prefix}-${idSeq}`; }

/**
 * A modal sheet. Returns {el, body, foot, setTitle, close}. `onDismiss` runs on scrim click / close button
 * (default: store.set({sheet:null})). Esc is owned by ui/app.js (§3.10) and closes the sheet through the store.
 */
export function sheetFrame(ctx, { name, title, subtitle, size = 'md', dismissable = true, onDismiss, className } = {}) {
  const { dom, store } = ctx;
  const h = dom.h;
  const titleId = uid('sheet-title');
  const close = onDismiss || (() => store.set({ sheet: null }));
  const titleEl = h('h1', { id: titleId, class: 'sheet-title' }, title || '');
  const sub = subtitle ? h('p', { class: 'sheet-subtitle' }, subtitle) : null;
  const body = h('div', { class: 'sheet-body' });
  const foot = h('footer', { class: 'sheet-foot' });
  const closeBtn = dismissable ? h('button', { type: 'button', class: 'icon-btn sheet-close', 'aria-label': 'Close', title: 'Close (Esc)', onclick: close }, dom.icon('x')) : null;
  const box = h('section', { class: ['sheet', 'cont', `sheet-${size}`, className], role: 'dialog', 'aria-modal': 'true', 'aria-labelledby': titleId, tabindex: '-1', 'data-sheet': name },
    h('header', { class: 'sheet-head' }, h('div', { class: 'sheet-heading' }, titleEl, sub), closeBtn), body, foot);
  const scrim = h('div', { class: 'p12-scrim', 'data-layer': 'sheet' }, box);
  scrim.addEventListener('mousedown', (ev) => { if (ev.target === scrim && dismissable) close(); });
  return {
    el: scrim, box, body, foot,
    setTitle(t) { titleEl.textContent = t; },
    close,
  };
}

/**
 * Place a popover next to an anchor rect (DOMRect-like or null = top centre). Runs after insertion, and again whenever
 * its content changes size. One that opens above its anchor hangs on its bottom edge, so it grows away from the anchor.
 * Sizes come from the layout (offsetWidth), not from the box on screen: the entrance animation scales that one.
 */
export function placePopover(pop, anchor) {
  const vw = window.innerWidth, vh = window.innerHeight;
  const w = pop.offsetWidth, ht = pop.offsetHeight;
  let left, top = null, bottom = null, origin = 'top';
  let x = vw / 2;
  if (anchor && Number.isFinite(anchor.left)) {
    x = anchor.left + (anchor.width || 0) / 2;
    left = Math.min(Math.max(8, x - w / 2), Math.max(8, vw - w - 8));
    const below = anchor.bottom + 8;
    if (below + ht <= vh - 8) top = below;
    else if (anchor.top - 8 - ht >= 8) { bottom = vh - anchor.top + 8; origin = 'bottom'; } else top = Math.max(8, vh - ht - 8);
  } else {
    left = Math.max(8, (vw - w) / 2);
    top = Math.max(8, Math.min(vh * 0.18, vh - ht - 8));
  }
  pop.style.left = `${Math.round(left)}px`;
  pop.style.top = top == null ? 'auto' : `${Math.round(top)}px`;
  pop.style.bottom = bottom == null ? 'auto' : `${Math.round(bottom)}px`;
  pop.style.setProperty('--origin', `${Math.round(Math.max(0, Math.min(w, x - left)))}px ${origin}`);
}

/** A popover frame (role dialog, light scrim that closes on click). Returns {el, box, body}. */
export function popoverFrame(ctx, { kind, label, onDismiss, className } = {}) {
  const { dom, store } = ctx;
  const h = dom.h;
  const close = onDismiss || (() => store.set({ popover: null }));
  const body = h('div', { class: 'pop-body' });
  const box = h('section', { class: ['popover', className], role: 'dialog', 'aria-label': label || kind, tabindex: '-1', 'data-popover': kind }, body);
  const scrim = h('div', { class: 'p12-pop-scrim', 'data-layer': 'popover' }, box);
  scrim.addEventListener('mousedown', (ev) => { if (ev.target === scrim) close(); });
  return { el: scrim, box, body, close };
}

/**
 * Mount a layer into `slot`: inserts `frame.el`, traps focus, focuses the initial element and positions popovers.
 * Returns an unmount function that restores focus to whatever had it before.
 */
const layerStack = [];                 // open layers, topmost last

export function showLayer(slot, frame, { anchor, popover = false } = {}) {
  const prev = document.activeElement;
  slot.appendChild(frame.el);
  const untrap = trapFocus(frame.box);
  if (popover) placePopover(frame.box, anchor);
  layerStack.push(frame.box);
  focusInitial(frame.box);
  // A modal sheet keeps focus inside while it is the topmost layer (e.g. a view focusing the search field after
  // boot); toasts stay clickable, and a menu of the sheet (preview/_common.js menu(), drawn over it) keeps its focus.
  const onFocusIn = (ev) => {
    if (popover || layerStack[layerStack.length - 1] !== frame.box) return;
    const t = ev.target;
    if (!t || frame.box.contains(t) || (t.closest && t.closest('.p12-toasts, .cm-menu'))) return;
    focusInitial(frame.box);
  };
  document.addEventListener('focusin', onFocusIn);
  if (!popover && !frame.box.contains(document.activeElement)) setTimeout(() => { if (frame.box.isConnected && !frame.box.contains(document.activeElement)) onFocusIn({ target: document.activeElement || document.body }); }, 0);
  return () => {
    untrap();
    if (!popover) closeMenu();                       // a menu of this sheet goes with it
    document.removeEventListener('focusin', onFocusIn);
    const i = layerStack.lastIndexOf(frame.box);
    if (i >= 0) layerStack.splice(i, 1);
    frame.el.remove();
    if (prev && prev.isConnected && typeof prev.focus === 'function' && !document.querySelector('.p12-scrim, .p12-pop-scrim')) {
      try { prev.focus({ preventScroll: true }); } catch { /* ignore */ }
    }
  };
}

/**
 * Bind a sheet view: render(args, frameApi) runs when store.sheet === name, cleanup when it closes.
 * render returns {frame, cleanup?}.
 */
export function bindSheet(ctx, name, slot, render) {
  const { store } = ctx;
  let current = null;
  const close = () => {
    if (!current) return;
    const c = current; current = null;
    try { if (c.cleanup) c.cleanup(); } finally { c.unmount(); }
  };
  const sync = () => {
    const open = store.get('sheet') === name;
    if (!open) { close(); return; }
    close();
    const out = render(store.get('sheetArgs') || {});
    if (!out || !out.frame) return;
    current = { cleanup: out.cleanup, unmount: showLayer(slot, out.frame) };
  };
  const offs = [store.on('sheet', sync), store.on('sheetArgs', () => { if (store.get('sheet') === name) sync(); })];
  sync();
  return () => { offs.forEach((f) => f()); close(); };
}

/** Copy text to the clipboard; resolves true on success. */
export async function copyText(text) {
  try { await navigator.clipboard.writeText(text); return true; } catch {
    try {
      const ta = document.createElement('textarea');
      ta.value = text; ta.setAttribute('readonly', ''); ta.className = 'p12-offscreen';
      document.body.appendChild(ta); ta.select();
      const ok = document.execCommand('copy');
      ta.remove();
      return ok;
    } catch { return false; }
  }
}

/** Download a JSON document or Blob in the browser (never navigates). */
export function downloadBlob(data, filename, type = 'application/json') {
  const blob = data instanceof Blob ? data : new Blob([typeof data === 'string' ? data : JSON.stringify(data, null, 2)], { type });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url; a.download = filename; a.rel = 'noopener'; a.className = 'p12-offscreen';
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10000);
}

/** Feature check (never the user agent, §3): WebKit-only GestureEvent → Safari's 7-day storage rule applies. */
export function isWebKitBrowser() { return typeof globalThis.GestureEvent !== 'undefined'; }

/** ISO date (local) for file names. */
export function isoDay(d = new Date()) {
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

/** A labelled switch (checkbox styled as a toggle). */
export function toggle(h, { label, hint, checked, onchange, cap, id }) {
  const iid = id || uid('tg');
  const input = h('input', { type: 'checkbox', id: iid, class: 'switch', role: 'switch', checked: Boolean(checked), 'data-focus-key': id || null, onchange: (ev) => onchange(ev.target.checked, ev) });
  input.checked = Boolean(checked);
  return h('div', { class: 'setting-row', 'data-cap': cap || null },
    h('label', { for: iid, class: 'setting-label' }, h('span', { class: 'setting-name' }, label), hint ? h('span', { class: 'setting-hint' }, hint) : null), input);
}

/** Progress bar element; set(fraction|null) — null = indeterminate. */
export function progressBar(h, label) {
  const fill = h('div', { class: 'bar-fill' });
  const bar = h('div', { class: 'bar', role: 'progressbar', 'aria-label': label || 'Progress', 'aria-valuemin': '0', 'aria-valuemax': '100' }, fill);
  bar.set = (f) => {
    if (f == null) { bar.classList.add('indeterminate'); bar.removeAttribute('aria-valuenow'); fill.style.width = ''; return; }
    bar.classList.remove('indeterminate');
    const p = Math.max(0, Math.min(1, f));
    fill.style.width = `${(p * 100).toFixed(1)}%`;
    bar.setAttribute('aria-valuenow', String(Math.round(p * 100)));
  };
  return bar;
}

// ------------------------------------------------------------------------------------------------ toasts
let toastSeq = 0;
/** Push a toast into the store (actions.toast wraps this). Returns its id. */
export function pushToast(store, message, action, ms) {
  toastSeq += 1;
  const id = `t${Date.now().toString(36)}${toastSeq}`;
  const list = (store.get('toasts') || []).filter((t) => t.message !== message).slice(-3);
  list.push({ id, message: String(message), action: action || undefined, ms: ms || 10000 });
  store.set({ toasts: list });
  return id;
}
export function dropToast(store, id) {
  const list = store.get('toasts') || [];
  if (list.some((t) => t.id === id)) store.set({ toasts: list.filter((t) => t.id !== id) });
}

export function mount(ctx) {
  bind(ctx);
  const { dom, store } = ctx;
  const h = dom.h;
  const root = dom.slot('toasts');
  if (!root) return () => {};
  dom.clear(root);
  root.classList.add('p12-toasts');
  root.setAttribute('role', 'region');
  root.setAttribute('aria-label', 'Notifications');
  /** Take a toast off: it fades where it is, without the .toast class, so nothing finds or clicks it any more. */
  const leave = (el) => {
    const hadFocus = el.contains(document.activeElement);
    el.className = 'toast-out';
    el.setAttribute('aria-hidden', 'true');
    el.inert = true;
    setTimeout(() => el.remove(), 140);
    // the keyboard goes back to the results instead of to nowhere
    const list = hadFocus && !document.querySelector('.p12-scrim') ? document.getElementById('results-list') : null;
    if (list && list.getClientRects().length) list.focus({ preventScroll: true });
  };
  const timers = new Map();
  const shown = new Map();

  const render = () => {
    const list = store.get('toasts') || [];
    const ids = new Set(list.map((t) => t.id));
    for (const [id, el] of shown) {
      if (!ids.has(id)) { leave(el); shown.delete(id); clearTimeout(timers.get(id)); timers.delete(id); }
    }
    for (const t of list) {
      if (shown.has(t.id)) continue;
      const dismiss = () => dropToast(store, t.id);
      const el = h('div', { class: 'toast', role: 'status', 'data-toast': t.id },
        h('span', { class: 'toast-msg' }, t.message),
        t.action ? h('button', { type: 'button', class: 'toast-action', onclick: () => { dismiss(); try { t.action.run(); } catch (e) { console.error(e); } } }, t.action.label) : null,
        h('button', { type: 'button', class: 'icon-btn sm toast-close', 'aria-label': 'Dismiss', title: 'Dismiss', onclick: dismiss }, dom.icon('x')));
      // pause the timer while the pointer or focus is on the toast
      let left = t.ms || 10000, startedAt = 0;
      const arm = () => { startedAt = Date.now(); timers.set(t.id, setTimeout(dismiss, left)); };
      const hold = () => { clearTimeout(timers.get(t.id)); left = Math.max(1500, left - (Date.now() - startedAt)); };
      el.addEventListener('mouseenter', hold);
      el.addEventListener('mouseleave', arm);
      el.addEventListener('focusin', hold);
      el.addEventListener('focusout', arm);
      root.appendChild(el);
      shown.set(t.id, el);
      arm();
    }
  };
  const off = store.on('toasts', render);
  render();
  // The stack and the selection capsule (.app-bottom) share the bottom centre: keep it above the capsule, whatever its
  // height, so toasts never cover Tag/Star/Rename.
  const bottom = document.querySelector('.app-bottom');
  const lift = () => {
    const r = bottom && bottom.isConnected ? bottom.getBoundingClientRect() : null;
    const h = r && r.height > 0 ? Math.max(0, Math.round((globalThis.innerHeight || 0) - r.top)) : 0;
    root.style.setProperty('--bottom-bar-h', `${h}px`);
  };
  // the capsule shows and hides with the selection; measured after that frame's layout
  let raf = 0;
  const later = () => { cancelAnimationFrame(raf); raf = requestAnimationFrame(lift); };
  const offSel = store.on('selection', later);
  globalThis.addEventListener('resize', later);
  lift();
  return () => {
    off(); offSel(); cancelAnimationFrame(raf); for (const t of timers.values()) clearTimeout(t);
    globalThis.removeEventListener('resize', later);
    root.style.removeProperty('--bottom-bar-h');
    dom.clear(root);
  };
}
