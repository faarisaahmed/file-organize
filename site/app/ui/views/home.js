// View 'home' (docs/SPEC.md §3.4, data from engine.home() §8.8). Owner: P11.
// Shown when the query is empty and no result is on screen: Try searching (first 7 days), Recent (8),
// Shelves, Tags, Saved, Cleanup. Every item runs its query through the search controller.

import { applyCapabilities } from '../../engine/contract.js';
import { controller } from './preview/_search.js';
import { titleOf, thumbBox, fillThumb, act, openFile, invalidateThumbnails } from './preview/_common.js';

export const KEYS = [];

const SHELF_ICON = {
  starred: 'star', favorite: 'star', screenshots: 'photo', screenshot: 'photo', photos: 'photo', photo: 'photo',
  scans: 'pdf', scan: 'pdf', receipts: 'doc', receipt: 'doc', recordings: 'audio', recording: 'audio',
  'screen-recordings': 'video', 'screen-recording': 'video', music: 'audio', code: 'code', documents: 'doc',
  audio: 'audio', videos: 'video', video: 'video',
};
const DAY = 86400;

/** Icon for a shelf: by id, else by its query (`is:screenshot` → photo). */
export function shelfIcon(shelf) {
  const id = String(shelf.id || '').toLowerCase();
  if (SHELF_ICON[id]) return SHELF_ICON[id];
  const m = /^(?:is|type):(\S+)/.exec(shelf.query || '');
  return (m && SHELF_ICON[m[1].toLowerCase()]) || 'filter';
}

/** The "Try searching" row is shown during the first 7 days unless dismissed (§3.4). */
export function showExamples(home, settings, nowSec = Date.now() / 1000) {
  if (!home || !home.examples || !home.examples.length) return false;
  const s = settings || {};
  if (s['home.examplesDismissed']) return false;
  const first = Number(s['ui.firstRunAt']);
  if (!first) return false;
  return nowSec - first < 7 * DAY;
}

export function mount(ctx) {
  const { dom, store, engine, fmt } = ctx;
  const { h, icon } = dom;
  const root = dom.slot('home');
  const ctl = controller(ctx);
  const caps = engine.capabilities || {};
  let examplesHidden = false;
  let tickTimer = null;
  let showTimer = null;
  let wasVisible = false;
  let tagsExpanded = false;
  let loading = false;

  const wrap = h('div', { class: 'home' });
  if (root) { dom.clear(root); root.appendChild(wrap); }

  function visible() { return !String(store.get('q') || '').trim() && !store.get('result'); }

  function sectionHead(title, extra) {
    return h('div', { class: 'home-head' }, h('h2', { class: 'home-title' }, title), extra || null);
  }

  function run(query) { ctl.setQuery(query); }

  function renderExamples(home) {
    if (examplesHidden || !showExamples(home, store.get('settings'))) return null;
    const close = h('button', { type: 'button', class: 'icon-btn home-x', 'aria-label': 'Hide these examples', title: 'Hide' }, '×');
    close.addEventListener('click', () => {
      examplesHidden = true;
      render();
      Promise.resolve().then(() => engine.setSettings({ 'home.examplesDismissed': true })).catch(() => {});
    });
    return h('section', { class: 'home-card home-try', 'aria-label': 'Try searching' },
      sectionHead('Try searching', close),
      h('p', { class: 'home-try-sub' }, 'Examples from your own files:'),
      h('div', { class: 'home-try-list' }, home.examples.map((ex) =>
        h('button', { type: 'button', class: 'home-try-item', 'data-query': ex.query, onclick: () => run(ex.query) },
          h('span', { class: 'home-try-label' }, ex.label + ':'), ' ', h('span', { class: 'home-try-q' }, `“${ex.query.replace(/^"|"$/g, '')}”`)))));
  }

  function renderRecent(home) {
    const rows = (home.recent || []).slice(0, 8);
    if (!rows.length) return null;
    const list = h('div', { class: 'home-recent', role: 'list' });
    for (const hit of rows) {
      const smart = hit.junkName && hit.smartTitle;
      const thumb = thumbBox(engine, hit, 96, 'thumb thumb-s');
      const row = h('button', { type: 'button', class: 'home-row', role: 'listitem', 'data-id': String(hit.id),
        'aria-label': `${titleOf(hit)}, ${fmt.relDate(hit.date)}` },
      thumb,
      h('span', { class: 'home-row-title' }, titleOf(hit)),
      h('span', { class: 'home-row-name' }, smart ? hit.name : fmt.folderLabel(hit.folder)),
      h('span', { class: 'home-row-date' }, fmt.relDate(hit.date)));
      row.addEventListener('click', () => store.set({ previewId: hit.id, selection: new Set([hit.id]) }));
      row.addEventListener('dblclick', () => { openFile(ctx, hit.id).catch(() => {}); });
      row.addEventListener('keydown', (ev) => {
        if (ev.key === 'Enter' && (ev.metaKey || ev.ctrlKey)) return;
        if (ev.key === 'Enter') { ev.preventDefault(); store.set({ previewId: hit.id, selection: new Set([hit.id]) }); }
      });
      list.appendChild(row);
      requestAnimationFrame(() => fillThumb(engine, thumb));
    }
    const all = h('button', { type: 'button', class: 'link home-all', onclick: () => ctl.setQuery('', { showAll: true, sort: 'newest' }) }, 'Show all →');
    return h('section', { class: 'home-sec', 'aria-label': 'Recent' }, sectionHead('Recent', all), list);
  }

  function shelfTile(s) {
    const tile = h('div', { class: 'shelf', 'data-shelf': s.id || '' },
      h('button', { type: 'button', class: 'shelf-main', 'data-query': s.query, onclick: () => run(s.query),
        'aria-label': `${s.label}, ${fmt.count(s.count)}` },
      h('span', { class: 'shelf-icon' }, icon(shelfIcon(s))),
      h('span', { class: 'shelf-label' }, s.label),
      h('span', { class: 'shelf-count' }, fmt.count(s.count))));
    if (s.sub && s.sub.length) {
      tile.appendChild(h('div', { class: 'shelf-sub' }, s.sub.map((x, i) => [
        i ? h('span', { class: 'sep', 'aria-hidden': 'true' }, '·') : null,
        h('button', { type: 'button', class: 'link', 'data-query': x.query, onclick: () => run(x.query) }, `${x.label} ${fmt.count(x.count)}`)]),
      s.sub.length >= 3 ? h('span', { class: 'sep', 'aria-hidden': 'true' }, '· …') : null));
    }
    return tile;
  }

  function renderShelves(home) {
    const shelves = (home.shelves || []).filter((s) => s.count > 0);
    const parts = [];
    if (shelves.length) parts.push(h('div', { class: 'shelves' }, shelves.map(shelfTile)));
    const tags = home.tags || [];
    if (tags.length) {
      const shown = tagsExpanded ? tags : tags.slice(0, 5);
      const more = tags.length - shown.length;
      parts.push(h('div', { class: 'home-line' }, h('span', { class: 'home-line-label' }, icon('tag'), 'Tags'),
        h('span', { class: 'home-line-items' }, shown.map((t) =>
          h('button', { type: 'button', class: 'chip', 'data-query': t.query, onclick: () => run(t.query) }, t.name, h('span', { class: 'chip-count' }, fmt.count(t.count)))),
        more > 0 ? h('button', { type: 'button', class: 'link', onclick: () => { tagsExpanded = true; render(); } }, `+${more}`) : null)));
    }
    const saved = home.saved || [];
    parts.push(h('div', { class: 'home-line' }, h('span', { class: 'home-line-label' }, icon('star'), 'Saved'),
      saved.length ? h('span', { class: 'home-line-items' }, saved.map((s) =>
        h('button', { type: 'button', class: 'chip', 'data-query': s.query, title: s.query, onclick: () => run(s.query) }, `“${s.name}”`)))
        : h('span', { class: 'muted' }, 'Save a search with ☆ to keep it here.')));
    const cleanup = [];
    const d = home.duplicates || {};
    if (d.files > 0) {
      cleanup.push(h('button', { type: 'button', class: 'link', 'data-query': d.query, onclick: () => run(d.query || 'is:duplicate') },
        `Duplicates ${fmt.count(d.files)} files (${fmt.bytes(d.bytes)})`));
    }
    const u = home.unnamed || {};
    if (u.files > 0) {
      if (cleanup.length) cleanup.push(h('span', { class: 'sep', 'aria-hidden': 'true' }, '·'));
      cleanup.push(h('button', { type: 'button', class: 'link', 'data-query': u.query, onclick: () => run(u.query || 'is:unnamed') }, `Badly named ${fmt.count(u.files)}`));
      cleanup.push(h('button', { type: 'button', class: 'link home-rename', 'data-cap': 'renameFiles', hidden: !caps.renameFiles,
        onclick: () => giveReadableNames(u.query || 'is:unnamed') }, '→ Give readable names'));
    }
    if (cleanup.length) parts.push(h('div', { class: 'home-line' }, h('span', { class: 'home-line-label' }, icon('check'), 'Cleanup'), h('span', { class: 'home-line-items' }, cleanup)));
    return h('section', { class: 'home-sec home-shelves', 'aria-label': 'Shelves' }, sectionHead('Shelves'), parts);
  }

  async function giveReadableNames(query) {
    // §3.4: run is:unnamed, select all loaded rows and call actions.rename(ids)
    const res = await ctl.setQuery(query);
    const r = res || store.get('result');
    const ids = r ? r.hits.map((x) => x.id) : [];
    if (!ids.length) return;
    store.set({ selection: new Set(ids) });
    act(ctx, 'rename', ids);
  }

  function renderEmpty() {
    return h('section', { class: 'home-empty' },
      h('div', { class: 'home-empty-mark', 'aria-hidden': 'true' }, icon('search')),
      h('h2', null, 'Nothing to search yet'),
      h('p', { class: 'muted' }, 'Add a folder and Sift will read what is inside your files, right here on this device.'),
      h('button', { type: 'button', class: 'primary', onclick: () => act(ctx, 'openSheet', 'welcome') }, 'Choose folders…'));
  }

  let lastHome = null;
  function render() {
    if (root) root.hidden = !visible();
    if (!visible()) return;
    dom.clear(wrap);
    const home = lastHome;
    if (!home) {
      if (!loading) wrap.appendChild(h('p', { class: 'muted home-loading' }, ''));
      return;
    }
    const roots = store.get('roots') || [];
    const empty = !roots.length && !(home.recent || []).length;
    if (empty) { wrap.appendChild(renderEmpty()); return; }
    wrap.append(...[renderExamples(home), renderRecent(home), renderShelves(home)].filter(Boolean));
    applyCapabilities(wrap, caps);
  }

  async function refresh() {
    if (!visible()) return;
    loading = true;
    try {
      lastHome = await engine.home();
      store.set({ home: lastHome });
    } catch {
      lastHome = lastHome || { recent: [], examples: [], shelves: [], tags: [], saved: [], duplicates: { files: 0, bytes: 0 }, unnamed: { files: 0 } };
    } finally {
      loading = false;
    }
    render();
  }

  function onTick(t) {
    if (t && t.ids) invalidateThumbnails(t.ids);
    if (tickTimer) return;
    tickTimer = setTimeout(() => { tickTimer = null; refresh(); }, visible() ? 1500 : 0);
  }

  // Every time Home becomes visible again (◆ Sift, Esc, back, a cleared field) or a sheet closes over it, re-read
  // engine.home() (debounced): saved searches, tags and Recent may have changed without a library event (§3.4).
  const SHOW_DEBOUNCE_MS = 80;
  function refreshSoon() {
    clearTimeout(showTimer);
    showTimer = setTimeout(() => { showTimer = null; refresh(); }, SHOW_DEBOUNCE_MS);
  }
  function onView() {
    render();
    const now = visible();
    if (now && !wasVisible) refreshSoon();
    wasVisible = now;
  }

  const offs = [
    store.on('q', onView),
    store.on('result', onView),
    store.on('libraryTick', onTick),
    store.on('roots', () => { if (visible()) refresh(); }),
    store.on('settings', () => render()),
    store.on('sheet', (v, old) => { if (!v && old && visible()) refreshSoon(); }),
    store.on('popover', (v, old) => { if (!v && old && old.kind === 'save' && visible()) refreshSoon(); }),
  ];
  wasVisible = visible();
  refresh();

  return () => { offs.forEach((f) => f()); clearTimeout(tickTimer); clearTimeout(showTimer); if (root) dom.clear(root); };
}
