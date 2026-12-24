// Search controller shared by the search views (docs/SPEC.md §3.2, §3.3, §3.5, §8.9; docs/V2-PLAN.md §4.2).
// Owner: W2-SEARCH (was P11). One instance per store. It owns the timing of searches (typing debounce, settle, Enter),
// facets, paging, sort, the per-query layout override, the history, recent searches, the auto-preview of the top hit
// and quiet live refreshes. Store keys it sets: q, pills, text, result, facets, newMatches, layout, sort, back,
// forward, selection, previewId.
//
// History: each committed query is one entry {n, q, sort, layout, previewId, all?}. The entries live here and in
// sessionStorage (this tab only), so a reload comes back to the same search. The browser's session history holds only
// their numbers (history.state.sift = {n}), so ⌘[ ⌘], the toolbar arrows and the browser's Back/Forward walk the same
// list. The URL never changes (a query must not end up in an address bar or a server log). A page cannot reach into the
// history entries it is not on, so text put there would survive "Delete all Sift data": it is never put there, and
// removing the one sessionStorage key forgets every search of this tab.
//
// Speed: a typed letter searches at once while the engine is idle. While a search is still on its way it waits about as
// long as those take lately (never more than debounceMs), so a fast engine answers every letter and a slow one gets no
// more searches than before. The last few answers are kept: deleting a letter shows the earlier rows at once, and a
// fresh search checks them. A submitted search that takes long (the meaning model still loads) shows the rows of the
// plain search meanwhile. An answer never replaces that of a newer search.
//
// Folders (W4-FOLDERS-UI): a folder on screen is the query of its `in:` filter and nothing else, with store.folder set
// ({rootId, rel, name, query, deep, listing}; openFolder below). Its files come from engine.folderFiles instead of a search:
// the files directly in it, or with `deep` everything below. Words typed next to the filter search inside the folder; taking
// them back shows the folder again, and store.folder goes when the filter goes. History entries carry the folder.
//
// result.typing (v2): true while the text is still being typed or has fewer than 3 characters. Views show "Keep
// typing", never "Nothing contains", for such a result.

import { ERR, SORT_VALUES, savedSort } from '../../../engine/contract.js';
import {
  composeQ, absorb, removePill, replacePill, provisionalPill, setScope, plainWords, isShortText, isSameTyping, normQuery,
  addRecent,
} from './_query.js';
import { folderFromQuery, samePlace, sameView } from '../folders/_model.js';

const DEFAULTS = { debounceMs: 120, settleMs: 600, liveRefreshMs: 5000, pageSize: 50, maxRows: 1000, facetsWaitMs: 300, gridShare: 0.8 };
const BACK_MAX = 50;
const OLD_MAX = 200;                  // entries no longer in the list that the browser's Back may still reach
const WIDE_PX = 1000;                 // the inspector is docked from here on (css/shell.css)
const VIEW_KEY = 'sift.view';         // sessionStorage: this tab's search history
const SAVE_MS = 300;                  // changes to the current entry (layout, preview) are written together
const RECENT_MAX = 20;
const KEPT_MAX = 12;                  // answers to typed searches that are kept (in memory only)
const PEEK_MS = 200;                  // a submitted search that takes longer than this shows plain rows meanwhile
const FOLDER_PAGE = 100;              // files of a folder per request
const FOLDER_ROWS = 20000;            // and at most on screen: a folder is looked through to its end, not narrowed down
const FOLDER_REFRESH = 1000;          // the first rows are read again when files change
const FOLDER_REFRESH_MS = 1500;
const FOLDER_WAIT_MS = 150;           // a folder whose files take longer gives up the rows of the page before (result null)
const RECENT_SETTLE_MS = 1500;        // a query that settled without Enter counts as a search after this long
const GRID_GROUPS = new Set(['photos', 'videos']);
const GRID_IS = new Set(['photo', 'screenshot', 'screen-recording']);

const instances = new WeakMap();

export function controller(ctx) {
  let c = instances.get(ctx.store);
  if (!c) { c = createController(ctx); instances.set(ctx.store, c); }
  return c;
}

const isId = (v) => Number.isInteger(v) && v > 0;

/** {rootId, rel, name, query, deep} from untrusted storage or a caller, or null. */
export function cleanFolder(x) {
  if (!x || typeof x !== 'object' || !isId(x.rootId) || typeof x.rel !== 'string' || typeof x.query !== 'string' || !/^in:\S/.test(x.query)) return null;
  return { rootId: x.rootId, rel: x.rel.slice(0, 4096), name: String(x.name || '').slice(0, 300), query: x.query.slice(0, 4200), deep: x.deep === true };
}

/** A history entry from untrusted storage (history.state, sessionStorage), or null. */
export function cleanEntry(x) {
  if (!x || typeof x !== 'object' || typeof x.q !== 'string') return null;
  return {
    n: Number.isInteger(x.n) && x.n >= 0 ? x.n : 0, q: x.q.slice(0, 2000), sort: savedSort(x.sort),
    layout: x.layout === 'grid' ? 'grid' : 'list', previewId: isId(x.previewId) ? x.previewId : null, ...(x.all && !x.q.trim() ? { all: true } : {}),
    ...(cleanFolder(x.folder) ? { folder: cleanFolder(x.folder) } : {}),
  };
}

/** Entry numbers are never used twice in a tab, not even after a wipe: a number that is not known is a forgotten one. */
let lastN = 0;
function nextN(list = []) {
  lastN = list.reduce((m, x) => Math.max(m, x.n), Math.max(lastN, Date.now() - 1)) + 1;
  return lastN;
}
const cleanList = (x, max) => (Array.isArray(x) ? x : []).map(cleanEntry).filter(Boolean).slice(-max);

function isSuperseded(e) { return e && (e.code === ERR.SUPERSEDED || e.code === ERR.CANCELLED); }

function createController(ctx) {
  const { engine, store } = ctx;
  const T = { ...DEFAULTS };
  let typeAliases = null;
  let typingTimer = null;
  let settleTimer = null;
  let facetsTimer = null;
  let liveTimer = null;
  let lastLiveAt = 0;
  let pendingLive = null;
  let loadingMore = false;
  // Live-update baseline (§3.5): what the applied result is known to contain, so a quiet re-run counts as "new" only
  // files that were not matches before. `known` = every id seen for it (loaded pages, quiet re-runs without news);
  // `baseTotal` = its total; `touched` = ids named by library events since (null = an event named none).
  let base = { known: new Set(), total: 0, touched: new Set() };
  let noCorrect = false;
  let layoutOverride = null;          // 'list' | 'grid' | null for the current query
  let autoId = null;                  // the file the auto-preview showed (null: the user chose the preview)
  let dismissed = null;               // the query whose auto-preview the user closed
  let applying = false;
  let lastError = null;
  const listeners = new Set();
  let runs = 0;                       // number of the newest search
  let shownRun = 0;                   // and of the one whose answer is on screen
  let onTheWay = 0;                   // searches without an answer yet
  let tripMs = 0;                     // how long typed searches take lately, there and back
  let shown = null;                   // {raw, res, mode}: the answer on screen as it came
  const kept = new Map();             // keptKey -> answer of a typed search, the oldest first
  let opening = 0;                    // number of the newest openFolder: anything else the user asks for ends it
  let folderLayout = 'grid';          // list or grid for folders, as last chosen in one
  let folderTimer = null;
  let folderFailed = null;            // {folder, error}: the files of this folder could not be read
  let folderMissed = false;           // files changed while the first rows of the open folder were on the way

  function emit(type, data) { for (const fn of listeners) { try { fn(type, data); } catch (e) { console.warn(e); } } }

  function sortFor() { return store.get('sort') || 'relevance'; }

  function clearTimers() {
    clearTimeout(typingTimer); clearTimeout(settleTimer);
    typingTimer = null; settleTimer = null;
    opening += 1;
  }

  // ---------------------------------------------------------------- folders
  /** The open folder when `q` asks for it and nothing more, else null. */
  const folderOn = (q = store.get('q')) => { const f = store.get('folder'); return f && normQuery(q) === normQuery(f.query) ? f : null; };
  const holdsFolder = (q, f) => ` ${normQuery(q)} `.includes(` ${normQuery(f.query)} `);
  store.on('q', (q) => { const f = store.get('folder'); if (f && !holdsFolder(q, f)) store.set({ folder: null }); });
  const folderPill = (f) => provisionalPill(f.query, `In ${f.name}`);
  const entryFolder = () => { const f = cleanFolder(store.get('folder')); return f ? { folder: f } : {}; };

  /** One page of the open folder in the shape of a search result (result.folder tells the views). */
  async function askFolder(f, q, { offset, limit }) {
    const s = sortFor();
    const p = await engine.folderFiles(f.rootId, f.rel, { sort: s === 'relevance' ? 'name' : s, offset, limit, ...(f.deep ? { deep: true } : {}) });
    return { q, total: p.total, tier: 'ranked', hits: p.hits, offset, limit, chips: [], scope: null, warnings: [], terms: [], corrected: null,
      didYouMean: null, pending: { text: 0, ocr: 0, speech: 0, video: 0 }, missing: [], tookMs: 0, folder: { rootId: f.rootId, rel: f.rel, deep: Boolean(f.deep) } };
  }
  const isGone = (e) => Boolean(e) && (e.code === ERR.NOT_FOUND || e.code === ERR.BAD_REQUEST);

  /** Read the open folder's subfolders again. A folder that is gone gives way to the one it was in. */
  async function readListing() {
    const f = store.get('folder');
    if (!f) return;
    let listing = null; let gone = false;
    try { listing = await engine.browseFolder(f.rootId, f.rel); gone = listing.exists === false && !listing.total; } catch (e) {
      if (!isGone(e)) return;
      gone = true;
    }
    const now = store.get('folder');
    if (!samePlace(now, f)) return;                          // one level is the same with and without `deep`
    if (!gone) { store.set({ folder: { ...now, listing } }); return; }
    if (f.rel && folderOn()) api.openFolder({ rootId: f.rootId, rel: f.rel.split('/').slice(0, -1).join('/') }, { push: false }).catch(() => api.goHome());
    else if (folderOn()) api.goHome();
  }

  /** Why the files of the open folder are not there, or null. */
  const folderError = () => (folderFailed && sameView(folderFailed.folder, folderOn()) ? folderFailed.error : null);

  /** Files or folders changed while a folder is open: its rows and subfolders follow in place, as in a file manager. */
  async function refreshFolder() {
    const f = folderOn();
    const res = store.get('result');
    if (!f) return;
    readListing();
    if (folderError()) return run('submit');                 // its files could not be read: try again
    if (!res || !sameView(res.folder, f)) { folderMissed = true; return; }      // its first rows are on the way: look again then
    const depth = Math.min(FOLDER_REFRESH, Math.max(FOLDER_PAGE, res.hits.length));
    let fresh = null;
    try {
      for (let offset = 0; offset < depth; offset += 200) {
        const p = await askFolder(f, res.q, { offset, limit: Math.min(200, depth - offset) });
        fresh = fresh ? { ...fresh, total: p.total, hits: [...fresh.hits, ...p.hits] } : p;
        if (p.hits.length < Math.min(200, depth - offset)) break;
      }
    } catch { return; }                                      // the rows on screen stay; the listing says what is wrong
    const now = store.get('result');
    if (!sameView(folderOn(), f) || !now || !sameView(now.folder, f)) return;
    const ids = new Set(fresh.hits.map((x) => x.id));
    const more = fresh.hits.length >= fresh.total ? [] : now.hits.slice(depth).filter((x) => !ids.has(x.id));
    // rows that say the same stay the same objects: the list does not build them again under the pointer or a drag
    const old = new Map(now.hits.map((x) => [x.id, x]));
    const same = (x) => { const o = old.get(x.id); return o && JSON.stringify(o) === JSON.stringify(x) ? o : x; };
    const hits = [...fresh.hits.map(same), ...more].slice(0, fresh.total);
    const left = new Set(hits.map((x) => x.id));
    const gone = new Set(now.hits.filter((x) => !left.has(x.id)).map((x) => x.id));
    if (fresh.total !== now.total || hits.length !== now.hits.length || hits.some((x, i) => x !== now.hits[i])) store.set({ result: { ...now, hits, total: fresh.total, __derived: true } });
    if (gone.size) dropFromSelection(gone);
    runFacets({ quiet: true });                              // the filter buttons count the same files as the list
  }

  // ---------------------------------------------------------------- timing and kept answers
  const typingWait = () => (onTheWay ? Math.min(T.debounceMs, tripMs || T.debounceMs) : 0);
  const keptKey = (q) => JSON.stringify([q, sortFor(), noCorrect]);
  function keep(key, raw) {
    kept.delete(key);
    kept.set(key, raw);
    if (kept.size > KEPT_MAX) kept.delete(kept.keys().next().value);
  }
  const sameAnswer = (a, b) => a === b || JSON.stringify({ ...a, tookMs: 0 }) === JSON.stringify({ ...b, tookMs: 0 });

  // ---------------------------------------------------------------- layout (§3.5 grid auto rule)
  function autoLayout(result) {
    const chips = (result && result.chips) || [];
    for (const ch of chips) {
      if (ch.negated) continue;
      const v = String(ch.value || '').toLowerCase();
      if (ch.key === 'type' || ch.key === 'kind') {
        const g = (typeAliases && typeAliases[v]) || v;
        if (GRID_GROUPS.has(g) || v === 'image' || v === 'video' || g === 'kind:image' || g === 'kind:video') return 'grid';
      }
      if (ch.key === 'is' && GRID_IS.has(v)) return 'grid';
    }
    const hits = (result && result.hits) || [];
    if (hits.length) {
      const n = hits.filter((x) => GRID_GROUPS.has(x.group)).length;
      if (n / hits.length >= T.gridShare) return 'grid';
    }
    return 'list';
  }

  function applyLayout(result) {
    store.set({ layout: layoutOverride || (result && result.folder ? folderLayout : autoLayout(result)) });
  }

  // ---------------------------------------------------------------- history (V2-PLAN §4.2)
  const homeEntry = () => ({ n: nextN(), q: '', sort: sortFor(), layout: 'list', previewId: null });
  // `old`: entries the list dropped (cut off, too many, or from an earlier visit in this tab), for the browser's Back
  const nav = { list: [homeEntry()], old: [], i: 0, target: null, waiters: [], timer: null, broken: false };
  let saveTimer = null;
  const cur = () => nav.list[nav.i];
  const isAll = () => !normQuery(store.get('q')) && Boolean(store.get('result'));
  /** True when the store still shows the entry on top (its layout and preview may be recorded there). */
  const showsCurrent = () => normQuery(store.get('q')) === normQuery(cur().q) && isAll() === Boolean(cur().all);

  /** The browser's session history, or null (Node, or framed: there the entries would belong to the outer page). */
  function sessionHistory() {
    try {
      const w = globalThis.window;
      return w && w.history && w.top === w.self && typeof w.history.pushState === 'function' && !nav.broken ? w.history : null;
    } catch { return null; }
  }
  function saveView() {
    clearTimeout(saveTimer); saveTimer = null;
    try { globalThis.sessionStorage.setItem(VIEW_KEY, JSON.stringify({ i: nav.i, list: nav.list, old: nav.old })); } catch { /* storage off or full */ }
  }
  function publishNav() {
    store.set({ back: nav.list.slice(0, nav.i), forward: nav.list.slice(nav.i + 1).reverse() });
  }
  function writeState(how) {
    const H = sessionHistory();
    if (H) {
      try {
        const state = { ...(H.state && typeof H.state === 'object' ? H.state : {}), sift: { n: cur().n } };
        if (how === 'push') H.pushState(state, '', globalThis.location.href); else H.replaceState(state, '', globalThis.location.href);
      } catch { if (how === 'push') nav.broken = true; }    // too many calls: from now on only the in-app list
    }
    saveView();
  }
  /** The page the app opened on gets its state just before the first search leaves it: opening Sift changes no history. */
  function recorded() {
    const H = sessionHistory();
    return !H || Boolean(H.state && H.state.sift);
  }
  function patchEntry(patch) {
    const e = cur();
    if (!Object.keys(patch).some((k) => e[k] !== patch[k])) return;
    nav.list[nav.i] = { ...e, ...patch };
    if (!saveTimer) saveTimer = setTimeout(saveView, SAVE_MS);
  }
  /** Commit a query: a new entry, or the same entry when it only continues the typing that made it (`typed`). */
  function pushEntry(entry, { typed = false, field = false } = {}) {
    if (!recorded()) writeState('replace');
    const e = cur();
    // Recents is always newest first; the next search goes back to the user's own order
    if (e.all && !entry.all) store.set({ sort: savedSort((store.get('settings') || {})['ui.sort']) });
    const next = { sort: sortFor(), layout: 'list', previewId: null, ...entry, ...entryFolder() };
    if ((typed || field) && e.typed && isSameTyping(e.q, next.q)) {
      nav.list[nav.i] = { n: e.n, ...next, typed };
      publishNav();
      saveView();                                            // the browser's entry already carries this number
      return;
    }
    const kept = nav.list.slice(0, nav.i + 1);
    const cut = kept.splice(0, Math.max(0, kept.length - BACK_MAX));
    nav.old = [...nav.old, ...cut].slice(-OLD_MAX);
    nav.list = [...kept, { n: nextN(nav.list), ...next, ...(typed ? { typed: true } : {}) }];
    nav.i = nav.list.length - 1;
    publishNav();
    writeState('push');
  }

  /** ⌘[ ⌘] and the toolbar arrows. Never walks past the first Sift entry, so it cannot leave the app. */
  function step(d) {
    const j = (nav.target ?? nav.i) + d;
    if (j < 0 || j >= nav.list.length) return null;
    const H = sessionHistory();
    if (!H) return jump(j);
    nav.target = j;
    try { if (d < 0) H.back(); else H.forward(); } catch { nav.target = null; return jump(j); }
    return new Promise((resolve) => {
      nav.waiters.push(resolve);
      clearTimeout(nav.timer);
      nav.timer = setTimeout(() => {                         // no popstate came: only the in-app list from now on
        const t = nav.target;
        nav.broken = true;
        settleStep(t != null ? jump(t) : null);
      }, 1500);
    });
  }
  function settleStep(result) {
    clearTimeout(nav.timer);
    nav.target = null;
    const w = nav.waiters; nav.waiters = [];
    for (const f of w) f(result);
  }
  function jump(j) {
    nav.i = Math.max(0, Math.min(nav.list.length - 1, j));
    publishNav();
    saveView();
    return restore(cur());
  }
  function onPopState(ev) {
    const mark = ev.state && ev.state.sift;
    if (!mark || typeof mark !== 'object') return;
    let j = nav.list.findIndex((x) => x.n === mark.n);
    if (j < 0) {
      const e = nav.old.find((x) => x.n === mark.n);
      if (!e) {                                              // a search from before a wipe: it becomes the current entry
        writeState('replace');
        if (nav.target != null) settleStep(null);
        return;
      }
      nav.old = nav.old.filter((x) => x !== e);              // older than the list keeps
      nav.list = e.n > cur().n ? [...nav.list, e] : [e, ...nav.list];
      j = nav.list.indexOf(e);
      nav.target = null;
    }
    const p = jump(j);
    if (nav.target == null || nav.target === j) settleStep(p);
  }

  /** The preview the user (or the auto-preview) is looking at belongs to the current entry. */
  store.on('previewId', (id) => {
    if (!applying && id == null && autoId != null && showsCurrent()) dismissed = normQuery(store.get('q'));
    if (id !== autoId) autoId = null;
    if (!applying && showsCurrent()) patchEntry({ previewId: isId(id) ? id : null });
  });

  // ---------------------------------------------------------------- recent searches (search.recent)
  let recent = null;                    // this session's view of the setting (null: read it from the settings)
  let lastRecent = null;                // the entry a longer form of the same typing may replace
  let recentTimer = null;
  const setting = (k) => (store.get('settings') || {})[k];
  /** Turned off means forgotten: the stored list is erased, so turning it on again starts with an empty one. */
  function forgetRecentWhenOff(st) {
    if (!st || st['search.rememberRecent'] !== false) return;
    clearTimeout(recentTimer);
    lastRecent = null;
    recent = [];
    if ((st['search.recent'] || []).length) saveRecent([]);
  }
  store.on('settings', (st) => {
    kept.clear();
    if (st && Array.isArray(st['search.recent'])) recent = null;
    forgetRecentWhenOff(st);
  });
  function recentList() {
    if (setting('search.rememberRecent') === false) return [];
    return recent || (Array.isArray(setting('search.recent')) ? setting('search.recent') : []);
  }
  function saveRecent(list) {
    recent = list;
    emit('recent', list);
    // engines before v2 (and the test engine) do not know the key: the list then lasts for this session only
    if (!('search.recent' in (store.get('settings') || {}))) return;
    Promise.resolve().then(() => engine.setSettings({ 'search.recent': list })).catch(() => {});
  }
  function remember(q, { now = false, typed = false } = {}) {
    clearTimeout(recentTimer);
    if (!normQuery(q) || setting('search.rememberRecent') === false) return;
    const write = () => {
      const replaces = lastRecent && isSameTyping(lastRecent, q) ? lastRecent : null;
      lastRecent = typed ? q : null;
      saveRecent(addRecent(recentList(), q, RECENT_MAX, replaces));
    };
    if (now) write(); else recentTimer = setTimeout(write, RECENT_SETTLE_MS);
  }

  // ---------------------------------------------------------------- saved searches: seen (saved.seenAt)
  function markSavedSeen(q, savedId) {
    const home = store.get('home');
    const hit = savedId != null ? { id: savedId } : ((home && home.saved) || []).find((s) => normQuery(s.query) === normQuery(q));
    if (!hit || !('saved.seenAt' in (store.get('settings') || {}))) return;
    // after a moment: the sidebar marks its own rows, and a second write of the same second is noise
    setTimeout(() => {
      const seen = setting('saved.seenAt') || {};
      const sec = Math.floor(Date.now() / 1000);
      if (Math.abs(sec - (Number(seen[String(hit.id)]) || 0)) <= 3) return;
      Promise.resolve().then(() => engine.setSettings({ 'saved.seenAt': { ...seen, [String(hit.id)]: sec } })).catch(() => {});
    }, 300);
  }

  // ---------------------------------------------------------------- auto-preview (V2-PLAN §4.2)
  function isWide() { return (globalThis.innerWidth || 0) >= WIDE_PX; }
  /**
   * The file the preview shows with a new result, or undefined to leave it. In a wide window the top hit of a settled
   * query is previewed when the user has not focused a file (previewId only: the selection never changes).
   */
  function previewFor(res, mode, prefer) {
    const hits = (res && res.hits) || [];
    if (!hits.length || !normQuery(store.get('q')) || res.folder) return prefer != null && hits.some((x) => x.id === prefer) ? prefer : undefined;
    const has = (id) => id != null && hits.some((x) => x.id === id);
    if (has(prefer)) return prefer;
    if (!isWide()) return undefined;
    const now = store.get('previewId');
    if (now == null && (mode === 'typing' || dismissed === normQuery(store.get('q')))) return undefined;
    if (has(now) && (now !== autoId || mode === 'typing')) return undefined;
    if ([...(store.get('selection') || [])].some(has)) return undefined;
    return hits[0].id;
  }

  // ---------------------------------------------------------------- results
  function rebase(res) {
    base = { known: new Set(((res && res.hits) || []).map((x) => x.id)), total: (res && res.total) || 0, touched: new Set() };
  }

  function plainTextOf() {
    const scope = (store.get('pills') || []).some((p) => p.key === 'scope');
    return scope ? plainWords(store.get('text')).join(' ') : store.get('text');
  }

  let rewritten = null;                 // {from, to}: the query as typed and with its filters moved into pills

  /** `asIs`: leave the field alone (the rows of a plain search while the submitted one is still on its way). */
  function applyResult(raw, mode, prefer, asIs = false) {
    const res = { ...raw, typing: mode === 'typing' || isShortText(plainTextOf()) };
    const q = store.get('q');
    if (!String(q).trim() && res.q !== '') return;               // user cleared the field meanwhile
    const pills = store.get('pills');
    const text = store.get('text');
    const a = asIs ? { changed: false } : absorb(pills, text, res, mode);
    const patch = { result: res };
    shown = { raw, res, mode };
    if (a.changed) {
      patch.pills = a.pills; patch.text = a.text; patch.q = composeQ(a.pills, a.text);
      rewritten = { from: q, to: patch.q };
    }
    pendingLive = null;
    patch.newMatches = 0;
    rebase(res);
    const pid = previewFor(res, mode, prefer);
    applying = true;
    try {
      if (pid !== undefined) {
        const auto = prefer == null || pid !== prefer;
        patch.previewId = pid;
        store.set(patch);
        autoId = auto ? pid : null;
      } else store.set(patch);
      applyLayout(res);
    } finally { applying = false; }
    if (mode !== 'typing' && (normQuery(res.q) === normQuery(cur().q))) {
      patchEntry({ q: store.get('q'), layout: store.get('layout'), previewId: isId(store.get('previewId')) ? store.get('previewId') : null });
    }
    emit('result', res);
  }

  /** Further pages and live updates ask the way the shown list was made: a names-only list stays one. */
  const modeOf = (res) => (res && res.tier === 'names' ? 'typing' : 'submit');

  async function run(mode, opts = {}) {
    const q = store.get('q');
    lastError = null;
    if (!String(q).trim() && !opts.allowEmpty) { showHome(); return null; }
    const mine = ++runs;
    const key = keptKey(q);
    const t0 = performance.now();
    let peek = null;
    let waiting = null;
    const folder = folderOn(q);
    if (!folderError()) folderFailed = null;                 // another folder or a search
    onTheWay++;
    try {
      if (folder) {
        const mineStill = () => mine >= shownRun && sameView(folderOn(), folder);
        const shows = () => { const r = store.get('result'); return Boolean(r) && sameView(r.folder, folder); };
        if (!shows()) waiting = setTimeout(() => { if (mine === runs && mineStill() && !shows()) { store.set({ result: null }); applyLayout({ folder }); } }, FOLDER_WAIT_MS);
        const res = await askFolder(folder, q, { offset: 0, limit: FOLDER_PAGE });
        if (!mineStill()) return null;
        shownRun = mine;
        folderFailed = null;
        applyResult(res, mode, opts.previewId);
        if (folderMissed) { folderMissed = false; refreshFolder(); }
        return res;
      }
      const o = { sort: sortFor(), offset: 0, limit: T.pageSize, channel: 'main', ...(noCorrect ? { noCorrect: true } : {}) };
      // 'ha' that only settled still matches the start of names; on Enter it is a word, and names only when no file has it
      const short = mode === 'submit' && isShortText(plainTextOf());
      const on = store.get('result');
      if (mode === 'submit' && String(q).trim() && !(on && normQuery(on.q) === normQuery(q))) {
        peek = setTimeout(async () => {
          let res = null;
          try { res = await engine.search(q, { ...o, mode: 'typing', channel: 'peek' }); } catch { return; }
          if (peek !== null && mine === runs && store.get('q') === q && res.total > 0) applyResult(res, 'typing', opts.previewId, true);
        }, PEEK_MS);
      }
      let res = await engine.search(q, { ...o, mode: short && opts.typed ? 'typing' : mode });
      if (short && !opts.typed && res.total === 0) res = await engine.search(q, { ...o, mode: 'typing' });
      if (mine < shownRun || folderOn()) return null;        // a newer search was faster, or a folder is open now
      shownRun = mine;
      if (mode === 'typing') {
        const ms = performance.now() - t0;
        tripMs = tripMs ? tripMs * 0.7 + ms * 0.3 : ms;
        keep(key, res);
        if (shown && shown.mode === 'typing' && shown.res === store.get('result') && sameAnswer(shown.raw, res)) return res;
      }
      applyResult(res, mode, opts.previewId);
      return res;
    } catch (e) {
      if (isSuperseded(e)) return null;
      if (mine < shownRun || (folder ? !sameView(folderOn(), folder) : folderOn())) return null;       // another folder or a search is open now
      lastError = e;
      if (folder) {
        folderFailed = { folder, error: e };
        const r = store.get('result');
        if (r && !sameView(r.folder, folder)) { store.set({ result: null }); applyLayout({ folder }); }      // not the rows of the page before
      }
      emit('error', e);
      if (folder && folderMissed) { folderMissed = false; api.libraryChanged(); }       // files changed meanwhile: that may help
      return null;
    } finally {
      onTheWay--;
      clearTimeout(waiting);
      clearTimeout(peek);
      peek = null;
    }
  }

  /** @param o {quiet?: true: the counts of this query on screen stay until the new ones are there} */
  async function runFacets({ quiet = false } = {}) {
    const q = store.get('q');
    const shownNow = store.get('facets');
    const stay = quiet && Boolean(shownNow) && shownNow.q === q;
    clearTimeout(facetsTimer);
    let arrived = false;
    if (!stay) facetsTimer = setTimeout(() => { if (!arrived) store.set({ facets: null }); }, T.facetsWaitMs);
    try {
      const f = await engine.facets(q, { channel: 'main' });
      arrived = true;
      clearTimeout(facetsTimer);
      const now = store.get('q');
      const same = now === q || composeQ(store.get('pills'), store.get('text')) === q;
      // 'passport type:pdf' became 'type:pdf passport' when its filter turned into a pill: the counts still fit
      if (same || (rewritten && rewritten.from === q && rewritten.to === now)) store.set({ facets: { ...f, q: same ? q : now } });
    } catch (e) {
      arrived = true;
      clearTimeout(facetsTimer);
      if (!isSuperseded(e) && !stay) store.set({ facets: null });
    }
  }

  function showHome() {
    clearTimers();
    store.set({ result: null, facets: null, newMatches: 0, layout: 'list' });
    pendingLive = null;
  }

  // ---------------------------------------------------------------- committing a query
  /** @param opts {push?:boolean (false: no new history entry), typed?:boolean (settled while typing), field?:boolean} */
  async function submit(opts = {}) {
    clearTimers();
    const q = store.get('q');
    const isNew = normQuery(q) !== normQuery(cur().q) || cur().all;
    if (opts.push !== false && isNew) {
      layoutOverride = null;
      dismissed = null;
      pushEntry({ q }, { typed: opts.typed, field: opts.field });
    } else if (!opts.typed && cur().typed) {
      nav.list[nav.i] = { ...cur(), typed: false };         // Enter: typing on from here is another search
    }
    if (!q.trim()) { showHome(); return null; }
    // only what the user wrote is a recent search, not every filter-only view they browse to
    if (opts.push !== false && (opts.field || plainWords(store.get('text')).length)) remember(q, { now: !opts.typed, typed: opts.typed });
    const p = run('submit', { typed: opts.typed });
    runFacets();
    return p;
  }

  function restore(entry) {
    clearTimers();
    noCorrect = false;
    dismissed = null;
    autoId = null;
    layoutOverride = entry.layout && (entry.q || entry.all) ? entry.layout : null;
    store.set({ popover: null, palette: false, quicklook: null });
    const f = entry.folder && normQuery(entry.q).startsWith(normQuery(entry.folder.query)) ? entry.folder : null;
    const text = f ? normQuery(entry.q).slice(normQuery(f.query).length).trim() : entry.q;
    store.set({ folder: f ? { ...f, listing: null } : null, pills: f ? [folderPill(f)] : [], text, q: f ? composeQ([folderPill(f)], text) : entry.q,
      sort: entry.sort || sortFor(), selection: new Set(), previewId: null });
    if (f) readListing();
    if (!entry.q.trim() && !entry.all) {
      showHome();
      if (entry.previewId != null && isWide()) store.set({ previewId: entry.previewId });
      return Promise.resolve(null);
    }
    const p = run('submit', { allowEmpty: true, previewId: entry.previewId });
    if (entry.q.trim()) runFacets(); else store.set({ facets: null });
    return p;
  }

  const api = {
    on(fn) { listeners.add(fn); return () => listeners.delete(fn); },
    get lastError() { return lastError; },
    get folderError() { return folderError(); },
    timing: T,
    setTypeAliases(m) { typeAliases = m; },
    setTiming(t) { Object.assign(T, t); },

    /** The input changed (§3.2 timing). */
    input(text) {
      const pills = store.get('pills');
      const q = composeQ(pills, text);
      noCorrect = false;
      clearTimers();
      if (!q.trim()) {
        // an emptied field is Home; the next typed query takes this entry over, so Back still finds the last search
        if (normQuery(cur().q) || cur().all) {
          nav.list[nav.i] = { ...cur(), typed: false };
          pushEntry({ q: '' }, { typed: true });
        }
        autoId = null;
        store.set({ text, q, ...(store.get('result') ? { previewId: null } : {}) });
        showHome();
        return;
      }
      store.set({ text, q });
      const wait = typingWait();
      const go = () => { typingTimer = null; run('typing'); };
      const old = folderOn(q) ? null : kept.get(keptKey(q));
      typingTimer = !old ? setTimeout(go, wait) : setTimeout(() => {
        typingTimer = setTimeout(go, wait);
        applyResult(old, 'typing');
      }, 0);
      settleTimer = setTimeout(() => { settleTimer = null; submit({ typed: true, field: true }); }, T.settleMs);
    },

    /** Search now (Enter in the field passes {field:true}). */
    submit,

    /** Replace the whole query (shelves, examples, saved searches, did-you-mean, back stack). */
    setQuery(q, opts = {}) {
      // the full path of a folder and nothing else is that folder (a saved search, a card on Home)
      const place = opts.push !== false && !opts.plain && typeof engine.browseFolder === 'function' ? folderFromQuery(q, store.get('roots')) : null;
      if (place) return api.openFolder(place, { query: q, savedId: opts.savedId }).catch(() => api.setQuery(q, { ...opts, plain: true }));
      clearTimers();
      noCorrect = Boolean(opts.noCorrect);
      const next = String(q || '');
      if (opts.sort) store.set({ sort: opts.sort });
      dismissed = null;
      if (opts.push !== false) nav.list[nav.i] = { ...cur(), typed: false };
      // in a wide window the open preview stays until the new top hit replaces it (no closing and reopening pane)
      const keep = next.trim() && isWide() && store.get('result') && store.get('previewId') != null;
      const patch = { pills: [], text: next, q: next, selection: new Set() };
      autoId = keep ? store.get('previewId') : null;
      if (!keep) patch.previewId = null;
      if (!next.trim() && opts.showAll) {
        if (opts.push !== false && !cur().all) pushEntry({ q: '', all: true });
        layoutOverride = null;
        store.set(patch);
        return run('submit', { allowEmpty: true }).then((r) => r);
      }
      store.set(patch);
      if (next.trim()) markSavedSeen(next, opts.savedId);
      return submit({ push: opts.push });
    },

    /**
     * Show a folder: its subfolders and its files. Rejects when the engine cannot list it. The listing comes first (it has
     * the folder's query), so the page before stays until there is something to show.
     * opts: keep = the words and the other filters stay (another folder of the crumbs during a search), query = the
     * search text this folder must be, push = false for no history entry.
     */
    async openFolder({ rootId, rel = '', deep = false }, opts = {}) {
      const mine = ++opening;
      const listing = await engine.browseFolder(rootId, rel);
      if (mine !== opening) return null;
      if ((listing.exists === false && !listing.total) || (opts.query && normQuery(opts.query).replace(/"/g, '') !== normQuery(listing.query).replace(/"/g, ''))) {
        throw Object.assign(new Error('That folder isn\u2019t there now.'), { code: ERR.NOT_FOUND });
      }
      clearTimers();
      noCorrect = false;
      dismissed = null;
      autoId = null;
      if (opts.push !== false) nav.list[nav.i] = { ...cur(), typed: false };
      const f = { rootId: listing.rootId, rel: listing.rel, name: listing.name, query: listing.query, deep: Boolean(deep), listing };
      layoutOverride = null;
      const old = store.get('folder');
      const other = opts.keep && old ? (store.get('pills') || []).filter((p) => normQuery(p.raw || '') !== normQuery(old.query)) : [];
      const pills = [folderPill(f), ...other];
      const text = opts.keep ? store.get('text') || '' : '';
      store.set({ popover: null, folder: f, pills, text, q: composeQ(pills, text), selection: new Set(), previewId: null });
      markSavedSeen(f.query, opts.savedId);
      const p = submit({ push: opts.push });
      if (cur().folder && !sameView(cur().folder, f) && normQuery(cur().q) === normQuery(f.query)) patchEntry(entryFolder());
      return p;
    },
    /** The open folder with only its own files, or with everything below it. */
    setFolderDeep(deep) {
      const f = folderOn();
      if (!f || Boolean(f.deep) === Boolean(deep)) return null;
      store.set({ folder: { ...f, deep: Boolean(deep) }, selection: new Set(), previewId: null });
      patchEntry(entryFolder());
      return run('submit');
    },
    refreshFolder,
    /** The open folder itself is on screen, not a search inside it. */
    folderOpen: () => Boolean(folderOn()),
    /** The most rows the list on screen can grow to. */
    get maxRows() { const r = store.get('result'); return r && r.folder ? FOLDER_ROWS : T.maxRows; },

    /** Append a filter as a pill and re-run (chip click, More filters, folder click). */
    addFilter(raw, label) {
      const pills = [...store.get('pills')];
      if (pills.some((p) => p.raw === raw)) return submit();
      pills.push(provisionalPill(raw, label));
      store.set({ pills, q: composeQ(pills, store.get('text')), selection: new Set() });
      return submit();
    },

    /** Replace the raw of an existing filter pill (pill popover alternatives). */
    replacePill(i, raw, label) {
      const pills = replacePill(store.get('pills'), i, raw, label);
      store.set({ pills, q: composeQ(pills, store.get('text')) });
      return submit();
    },

    /** Remove pill i (natural dates go back as a quoted phrase, §3.2). */
    removePill(i) {
      const r = removePill(store.get('pills'), store.get('text'), i);
      const q = composeQ(r.pills, r.text);
      store.set({ pills: r.pills, text: r.text, q });
      return submit();
    },

    /** "Found in" (§3.3) and the scope pill. scope null = Anywhere. */
    setScope(scope) {
      const r = setScope(store.get('pills'), store.get('text'), scope);
      store.set({ pills: r.pills, text: r.text, q: composeQ(r.pills, r.text) });
      return submit();
    },

    /** One of SORT_VALUES (§3.5); persisted as ui.sort. */
    setSort(sort) {
      if (!SORT_VALUES.includes(sort)) return null;
      store.set({ sort });
      patchEntry({ sort });
      Promise.resolve().then(() => engine.setSettings({ 'ui.sort': sort })).catch(() => {});
      const q = store.get('q');
      if (!q.trim() && !store.get('result')) return null;
      return run('submit', { allowEmpty: true });
    },

    /** G: toggle list/grid for this query only (§3.5). */
    toggleLayout() {
      const next = store.get('layout') === 'grid' ? 'list' : 'grid';
      layoutOverride = next;
      if (folderOn()) folderLayout = next;
      store.set({ layout: next });
      if (showsCurrent()) patchEntry({ layout: next });
    },

    /** Did-you-mean "Search instead for …" (§3.2). */
    searchInstead(q) {
      return api.setQuery(q, { noCorrect: true });
    },

    /** ◆ Sift: push the current query, clear it and show Home (§3.1). */
    goHome() {
      clearTimers();
      if (normQuery(cur().q) || cur().all) {
        nav.list[nav.i] = { ...cur(), typed: false };
        pushEntry({ q: '' });
      }
      layoutOverride = null;
      noCorrect = false;
      dismissed = null;
      autoId = null;
      store.set({ pills: [], text: '', q: '', selection: new Set(), previewId: null });
      showHome();
    },

    /** The previous / next search (⌘[ ⌘], toolbar arrows; the browser's own buttons come in through popstate). */
    back() { return step(-1); },
    forward() { return step(1); },

    /**
     * Join the browser's session history. After a reload (or Back into Sift from another page) the tab's search comes
     * back; `restoreView` false (no folders any more) starts afresh.
     */
    start({ restoreView = true } = {}) {
      forgetRecentWhenOff(store.get('settings'));
      const w = globalThis.window;
      if (!w || !w.history) return false;
      w.addEventListener('popstate', onPopState);
      const mark = w.history.state && w.history.state.sift;
      if (!restoreView) { api.forgetView(); return false; }
      let stored = null;
      try { stored = JSON.parse(w.sessionStorage.getItem(VIEW_KEY) || 'null'); } catch { /* none */ }
      const list = cleanList(stored && stored.list, BACK_MAX + 1);
      const old = cleanList(stored && stored.old, OLD_MAX);
      const n = mark ? mark.n : null;
      const i = list.findIndex((x) => x.n === n);
      const e = i >= 0 ? list[i] : old.find((x) => x.n === n);
      nav.old = (i >= 0 ? old : [...old, ...list].filter((x) => x !== e)).slice(-OLD_MAX);
      if (!e) {                                              // a new visit, or a number that was forgotten
        if (mark) writeState('replace');
        return false;
      }
      if (i >= 0) { nav.list = list; nav.i = i; } else { nav.list = [e]; nav.i = 0; }
      publishNav();
      if (!e.q.trim() && !e.all) return false;
      restore(cur());
      return true;
    },
    /** Forget this tab's searches (the library is gone): the list, its copy in storage, and what Back would find. */
    forgetView() {
      clearTimeout(saveTimer); saveTimer = null;
      kept.clear();
      nav.list = [homeEntry()]; nav.i = 0; nav.old = [];
      publishNav();
      const H = sessionHistory();
      if (H && H.state && H.state.sift) writeState('replace');
      try { globalThis.sessionStorage.removeItem(VIEW_KEY); } catch { /* storage off */ }
    },

    /** Recent searches, newest first (search.recent; [] when search.rememberRecent is off). */
    recent: recentList,
    clearRecent() { clearTimeout(recentTimer); lastRecent = null; saveRecent([]); },
    removeRecent(q) { saveRecent(recentList().filter((x) => normQuery(x) !== normQuery(q))); },

    /** Paging: next 50 rows, up to 1,000 (§3.5, §8.10). */
    async loadMore() {
      const res = store.get('result');
      if (!res || loadingMore) return null;
      const have = res.hits.length;
      const folder = res.folder ? folderOn() : null;
      if (res.folder && !sameView(res.folder, folder)) return null;      // another folder is open: its rows are on the way
      const cap = Math.min(res.total, folder ? FOLDER_ROWS : T.maxRows);
      if (have >= cap) return null;
      loadingMore = true;
      emit('loading', true);
      try {
        const limit = folder ? FOLDER_PAGE : Math.min(T.pageSize, T.maxRows - have);
        const more = folder ? await askFolder(folder, res.q, { offset: have, limit }) : await engine.search(res.q, { mode: modeOf(res), sort: sortFor(), offset: have, limit, channel: 'page', ...(noCorrect ? { noCorrect: true } : {}) });
        const cur = store.get('result');
        if (cur !== res) return null;                       // a newer result replaced it meanwhile
        const seen = new Set(cur.hits.map((x) => x.id));
        const hits = [...cur.hits, ...more.hits.filter((x) => !seen.has(x.id))];
        for (const x of more.hits) base.known.add(x.id);
        const total = more.hits.length < limit ? Math.max(hits.length, Math.min(cur.total, hits.length)) : cur.total;
        store.set({ result: { ...cur, hits, total, __derived: true } });
        return more;
      } catch (e) {
        if (!isSuperseded(e)) emit('error', e);
        return null;
      } finally {
        loadingMore = false;
        emit('loading', false);
      }
    },

    get loadingMore() { return loadingMore; },

    /**
     * A `library` event (ids: the files it named, or null): re-run the open query quietly, at most every
     * liveRefreshMs (§3.5 Live updates). The re-run fetches as deep as the user has scrolled (pages of 200, the
     * engine's limit), so applying it never truncates the list. A fresh id not on screen is a new match only when it
     * was not a match before: certain when the whole previous result was known or the file was untouched by the
     * library events since; otherwise (a changed file, or events without ids) at most as many as the total grew.
     * Relevance re-ordering that brings older matches into the loaded depth is therefore never counted as new.
     */
    libraryChanged(ids) {
      kept.clear();
      const res = store.get('result');
      if (!res && !folderError()) { if (folderOn()) folderMissed = true; return; }
      if (!res || res.folder) {
        if (!folderTimer) {
          const wait = Math.max(0, lastLiveAt + FOLDER_REFRESH_MS - Date.now());
          folderTimer = setTimeout(() => { folderTimer = null; lastLiveAt = Date.now(); refreshFolder(); }, wait);
        }
        return;
      }
      if (store.get('folder')) readListing();
      if (base.touched) {
        if (Array.isArray(ids)) for (const id of ids) base.touched.add(id);
        else base.touched = null;
      }
      if (liveTimer) return;
      const wait = Math.max(0, lastLiveAt + T.liveRefreshMs - Date.now());
      liveTimer = setTimeout(async () => {
        liveTimer = null;
        lastLiveAt = Date.now();
        const cur = store.get('result');
        if (!cur) return;
        try {
          const depth = Math.min(T.maxRows, Math.max(T.pageSize, cur.hits.length));
          const fresh = await fetchDepth(cur.q, depth);
          const now = store.get('result');
          if (!now || now.q !== fresh.q) return;
          const have = new Map(now.hits.map((x) => [x.id, x]));
          const byId = new Map(fresh.hits.map((x) => [x.id, x]));
          const unseen = fresh.hits.filter((x) => !have.has(x.id)).map((x) => x.id);
          const touched = base.touched;                       // null: events named no ids
          const complete = base.known.size >= base.total;
          const grew = Math.max(0, fresh.total - base.total);
          let added;
          if (complete) added = unseen.filter((id) => !base.known.has(id));
          else {
            const maybe = unseen.filter((id) => !base.known.has(id) && (!base.touched || base.touched.has(id)));
            added = maybe.slice(0, grew);
          }
          // changed rows already shown update in place; new ids are not inserted. A shown row the re-run no longer
          // returns is gone (trashed, deleted, moved or renamed out of the query) when the re-run is the whole result
          // or a library event named it (or named nothing); otherwise it may only have been ranked past the depth.
          const freshAll = fresh.hits.length >= fresh.total;
          const goneIds = now.hits.filter((x) => !byId.has(x.id) && (freshAll || !touched || touched.has(x.id))).map((x) => x.id);
          const gone = new Set(goneIds);
          const hits = now.hits.filter((x) => !gone.has(x.id)).map((x) => byId.get(x.id) || x);
          const patched = { ...now, hits, pending: fresh.pending, __derived: true };
          for (const id of gone) base.known.delete(id);
          if (added.length) {
            pendingLive = fresh;
            store.set({ result: { ...patched, total: Math.max(hits.length, now.total - gone.size) }, newMatches: added.length });
          } else {
            // nothing new: what the re-run showed is now part of the baseline
            pendingLive = null;
            for (const x of fresh.hits) base.known.add(x.id);
            base.total = fresh.total;
            base.touched = new Set();
            store.set({ result: { ...patched, total: Math.max(fresh.total, hits.length) }, newMatches: 0 });
          }
          if (gone.size) dropFromSelection(gone);
          emit('live', { added });
        } catch (e) {
          if (!isSuperseded(e)) emit('error', e);
        }
      }, wait);
    },

    /**
     * Files that no longer exist where the result says (trashed by a finished batch): drop them from the result, the
     * selection and the preview at once, without waiting for the next live refresh.
     */
    removeIds(ids) {
      kept.clear();
      const gone = new Set([].concat(ids || []).map(Number).filter((n) => Number.isInteger(n) && n > 0));
      if (!gone.size) return 0;
      const res = store.get('result');
      let n = 0;
      if (res) {
        const hits = res.hits.filter((x) => !gone.has(x.id));
        n = res.hits.length - hits.length;
        if (n) {
          for (const id of gone) base.known.delete(id);
          base.total = Math.max(0, base.total - n);
          store.set({ result: { ...res, hits, total: Math.max(hits.length, (res.total || 0) - n), __derived: true } });
        }
      }
      if (pendingLive) {
        const hits = pendingLive.hits.filter((x) => !gone.has(x.id));
        pendingLive = { ...pendingLive, hits, total: Math.max(hits.length, pendingLive.total - (pendingLive.hits.length - hits.length)) };
      }
      dropFromSelection(gone);
      return n;
    },

    /** Apply the waiting live result ("N new matches ↑" clicked, or scrolled to top). */
    applyNewMatches() {
      if (!pendingLive) { store.set({ newMatches: 0 }); return false; }
      const res = pendingLive;
      pendingLive = null;
      rebase(res);
      store.set({ result: res, newMatches: 0 });
      applyLayout(res);
      emit('result', res);
      return true;
    },

    /** Re-run the current query now (sort change, retry after an error). */
    rerun() { return run('submit', { allowEmpty: true }); },

    get noCorrect() { return noCorrect; },
    autoLayout,
  };

  /** The first `depth` rows of q on the live channel, in pages of at most 200 (§8.10 limit), as one result. */
  async function fetchDepth(q, depth) {
    const PAGE = 200;
    let first = null;
    const hits = [];
    const seen = new Set();
    for (let offset = 0; offset < depth;) {
      const limit = Math.min(PAGE, depth - offset);
      const r = await engine.search(q, { mode: modeOf(store.get('result')), sort: sortFor(), offset, limit, channel: 'live', ...(noCorrect ? { noCorrect: true } : {}) });
      if (!first) first = r;
      for (const x of r.hits) if (!seen.has(x.id)) { seen.add(x.id); hits.push(x); }
      offset += limit;
      if (r.hits.length < limit || offset >= r.total) break;
    }
    return { ...first, hits, offset: 0, limit: hits.length || first.limit };
  }

  /** Unselect removed files; a preview of one of them closes (its file is gone from the list). */
  function dropFromSelection(gone) {
    const sel = store.get('selection');
    const patch = {};
    if (sel && [...sel].some((id) => gone.has(id))) patch.selection = new Set([...sel].filter((id) => !gone.has(id)));
    if (gone.has(store.get('previewId'))) { patch.previewId = null; autoId = null; }
    if (Object.keys(patch).length) store.set(patch);
  }

  return api;
}
