// DOM helpers shared by the file views (docs/V2-PLAN.md §3.5.2, §3.5.6, §3.5.7; docs/SPEC.md §3.13). Owner: W2-RESULTS
// (was P11): titles and the smart-title marker, highlighting, thumbnails, mini text previews, code lines, menus.
// Imported lazily by views only in the page; module top level touches no DOM so Node can import the views.

import { h, icon, clear, setMarkedHtml } from '../../dom.js';
import { cpToUtf16 } from '../../../engine/core/cp.js';
import { tileFit, imageHasPlainEdges, isPage } from '../../thumbfit.js';
import { kindTile } from '../../kinds.js';
import { FILE_MANAGER } from '../../words.js';

/** files.kind → sprite glyph (§3.11: kinds are told apart by icon, not colour). */
export const KIND_ICON = Object.freeze({
  image: 'photo', design: 'photo', video: 'video', audio: 'audio', pdf: 'pdf', document: 'doc', presentation: 'slides',
  ebook: 'doc', text: 'doc', spreadsheet: 'sheet', code: 'code', data: 'code', archive: 'archive', email: 'email',
  font: 'text', app: 'folder', folder: 'folder', other: 'doc',
});

/** Reason.kind → glyph for the reason line. */
export const REASON_ICON = Object.freeze({
  filename: 'search', title: 'title', tag: 'tag', label: 'photo', folder: 'folder', code: 'code', page: 'pdf',
  text: 'doc', meta: 'filter', photo_text: 'text', screenshot_text: 'text', scan_page: 'pdf', video_text: 'video',
  speech: 'waveform', meaning: 'sparkle', looks: 'eye',
});

export function kindIcon(kind, opts) { return icon(KIND_ICON[kind] || 'doc', opts); }
export function reasonIcon(kind, opts) { return icon(REASON_ICON[kind] || 'search', opts); }

/** Line 1 of a hit: always the file's own name. The title Sift works out from the inside is searchable, but it never
 *  stands in for the name (the user's decision, 2026-12-22: no forced renaming, also not in what is shown). */
export function titleOf(hit) { return (hit && hit.name) || ''; }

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
  for (const k of [...TEXTS.keys()]) if (!set || set.has(k.split(':')[0])) TEXTS.delete(k);
}

/** The thumbnail URL when it is already loaded (no request), else null. */
function readyThumbnail(id, size) {
  const e = THUMBS.get(id + ':' + size);
  return (e && e.url) || null;
}

/** <span class="thumb"> with the kind tile (§3.5.2), replaced by the thumbnail when it arrives. */
export function thumbBox(engine, hit, size, cls = 'thumb') {
  const large = /(^|\s)thumb-l(\s|$)/.test(cls);
  const box = h('span', { class: cls, 'aria-hidden': 'true', 'data-kind': hit.kind },
    kindTile(hit, large ? 72 : /(^|\s)thumb-s(\s|$)/.test(cls) ? 32 : 44));
  if (isPage(hit) && hit.hasThumb) box.classList.add('is-page');
  if (large) {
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
  const ready = readyThumbnail(id, size);            // seen before: no fade, so rebuilt rows never flicker
  if (ready) { showThumb(box, id, size, ready, false); return; }
  thumbnail(engine, id, size).then((url) => {
    if (!url && box.isConnected && !box.dataset.thumbRetry) {
      // one more try for a box still on screen: the first render may have outlasted render.waitSec (a video poster
      // while the video worker starts); the engine caches it when it finishes
      box.dataset.thumbRetry = '1';
      setTimeout(() => { if (box.isConnected) { delete box.dataset.thumbDone; fillThumb(engine, box); } }, FAILED_RETRY_MS + 100);
      return;
    }
    if (url && box.isConnected) showThumb(box, id, size, url, true);
  });
}

function showThumb(box, id, size, url, fade) {
  const img = h('img', { alt: '', decoding: fade ? 'async' : 'sync', draggable: 'false', class: fade ? 'fade-in' : null });
  img.addEventListener('load', () => {
    clear(box);
    if (box.dataset.fit === 'auto' && imageHasPlainEdges(img)) box.classList.add('fit-contain');
    if (box.classList.contains('is-page')) box.classList.toggle('is-wide', img.naturalWidth > img.naturalHeight);
    box.appendChild(img);
    box.classList.add('has-img');
  }, { once: true });
  img.addEventListener('error', () => thumbnailFailed(id, size), { once: true });
  img.src = url;
}

// ------------------------------------------------------------------ text for mini previews and code lines
// First characters of files, cached per (id, limit); dropped by invalidateThumbnails() like the pictures.
const TEXTS = new Map();           // 'id:limit' → Promise<string>
const MAX_TEXTS = 300;

/** The first `limit` characters of a file's text ('' when it has none or it cannot be read). */
export function fileText(engine, id, limit) {
  const key = `${id}:${limit}`;
  const hit = TEXTS.get(key);
  if (hit) { TEXTS.delete(key); TEXTS.set(key, hit); return hit; }
  const p = Promise.resolve().then(() => engine.getText(id, { col: 'content', limit }))
    .then((r) => (r && r.text) || '', () => { TEXTS.delete(key); return ''; });
  TEXTS.set(key, p);
  while (TEXTS.size > MAX_TEXTS) TEXTS.delete(TEXTS.keys().next().value);
  return p;
}

const CODE_LINE_CHARS = 40000;     // a match further down keeps the symbol name instead of the source line

/** Line `n` (1-based) of a code file, without its indentation; '' when it lies beyond the first 40,000 characters. */
export async function sourceLine(engine, id, n) {
  if (!(n >= 1)) return '';
  const text = await fileText(engine, id, CODE_LINE_CHARS);
  const lines = text.split('\n');
  if (n > lines.length || (n === lines.length && text.length >= CODE_LINE_CHARS)) return '';
  return lines[n - 1].trim();
}

const plainText = (s) => String(s || '').normalize('NFKD').replace(/[\u0300-\u036f]/g, '');

/**
 * The line of `text` that shows a match on part of a symbol ('parse' in parseManifest): the first line where a word sits
 * inside a longer identifier, else where it starts a word, else where it occurs at all. Pure; exported for tests.
 * @returns {{line:number, text:string}|null} 1-based
 */
export function findCodeLine(text, words) {
  const want = [...new Set((words || []).map((w) => plainText(w).replace(/[*"]/g, '').trim().toLowerCase()).filter(Boolean))];
  if (!want.length) return null;
  let best = null; let rank = 3;
  const lines = String(text || '').split('\n');
  for (let n = 0; n < lines.length && rank > 0; n++) {
    const s = plainText(lines[n]);
    const low = s.toLowerCase();
    for (const w of want) {
      for (let at = low.indexOf(w); at >= 0; at = low.indexOf(w, at + 1)) {
        const before = s[at - 1] || ''; const first = s[at]; const after = s[at + w.length] || '';
        const starts = !/[\p{L}\p{N}]/u.test(before) || (/\p{Lu}/u.test(first) && !/\p{Lu}/u.test(before));
        const ends = !/\p{Ll}/u.test(after);
        const r = !starts ? 2 : ends && (/[\p{L}\p{N}_]/u.test(before) || /[\p{L}\p{N}_]/u.test(after)) ? 0 : 1;
        if (r < rank) { rank = r; best = { line: n + 1, text: lines[n].trim() }; }
      }
    }
  }
  return best;
}

/** The line of a marked snippet that holds its first <mark>, trimmed, with balanced marks ('' without a mark). */
export function markedLine(html) {
  const s = String(html || '');
  const at = s.indexOf('<mark>');
  if (at < 0) return '';
  const a = s.lastIndexOf('\n', at) + 1;
  const e = s.indexOf('\n', at);
  let line = s.slice(a, e < 0 ? s.length : e).trim();
  const open = line.split('<mark>').length - line.split('</mark>').length;
  if (open > 0) line += '</mark>';
  return line;
}

/**
 * The source line of a 'code' reason with its line number, in mono: "12  def parse_invoice(text):". The match in the
 * text shows at once from the snippet; a symbol match (whose snippet is index text, not source) shows the symbol and
 * is replaced by the line itself when getText answers. A match on part of a symbol has no line number: the line is
 * looked up in the text.
 */
export function codeLine(engine, hit, terms) {
  const r = hit.reason || {};
  const src = h('span', { class: 'code-src' });
  const number = (n) => h('span', { class: 'code-no' }, String(n));
  const el = h('span', { class: 'code-line' }, r.line != null ? number(r.line) : null, src);
  const plain = r.col !== 'symbols' ? markedLine(r.snippetHtml) : '';
  if (plain) setMarkedHtml(src, plain);
  else {
    src.appendChild(highlightTerms(r.symbol || '', terms));
    if (r.line != null) {
      sourceLine(engine, hit.id, r.line).then((line) => { if (line) { clear(src); src.appendChild(highlightTerms(line, terms)); } });
    } else {
      const words = [r.symbol, ...(terms || [])].filter(Boolean);
      fileText(engine, hit.id, CODE_LINE_CHARS).then((text) => {
        const found = findCodeLine(text, words);
        if (!found) return;
        clear(src);
        src.appendChild(highlightTerms(found.text, words));
        el.insertBefore(number(found.line), src);
      });
    }
  }
  return el;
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
 * A small menu anchored to a button (the kit's .menu, §3.5.1): items [{label, run, icon?, danger?, hidden?, checked?,
 * disabled?, title?, key?}] or 'sep'. Items with `checked` are radio items with a check mark column.
 * Arrow keys move, Enter runs, Esc / outside click close; focus returns to the anchor (opts.back: how, when the anchor may
 * have been drawn again meanwhile) before an item runs, so an item can still put it elsewhere.
 */
export function menu(anchor, items, opts = {}) {
  if (openMenu && openMenu.anchor === anchor) { closeMenu(); return null; }      // a second click closes it
  closeMenu();
  const list = items.filter((it) => it === 'sep' || (it && !it.hidden));
  const el = h('div', { class: 'menu cm-menu', role: 'menu', 'aria-label': opts.label || 'Menu' });
  const buttons = [];
  const back = opts.back || (() => { if (anchor.isConnected) anchor.focus({ preventScroll: true }); });
  for (const it of list) {
    if (it === 'sep') { el.appendChild(h('div', { class: 'menu-sep', role: 'separator' })); continue; }
    const radio = it.checked !== undefined;
    const b = h('button', {
      type: 'button', role: radio ? 'menuitemradio' : 'menuitem', class: ['menu-item', it.danger && 'danger'],
      'aria-checked': radio ? String(Boolean(it.checked)) : null, tabindex: '-1', disabled: Boolean(it.disabled), title: it.title || null,
    }, radio ? h('span', { class: 'menu-check', 'aria-hidden': 'true' }, it.checked ? icon('check') : null) : null,
    it.icon ? icon(it.icon) : null, h('span', null, it.label), it.key ? h('span', { class: 'menu-key' }, it.key) : null);
    b.addEventListener('click', (ev) => { ev.stopPropagation(); closeMenu(); back(); try { it.run && it.run(anchor); } catch (e) { console.warn(e); } });
    if (!it.disabled) buttons.push(b);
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
      ev.preventDefault(); ev.stopPropagation(); closeMenu(); back();
    } else if (ev.key === 'Tab') { closeMenu(); back(); }           // and on from there
  });
  el.style.setProperty('--origin', opts.alignRight ? 'top right' : 'top left');
  document.body.appendChild(el);
  place(el, anchor.getBoundingClientRect(), opts);
  const says = anchor.getAttribute('role') !== 'treeitem';          // a folder of a tree says there whether it is open
  if (says) anchor.setAttribute('aria-expanded', 'true');
  const m = {
    el, anchor,
    close() {
      document.removeEventListener('mousedown', onDoc, true);
      el.remove();
      if (says) anchor.setAttribute('aria-expanded', 'false');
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
 * instead and the toast says "Shown in Finder"; an app chosen for this type that is gone is named (r.appGone); the UI then calls markOpened(id). Browser: the "Open copy" rules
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
  if (!(r && (r.downloaded || r.revealed))) pausePlaying([id]);
  if (caps.openWithDefaultApp) {
    Promise.resolve().then(() => engine.markOpened(id)).catch(() => {});
    if (r && r.revealed) { toast(ctx, `Shown in ${FILE_MANAGER}`); return 'revealed'; }
    if (r && r.appGone) toast(ctx, `${r.appGone} is gone, so the default app opened this. Choose another one with “Open with”.`);
    return 'opened';
  }
  if (r && r.downloaded) return 'download';
  return r && r.opened ? 'tab' : 'opened';
}

const players = new Set();             // {id, media} of every player on screen (_media.js player())
/** Know a player of file `id` while it is there. Returns the function that forgets it. */
export function addPlayer(id, media) {
  const p = { id, media };
  players.add(p);
  return () => players.delete(p);
}
/** Files that open in another app do not go on playing here as well. */
export function pausePlaying(ids) {
  for (const p of players) if (ids.includes(p.id) && !p.media.paused) p.media.pause();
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
