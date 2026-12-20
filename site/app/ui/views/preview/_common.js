// DOM helpers shared by the P11 views (docs/SPEC.md §3.5, §3.6, §3.12, §3.13). Owner: P11.
// Imported lazily by views only in the page; module top level touches no DOM so Node can import the views.

import { h, icon, clear } from '../../dom.js';
import { cpToUtf16 } from '../../../engine/core/cp.js';
import { tileFit, imageHasPlainEdges } from '../../thumbfit.js';

/** files.kind → sprite glyph (§3.11: kinds are told apart by icon, not colour). */
export const KIND_ICON = Object.freeze({
  image: 'photo', design: 'photo', video: 'video', audio: 'audio', pdf: 'pdf', document: 'doc', presentation: 'doc',
  ebook: 'doc', text: 'doc', spreadsheet: 'sheet', code: 'code', data: 'code', archive: 'archive', email: 'email',
  font: 'text', app: 'folder', folder: 'folder', other: 'doc',
});

/** Reason.kind → glyph for the reason line. */
export const REASON_ICON = Object.freeze({
  filename: 'search', title: 'text', tag: 'tag', label: 'photo', folder: 'folder', code: 'code', page: 'pdf',
  text: 'doc', meta: 'filter', photo_text: 'text', screenshot_text: 'text', scan_page: 'pdf', video_text: 'video',
  speech: 'wave',
});

export function kindIcon(kind, opts) { return icon(KIND_ICON[kind] || 'doc', opts); }
export function reasonIcon(kind, opts) { return icon(REASON_ICON[kind] || 'search', opts); }

/** Line 1 of a hit (§3.5): the smart title in quotes for junk names, else the file name. */
export function titleOf(hit) {
  if (hit && hit.junkName && hit.smartTitle) return `“${hit.smartTitle}”`;
  return (hit && hit.name) || '';
}

function foldChar(ch) {
  return ch.normalize('NFKD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
}

/**
 * Text with case- and diacritic-insensitive matches of `terms` wrapped in <mark> (§3.5 line 1: UI-side
 * highlighting of result.terms). Text nodes only.
 */
export function highlightTerms(text, terms) {
  const frag = document.createDocumentFragment();
  const s = String(text ?? '');
  const words = [...new Set((terms || []).map((t) => String(t).replace(/[*"]/g, '').trim()).filter((t) => t.length > 0))]
    .map((t) => Array.from(t).map(foldChar).join(''));
  if (!words.length || !s) { frag.appendChild(document.createTextNode(s)); return frag; }
  // folded string with a map back to UTF-16 indices of the original
  let folded = '';
  const map = [];
  for (let i = 0; i < s.length;) {
    const cp = s.codePointAt(i);
    const ch = String.fromCodePoint(cp);
    const f = foldChar(ch);
    for (let k = 0; k < f.length; k++) map.push(i);
    folded += f;
    i += ch.length;
  }
  map.push(s.length);
  const ranges = [];
  for (const w of words) {
    let at = 0;
    while (w && (at = folded.indexOf(w, at)) >= 0) {
      ranges.push([map[at], map[at + w.length] ?? s.length]);
      at += w.length;
    }
  }
  ranges.sort((a, b) => a[0] - b[0]);
  let pos = 0;
  for (const [a, b] of ranges) {
    if (b <= pos) continue;
    const st = Math.max(a, pos);
    if (st > pos) frag.appendChild(document.createTextNode(s.slice(pos, st)));
    const m = document.createElement('mark');
    m.textContent = s.slice(st, b);
    frag.appendChild(m);
    pos = b;
  }
  if (pos < s.length) frag.appendChild(document.createTextNode(s.slice(pos)));
  return frag;
}

/** Code-point offset → UTF-16 index (re-export for kind modules). */
export { cpToUtf16 };

// ------------------------------------------------------------------ thumbnails (§3.5 Thumbnail rules)
// Cached per (id, size); a failed id is never retried until a `library` event lists it (invalidate()).
const THUMBS = new Map();          // key → {url, p}
// key → when a thumbnail came back empty (retried after FAILED_RETRY_MS: the engine may have been slow, and a
// render that timed out is cached by the engine when it finishes) or Infinity (the image would not decode)
const FAILED = new Map();
const FAILED_RETRY_MS = 5000;
const MAX_THUMBS = 400;
let thumbEngine = null;

export function thumbnail(engine, id, size) {
  thumbEngine = engine;
  const key = id + ':' + size;
  if (FAILED.has(key)) {
    if (Date.now() - FAILED.get(key) < FAILED_RETRY_MS) return Promise.resolve(null);
    FAILED.delete(key);
  }
  const hit = THUMBS.get(key);
  if (hit) { THUMBS.delete(key); THUMBS.set(key, hit); return hit.p; }
  const entry = { url: null, p: null };
  entry.p = Promise.resolve().then(() => engine.thumbnailUrl(id, { size })).then((url) => {
    entry.url = url || null;
    if (!url) { FAILED.set(key, Date.now()); THUMBS.delete(key); }
    return entry.url;
  }, () => { FAILED.set(key, Date.now()); THUMBS.delete(key); return null; });
  THUMBS.set(key, entry);
  while (THUMBS.size > MAX_THUMBS) {
    const [k, old] = THUMBS.entries().next().value;
    THUMBS.delete(k);
    if (old.url) Promise.resolve(engine.releaseUrl(old.url)).catch(() => {});
  }
  return entry.p;
}

/** Mark a thumbnail as broken (image load error). */
export function thumbnailFailed(id, size) {
  const key = id + ':' + size;
  FAILED.set(key, Infinity);
  const e = THUMBS.get(key);
  THUMBS.delete(key);
  if (e && e.url && thumbEngine) Promise.resolve(thumbEngine.releaseUrl(e.url)).catch(() => {});
}

/** Forget thumbnails of these ids (a `library` event listed them), or all when ids is null. */
export function invalidateThumbnails(ids) {
  const set = ids ? new Set(ids.map(String)) : null;
  for (const [k, e] of [...THUMBS]) {
    if (!set || set.has(k.split(':')[0])) {
      THUMBS.delete(k);
      if (e.url && thumbEngine) Promise.resolve(thumbEngine.releaseUrl(e.url)).catch(() => {});
    }
  }
  for (const k of [...FAILED.keys()]) if (!set || set.has(k.split(':')[0])) FAILED.delete(k);
}

/** <span class="thumb"> with the kind icon, replaced by the thumbnail when it arrives. */
export function thumbBox(engine, hit, size, cls = 'thumb') {
  const box = h('span', { class: cls, 'aria-hidden': 'true', 'data-kind': hit.kind }, kindIcon(hit.kind, { class: 'thumb-icon' }));
  if (box.classList.contains('thumb-l')) {
    // grid tiles: text-heavy pictures are fitted inside the tile, photos fill it (thumbfit.js)
    box.dataset.fit = tileFit(hit);
    if (box.dataset.fit === 'contain') box.classList.add('fit-contain');
  }
  if (hit.hasThumb) {
    box.dataset.thumbId = String(hit.id);
    box.dataset.thumbSize = String(size);
  }
  return box;
}

/** Load the thumbnail into a box made by thumbBox (call only for boxes in view). */
export function fillThumb(engine, box) {
  if (!box || box.dataset.thumbDone || !box.dataset.thumbId) return;
  box.dataset.thumbDone = '1';
  const id = Number(box.dataset.thumbId);
  const size = Number(box.dataset.thumbSize);
  thumbnail(engine, id, size).then((url) => {
    if (!url && box.isConnected && !box.dataset.thumbRetry) {
      // one more try for a box still on screen: the first render may have outlasted render.waitSec (a video poster
      // while the video worker starts); the engine caches it when it finishes
      box.dataset.thumbRetry = '1';
      setTimeout(() => { if (box.isConnected) { delete box.dataset.thumbDone; fillThumb(engine, box); } }, FAILED_RETRY_MS + 100);
      return;
    }
    if (!url || !box.isConnected) return;
    const img = h('img', { alt: '', decoding: 'async', draggable: 'false' });
    img.addEventListener('load', () => {
      clear(box);
      if (box.dataset.fit === 'auto' && imageHasPlainEdges(img)) box.classList.add('fit-contain');
      box.appendChild(img);
      // grid tiles: a play badge on video frames, so a video reads as a video even when its frame is plain
      if (box.dataset.kind === 'video' && box.classList.contains('thumb-l')) box.appendChild(h('span', { class: 'thumb-play' }, icon('play')));
      box.classList.add('has-img');
    }, { once: true });
    img.addEventListener('error', () => thumbnailFailed(id, size), { once: true });
    img.src = url;
  });
}

// ------------------------------------------------------------------ floating menus and popovers
let openMenu = null;

/** Close the open local menu (if any). */
export function closeMenu() {
  if (openMenu) { const m = openMenu; openMenu = null; m.close(); }
}

/** Position a floating element under (or above) an anchor rect, inside the viewport. */
export function place(el, rect, opts = {}) {
  const vw = globalThis.innerWidth || 1200;
  const vh = globalThis.innerHeight || 800;
  const r = rect || { left: vw / 2, right: vw / 2, top: vh / 3, bottom: vh / 3, width: 0, height: 0 };
  el.style.visibility = 'hidden';
  el.style.left = '0px'; el.style.top = '0px';
  const w = el.offsetWidth; const hgt = el.offsetHeight;
  let left = opts.alignRight ? r.right - w : r.left;
  left = Math.max(8, Math.min(left, vw - w - 8));
  let top = r.bottom + 6;
  if (top + hgt > vh - 8 && r.top - hgt - 6 > 8) top = r.top - hgt - 6;
  el.style.left = Math.round(left) + 'px';
  el.style.top = Math.round(Math.max(8, top)) + 'px';
  el.style.visibility = '';
}

/**
 * A small menu anchored to a button: items [{label, run, danger?, cap?, hidden?, checked?}] or 'sep'.
 * Arrow keys move, Enter runs, Esc / outside click close; focus returns to the anchor.
 */
export function menu(anchor, items, opts = {}) {
  closeMenu();
  const list = items.filter((it) => it === 'sep' || (it && !it.hidden));
  const el = h('div', { class: 'p11-menu', role: 'menu', 'aria-label': opts.label || 'Menu' });
  const buttons = [];
  for (const it of list) {
    if (it === 'sep') { el.appendChild(h('div', { class: 'p11-menu-sep', role: 'separator' })); continue; }
    const b = h('button', {
      type: 'button', role: it.checked !== undefined ? 'menuitemradio' : 'menuitem', class: it.danger ? 'danger' : null,
      'aria-checked': it.checked !== undefined ? String(Boolean(it.checked)) : null, tabindex: '-1',
    }, it.icon ? icon(it.icon) : null, h('span', null, it.label));
    b.addEventListener('click', (ev) => { ev.stopPropagation(); closeMenu(); try { it.run && it.run(anchor); } catch (e) { console.warn(e); } });
    buttons.push(b);
    el.appendChild(b);
  }
  const onDoc = (ev) => { if (!el.contains(ev.target) && ev.target !== anchor && !anchor.contains(ev.target)) closeMenu(); };
  el.addEventListener('keydown', (ev) => {
    const i = buttons.indexOf(document.activeElement);
    if (ev.key === 'ArrowDown' || ev.key === 'ArrowUp') {
      ev.preventDefault(); ev.stopPropagation();
      const n = buttons.length;
      const j = ev.key === 'ArrowDown' ? (i + 1) % n : (i - 1 + n) % n;
      if (buttons[j]) buttons[j].focus();
    } else if (ev.key === 'Escape') {
      ev.preventDefault(); ev.stopPropagation(); closeMenu(); anchor.focus();
    } else if (ev.key === 'Tab') { closeMenu(); }
  });
  document.body.appendChild(el);
  place(el, anchor.getBoundingClientRect(), opts);
  anchor.setAttribute('aria-expanded', 'true');
  const m = {
    el,
    close() {
      document.removeEventListener('mousedown', onDoc, true);
      el.remove();
      anchor.setAttribute('aria-expanded', 'false');
    },
  };
  openMenu = m;
  setTimeout(() => document.addEventListener('mousedown', onDoc, true), 0);
  if (buttons[0]) buttons[0].focus();
  return m;
}

/** Copy text to the clipboard; resolves true on success. */
export async function copyText(text) {
  try {
    if (navigator.clipboard && navigator.clipboard.writeText) { await navigator.clipboard.writeText(String(text)); return true; }
  } catch { /* fall through */ }
  try {
    const ta = h('textarea', { class: 'p11-offscreen', 'aria-hidden': 'true' });
    ta.value = String(text);
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand('copy');
    ta.remove();
    return ok;
  } catch { return false; }
}

/** actions.toast without ever throwing (P12 owns toasts; a failure there must not break P11 views). */
export function toast(ctx, message, action) {
  try {
    const p = ctx.actions.toast(message, action);
    if (p && p.catch) p.catch(() => {});
  } catch { /* ignore */ }
}

/** Call a cross-view action (P12) and swallow its rejection (actions handle their own errors with toasts). */
export function act(ctx, name, ...args) {
  try {
    const p = ctx.actions[name](...args);
    if (p && p.catch) p.catch(() => {});
    return p;
  } catch { return null; }
}

// ------------------------------------------------------------------ Open / Open copy (§3.13, §6.2)
/**
 * Open a file through engine.open(id) on both engines (§6.2). Mac: the default app; a risky type is revealed
 * instead and the toast says "Shown in Finder"; the UI then calls markOpened(id). Browser: the "Open copy" rules
 * live inside WebEngine.open (typed blob in a new tab for the allowlisted types, a download for everything else,
 * markOpened included), so the page never builds or leaks the blob URL itself. A failure (file moved, drive not
 * connected…) shows the engine's message as a toast; it never rejects.
 * @returns {Promise<'opened'|'revealed'|'tab'|'download'|'failed'>}
 */
export async function openFile(ctx, id, file) {
  const { engine } = ctx;
  const caps = engine.capabilities || {};
  let r;
  try {
    r = await engine.open(id);
  } catch (e) {
    const name = (file && file.name) || 'this file';
    toast(ctx, (e && e.message && e.message !== e.code) ? e.message : `Couldn't open ${name}.`);
    return 'failed';
  }
  if (caps.openWithDefaultApp) {
    Promise.resolve().then(() => engine.markOpened(id)).catch(() => {});
    if (r && r.revealed) { toast(ctx, 'Shown in Finder'); return 'revealed'; }
    return 'opened';
  }
  if (r && r.downloaded) return 'download';
  return r && r.opened ? 'tab' : 'opened';
}

/** Shared filetypes.json (groups, typeAliases) — fetched once, same origin. */
let filetypesP = null;
export function filetypes() {
  if (!filetypesP) {
    filetypesP = fetch(new URL('../../../shared/filetypes.json', import.meta.url).href, { credentials: 'same-origin' })
      .then((r) => (r.ok ? r.json() : null)).catch(() => null);
  }
  return filetypesP;
}

/** Shared constants.json — fetched once. */
let constantsP = null;
export function constants() {
  if (!constantsP) {
    constantsP = fetch(new URL('../../../shared/constants.json', import.meta.url).href, { credentials: 'same-origin' })
      .then((r) => (r.ok ? r.json() : null)).catch(() => null);
  }
  return constantsP;
}

/** Narrow window: preview is a slide-over (§3.1). */
export const NARROW_PX = 1000;
export function isNarrow() { return (globalThis.innerWidth || 1200) < NARROW_PX; }
