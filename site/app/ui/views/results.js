// View 'results' (docs/V2-PLAN.md §3.5.5-§3.5.7, §4.1 D2; docs/SPEC.md §3.5, §3.7, §3.10, §3.12). Owner: W2-RESULTS.
// Results tools in #results-tools (count · sort · list/grid · ⋯), did-you-mean, closest matches with "Remove <word>",
// a virtual ARIA listbox of 64 px rows (list) or fluid 4:3 tiles (grid), paging 50 at a time up to 1,000, quiet live
// updates ("N new matches"), and the empty states: keep typing, nothing found, search failed.
// Keys (list scope): ↓ ↑ move (a row of tiles in the grid, ← → one tile), Enter open, ⌘↵ reveal, S star, G list/grid.
// ⌘A and ← → are the listbox's own keydown.
// While a folder is open (result.folder) views/folders.js puts its subfolders into #results-lead, which scrolls with the
// list; it answers 'sift:enter-folders' (detail {from: 'top'|'files'}) when the arrow keys get there. Rows and tiles can
// be dragged onto folders (views/folders/_drag.js).

import { controller } from './preview/_search.js';
import { plainWords, tokenize, stripScope, composeQ } from './preview/_query.js';
import {
  titleOf, highlightTerms, reasonIcon, thumbBox, fillThumb, fileText, codeLine, invalidateThumbnails, menu, copyText,
  toast, act, openFile, isNarrow,
} from './preview/_common.js';
import { centreMark, onlyName } from './preview/_inspector.js';
import { badgeOf, langName, tintOf } from '../kinds.js';
import { miniMode, miniLines, miniTokens, firstSlide, MINI_CHARS } from '../thumbfit.js';
import { applyCapabilities } from '../../engine/contract.js';
import { quotedIn } from '../../engine/core/folders.js';
import { hitNeeds, waitingOnModel } from '../waiting.js';
import { FILE_MANAGER } from '../words.js';

export const KEYS = [
  { combo: 'ArrowDown', scope: 'list', label: 'Next result' },
  { combo: 'ArrowUp', scope: 'list', label: 'Previous result' },
  { combo: 'Enter', scope: 'list', label: 'Open' },
  { combo: 'Mod+Enter', scope: 'list', get label() { return `Reveal in ${FILE_MANAGER}`; } },
  { combo: 'S', scope: 'list', label: 'Star' },
  { combo: 'G', scope: 'list', label: 'List / grid' },
];

export const ROW_H = 64;
export const ROW_GAP = 2;
export const TILE_MIN = 176;
export const TILE_CAPTION = 46;          // caption under the media box: 6 px + title 13/18 + date 12/16 + slack
const TILE_MIN_PHONE = 140;              // two columns on a phone
const PITCH = ROW_H + ROW_GAP;
const LIST_PAD = 6;
const GRID_PAD_X = 16;
const GRID_PAD_Y = 12;
const OVERSCAN = 6;
const RISE_ROWS = 8;
const SKELETON_MS = 150;
// The size names the longer side, and a row crops to 44 px: at DPR 2 that needs 88 px on the shorter side, which a 96 px
// rendition of a 4:3 photo (72 px) or a 16:9 poster (54 px) does not have.
const THUMB_ROW = 256;
const THUMB_TILE = 512;                  // engines clamp to the nearest size they have

/** Sort menu entries (contract SORT_VALUES). `words`: needs free-text words to mean anything. */
export const SORTS = [
  { id: 'relevance', label: 'Relevance', words: true },
  { id: 'newest', label: 'Newest' },
  { id: 'largest', label: 'Largest first' },
  { id: 'name', label: 'Name' },
];

/**
 * Fluid grid geometry for a list of `width` px (§3.5.7): as many columns of at least 176 px as fit, sharing all of the
 * width; 4:3 media box; gap 12 px, 16 px from 1,200 px. Pure; exported for tests.
 */
export function gridMetrics(width) {
  const gap = width >= 1200 ? 16 : 12;
  const min = width < 480 ? TILE_MIN_PHONE : TILE_MIN;
  const w = Math.max(min, width - 2 * GRID_PAD_X);
  const cols = Math.max(1, Math.floor((w + gap) / (min + gap)));
  const tileW = Math.floor((w - (cols - 1) * gap) / cols);
  const mediaH = Math.round(tileW * 0.75);
  const tileH = mediaH + TILE_CAPTION;
  return { cols, gap, tileW, mediaH, tileH, pitch: tileH + gap };
}

/** Index range [first, last) of items to render for a scroll position (pure; exported for tests). */
export function windowRange(scrollTop, viewH, count, layout, cols = 1, pitch = 200, over = null) {
  if (!count) return [0, 0];
  if (layout === 'grid') {
    const o = over ?? 2;
    const r0 = Math.max(0, Math.floor(scrollTop / pitch) - o);
    const r1 = Math.ceil((scrollTop + viewH) / pitch) + o;
    return [Math.min(count, r0 * cols), Math.min(count, r1 * cols)];
  }
  const o = over ?? OVERSCAN;
  const a = Math.max(0, Math.floor(scrollTop / PITCH) - o);
  const b = Math.min(count, Math.ceil((scrollTop + viewH) / PITCH) + o);
  return [a, b];
}

function isActivatable(t) {
  return Boolean(t && t.closest && t.closest('button, a, input, select, textarea, audio, video, summary, [contenteditable="true"]'));
}

/** A focused control that uses the arrow keys itself (media players, sliders, fields): list arrows leave it alone. */
export function ownsArrows(t) {
  return Boolean(t && t.id !== 'results-list' && isActivatable(t) && t.tagName !== 'BUTTON');
}

/**
 * The status glyph of a row whose file is still being read: null when nothing is pending, when the file could not be
 * read (the warning says it all) or when the rest only waits on an optional helper (nothing is happening then, and a
 * permanent mark on the row would read as a fault: D1).
 */
export function pendingGlyph(hit, queue) {
  if (!hit || !hit.pendingDeep || hit.error || hitNeeds(hit, queue)) return null;
  return { cls: 'glyph-pending', label: 'Still reading this file' };
}

const fold = (s) => String(s || '').normalize('NFKD').replace(/[\u0300-\u036f]/g, '').toLowerCase();

/** The query text without its first free-text word equal to `word` ("harbor ferry timetabel" → "harbor ferry"). */
export function removeWord(text, word) {
  const want = fold(word).replace(/[*"]/g, '').trim();
  let done = false;
  const kept = tokenize(text).filter((t) => {
    if (done || !want || t.neg || t.type === 'space' || t.type === 'op' || t.type === 'paren') return true;
    if (fold(plainWords(t.raw)[0] || stripScope(t.raw)) !== want) return true;
    done = true;
    return false;
  });
  return kept.map((t) => t.raw).join('').replace(/\s+/g, ' ').trim();
}

/** Too little typed to look inside files (§4.2): one or two letters and nothing else. CJK words are that short. */
export function isShortQuery(text, pills) {
  if ((pills || []).some((p) => p.raw)) return false;
  const words = plainWords(text);
  const all = words.join('');
  return words.length > 0 && Array.from(all).length < 3 && !/[\u3040-\u30ff\u3400-\u9fff\uac00-\ud7af]/.test(all);
}

/** Line 2 facts of a hit as text: folder, language (never the word "code"), duration. Pure; exported for tests. */
export function rowFacts(hit, fmt) {
  const out = [];
  const folder = fmt.folderLabel(hit.folder);
  if (folder) out.push({ kind: 'folder', text: folder });
  if (hit.kind === 'code' && hit.lang) out.push({ kind: 'lang', text: langName(hit.lang) });
  if (hasDuration(hit)) out.push({ kind: 'duration', text: fmt.duration(hit.duration) });
  return out;
}

function hasDuration(hit) { return Boolean(hit.duration) && (hit.kind === 'audio' || hit.kind === 'video'); }

export function mount(ctx) {
  const { dom, keys, store, engine, fmt } = ctx;
  const { h, icon } = dom;
  const root = dom.slot('results');
  const toolsRoot = document.getElementById('results-tools');
  const ctl = controller(ctx);
  const caps = engine.capabilities || {};

  // ------------------------------------------------------------------ DOM skeleton
  const notice = h('div', { class: 'res-notice', hidden: true });
  const closest = h('div', { class: 'res-closest', hidden: true });
  const hint = h('div', { class: 'res-hint', hidden: true });
  const pending = h('div', { class: 'res-pending', role: 'note', hidden: true });
  const newPill = h('button', { type: 'button', class: 'res-newpill', hidden: true });
  const spacer = h('div', { class: 'res-spacer' });
  const layer = h('div', { class: 'res-layer' });
  const footer = h('div', { class: 'res-footer' });
  const list = h('div', {
    class: 'res-list', id: 'results-list', role: 'listbox', tabindex: '0', 'aria-label': 'Results', 'aria-multiselectable': 'true',
  }, spacer, layer, footer);
  const lead = h('div', { class: 'res-lead', id: 'results-lead' });
  const scroller = h('div', { class: 'res-scroll' }, lead, list);
  const skeleton = h('div', { class: 'res-skel', 'aria-hidden': 'true', hidden: true });
  const empty = h('div', { class: 'res-empty empty', hidden: true });
  const error = h('div', { class: 'res-error empty', hidden: true });
  const live = h('div', { class: 'sr-only', 'aria-live': 'polite', role: 'status' });
  const body = h('div', { class: 'res-body' }, newPill, scroller, skeleton, empty, error);
  const wrap = h('div', { class: 'res' }, notice, closest, hint, pending, body, live);
  if (root) { dom.clear(root); root.appendChild(wrap); }

  // results tools: right half of the filter bar. The wrapper also has the class `res`: specs find the layout buttons
  // as `.res [data-layout]`
  const count = h('span', { class: 'res-count' });
  const dedupe = h('button', { type: 'button', class: 'btn sm res-dedupe', 'data-cap': 'organize', 'aria-haspopup': 'menu', hidden: true }, 'Keep one of each…');
  const sortLabel = h('span', null, 'Relevance');
  const sortBtn = h('button', { type: 'button', class: 'btn ghost res-sort', 'aria-haspopup': 'menu', 'aria-expanded': 'false' }, sortLabel, icon('chevron-down'));
  const listBtn = h('button', { type: 'button', class: 'seg-btn', 'data-layout': 'list', title: 'List (G)', 'aria-label': 'List', 'aria-pressed': 'true' }, icon('list'));
  const gridBtn = h('button', { type: 'button', class: 'seg-btn', 'data-layout': 'grid', title: 'Grid (G)', 'aria-label': 'Grid', 'aria-pressed': 'false' }, icon('grid'));
  const seg = h('div', { class: 'seg res-seg', role: 'group', 'aria-label': 'Layout' }, listBtn, gridBtn);
  const moreBtn = h('button', { type: 'button', class: 'icon-btn res-more', title: 'More', 'aria-label': 'More actions', 'aria-haspopup': 'menu', 'aria-expanded': 'false' }, icon('more'));
  const controls = h('div', { class: 'res-controls' }, dedupe, sortBtn, seg, moreBtn);
  const tools = h('div', { class: 'res res-tools' }, count, controls);
  if (toolsRoot) { dom.clear(toolsRoot); toolsRoot.hidden = true; toolsRoot.appendChild(tools); }
  applyCapabilities(tools, caps);

  // ------------------------------------------------------------------ state
  let active = -1;
  let anchor = -1;
  let grid = gridMetrics(1000);
  let checking = false;               // the selection was started with a check box: every row shows its box
  const rendered = new Map();         // id → element
  let shown = new Set();              // ids of the previous result: they do not rise again
  let fresh = false;                  // the next renderWindow() draws a new result
  let lastResult = null;
  let lastScroll = 0;
  let announceTimer = null;
  let skelTimer = null;
  let moreFailed = false;
  let failed = null;                  // the last search failed: its message stands in for the list until a new result
  let failedIn = false;               // … it was the files of an open folder: the message is below its subfolders
  let waitingKey = Object.keys(waitingOnModel(store.get('queue'))).sort().join(',');

  /** The result on screen: none while the error is shown (the store still holds the one from before it). */
  const current = () => (failed ? null : store.get('result'));
  const hits = () => { const r = current(); return r ? r.hits : []; };
  /** How far the list has scrolled past the subfolders above it. */
  const listTop = () => Math.max(0, scroller.scrollTop - lead.offsetHeight);
  const enterFolders = (from) => !lead.dispatchEvent(new CustomEvent('sift:enter-folders', { cancelable: true, detail: { from } }));
  const canDrag = Boolean(globalThis.matchMedia && globalThis.matchMedia('(pointer: fine)').matches);
  const layout = () => store.get('layout') || 'list';
  const isGrid = () => layout() === 'grid';
  const visible = () => Boolean(String(store.get('q') || '').trim() || store.get('result'));

  function announce(msg) {
    clearTimeout(announceTimer);
    announceTimer = setTimeout(() => { live.textContent = msg; }, 250);
  }

  // ------------------------------------------------------------------ rows and tiles
  function metaLine(hit) {
    const parts = [];
    const res = current();
    const here = Boolean(res && res.folder && !res.folder.deep);        // every file is in the open folder: its size says more
    if (here && fmt.bytes) parts.push(h('span', { class: 'hit-size' }, fmt.bytes(hit.size)));
    for (const f of rowFacts(hit, fmt)) {
      if (here && f.kind === 'folder') continue;
      if (f.kind === 'folder') {
        const fb = h('button', { type: 'button', class: 'hit-folder', tabindex: '-1', title: `Show everything in ${f.text}`, 'data-folder': f.text }, f.text);
        fb.addEventListener('click', (ev) => { ev.stopPropagation(); ctl.addFilter(quotedIn(f.text), `In ${f.text}`); });
        parts.push(fb);
      } else parts.push(h('span', { class: f.kind === 'lang' ? 'hit-lang' : 'hit-dur' }, f.text));
    }
    const out = [];
    parts.forEach((p, i) => { if (i) out.push(h('span', { class: 'hit-sep', 'aria-hidden': 'true' }, '·')); out.push(p); });
    return out;
  }

  /** Reason label for a row: the code line itself carries the number and the symbol, so the label stays short. */
  function shortLabel(r) { return r.kind === 'code' ? 'In code' : fmt.reasonLead(r); }

  function reasonLine(hit, terms, inTile) {
    const r = hit.reason;
    if (!r) return null;
    const snip = h('span', { class: 'hit-snippet' });
    if (r.kind === 'code') snip.appendChild(codeLine(engine, hit, terms));
    else {
      dom.setMarkedHtml(snip, fmt.reasonHtml(r));
      if (r.kind === 'filename') onlyName(snip, hit.name); else centreMark(snip, 28);      // one line: the match stays in sight
    }
    let more = null;
    if (!inTile && hit.moreReasons > 0) {
      const what = `${fmt.plural(hit.moreReasons, 'more match', 'more matches')} in this file`;
      more = h('button', { type: 'button', class: 'badge hit-more', tabindex: '-1', title: what, 'aria-label': what }, `+${hit.moreReasons}`);
      more.addEventListener('click', (ev) => { ev.stopPropagation(); openMatches(hit); });
    }
    return h('div', { class: inTile ? 'tile-reason' : 'hit-l3' }, reasonIcon(r.kind, { class: 'hit-ricon' }),
      h('span', { class: 'hit-rlabel' }, shortLabel(r)), snip, more);
  }

  function starButton(hit) {
    const star = h('button', { type: 'button', class: ['hit-star', hit.favorite && 'on'], tabindex: '-1',
      'aria-label': hit.favorite ? 'Remove star' : 'Star', 'aria-pressed': String(Boolean(hit.favorite)), title: hit.favorite ? 'Starred' : 'Star (S)' },
    icon(hit.favorite ? 'star-fill' : 'star'));
    star.addEventListener('click', (ev) => { ev.stopPropagation(); setStar([hit.id], !hit.favorite); });
    return star;
  }

  function checkButton(hit) {
    const box = h('button', { type: 'button', class: 'check hit-check', role: 'checkbox', tabindex: '-1', 'aria-checked': 'false', 'aria-label': `Select ${titleOf(hit)}` });
    box.addEventListener('click', (ev) => { ev.stopPropagation(); toggleCheck(hit, ev.shiftKey); });
    return box;
  }

  function moreButton(hit) {
    const b = h('button', { type: 'button', class: 'icon-btn sm hit-menu', tabindex: '-1', title: 'More', 'aria-label': `Actions for ${titleOf(hit)}`, 'aria-haspopup': 'menu' }, icon('more'));
    b.addEventListener('click', (ev) => { ev.stopPropagation(); openContext(hit, b); });
    return b;
  }

  function errorText(hit) { return `Couldn't read: ${fmt.errorLabel(hit.error)}`; }

  function rowGlyphs(hit) {
    const out = [];
    const pend = pendingGlyph(hit, store.get('queue'));
    if (pend) out.push(h('span', { class: ['glyph', pend.cls], role: 'img', 'aria-label': pend.label, title: pend.label }));
    if (hit.error) out.push(h('span', { class: 'glyph glyph-warn', role: 'img', 'aria-label': errorText(hit), title: errorText(hit) }, icon('warning')));
    if (hit.status === 'offline') out.push(h('span', { class: 'glyph glyph-offline', role: 'img', 'aria-label': 'Drive not connected', title: 'Drive not connected' }, icon('offline')));
    return out;
  }

  function accessibleName(hit) {
    const t = titleOf(hit);
    const r = hit.reason ? fmt.reasonLabel(hit.reason) : '';
    return r ? `${t}, ${r}` : t;
  }

  function buildRow(hit, terms) {
    return [
      h('span', { class: 'hit-media' }, thumbBox(engine, hit, THUMB_ROW, 'thumb'), checkButton(hit)),
      h('div', { class: 'hit-body' },
        h('div', { class: 'hit-l1' }, h('span', { class: 'hit-title' }, highlightTerms(titleOf(hit), terms)),
          hit.date ? h('span', { class: 'hit-date' }, fmt.relDate(hit.date)) : null),
        h('div', { class: 'hit-l2' }, metaLine(hit)),
        reasonLine(hit, terms, false)),
      h('div', { class: 'hit-right' }, rowGlyphs(hit), starButton(hit), moreButton(hit)),
    ];
  }

  function buildTile(hit, terms) {
    const media = h('div', { class: ['tile-media', `k-${tintOf(hit)}`] }, thumbBox(engine, hit, THUMB_TILE, 'thumb thumb-l'),
      reasonLine(hit, terms, true),
      hit.kind === 'video' ? h('span', { class: 'thumb-dur' }, icon('play'), hit.duration ? fmt.duration(hit.duration) : null) : null,
      hit.error ? h('span', { class: 'tile-warn', role: 'img', 'aria-label': errorText(hit), title: errorText(hit) }, icon('warning'), "Couldn't read") : null,
      checkButton(hit), starButton(hit));
    const sub = hit.kind === 'audio' && hit.duration ? fmt.duration(hit.duration) : hit.date ? fmt.relDate(hit.date) : '';
    return [media,
      h('div', { class: 'tile-cap', title: hit.name }, h('span', { class: 'tile-title' }, highlightTerms(titleOf(hit), terms))),
      h('div', { class: 'tile-sub' }, sub)];
  }

  function build(hit, i, terms) {
    const el = h('div', {
      class: isGrid() ? 'tile' : ['hit-row', !hit.reason && 'two'], role: 'option', id: `hit-${hit.id}`, 'data-id': String(hit.id), 'data-index': String(i),
      'aria-label': accessibleName(hit), 'aria-selected': 'false', draggable: canDrag ? 'true' : null,
    }, isGrid() ? buildTile(hit, terms) : buildRow(hit, terms));
    el.__hit = hit;
    el.__layout = layout();
    return el;
  }

  /** The first lines of a code, text or document file on a small page (§3.5.7); only for tiles in view. */
  function fillMini(el, hit) {
    if (el.__mini || hit.hasThumb || hit.error) return;
    const mode = miniMode(hit);
    if (!mode) return;
    el.__mini = true;
    fileText(engine, hit.id, MINI_CHARS).then((text) => {
      const lines = miniLines(mode === 'slide' ? firstSlide(text) : text);
      const box = el.querySelector('.thumb-l');
      if (!lines.length || !box || !el.isConnected) return;
      dom.clear(box);
      box.classList.add('has-mini');
      box.appendChild(h('span', { class: ['tile-page', `mini-${mode}`, 'fade-in'] }, lines.map((line) =>
        h('span', { class: 'mini-line' }, mode === 'code' && hit.kind !== 'spreadsheet'
          ? miniTokens(line).map((t) => (t.cls ? h('span', { class: t.cls }, t.text) : t.text)) : line || ' '))));
      const badge = badgeOf(hit);
      if (badge) box.appendChild(h('span', { class: 'badge tile-badge' }, badge.text));
    });
  }

  // ------------------------------------------------------------------ virtual window
  function measure() {
    if (!isGrid()) return;
    grid = gridMetrics(list.clientWidth || scroller.clientWidth || 1000);
    list.style.setProperty('--tile-w', `${grid.tileW}px`);
    list.style.setProperty('--media-h', `${grid.mediaH}px`);
  }

  function position(el, i) {
    if (isGrid()) {
      const x = GRID_PAD_X + (i % grid.cols) * (grid.tileW + grid.gap);
      const y = GRID_PAD_Y + Math.floor(i / grid.cols) * grid.pitch;
      el.style.transform = `translate(${x}px, ${y}px)`;
    } else el.style.transform = `translateY(${LIST_PAD + i * PITCH}px)`;
  }

  function totalHeight(n) {
    return isGrid() ? GRID_PAD_Y * 2 + Math.ceil(n / grid.cols) * grid.pitch : LIST_PAD * 2 + n * PITCH;
  }

  function renderWindow() {
    const list_ = hits();
    const res = current();
    measure();
    spacer.style.height = totalHeight(list_.length) + 'px';
    const top = listTop();
    const viewH = scroller.clientHeight || 600;
    const [a, b] = windowRange(top, viewH, list_.length, layout(), grid.cols, grid.pitch);
    const [va, vb] = isGrid() ? windowRange(top, viewH, list_.length, 'grid', grid.cols, grid.pitch, 0) : [0, 0];
    const want = new Set();
    const terms = (res && res.terms) || [];
    const sel = store.get('selection') || new Set();
    if (!sel.size) checking = false;
    list.classList.toggle('checking', checking || sel.size > 1);
    for (let i = a; i < b; i++) {
      const hit = list_[i];
      want.add(hit.id);
      let el = rendered.get(hit.id);
      if (!el || el.__hit !== hit || el.__layout !== layout()) {
        const next = build(hit, i, terms);
        if (fresh && i < RISE_ROWS && !shown.has(hit.id)) {
          next.classList.add('rise');
          next.style.animationDelay = `${i * 20}ms`;
        }
        if (el) el.replaceWith(next); else layer.appendChild(next);
        el = next;
        rendered.set(hit.id, el);
      }
      el.dataset.index = String(i);
      position(el, i);
      const on = sel.has(hit.id);
      el.classList.toggle('selected', on);
      el.setAttribute('aria-selected', String(on));
      el.classList.toggle('active', i === active);
      const box = el.querySelector('.hit-check');
      if (box) box.setAttribute('aria-checked', String(on));
      fillThumb(engine, el.querySelector('.thumb'));
      if (isGrid() && i >= va && i < vb) fillMini(el, hit);
    }
    for (const [id, el] of rendered) if (!want.has(id)) { el.remove(); rendered.delete(id); }
    if (fresh) { shown = new Set(list_.map((x) => x.id)); fresh = false; }
    renderFooter();
    if (active >= 0 && list_[active] && rendered.has(list_[active].id)) list.setAttribute('aria-activedescendant', `hit-${list_[active].id}`);
    else list.removeAttribute('aria-activedescendant');
  }

  function renderFooter() {
    dom.clear(footer);
    const res = current();
    if (!res) return;
    footer.style.transform = `translateY(${totalHeight(res.hits.length)}px)`;
    if (ctl.loadingMore) footer.appendChild(h('div', { class: 'res-loading muted' }, 'Loading more…'));
    else if (moreFailed && res.hits.length < res.total) {
      footer.appendChild(h('div', { class: 'res-loading muted' }, "Couldn't load more. ", h('button', { type: 'button', class: 'link', onclick: () => ctl.loadMore() }, 'Try again')));
    } else if (res.hits.length >= ctl.maxRows && res.total > res.hits.length) {
      footer.appendChild(h('div', { class: 'res-cap muted' }, `${fmt.count(res.total)} ${res.folder ? 'files' : 'matches'}. Add a word or a filter to narrow down.`));
    }
  }

  function clearRows() { for (const el of rendered.values()) el.remove(); rendered.clear(); }

  /** A folder whose files are on the way: views/folders.js shows its subfolders and says that it is loading. */
  const folderWaits = () => { const f = store.get('folder'); return Boolean(f && f.listing && ctl.folderOpen()); };

  /** Placeholder rows while the first result of a query takes longer than 150 ms. */
  function renderSkeleton(on) {
    if (!on) { clearTimeout(skelTimer); skelTimer = null; skeleton.hidden = true; return; }
    if (skelTimer || !skeleton.hidden) return;
    skelTimer = setTimeout(() => {
      skelTimer = null;
      if (store.get('result') || !visible() || !error.hidden || folderWaits()) return;
      if (!skeleton.firstChild) {
        for (let i = 0; i < 8; i++) {
          skeleton.appendChild(h('div', { class: 'skel-row' }, h('span', { class: 'skeleton skel-thumb' }),
            h('span', { class: 'skel-lines' }, h('span', { class: 'skeleton skel-a' }), h('span', { class: 'skeleton skel-b' }))));
        }
      }
      skeleton.hidden = false;
    }, SKELETON_MS);
  }

  // ------------------------------------------------------------------ tools, notices, empty states
  function isDuplicateQuery() {
    return /(^|\s)is:duplicate(\s|$)/.test(store.get('q') || '');
  }

  /** The sort in effect: without a word there is nothing to rank, so relevance is newest first. */
  function currentSort(res) {
    const words = Boolean(res && res.terms && res.terms.length);
    const s = store.get('sort') || 'relevance';
    const def = SORTS.find((x) => x.id === s) || SORTS[0];
    return { words, id: def.words && !words ? (res && res.folder ? 'name' : 'newest') : def.id };
  }

  function countText(res) {
    if (!res) return '';
    const f = store.get('folder');
    if (!res.total) return res.folder && f && f.listing && f.listing.folders.length ? '' : 'No files';      // its folders are there to see
    return res.tier === 'closest' ? fmt.plural(res.total, 'close match', 'close matches') : fmt.plural(res.total, 'file');
  }

  function renderHead(res) {
    if (toolsRoot) toolsRoot.hidden = !res;
    count.textContent = countText(res);
    controls.hidden = !(res && res.total > 0);
    dedupe.hidden = !(isDuplicateQuery() && caps.organize && res && res.total > 0);
    const { id } = currentSort(res);
    sortLabel.textContent = (SORTS.find((x) => x.id === id) || SORTS[0]).label;
    sortBtn.setAttribute('aria-label', `Sort: ${sortLabel.textContent}`);
    sortBtn.dataset.sort = id;
    listBtn.setAttribute('aria-pressed', String(!isGrid()));
    gridBtn.setAttribute('aria-pressed', String(isGrid()));
  }

  function renderNotice(res) {
    dom.clear(notice);
    notice.hidden = true;
    if (!res) return;
    if (res.corrected) {
      notice.hidden = false;
      const instead = h('button', { type: 'button', class: 'link', onclick: () => ctl.searchInstead(res.q) }, res.q);
      notice.append(h('span', null, 'Showing results for ', h('strong', null, res.corrected), '. Search instead for ', instead));
    } else if (res.didYouMean && res.total > 0) {
      notice.hidden = false;
      notice.append(h('span', null, 'Did you mean ', h('button', { type: 'button', class: 'link', 'data-suggest': 'didyoumean', onclick: () => ctl.setQuery(res.didYouMean) }, res.didYouMean), '?'));
    }
  }

  /** Run the query again without one of its words (D2). */
  function dropWord(word) {
    const text = store.get('text') || '';
    const next = removeWord(text, word);
    if (next === text.trim()) return;
    ctl.setQuery(composeQ(store.get('pills'), next));
  }

  /** A photo that looks like the whole search is a find, not a miss: say that first. */
  function closestTitle(res) {
    const looks = (res.hits || []).length > 0 && res.hits[0].reason && res.hits[0].reason.kind === 'looks';
    return looks ? 'Photos that look like it, and files with some of the words:' : 'No file has all these words. Closest matches:';
  }

  /** "No file has all these words. Closest matches:" and a chip per word that could go. */
  function renderClosest(res) {
    dom.clear(closest);
    closest.hidden = !(res && res.tier === 'closest' && res.total > 0);
    if (closest.hidden) return;
    const missing = (res.missing || []).filter(Boolean);
    const used = new Set((res.terms || []).map((t) => t.toLowerCase()));          // without "a", "on": the search left them out
    const typed = plainWords(store.get('text'));
    const telling = typed.filter((w) => used.has(w.toLowerCase()));
    const words = (missing.length ? missing : telling.length ? telling : typed).slice(0, 4);
    closest.append(h('span', { class: 'res-closest-title' }, closestTitle(res)),
      h('span', { class: 'res-closest-words' }, words.map((w) =>
        h('button', { type: 'button', class: 'chip', 'data-suggest': 'remove-word', 'data-word': w, onclick: () => dropWord(w) }, icon('x'), `Remove ${w}`))));
  }

  /** Under three letters only names are searched: say so, never "nothing found" (§4.2). */
  function namesOnly(res) {
    return Boolean(res) && (res.tier === 'names' || isShortQuery(store.get('text'), store.get('pills')));
  }

  function renderHints(res) {
    hint.hidden = true;
    pending.hidden = true;
    if (!res || !(res.total > 0)) return;
    if (namesOnly(res)) { hint.hidden = false; hint.textContent = 'Keep typing to search inside files'; }
    else if (res.tier === 'recent') { hint.hidden = false; hint.textContent = 'Too many matches to rank, so the newest come first. Add a word to narrow down.'; }
    const line = res.terms && res.terms.length ? fmt.pendingLine(res.pending, (store.get('queue') || {}).stages) : '';
    if (line) { pending.hidden = false; pending.textContent = line; }
  }

  function emptyState(iconName, title, text, actions, extra) {
    return [h('div', { class: 'empty-icon', 'aria-hidden': 'true' }, icon(iconName)), title,
      text ? h('p', { class: 'empty-text' }, text) : null, actions && actions.length ? h('div', { class: 'empty-actions' }, actions) : null,
      ...(extra || [])].filter(Boolean);
  }

  function renderEmpty(res) {
    dom.clear(empty);
    const none = Boolean(res && res.total === 0 && !res.folder);       // an empty folder says so itself (views/folders.js)
    empty.hidden = !none;
    scroller.hidden = none || (Boolean(failed) && !failedIn);
    const typing = none && (namesOnly(res) || res.typing === true);
    empty.classList.toggle('typing', typing);
    if (!none) return;
    const words = plainWords(store.get('text'));
    if (typing) {
      empty.append(...(namesOnly(res)
        ? emptyState('search', h('h2', { class: 'empty-title' }, 'Keep typing to search inside files'),
          ['Nothing matches the whole word ', h('strong', null, words.join(' ')), ' yet.'])
        : emptyState('search', h('h2', { class: 'empty-title' }, 'Nothing so far'), 'Keep typing, or press Return to search now.')));
      return;
    }
    const pills = store.get('pills') || [];
    const filters = pills.filter((p) => p.raw);
    const scoped = pills.some((p) => p.key === 'scope');
    const title = words.length
      ? h('h2', { class: 'empty-title' }, 'Nothing contains ', h('strong', null, words.join(' ')))
      : h('h2', { class: 'empty-title' }, 'Nothing matches these filters');
    const text = !words.length ? 'Remove a filter to see more files.'
      : filters.length ? 'Check the spelling, or look without the filters.' : 'Check the spelling, or try fewer words.';
    const actions = [];
    if (res.didYouMean) {
      actions.push(h('button', { type: 'button', class: 'btn', 'data-suggest': 'didyoumean', onclick: () => ctl.setQuery(res.didYouMean) },
        h('span', null, 'Did you mean ', h('strong', null, res.didYouMean), '?')));
    }
    const without = ((store.get('facets') || {}).withoutChip) || [];
    pills.forEach((p, i) => {
      const w = p.raw && without.find((x) => x.raw === p.raw);
      if (!w || !(w.count > 0)) return;
      actions.push(h('button', { type: 'button', class: 'btn', 'data-suggest': 'remove', 'data-raw': p.raw, onclick: () => ctl.removePill(i) },
        `Remove ${p.label || p.raw}`, h('span', { class: 'empty-n' }, fmt.plural(w.count, 'file'))));
    });
    if (filters.length && words.length) {
      actions.push(h('button', { type: 'button', class: 'btn', 'data-suggest': 'no-filters', onclick: () => ctl.setQuery(composeQ(pills.filter((p) => !p.raw), store.get('text'))) },
        filters.length > 1 ? 'Remove filters' : 'Search all files'));
    }
    if (words.length && scoped) actions.push(h('button', { type: 'button', class: 'btn', 'data-suggest': 'everywhere', onclick: () => ctl.setScope(null) }, 'Search everywhere'));
    else if (words.length) actions.push(h('button', { type: 'button', class: 'btn', 'data-suggest': 'names', onclick: () => ctl.setScope('name') }, 'Search names only'));
    if (actions[0]) actions[0].classList.add('primary');
    const line = fmt.pendingLine(res.pending, (store.get('queue') || {}).stages);
    empty.append(...emptyState('search', title, text, actions, [
      line ? h('p', { class: 'res-pending' }, line) : null,
      h('button', { type: 'button', class: 'link empty-tips', onclick: () => act(ctx, 'openSheet', 'shortcuts') }, 'Search tips'),
    ]));
  }

  /**
   * The search itself failed: the message replaces the list and its tools (a new result puts them back). In a folder it replaces
   * only the files: the subfolders above them stay.
   */
  function setFailed(e) {
    const inside = Boolean(e) && e === ctl.folderError;
    const said = failed && e && inside && failedIn && failed.code === e.code;       // tried again, and the same: "Try again" keeps the focus
    failed = e || null;
    if (said) return;
    if (inside !== failedIn) {
      failedIn = inside;
      list.hidden = inside;
      if (inside) scroller.insertBefore(error, list); else body.appendChild(error);
    }
    dom.clear(error);
    error.hidden = !failed;
    if (!failed) return;
    error.append(...emptyState('warning', h('h2', { class: 'empty-title' }, inside ? 'Couldn’t read the files of this folder' : "Search didn't work"), `The reason: ${fmt.errorLabel(failed.code)}.`,
      [h('button', { type: 'button', class: 'btn primary', onclick: () => ctl.rerun() }, 'Try again')]));
  }

  function renderNewPill() {
    const n = store.get('newMatches') || 0;
    newPill.hidden = !n || Boolean(failed);
    dom.clear(newPill);
    if (!newPill.hidden) { newPill.append(icon('chevron-up'), fmt.plural(n, 'new match', 'new matches')); announce(fmt.plural(n, 'new match', 'new matches')); }
  }

  function render() {
    const vis = visible();
    if (root) root.hidden = !vis;
    document.body.classList.toggle('mode-results', vis);
    document.body.classList.toggle('layout-grid', isGrid());
    if (!vis) { clearRows(); setFailed(null); renderSkeleton(false); shown = new Set(); if (toolsRoot) toolsRoot.hidden = true; lastResult = null; return; }
    // what failed was another folder, or a search before this folder
    if (failed && (failedIn || ctl.folderOpen()) && failed !== ctl.folderError) setFailed(null);
    let res = store.get('result');
    if (res !== lastResult) {
      // derived results (paging, live in-place updates, star changes) keep the scroll position
      const isNewQuery = !res || !res.__derived || !lastResult || lastResult.q !== res.q;
      lastResult = res;
      if (isNewQuery) {
        if (res && failed) { setFailed(null); scroller.hidden = false; }      // shown first: a hidden box cannot be scrolled to the top
        clearRows();
        fresh = true;
        scroller.scrollTop = 0;
        active = -1;
        const pid = store.get('previewId');
        if (res && pid != null) {
          active = res.hits.findIndex((x) => x.id === pid);
          if (active < 0) store.set({ previewId: null });
        }
        const sel = store.get('selection');
        if (res && sel && sel.size) {
          const ids = new Set(res.hits.map((x) => x.id));
          const keep = new Set([...sel].filter((id) => ids.has(id)));
          if (keep.size !== sel.size) store.set({ selection: keep });
        }
        if (res) announce(res.total === 0 ? 'No results' : countText(res));
      }
    }
    res = current();
    renderSkeleton(!res && !failed && !folderWaits());
    renderHead(res);
    renderNotice(res);
    renderClosest(res);
    renderHints(res);
    renderEmpty(res);
    renderNewPill();
    list.classList.toggle('grid', isGrid());
    renderWindow();
  }

  // ------------------------------------------------------------------ actions
  async function setStar(ids, on) {
    try {
      await engine.setFavorite(ids, on);
      const res = store.get('result');
      if (res) {
        const set = new Set(ids);
        store.set({ result: { ...res, hits: res.hits.map((x) => (set.has(x.id) ? { ...x, favorite: on } : x)), __derived: true } });
      }
    } catch (e) {
      toast(ctx, `Couldn't change the star: ${fmt.errorLabel(e.code)}`);
    }
  }

  /** Check box: add or remove one file (Shift: the range from the last one), leaving the preview as it is. */
  function toggleCheck(hit, range) {
    const list_ = hits();
    const i = list_.findIndex((x) => x.id === hit.id);
    if (i < 0) return;
    const sel = new Set(store.get('selection') || []);
    const on = !sel.has(hit.id);
    const [a, b] = range && anchor >= 0 ? [Math.min(anchor, i), Math.max(anchor, i)] : [i, i];
    for (let k = a; k <= b; k++) if (on) sel.add(list_[k].id); else sel.delete(list_[k].id);
    anchor = i;
    checking = sel.size > 0;
    store.set({ selection: sel });
    renderWindow();
  }

  /** ⋯ on a row: the file menu (rendered by views/contextmenu.js), for the selection when the file is part of it. */
  function openContext(hit, btn) {
    const sel = store.get('selection') || new Set();
    const ids = sel.has(hit.id) && sel.size > 1 ? [...sel] : [hit.id];
    const r = btn.getBoundingClientRect();
    store.set({ popover: { kind: 'context', anchor: { left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height },
      args: { ids, anchor: { x: r.right, y: r.bottom + 4 } } } });
  }

  /** +N on a row: open the preview at the list of matches. */
  function openMatches(hit) {
    const i = hits().findIndex((x) => x.id === hit.id);
    if (i >= 0) { active = i; anchor = i; }
    store.set({ selection: new Set([hit.id]), previewId: hit.id });
    renderWindow();
    let tries = 0;
    const show = () => {
      if (store.get('previewId') !== hit.id) return;
      const why = document.querySelector('#view-preview .pv-why');
      if (why && tries > 0) why.scrollIntoView({ block: 'nearest' });
      else if (++tries < 20) setTimeout(show, 100);
    };
    setTimeout(show, 100);
  }

  function selected() {
    const sel = store.get('selection');
    if (sel && sel.size) return [...sel];
    const hit = hits()[active];
    return hit ? [hit.id] : [];
  }

  function setActive(i, opts = {}) {
    const list_ = hits();
    if (!list_.length) return;
    const j = Math.max(0, Math.min(list_.length - 1, i));
    active = j;
    list.classList.add('by-keys');
    const hit = list_[j];
    scrollIntoView(j);
    if (opts.select !== false) {
      anchor = j;
      const patch = { selection: new Set([hit.id]) };
      if (!isNarrow() || store.get('previewId') != null) patch.previewId = hit.id;
      store.set(patch);
    }
    renderWindow();
    if (j >= list_.length - 10) ctl.loadMore();
  }

  function scrollIntoView(i) {
    const top = lead.offsetHeight + (isGrid() ? GRID_PAD_Y + Math.floor(i / grid.cols) * grid.pitch : LIST_PAD + i * PITCH);
    const pad = isGrid() ? GRID_PAD_Y : LIST_PAD;
    const hgt = isGrid() ? grid.tileH : ROW_H;
    const st = scroller.scrollTop; const vh = scroller.clientHeight;
    if (top - pad < st) scroller.scrollTop = Math.max(0, top - pad);
    else if (top + hgt + pad > st + vh) scroller.scrollTop = top + hgt + pad - vh;
  }

  function openActive() {
    const hit = hits()[active] || hits()[0];
    if (!hit) return;
    if (isNarrow() && store.get('previewId') == null) { store.set({ previewId: hit.id }); return; }
    openFile(ctx, hit.id).catch((e) => toast(ctx, `Couldn't open ${hit.name}: ${fmt.errorLabel(e && e.code)}`));
  }

  function clickRow(ev) {
    const el = ev.target.closest('[role="option"]');
    if (!el || !layer.contains(el)) return;
    const i = Number(el.dataset.index);
    const hit = hits()[i];
    if (!hit) return;
    list.focus({ preventScroll: true });
    list.classList.remove('by-keys');
    const sel = new Set(store.get('selection') || []);
    const mod = ev.metaKey || ev.ctrlKey;
    if (!mod && !ev.shiftKey) checking = false;
    if (ev.shiftKey && anchor >= 0) {
      const [a, b] = anchor < i ? [anchor, i] : [i, anchor];
      const next = mod ? sel : new Set();
      for (let k = a; k <= b; k++) if (hits()[k]) next.add(hits()[k].id);
      active = i;
      store.set({ selection: next, previewId: hit.id });
    } else if (mod) {
      if (sel.has(hit.id)) sel.delete(hit.id); else sel.add(hit.id);
      active = i; anchor = i;
      store.set({ selection: sel, previewId: sel.has(hit.id) ? hit.id : store.get('previewId') });
    } else {
      active = i; anchor = i;
      store.set({ selection: new Set([hit.id]), previewId: hit.id });
    }
    renderWindow();
  }

  // ------------------------------------------------------------------ events
  layer.addEventListener('click', clickRow);
  layer.addEventListener('dblclick', (ev) => {
    const el = ev.target.closest('[role="option"]');
    if (!el || isActivatable(ev.target)) return;
    const hit = hits()[Number(el.dataset.index)];
    if (hit) openFile(ctx, hit.id).catch(() => {});
  });
  list.addEventListener('keydown', (ev) => {
    if ((ev.metaKey || ev.ctrlKey) && (ev.key === 'a' || ev.key === 'A') && ev.target === list) {
      ev.preventDefault();
      store.set({ selection: new Set(hits().map((x) => x.id)) });
      renderWindow();
    } else if ((ev.key === 'ArrowLeft' || ev.key === 'ArrowRight') && isGrid() && ev.target === list && !ev.metaKey && !ev.ctrlKey && !ev.altKey && hits().length) {
      ev.preventDefault();             // keeps the preview's own ← → handlers out of the grid
      setActive(active < 0 ? 0 : active + (ev.key === 'ArrowRight' ? 1 : -1));
    }
  });
  if (root) root.addEventListener('sift:enter-list', (ev) => {
    if (!(ev.detail && ev.detail.files) && enterFolders('top')) { ev.preventDefault(); return; }
    if (!hits().length) return;
    ev.preventDefault();
    list.focus({ preventScroll: true });
    setActive(active >= 0 ? active : 0);
  });
  scroller.addEventListener('scroll', () => {
    const st = scroller.scrollTop;
    renderWindow();
    const res = store.get('result');
    if (res && listTop() + scroller.clientHeight > totalHeight(res.hits.length) - PITCH * 4) ctl.loadMore();
    if (st === 0 && lastScroll > 0 && store.get('newMatches')) ctl.applyNewMatches();
    lastScroll = st;
  }, { passive: true });
  newPill.addEventListener('click', () => { ctl.applyNewMatches(); scroller.scrollTop = 0; });
  listBtn.addEventListener('click', () => { if (isGrid()) ctl.toggleLayout(); });
  gridBtn.addEventListener('click', () => { if (!isGrid()) ctl.toggleLayout(); });
  sortBtn.addEventListener('click', () => {
    const { words, id } = currentSort(store.get('result'));
    menu(sortBtn, SORTS.map((s) => ({ label: s.label, checked: s.id === id, disabled: Boolean(s.words && !words),
      title: s.words && !words ? 'Needs a word to rank by' : null, run: () => ctl.setSort(s.id) })), { label: 'Sort by', alignRight: true });
  });
  dedupe.addEventListener('click', () => menu(dedupe, [
    { label: 'Keep the oldest', run: () => act(ctx, 'dedupe', { strategy: 'oldest' }) },
    { label: 'Keep the newest', run: () => act(ctx, 'dedupe', { strategy: 'newest' }) },
    { label: 'Keep the one not in Downloads', run: () => act(ctx, 'dedupe', { strategy: 'notDownloads' }) },
  ], { label: 'Keep one of each', alignRight: true }));
  moreBtn.addEventListener('click', () => {
    const none = !String(store.get('q') || '').trim();
    menu(moreBtn, [
      { label: 'Save search', icon: 'bookmark', key: keys.isMac ? '⌘S' : 'Ctrl+S', run: () => act(ctx, 'saveSearch'), hidden: none },
      { label: 'Copy query', icon: 'copy', run: async () => { if (await copyText(store.get('q'))) toast(ctx, 'Query copied'); }, hidden: none },
      { label: isGrid() ? 'Show as list' : 'Show as grid', icon: isGrid() ? 'list' : 'grid', run: () => ctl.toggleLayout() },
    ], { label: 'More actions', alignRight: true });
  });

  /** The list changed its width (window, sidebar, inspector): keep the active file in view in the new columns. */
  function reflow() {
    const before = grid.cols;
    renderWindow();
    if (isGrid() && grid.cols !== before && active >= 0) { scrollIntoView(active); renderWindow(); }
  }
  let resizeTimer = null;
  const onResize = () => { clearTimeout(resizeTimer); resizeTimer = setTimeout(() => { if (visible()) reflow(); }, 40); };
  globalThis.addEventListener('resize', onResize);
  const ro = typeof ResizeObserver === 'function' ? new ResizeObserver(onResize) : null;
  if (ro) { ro.observe(scroller); ro.observe(lead); }

  const offs = [
    store.on('result', render), store.on('q', render), store.on('layout', () => { clearRows(); render(); if (active >= 0) { scrollIntoView(active); renderWindow(); } }),
    store.on('selection', () => renderWindow()), store.on('newMatches', renderNewPill), store.on('facets', () => { const r = current(); if (r && r.total === 0) renderEmpty(r); }),
    store.on('sort', () => renderHead(current())),
    store.on('folder', () => { if (failed) render(); if (folderWaits()) renderSkeleton(false); }),
    store.on('queue', (q) => {
      // a model download finishing (or a stage starting again) changes which rows wait on a helper
      const key = Object.keys(waitingOnModel(q)).sort().join(',');
      if (key !== waitingKey) { waitingKey = key; if (visible()) { clearRows(); renderWindow(); } }
    }),
    store.on('previewId', (id) => {
      const i = hits().findIndex((x) => x.id === id);
      if (i >= 0 && i !== active) { active = i; renderWindow(); }
    }),
    store.on('libraryTick', (t) => {
      if (t && t.ids) {
        invalidateThumbnails(t.ids);
        for (const id of t.ids) { const el = rendered.get(id); if (el) { el.remove(); rendered.delete(id); } }
      } else invalidateThumbnails(null);
      ctl.libraryChanged(t ? t.ids : null);
      if (visible()) renderWindow();
    }),
  ];
  const offCtl = ctl.on((type, data) => {
    if (type === 'result') { moreFailed = false; if (failed) { setFailed(null); render(); } }
    if (type === 'error') {
      if (data === ctl.lastError) { setFailed(data); render(); }
      else { moreFailed = true; renderFooter(); }          // paging or a quiet refresh: the list stays
    }
    if (type === 'loading') { if (data) moreFailed = false; renderFooter(); }
  });
  render();

  // ------------------------------------------------------------------ keys (list scope, §3.10)
  const off = [
    keys.register('ArrowDown', (ev) => {
      if (ev && ownsArrows(ev.target)) return false;
      const n = hits().length;
      if (active < 0 || !isGrid()) setActive(active + 1);
      else if (Math.floor(active / grid.cols) < Math.floor((n - 1) / grid.cols)) setActive(Math.min(n - 1, active + grid.cols));
      list.focus({ preventScroll: true });
      return true;
    }, { scope: 'list', label: 'Next result', owner: 'P11' }),
    keys.register('ArrowUp', (ev) => {
      if (ev && ownsArrows(ev.target)) return false;
      const step = isGrid() ? grid.cols : 1;
      const inp = document.getElementById('search-input');
      if (active < step && enterFolders('files')) return true;
      if (active < step && inp) { inp.focus(); return true; }
      setActive(active - step);
      return true;
    }, { scope: 'list', label: 'Previous result', owner: 'P11' }),
    keys.register('Enter', (ev) => { if (ev && ev.target !== list && isActivatable(ev.target)) return false; openActive(); return true; }, { scope: 'list', label: 'Open', owner: 'P11' }),
    keys.register('Mod+Enter', () => {
      if (!caps.revealInFileManager) return false;
      const ids = selected();
      if (ids[0]) Promise.resolve(engine.reveal(ids[0])).catch((e) => toast(ctx, `Couldn't show it: ${fmt.errorLabel(e.code)}`));
      return true;
    }, { scope: 'list', label: `Reveal in ${FILE_MANAGER}`, owner: 'P11' }),
    keys.register('S', () => {
      const ids = selected();
      if (!ids.length) return false;
      const byId = new Map(hits().map((x) => [x.id, x]));
      const allOn = ids.every((id) => byId.get(id) && byId.get(id).favorite);
      setStar(ids, !allOn);
      return true;
    }, { scope: 'list', label: 'Star', owner: 'P11' }),
    keys.register('G', () => { if (!current()) return false; ctl.toggleLayout(); return true; }, { scope: 'list', label: 'List / grid', owner: 'P11' }),
  ];

  return () => {
    off.forEach((f) => f()); offs.forEach((f) => f()); offCtl();
    globalThis.removeEventListener('resize', onResize);
    if (ro) ro.disconnect();
    clearRows();
    clearTimeout(skelTimer);
    if (root) dom.clear(root);
    if (toolsRoot) { dom.clear(toolsRoot); toolsRoot.hidden = true; }
  };
}
