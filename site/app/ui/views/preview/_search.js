// Search controller shared by the P11 views (docs/SPEC.md §3.2, §3.3, §3.5, §8.9). Owner: P11.
// One instance per store. It owns the timing of searches (typing debounce, settle, Enter), facets, paging, sort,
// the per-query layout override, the in-app back stack (never written to the URL) and quiet live refreshes.
// Store keys it sets (all P11-owned, §3.14): q, pills, text, result, facets, newMatches, layout, sort, back,
// forward, selection, previewId.

import { ERR } from '../../../engine/contract.js';
import { composeQ, absorb, removePill, replacePill, provisionalPill, setScope } from './_query.js';

const DEFAULTS = { debounceMs: 120, settleMs: 600, liveRefreshMs: 5000, pageSize: 50, maxRows: 1000, facetsWaitMs: 300, gridShare: 0.8 };
const BACK_MAX = 50;
const GRID_GROUPS = new Set(['photos', 'videos']);
const GRID_IS = new Set(['photo', 'screenshot', 'screen-recording']);

const instances = new WeakMap();

export function controller(ctx) {
  let c = instances.get(ctx.store);
  if (!c) { c = createController(ctx); instances.set(ctx.store, c); }
  return c;
}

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
  let committed = { q: '', sort: store.get('sort'), layout: 'list' };
  let lastError = null;
  const listeners = new Set();

  function emit(type, data) { for (const fn of listeners) { try { fn(type, data); } catch (e) { console.warn(e); } } }

  function sortFor() { return store.get('sort') || 'relevance'; }

  function clearTimers() {
    clearTimeout(typingTimer); clearTimeout(settleTimer);
    typingTimer = null; settleTimer = null;
  }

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
    store.set({ layout: layoutOverride || autoLayout(result) });
  }

  // ---------------------------------------------------------------- results
  function rebase(res) {
    base = { known: new Set(((res && res.hits) || []).map((x) => x.id)), total: (res && res.total) || 0, touched: new Set() };
  }

  function applyResult(res, mode) {
    const q = store.get('q');
    if (!String(q).trim() && res.q !== '') return;               // user cleared the field meanwhile
    const pills = store.get('pills');
    const text = store.get('text');
    const a = absorb(pills, text, res, mode);
    const patch = { result: res };
    if (a.changed) {
      patch.pills = a.pills; patch.text = a.text; patch.q = composeQ(a.pills, a.text);
    }
    pendingLive = null;
    patch.newMatches = 0;
    rebase(res);
    store.set(patch);
    applyLayout(res);
    if (res.q === committed.q) committed = { ...committed, q: store.get('q'), layout: store.get('layout') };
    emit('result', res);
  }

  async function run(mode, opts = {}) {
    const q = store.get('q');
    lastError = null;
    if (!String(q).trim() && !opts.allowEmpty) { showHome(); return null; }
    try {
      const res = await engine.search(q, { mode, sort: sortFor(), offset: 0, limit: T.pageSize, channel: 'main', ...(noCorrect ? { noCorrect: true } : {}) });
      applyResult(res, mode);
      return res;
    } catch (e) {
      if (isSuperseded(e)) return null;
      lastError = e;
      emit('error', e);
      return null;
    }
  }

  async function runFacets() {
    const q = store.get('q');
    clearTimeout(facetsTimer);
    let arrived = false;
    facetsTimer = setTimeout(() => { if (!arrived) store.set({ facets: null }); }, T.facetsWaitMs);
    try {
      const f = await engine.facets(q, { channel: 'main' });
      arrived = true;
      clearTimeout(facetsTimer);
      if (store.get('q') === q || composeQ(store.get('pills'), store.get('text')) === q) store.set({ facets: { ...f, q } });
    } catch (e) {
      arrived = true;
      clearTimeout(facetsTimer);
      if (!isSuperseded(e)) store.set({ facets: null });
    }
  }

  function showHome() {
    clearTimers();
    store.set({ result: null, facets: null, newMatches: 0, layout: 'list' });
    pendingLive = null;
  }

  // ---------------------------------------------------------------- back stack (§3.1, §3.10)
  function commitState() {
    committed = { q: store.get('q'), sort: sortFor(), layout: store.get('layout') };
  }

  async function submit(opts = {}) {
    clearTimers();
    const q = store.get('q');
    if (opts.push !== false && q.trim() !== committed.q.trim()) {
      const back = [...store.get('back'), { ...committed }].slice(-BACK_MAX);
      store.set({ back, forward: [] });
      layoutOverride = null;
    }
    if (!q.trim()) { committed = { q: '', sort: sortFor(), layout: 'list' }; showHome(); return null; }
    committed = { q, sort: sortFor(), layout: store.get('layout') };
    const p = run('submit');
    runFacets();
    const res = await p;
    commitState();
    return res;
  }

  function restore(entry) {
    clearTimers();
    noCorrect = false;
    layoutOverride = entry.layout && entry.q ? entry.layout : null;
    store.set({ pills: [], text: entry.q, q: entry.q, sort: entry.sort || sortFor(), selection: new Set(), previewId: null });
    committed = { ...entry };
    if (!entry.q.trim()) { showHome(); return Promise.resolve(null); }
    const p = run('submit');
    runFacets();
    return p;
  }

  const api = {
    on(fn) { listeners.add(fn); return () => listeners.delete(fn); },
    get lastError() { return lastError; },
    timing: T,
    setTypeAliases(m) { typeAliases = m; },
    setTiming(t) { Object.assign(T, t); },

    /** The input changed (§3.2 timing). */
    input(text) {
      const pills = store.get('pills');
      const q = composeQ(pills, text);
      noCorrect = false;
      store.set({ text, q });
      clearTimers();
      if (!q.trim()) {
        if (committed.q.trim()) { pushBackFromCommitted(); committed = { q: '', sort: sortFor(), layout: 'list' }; }
        showHome();
        return;
      }
      typingTimer = setTimeout(() => { typingTimer = null; run('typing'); }, T.debounceMs);
      settleTimer = setTimeout(() => { settleTimer = null; submit(); }, T.settleMs);
    },

    /** Enter in the field: search now. */
    submit,

    /** Replace the whole query (shelves, examples, saved searches, did-you-mean, back stack). */
    setQuery(q, opts = {}) {
      clearTimers();
      noCorrect = Boolean(opts.noCorrect);
      if (opts.sort) store.set({ sort: opts.sort });
      store.set({ pills: [], text: String(q || ''), q: String(q || ''), selection: new Set(), previewId: null });
      if (!String(q || '').trim() && opts.showAll) {
        if (opts.push !== false) { const back = [...store.get('back'), { ...committed }].slice(-BACK_MAX); store.set({ back, forward: [] }); }
        committed = { q: '', sort: sortFor(), layout: 'list' };
        layoutOverride = null;
        return run('submit', { allowEmpty: true }).then((r) => r);
      }
      return submit({ push: opts.push });
    },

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

    /** Relevance | Newest (§3.5); persisted as ui.sort. */
    setSort(sort) {
      if (sort !== 'relevance' && sort !== 'newest') return null;
      store.set({ sort });
      Promise.resolve().then(() => engine.setSettings({ 'ui.sort': sort })).catch(() => {});
      const q = store.get('q');
      committed = { ...committed, sort };
      if (!q.trim() && !store.get('result')) return null;
      return run('submit', { allowEmpty: true });
    },

    /** G: toggle list/grid for this query only (§3.5). */
    toggleLayout() {
      const next = store.get('layout') === 'grid' ? 'list' : 'grid';
      layoutOverride = next;
      store.set({ layout: next });
      committed = { ...committed, layout: next };
    },

    /** Did-you-mean "Search instead for …" (§3.2). */
    searchInstead(q) {
      return api.setQuery(q, { noCorrect: true });
    },

    /** ◆ Sift: push the current query, clear it and show Home (§3.1). */
    goHome() {
      clearTimers();
      const q = store.get('q');
      if (q.trim() || store.get('result')) {
        const back = [...store.get('back'), { q, sort: sortFor(), layout: layoutOverride || store.get('layout') }].slice(-BACK_MAX);
        store.set({ back, forward: [] });
      }
      committed = { q: '', sort: sortFor(), layout: 'list' };
      layoutOverride = null;
      noCorrect = false;
      store.set({ pills: [], text: '', q: '', selection: new Set(), previewId: null });
      showHome();
    },

    back() {
      const back = [...store.get('back')];
      if (!back.length) return null;
      const entry = back.pop();
      const cur = { q: store.get('q'), sort: sortFor(), layout: layoutOverride || store.get('layout') };
      store.set({ back, forward: [...store.get('forward'), cur].slice(-BACK_MAX) });
      return restore(entry);
    },

    forward() {
      const fwd = [...store.get('forward')];
      if (!fwd.length) return null;
      const entry = fwd.pop();
      const cur = { q: store.get('q'), sort: sortFor(), layout: layoutOverride || store.get('layout') };
      store.set({ forward: fwd, back: [...store.get('back'), cur].slice(-BACK_MAX) });
      return restore(entry);
    },

    /** Paging: next 50 rows, up to 1,000 (§3.5, §8.10). */
    async loadMore() {
      const res = store.get('result');
      if (!res || loadingMore) return null;
      const have = res.hits.length;
      const cap = Math.min(res.total, T.maxRows);
      if (have >= cap) return null;
      loadingMore = true;
      emit('loading', true);
      try {
        const limit = Math.min(T.pageSize, T.maxRows - have);
        const more = await engine.search(res.q, { mode: 'submit', sort: sortFor(), offset: have, limit, channel: 'page', ...(noCorrect ? { noCorrect: true } : {}) });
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
      const res = store.get('result');
      if (!res) return;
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
      const r = await engine.search(q, { mode: 'submit', sort: sortFor(), offset, limit, channel: 'live', ...(noCorrect ? { noCorrect: true } : {}) });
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
    if (gone.has(store.get('previewId'))) patch.previewId = null;
    if (Object.keys(patch).length) store.set(patch);
  }

  function pushBackFromCommitted() {
    const back = [...store.get('back'), { ...committed }].slice(-BACK_MAX);
    store.set({ back, forward: [] });
  }

  return api;
}
