// Home data (docs/V2-PLAN.md §7.8): owns the store keys `home` and `firstRun`. Owner: W2-FIRSTRUN (was W1-SHELL).
// engine.home() on boot, on `libraryTick` (debounced 2 s, but at least every 5 s while ticks keep coming: the web
// leader emits 'library' about once a second during a long index), on `roots` and on the settings that change what
// Home shows (saved.seenAt → "N new", examples, first run).
// Any other writer of `home` (v1 views/home.js re-reads it when Home becomes visible) counts as a refresh when its
// read STARTED after the trigger: homedata wraps engine.home to note when each call started, and a scheduled read
// is skipped only if `home` was last set from a call that began after the latest trigger. So the engine is not asked
// twice for the same state, and a read that began before a change never stands in for one after it. The sidebar
// calls refreshHome({now:true}) after it renames or deletes a tag or saved search; so does Home when it is shown again.
//
// First run (§3.5.11): `firstRun` is null | {phase: 'indexing' | 'done', at: ms}. It starts when the first folder is
// added (roots go from none to some) or when the app opens while that first index is still running (ui.firstRunAt
// less than a day old), and turns 'done' when the engine has been idle for IDLE_MS. Home shows the card for both
// phases and clears the key on dismissal. The pure helpers below (queueIdle, firstRunStages, firstRunCounts,
// examplesVisible) are shared by Home and the Welcome sheet's last step.
// The sample library (?demo) shares this origin's localStorage with the real app, so it keeps its search count in memory
// and never reads or writes the two keys. The first real folder starts the count again: searches made before there was
// anything to find do not use up the examples.

export const TICK_DEBOUNCE_MS = 2000;
export const TICK_MAX_WAIT_MS = 5000;
export const BOOT_DELAY_MS = 300;
export const CHANGE_DELAY_MS = 400;
/** Settings whose change alters engine.home(). */
export const HOME_SETTINGS = Object.freeze(['saved.seenAt', 'home.examplesDismissed', 'ui.firstRunAt', 'privacy.sensitiveDefaults']);

/** The engine must stay idle this long before the first run counts as finished (scan → enqueue gaps, model → queue). */
export const IDLE_MS = 1200;
/** The "Try searching" examples stay until this many searches were made (or they are dismissed). */
export const EXAMPLE_SEARCHES = 5;
const SEARCH_SETTLE_MS = 1500;
const LS_DONE = 'sift.firstRunDone';
const LS_SEARCHES = 'sift.searches';
const DAY_MS = 86400000;

let current = null;
let demoSearches = null;               // the count of a demo session; null = a real library (localStorage)

function lsGet(k) { try { return globalThis.localStorage ? localStorage.getItem(k) : null; } catch { return null; } }
function lsSet(k, v) { try { if (globalThis.localStorage) localStorage.setItem(k, v); } catch { /* storage blocked */ } }

// ------------------------------------------------------------------------------------------------ pure helpers
const isRoot = (r) => Boolean(r && typeof r === 'object');
const MOVING = ['downloading', 'verifying', 'preparing'];

/** {total, done, active, blocked} of one QueueStatus stage (or lane). */
export function stageCounts(l) {
  const n = (k) => Math.max(0, Number(l && l[k]) || 0);
  const active = n('queued') + n('running');
  const done = n('done') + n('failed');
  return { total: active + done, done, active, blocked: n('blocked') };
}

/** Folders are still being listed (names not complete yet). */
export function isScanning(queue, roots) {
  if (queue && Array.isArray(queue.scanning) && queue.scanning.length) return true;
  return (roots || []).filter(isRoot).some((r) => r.state === 'scanning' || (r.state === 'ok' && r.lastScanAt == null));
}

/** A helper is on its way (downloading, being checked or prepared). */
export function modelsMoving(models) { return (models || []).some((m) => m && MOVING.includes(m.state)); }

/**
 * True when the first read is over: folders listed, nothing queued or running, no helper on its way. Work blocked on
 * a helper the user did not ask for does not count.
 */
export function queueIdle(queue, roots, models) {
  if (!queue || isScanning(queue, roots)) return false;
  if (!(roots || []).filter(isRoot).length) return false;
  if (modelsMoving(models)) return false;
  const src = queue.stages && Object.keys(queue.stages).length ? queue.stages : queue.lanes;
  return Object.values(src || {}).every((l) => stageCounts(l).active === 0);
}

/** The stages the first-run card and the Welcome sheet show, always in this order (a fixed set never reflows). */
export const FIRST_RUN_STAGES = Object.freeze([['text', 'Documents and code'], ['ocr', 'Text in photos'],
  ['speech', 'Recordings'], ['video', 'Videos']]);

/** The file groups (home.kinds) a stage reads. */
const STAGE_GROUPS = { text: ['documents', 'code'], ocr: ['photos', 'documents'], speech: ['audio', 'videos'], video: ['videos'] };

/**
 * [{id, label, state, done, total, frac}] for FIRST_RUN_STAGES. state: 'wait' (nothing yet), 'run', 'done',
 * 'helper' (its helper is downloading), 'off' (waits for a helper that is not coming), 'none' (no such files: only
 * said when the library has none, or when everything is read; work is queued in batches, so an empty stage in the
 * middle of the index means "not yet").
 */
export function firstRunStages(queue, roots, models, home = null) {
  const scanning = isScanning(queue, roots);
  const over = queueIdle(queue, roots, models);
  const kinds = home && Array.isArray(home.kinds) && home.kinds.length ? home.kinds : null;
  const noFiles = (id) => Boolean(kinds) && !scanning && !kinds.some((k) => k && STAGE_GROUPS[id].includes(k.value) && k.count > 0);
  const moving = modelsMoving(models);
  return FIRST_RUN_STAGES.map(([id, label]) => {
    const c = stageCounts(queue && queue.stages && queue.stages[id]);
    let state;
    if (c.active) state = 'run';
    else if (c.blocked) state = moving ? 'helper' : 'off';
    else if (c.total) state = scanning ? 'run' : 'done';
    else state = over || noFiles(id) ? 'none' : 'wait';
    const total = c.total + c.blocked;
    const frac = state === 'done' ? 1 : total ? Math.min(1, c.done / total) : 0;
    return { id, label, state, done: c.done, total, frac };
  });
}

const kindCount = (home, group) => {
  const k = ((home && home.kinds) || []).find((x) => x && (x.value === group || x.raw === `type:${group}`));
  return k ? Number(k.count) || 0 : 0;
};

/** The four count-ups: {files, photos (with text), audio, languages}. `audio` counts recordings and music alike. */
export function firstRunCounts(queue, home) {
  const cov = (queue && queue.coverage) || {};
  const found = ((queue && queue.scanning) || []).reduce((n, s) => n + (Number(s && s.found) || 0), 0);
  return {
    files: Math.max(Number(cov.files) || 0, found),
    photos: Number(cov.ocr) || 0,
    audio: kindCount(home, 'audio'),
    languages: ((home && home.langs) || []).filter((l) => l && Number(l.count) > 0).length,
  };
}

function ownSearches() { return demoSearches ?? (Number(lsGet(LS_SEARCHES)) || 0); }
function setSearches(n) { if (demoSearches != null) demoSearches = n; else lsSet(LS_SEARCHES, String(n)); }

/** Searches made so far: this browser's own count, or the stored recent searches when there are more. */
export function searchCount(settings) {
  const recent = settings && Array.isArray(settings['search.recent']) ? settings['search.recent'].length : 0;
  return Math.max(ownSearches(), recent);
}

/**
 * "Try searching" shows whenever the engine has examples, until EXAMPLE_SEARCHES searches or dismissal. It does not
 * depend on ui.firstRunAt (B1: that setting may still be null in the very first session).
 */
export function examplesVisible(home, settings, searches = searchCount(settings)) {
  if (!home || !Array.isArray(home.examples) || !home.examples.length) return false;
  if (settings && settings['home.examplesDismissed']) return false;
  return searches < EXAMPLE_SEARCHES;
}

const quiet = (e) => e && (e.code === 'E_CANCELLED' || e.code === 'E_SUPERSEDED' || e.code === 'E_NOT_IMPLEMENTED' || e.name === 'AbortError');
const same = (a, b) => JSON.stringify(a === undefined ? null : a) === JSON.stringify(b === undefined ? null : b);

/**
 * Start keeping `home` fresh. Returns {refresh, stop}. Calling start again stops the previous instance.
 * @param {{engine:object, store:object}} ctx
 * @param {{now?:()=>number, setTimeout?:Function, clearTimeout?:Function}} [opts] clock and timers (tests)
 */
export function start(ctx, opts = {}) {
  if (current) current.stop();
  const { engine, store } = ctx;
  const demo = Boolean(engine.info && engine.info.demo);
  demoSearches = demo ? 0 : null;
  const now = opts.now || (() => Date.now());
  const setT = opts.setTimeout || ((f, ms) => setTimeout(f, ms));
  const clearT = opts.clearTimeout || ((t) => clearTimeout(t));
  let seq = 0;                // logical clock: strictly increasing, so "started after the trigger" never ties
  const tick = () => ++seq;
  let timer = null;
  let triggerAt = 0;          // seq of the latest trigger
  let pendingSince = null;    // now() of the first trigger not yet served (max wait)
  let resolvedStart = 0;      // seq at which the most recently resolved home() call started (its caller sets `home` next)
  let resolvedAt = 0;         // now() at which that call started
  let loadAt = null;          // now() at which the read that load() is storing started
  let homeAt = 0;             // now() at which the read `home` was last set from started (0 = unknown writer)
  let homeFrom = 0;           // start seq of the read `home` was last set from (0 = unknown writer)
  let inflight = null;
  let again = false;
  let stopped = false;

  // note when every engine.home() call starts, whoever makes it
  const orig = engine.home;
  const hadOwn = Object.prototype.hasOwnProperty.call(engine, 'home');
  let wrapped = null;
  if (typeof orig === 'function') {
    wrapped = function home(...args) {
      const started = tick();
      const at = now();
      return Promise.resolve(orig.apply(this, args)).then((v) => { resolvedStart = started; resolvedAt = at; return v; });
    };
    try { engine.home = wrapped; } catch { wrapped = null; }
    if (engine.home !== wrapped) wrapped = null;
  }

  async function load() {
    if (stopped || typeof engine.home !== 'function') return null;
    if (inflight) { again = true; return inflight; }
    inflight = (async () => {
      try {
        const at = now();
        const home = await engine.home();
        if (!stopped && home) { loadAt = at; try { store.set({ home }); } finally { loadAt = null; } }
        return home;
      } catch (e) {
        if (!quiet(e)) console.warn('home() failed', e);
        return null;
      } finally {
        inflight = null;
        if (again && !stopped) { again = false; load(); }
      }
    })();
    return inflight;
  }

  /** Trailing debounce of `delay` ms, never later than `maxWait` ms after the first unserved trigger. */
  function schedule(delay, maxWait = delay) {
    const t = now();
    triggerAt = tick();
    if (pendingSince == null) pendingSince = t;
    const due = Math.min(t + delay, pendingSince + Math.max(delay, maxWait));
    if (timer) clearT(timer);
    const at = triggerAt;
    timer = setT(() => {
      timer = null;
      pendingSince = null;
      if (wrapped && homeFrom > at) return;   // `home` already comes from a read that began after this trigger
      load();
    }, Math.max(0, due - t));
  }

  // ---------------------------------------------------------------- first run
  let idleTimer = null;
  const setFirstRun = (v) => { if (!stopped) store.set({ firstRun: v }); };
  const liveRoots = () => (store.get('roots') || []).filter(isRoot);
  const idle = () => queueIdle(store.get('queue'), store.get('roots'), store.get('models'));
  function checkIdle() {
    const fr = store.get('firstRun');
    if (!fr || fr.phase !== 'indexing' || !idle()) { if (idleTimer) clearT(idleTimer); idleTimer = null; return; }
    if (idleTimer) return;
    idleTimer = setT(() => {
      idleTimer = null;
      const cur = store.get('firstRun');
      if (stopped || !cur || cur.phase !== 'indexing' || !idle()) return;
      if (!demo) lsSet(LS_DONE, String(Math.round(now())));
      setFirstRun({ ...cur, phase: 'done' });
      load();                                       // the examples and shelves of the finished index
    }, IDLE_MS);
  }
  function onRoots(v, old) {
    const had = (old || []).filter(isRoot).length;
    const has = (v || []).filter(isRoot).length;
    if (!had && has && !store.get('firstRun')) { setSearches(0); setFirstRun({ phase: 'indexing', at: now() }); }
    if (had && !has) setFirstRun(null);
    checkIdle();
  }
  /** The app was opened (or reloaded) while the first index is still running: pick the card up again. */
  function resumeFirstRun() {
    if (demo || store.get('firstRun') || lsGet(LS_DONE)) return;
    const first = Number((store.get('settings') || {})['ui.firstRunAt']) * 1000;
    if (first > 0 && now() - first < DAY_MS && liveRoots().length && store.get('queue') && !idle()) setFirstRun({ phase: 'indexing', at: first });
  }

  // count searches with words in them once they settle (typing "inv" on the way to "invoice" is one search)
  let searchTimer = null;
  let countedQ = null;
  function onResult(r) {
    if (searchTimer) clearT(searchTimer);
    searchTimer = null;
    const q = r && String(r.q || '').trim();
    if (!q || q === countedQ || !(r.terms || []).length) return;
    searchTimer = setT(() => { searchTimer = null; countedQ = q; setSearches(ownSearches() + 1); }, SEARCH_SETTLE_MS);
  }

  const offs = [
    store.on('roots', onRoots), store.on('queue', checkIdle), store.on('models', checkIdle), store.on('result', onResult),
    store.on('home', () => {
      const known = wrapped && engine.home === wrapped;
      homeFrom = known ? resolvedStart : 0;
      homeAt = loadAt ?? (known ? resolvedAt : 0);
    }),
    store.on('libraryTick', () => schedule(TICK_DEBOUNCE_MS, TICK_MAX_WAIT_MS)),
    store.on('roots', () => schedule(CHANGE_DELAY_MS)),
    store.on('settings', (v, old) => {
      if (HOME_SETTINGS.some((k) => !same((v || {})[k], (old || {})[k]))) schedule(CHANGE_DELAY_MS);
    }),
  ];
  schedule(BOOT_DELAY_MS);
  resumeFirstRun();

  const api = {
    /** Re-read now ({now:true}) or after the short change delay. */
    refresh({ now: immediate = false } = {}) {
      if (immediate) { if (timer) clearT(timer); timer = null; pendingSince = null; return load(); }
      schedule(CHANGE_DELAY_MS);
      return Promise.resolve(null);
    },
    stop() {
      stopped = true;
      if (timer) clearT(timer);
      timer = null;
      if (idleTimer) clearT(idleTimer);
      if (searchTimer) clearT(searchTimer);
      offs.forEach((f) => f());
      if (wrapped && engine.home === wrapped) { try { if (hadOwn) engine.home = orig; else delete engine.home; } catch { /* ignore */ } }
      if (current === api) current = null;
    },
    get homeAt() { return homeAt; },
    get triggerAt() { return triggerAt; },
    get pending() { return timer != null; },
  };
  current = api;
  return api;
}

/** When (ms) the read that filled the store key `home` started; 0 when unknown. */
export function homeReadAt() { return current ? current.homeAt : 0; }

/** Ask the running instance to re-read Home (no-op before start). */
export function refreshHome(opts) {
  return current ? current.refresh(opts) : Promise.resolve(null);
}
