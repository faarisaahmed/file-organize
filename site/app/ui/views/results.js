// View 'results' (docs/SPEC.md §3.5, §3.7 selection, §3.9 no-results/too-short, §3.10, §3.12). Owner: P11.
// Header (count · ☆ Save search · Relevance | Newest · ▤ ▦ · ⋯ · "N new matches ↑"), did-you-mean, a virtual
// ARIA listbox of 64 px rows (list) or 160 px tiles (grid), paging 50 at a time up to 1,000, quiet live updates.
// Keys (list scope): ↓ ↑ move, Enter open, ⌘↵ reveal, S star, G list/grid. ⌘A is the listbox's own keydown.

import { controller } from './preview/_search.js';
import { plainWords } from './preview/_query.js';
import {
  titleOf, highlightTerms, reasonIcon, thumbBox, fillThumb, invalidateThumbnails, menu, copyText, toast, act,
  openFile, isNarrow,
} from './preview/_common.js';
import { applyCapabilities } from '../../engine/contract.js';
import { hitNeeds, waitingOnModel } from '../waiting.js';

export const KEYS = [
  { combo: 'ArrowDown', scope: 'list', label: 'Next result' },
  { combo: 'ArrowUp', scope: 'list', label: 'Previous result' },
  { combo: 'Enter', scope: 'list', label: 'Open' },
  { combo: 'Mod+Enter', scope: 'list', label: 'Reveal in Finder' },
  { combo: 'S', scope: 'list', label: 'Star' },
  { combo: 'G', scope: 'list', label: 'List / grid' },
];

export const ROW_H = 64;
export const TILE_W = 160;
export const TILE_H = 200;
export const GAP = 12;
const GRID_PAD_X = 16;
const GRID_PAD_Y = 12;
const OVERSCAN = 6;

/** Index range [first, last) of items to render for a scroll position (pure; exported for tests). */
export function windowRange(scrollTop, viewH, count, layout, cols = 1) {
  if (!count) return [0, 0];
  if (layout === 'grid') {
    const rowH = TILE_H + GAP;
    const r0 = Math.max(0, Math.floor(scrollTop / rowH) - 2);
    const r1 = Math.ceil((scrollTop + viewH) / rowH) + 2;
    return [Math.min(count, r0 * cols), Math.min(count, r1 * cols)];
  }
  const a = Math.max(0, Math.floor(scrollTop / ROW_H) - OVERSCAN);
  const b = Math.min(count, Math.ceil((scrollTop + viewH) / ROW_H) + OVERSCAN);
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
 * The status glyph of a row that is not fully read (§3.5 right edge): null when nothing is pending or the file could
 * not be read (⚠ says it all), else {cls, label}: still reading (◌), or waiting on a helper download.
 */
export function pendingGlyph(hit, queue) {
  if (!hit || !hit.pendingDeep || hit.error) return null;
  const need = hitNeeds(hit, queue);
  if (need) return { cls: 'glyph-needs', label: `Needs the ${need} helper` };
  return { cls: 'glyph-pending', label: 'Still reading this file' };
}

export function mount(ctx) {
  const { dom, keys, store, engine, fmt } = ctx;
  const { h, icon } = dom;
  const root = dom.slot('results');
  const ctl = controller(ctx);
  const caps = engine.capabilities || {};

  // ------------------------------------------------------------------ DOM skeleton
  const notice = h('div', { class: 'res-notice', hidden: true });
  const count = h('span', { class: 'res-count' });
  const save = h('button', { type: 'button', class: 'res-save ghost', title: 'Save search (⌘S)' }, icon('star'), h('span', null, 'Save search'));
  const dedupe = h('button', { type: 'button', class: 'res-dedupe ghost', 'data-cap': 'organize', 'aria-haspopup': 'menu', hidden: true }, 'Keep one of each…');
  const sortRel = h('button', { type: 'button', class: 'seg-btn', 'data-sort': 'relevance', 'aria-pressed': 'true' }, 'Relevance');
  const sortNew = h('button', { type: 'button', class: 'seg-btn', 'data-sort': 'newest', 'aria-pressed': 'false' }, 'Newest');
  const sortSeg = h('div', { class: 'seg', role: 'group', 'aria-label': 'Sort' }, sortRel, sortNew);
  const listBtn = h('button', { type: 'button', class: 'seg-btn seg-icon', 'data-layout': 'list', title: 'List (G)', 'aria-label': 'List', 'aria-pressed': 'true' }, h('span', { class: 'glyph-list', 'aria-hidden': 'true' }));
  const gridBtn = h('button', { type: 'button', class: 'seg-btn seg-icon', 'data-layout': 'grid', title: 'Grid (G)', 'aria-label': 'Grid', 'aria-pressed': 'false' }, h('span', { class: 'glyph-grid', 'aria-hidden': 'true' }));
  const layoutSeg = h('div', { class: 'seg', role: 'group', 'aria-label': 'Layout' }, listBtn, gridBtn);
  const moreBtn = h('button', { type: 'button', class: 'icon-btn res-more', title: 'More', 'aria-label': 'More actions', 'aria-haspopup': 'menu' }, h('span', { class: 'dots', 'aria-hidden': 'true' }, '⋯'));
  const head = h('div', { class: 'res-head' }, count, save, dedupe, h('span', { class: 'spacer' }), sortSeg, layoutSeg, moreBtn);
  const hint = h('div', { class: 'res-hint', hidden: true });
  const pending = h('div', { class: 'res-pending', hidden: true });
  const newPill = h('button', { type: 'button', class: 'res-newpill', hidden: true });
  const spacer = h('div', { class: 'res-spacer' });
  const layer = h('div', { class: 'res-layer' });
  const footer = h('div', { class: 'res-footer' });
  const list = h('div', {
    class: 'res-list', id: 'results-list', role: 'listbox', tabindex: '0', 'aria-label': 'Results', 'aria-multiselectable': 'true',
  }, spacer, layer, footer);
  const scroller = h('div', { class: 'res-scroll' }, list);
  const empty = h('div', { class: 'res-empty', hidden: true });
  const error = h('div', { class: 'res-error', hidden: true });
  const live = h('div', { class: 'sr-only', 'aria-live': 'polite', role: 'status' });
  const wrap = h('div', { class: 'res' }, notice, head, hint, pending, h('div', { class: 'res-body' }, newPill, scroller, empty, error), live);
  if (root) { dom.clear(root); root.appendChild(wrap); }
  applyCapabilities(wrap, caps);

  // ------------------------------------------------------------------ state
  let active = -1;
  let anchor = -1;
  let cols = 1;
  const rendered = new Map();         // id → element
  let lastResult = null;
  let lastScroll = 0;
  let announceTimer = null;
  let waitingKey = Object.keys(waitingOnModel(store.get('queue'))).sort().join(',');

  const hits = () => { const r = store.get('result'); return r ? r.hits : []; };
  const layout = () => store.get('layout') || 'list';
  const visible = () => Boolean(String(store.get('q') || '').trim() || store.get('result'));

  function announce(msg) {
    clearTimeout(announceTimer);
    announceTimer = setTimeout(() => { live.textContent = msg; }, 250);
  }

  // ------------------------------------------------------------------ rows
  function metaLine(hit) {
    const parts = [];
    if (hit.junkName && hit.smartTitle) parts.push(h('span', { class: 'hit-file' }, hit.name));
    const folder = fmt.folderLabel(hit.folder);
    if (folder) {
      const fb = h('button', { type: 'button', class: 'hit-folder link', tabindex: '-1', title: `Show everything in ${folder}`, 'data-folder': folder }, folder);
      fb.addEventListener('click', (ev) => { ev.stopPropagation(); ctl.addFilter(`in:"${folder.replace(/"/g, '')}"`, `In ${folder}`); });
      parts.push(fb);
    }
    if (hit.date) parts.push(h('span', { class: 'hit-date' }, fmt.relDate(hit.date)));
    if (hit.duration && (hit.group === 'audio' || hit.group === 'videos' || hit.kind === 'audio' || hit.kind === 'video')) parts.push(h('span', { class: 'hit-dur' }, fmt.duration(hit.duration)));
    const out = [];
    parts.forEach((p, i) => { if (i) out.push(h('span', { class: 'sep', 'aria-hidden': 'true' }, '·')); out.push(p); });
    return out;
  }

  function reasonLine(hit, cls = 'hit-l3') {
    const r = hit.reason;
    if (!r) return null;
    const snip = h('span', { class: 'hit-snippet' });
    dom.setMarkedHtml(snip, r.snippetHtml || '');
    return h('div', { class: cls }, reasonIcon(r.kind, { class: 'hit-ricon' }), h('span', { class: 'hit-rlabel' }, fmt.reasonLabel(r)),
      r.snippetHtml ? snip : null, hit.moreReasons > 0 ? h('span', { class: 'hit-more' }, `+${hit.moreReasons} more`) : null);
  }

  function glyphs(hit) {
    const out = [];
    const star = h('button', { type: 'button', class: ['hit-star', hit.favorite && 'on'], tabindex: '-1',
      'aria-label': hit.favorite ? 'Remove star' : 'Star', 'aria-pressed': String(Boolean(hit.favorite)), title: hit.favorite ? 'Starred' : 'Star (S)' }, icon('star'));
    star.addEventListener('click', (ev) => { ev.stopPropagation(); setStar([hit.id], !hit.favorite); });
    out.push(star);
    const pend = pendingGlyph(hit, store.get('queue'));
    if (pend) out.push(h('span', { class: ['glyph', pend.cls], role: 'img', 'aria-label': pend.label, title: pend.label }));
    if (hit.error) {
      const label = `Couldn't read: ${fmt.errorLabel(hit.error)}`;
      out.push(h('span', { class: 'glyph glyph-warn', role: 'img', 'aria-label': label, title: label }, icon('warning')));
    }
    if (hit.status === 'offline') out.push(h('span', { class: 'glyph glyph-offline', role: 'img', 'aria-label': 'Drive not connected', title: 'Drive not connected' }, icon('offline')));
    return h('div', { class: 'hit-right' }, out);
  }

  function accessibleName(hit) {
    const t = titleOf(hit);
    const r = hit.reason ? fmt.reasonLabel(hit.reason) : '';
    return r ? `${t}, ${r}` : t;
  }

  function buildRow(hit, i, terms) {
    const grid = layout() === 'grid';
    const el = h('div', {
      class: grid ? 'tile' : 'hit-row', role: 'option', id: `hit-${hit.id}`, 'data-id': String(hit.id), 'data-index': String(i),
      'aria-label': accessibleName(hit), 'aria-selected': 'false',
    });
    if (grid) {
      const thumb = thumbBox(engine, hit, 256, 'thumb thumb-l');
      el.append(thumb, h('div', { class: 'tile-cap' }, highlightTerms(titleOf(hit), terms)), reasonLine(hit, 'tile-reason') || '', glyphs(hit));
    } else {
      const thumb = thumbBox(engine, hit, 96, 'thumb');
      el.append(thumb, h('div', { class: 'hit-body' },
        h('div', { class: 'hit-l1' }, highlightTerms(titleOf(hit), terms)),
        h('div', { class: 'hit-l2' }, metaLine(hit)),
        reasonLine(hit)), glyphs(hit));
    }
    el.__hit = hit;
    return el;
  }

  function position(el, i) {
    if (layout() === 'grid') {
      const r = Math.floor(i / cols); const c = i % cols;
      el.style.transform = `translate(${c * (TILE_W + GAP)}px, ${r * (TILE_H + GAP)}px)`;
    } else {
      el.style.transform = `translateY(${i * ROW_H}px)`;
    }
  }

  function computeCols() {
    if (layout() !== 'grid') { cols = 1; return; }
    const w = (list.clientWidth || scroller.clientWidth || 800) - 2 * GRID_PAD_X;
    cols = Math.max(1, Math.floor((w + GAP) / (TILE_W + GAP)));
  }

  function totalHeight(n) {
    if (layout() === 'grid') return Math.ceil(n / cols) * (TILE_H + GAP) + GRID_PAD_Y;
    return n * ROW_H;
  }

  function renderWindow() {
    const list_ = hits();
    const res = store.get('result');
    computeCols();
    spacer.style.height = totalHeight(list_.length) + 'px';
    const [a, b] = windowRange(scroller.scrollTop, scroller.clientHeight || 600, list_.length, layout(), cols);
    const want = new Set();
    const terms = (res && res.terms) || [];
    const sel = store.get('selection') || new Set();
    for (let i = a; i < b; i++) {
      const hit = list_[i];
      want.add(hit.id);
      let el = rendered.get(hit.id);
      if (!el || el.__hit !== hit || el.__layout !== layout()) {
        const fresh = buildRow(hit, i, terms);
        fresh.__layout = layout();
        if (el) el.replaceWith(fresh); else layer.appendChild(fresh);
        el = fresh;
        rendered.set(hit.id, el);
      }
      el.dataset.index = String(i);
      position(el, i);
      const on = sel.has(hit.id);
      el.classList.toggle('selected', on);
      el.setAttribute('aria-selected', String(on));
      el.classList.toggle('active', i === active);
      const box = el.querySelector('.thumb');
      if (box) fillThumb(engine, box);
    }
    for (const [id, el] of rendered) if (!want.has(id)) { el.remove(); rendered.delete(id); }
    renderFooter();
    if (active >= 0 && list_[active] && rendered.has(list_[active].id)) list.setAttribute('aria-activedescendant', `hit-${list_[active].id}`);
    else list.removeAttribute('aria-activedescendant');
  }

  function renderFooter() {
    dom.clear(footer);
    const res = store.get('result');
    if (!res) return;
    footer.style.transform = `translateY(${totalHeight(res.hits.length)}px)`;
    if (ctl.loadingMore) footer.appendChild(h('div', { class: 'res-loading muted' }, 'Loading more…'));
    else if (res.hits.length >= ctl.timing.maxRows && res.total > res.hits.length) {
      footer.appendChild(h('div', { class: 'res-cap muted' }, `${fmt.count(res.total)} matches. Add a word or a chip to narrow down.`));
    }
  }

  function clearRows() { for (const el of rendered.values()) el.remove(); rendered.clear(); }

  // ------------------------------------------------------------------ header, notices, empty state
  function isDuplicateQuery() {
    const q = store.get('q') || '';
    return /(^|\s)is:duplicate(\s|$)/.test(q);
  }

  function renderHead(res) {
    const total = res ? res.total : 0;
    count.textContent = !res ? '' : res.tier === 'recent'
      ? `Showing newest of ${fmt.count(total)} matches`
      : `${fmt.count(total)} ${total === 1 ? 'file' : 'files'}`;
    save.hidden = !String(store.get('q') || '').trim();
    dedupe.hidden = !(isDuplicateQuery() && caps.organize && total > 0);
    const words = res && res.terms && res.terms.length;
    const effSort = words ? store.get('sort') : 'newest';
    sortRel.setAttribute('aria-pressed', String(effSort === 'relevance'));
    sortNew.setAttribute('aria-pressed', String(effSort === 'newest'));
    sortRel.disabled = !words;
    sortRel.title = words ? 'Best matches first' : 'Filter-only searches are sorted by date';
    listBtn.setAttribute('aria-pressed', String(layout() === 'list'));
    gridBtn.setAttribute('aria-pressed', String(layout() === 'grid'));
  }

  function renderNotice(res) {
    dom.clear(notice);
    notice.hidden = true;
    if (!res) return;
    if (res.corrected) {
      notice.hidden = false;
      const instead = h('button', { type: 'button', class: 'link', onclick: () => ctl.searchInstead(res.q) }, h('em', null, res.q));
      notice.append('Showing results for ', h('strong', null, res.corrected), '. Search instead for ', instead);
    } else if (res.didYouMean && res.total > 0) {
      notice.hidden = false;
      notice.append('Did you mean ', h('button', { type: 'button', class: 'link', onclick: () => ctl.setQuery(res.didYouMean) }, h('strong', null, res.didYouMean)), '?');
    }
  }

  function renderHints(res) {
    hint.hidden = true;
    pending.hidden = true;
    if (!res) return;
    if (res.tier === 'names') { hint.hidden = false; hint.textContent = 'Searching names. Type 3+ letters to search inside files.'; }
    const line = res.terms && res.terms.length ? fmt.pendingLine(res.pending) : '';
    if (line && res.total > 0) { pending.hidden = false; pending.textContent = line; }
  }

  function renderEmpty(res) {
    dom.clear(empty);
    const none = res && res.total === 0;
    empty.hidden = !none;
    scroller.hidden = Boolean(none);
    if (!none) return;
    const words = plainWords(store.get('text'));
    const title = words.length
      ? h('h2', { class: 'empty-title' }, 'Nothing contains ', h('strong', null, words.join(' ')), '.')
      : h('h2', { class: 'empty-title' }, 'Nothing matches these filters.');
    const actions = [];
    if (res.didYouMean) {
      actions.push(h('button', { type: 'button', 'data-suggest': 'didyoumean', onclick: () => ctl.setQuery(res.didYouMean) }, 'Did you mean ', h('strong', null, res.didYouMean), '?'));
    }
    const facets = store.get('facets');
    const pills = store.get('pills') || [];
    const without = (facets && facets.withoutChip) || [];
    pills.forEach((p, i) => {
      if (!p.raw) return;
      const w = without.find((x) => x.raw === p.raw);
      if (!w || !(w.count > 0)) return;
      const name = p.label || p.raw;
      actions.push(h('button', { type: 'button', 'data-suggest': 'remove', 'data-raw': p.raw, onclick: () => ctl.removePill(i) },
        `Remove `, h('em', null, name), ` filter (finds ${fmt.count(w.count)})`));
    });
    if (actions[0]) actions[0].classList.add('primary');
    const line = fmt.pendingLine(res.pending);
    empty.append(...[h('div', { class: 'empty-mark', 'aria-hidden': 'true' }, icon('search')), title,
      actions.length ? h('div', { class: 'empty-actions' }, actions) : null,
      line ? h('p', { class: 'muted' }, line.replace('Results will update.', 'This might change.')) : null,
      h('button', { type: 'button', class: 'link empty-tips', onclick: () => act(ctx, 'openSheet', 'shortcuts') }, 'Search tips (?)')].filter(Boolean));
  }

  function renderError(e) {
    dom.clear(error);
    error.hidden = !e;
    if (!e) return;
    error.append(h('p', null, `Search didn't work: ${fmt.errorLabel(e.code)}.`), h('button', { type: 'button', onclick: () => ctl.rerun() }, 'Try again'));
  }

  function renderNewPill() {
    const n = store.get('newMatches') || 0;
    newPill.hidden = !n;
    newPill.textContent = n ? `${fmt.count(n)} new ${n === 1 ? 'match' : 'matches'} ↑` : '';
    if (n) announce(`${n} new ${n === 1 ? 'match' : 'matches'}`);
  }

  function render() {
    const vis = visible();
    if (root) root.hidden = !vis;
    document.body.classList.toggle('mode-results', vis);
    document.body.classList.toggle('layout-grid', layout() === 'grid');
    if (!vis) { clearRows(); return; }
    const res = store.get('result');
    if (res !== lastResult) {
      // derived results (paging, live in-place updates, star changes) keep the scroll position
      const isNewQuery = !res || !res.__derived || !lastResult || lastResult.q !== res.q;
      lastResult = res;
      if (isNewQuery) {
        clearRows();
        scroller.scrollTop = 0;
        active = -1;
        const pid = store.get('previewId');
        if (res && pid != null && !res.hits.some((x) => x.id === pid)) store.set({ previewId: null });
        const sel = store.get('selection');
        if (res && sel && sel.size) {
          const ids = new Set(res.hits.map((x) => x.id));
          const keep = new Set([...sel].filter((id) => ids.has(id)));
          if (keep.size !== sel.size) store.set({ selection: keep });
        }
        if (res) announce(res.total === 0 ? 'No results' : count.textContent || `${res.total} files`);
      }
    }
    renderHead(res);
    renderNotice(res);
    renderHints(res);
    renderEmpty(res);
    renderNewPill();
    list.classList.toggle('grid', layout() === 'grid');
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
    let top; let hgt;
    if (layout() === 'grid') { top = Math.floor(i / cols) * (TILE_H + GAP); hgt = TILE_H; } else { top = i * ROW_H; hgt = ROW_H; }
    const st = scroller.scrollTop; const vh = scroller.clientHeight;
    if (top < st) scroller.scrollTop = top;
    else if (top + hgt > st + vh) scroller.scrollTop = top + hgt - vh;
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
    const sel = new Set(store.get('selection') || []);
    const mod = ev.metaKey || ev.ctrlKey;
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
    }
  });
  if (root) root.addEventListener('sift:enter-list', (ev) => {
    if (!hits().length) return;
    ev.preventDefault();
    list.focus({ preventScroll: true });
    setActive(active >= 0 ? active : 0);
  });
  scroller.addEventListener('scroll', () => {
    const st = scroller.scrollTop;
    renderWindow();
    const res = store.get('result');
    if (res && st + scroller.clientHeight > totalHeight(res.hits.length) - ROW_H * 4) ctl.loadMore();
    if (st === 0 && lastScroll > 0 && store.get('newMatches')) ctl.applyNewMatches();
    lastScroll = st;
  }, { passive: true });
  newPill.addEventListener('click', () => { ctl.applyNewMatches(); scroller.scrollTop = 0; });
  save.addEventListener('click', () => act(ctx, 'saveSearch'));
  sortRel.addEventListener('click', () => ctl.setSort('relevance'));
  sortNew.addEventListener('click', () => ctl.setSort('newest'));
  listBtn.addEventListener('click', () => { if (layout() !== 'list') ctl.toggleLayout(); });
  gridBtn.addEventListener('click', () => { if (layout() !== 'grid') ctl.toggleLayout(); });
  dedupe.addEventListener('click', () => menu(dedupe, [
    { label: 'Keep the oldest', run: () => act(ctx, 'dedupe', { strategy: 'oldest' }) },
    { label: 'Keep the newest', run: () => act(ctx, 'dedupe', { strategy: 'newest' }) },
    { label: 'Keep the one not in Downloads', run: () => act(ctx, 'dedupe', { strategy: 'notDownloads' }) },
  ], { label: 'Keep one of each' }));
  moreBtn.addEventListener('click', () => menu(moreBtn, [
    { label: 'Save search', icon: 'star', run: () => act(ctx, 'saveSearch'), hidden: !String(store.get('q') || '').trim() },
    { label: 'Copy query', run: async () => { if (await copyText(store.get('q'))) toast(ctx, 'Query copied'); } },
    { label: layout() === 'grid' ? 'Show as list' : 'Show as grid', run: () => ctl.toggleLayout() },
  ], { label: 'More actions', alignRight: true }));

  let resizeTimer = null;
  const onResize = () => { clearTimeout(resizeTimer); resizeTimer = setTimeout(() => { if (visible()) { clearRows(); renderWindow(); } }, 60); };
  globalThis.addEventListener('resize', onResize);
  const ro = typeof ResizeObserver === 'function' ? new ResizeObserver(onResize) : null;
  if (ro) ro.observe(scroller);

  const offs = [
    store.on('result', render), store.on('q', render), store.on('layout', () => { clearRows(); render(); }),
    store.on('selection', () => renderWindow()), store.on('newMatches', renderNewPill), store.on('facets', () => { const r = store.get('result'); if (r && r.total === 0) renderEmpty(r); }),
    store.on('sort', () => renderHead(store.get('result'))),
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
    if (type === 'error') renderError(data);
    if (type === 'result') renderError(null);
    if (type === 'loading') renderFooter();
  });
  render();

  // ------------------------------------------------------------------ keys (list scope, §3.10)
  const off = [
    keys.register('ArrowDown', (ev) => { if (ev && ownsArrows(ev.target)) return false; setActive(active + 1); list.focus({ preventScroll: true }); return true; }, { scope: 'list', label: 'Next result', owner: 'P11' }),
    keys.register('ArrowUp', (ev) => { if (ev && ownsArrows(ev.target)) return false; if (active <= 0) { const inp = document.getElementById('search-input'); if (inp && active <= 0) { inp.focus(); return true; } } setActive(active - 1); return true; }, { scope: 'list', label: 'Previous result', owner: 'P11' }),
    keys.register('Enter', (ev) => { if (ev && ev.target !== list && isActivatable(ev.target)) return false; openActive(); return true; }, { scope: 'list', label: 'Open', owner: 'P11' }),
    keys.register('Mod+Enter', () => {
      if (!caps.revealInFileManager) return false;
      const ids = selected();
      if (ids[0]) Promise.resolve(engine.reveal(ids[0])).catch((e) => toast(ctx, `Couldn't show it: ${fmt.errorLabel(e.code)}`));
      return true;
    }, { scope: 'list', label: 'Reveal in Finder', owner: 'P11' }),
    keys.register('S', () => {
      const ids = selected();
      if (!ids.length) return false;
      const byId = new Map(hits().map((x) => [x.id, x]));
      const allOn = ids.every((id) => byId.get(id) && byId.get(id).favorite);
      setStar(ids, !allOn);
      return true;
    }, { scope: 'list', label: 'Star', owner: 'P11' }),
    keys.register('G', () => { if (!store.get('result')) return false; ctl.toggleLayout(); return true; }, { scope: 'list', label: 'List / grid', owner: 'P11' }),
  ];

  return () => {
    off.forEach((f) => f()); offs.forEach((f) => f()); offCtl();
    globalThis.removeEventListener('resize', onResize);
    if (ro) ro.disconnect();
    clearRows();
    if (root) dom.clear(root);
  };
}
