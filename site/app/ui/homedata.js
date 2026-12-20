// Home data (docs/V2-PLAN.md §7.8): owns the store key `home`. Owner: W1-SHELL (W2-FIRSTRUN later).
// engine.home() on boot, on `libraryTick` (debounced 2 s, but at least every 5 s while ticks keep coming: the web
// leader emits 'library' about once a second during a long index), on `roots` and on the settings that change what
// Home shows (saved.seenAt → "N new", examples, first run).
// Any other writer of `home` (v1 views/home.js re-reads it when Home becomes visible) counts as a refresh when its
// read STARTED after the trigger: homedata wraps engine.home to note when each call started, and a scheduled read
// is skipped only if `home` was last set from a call that began after the latest trigger. So the engine is not asked
// twice for the same state, and a read that began before a change never stands in for one after it. The sidebar
// calls refreshHome({now:true}) after it renames or deletes a tag or saved search.

export const TICK_DEBOUNCE_MS = 2000;
export const TICK_MAX_WAIT_MS = 5000;
export const BOOT_DELAY_MS = 300;
export const CHANGE_DELAY_MS = 400;
/** Settings whose change alters engine.home(). */
export const HOME_SETTINGS = Object.freeze(['saved.seenAt', 'home.examplesDismissed', 'ui.firstRunAt', 'privacy.sensitiveDefaults']);

let current = null;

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
  const now = opts.now || (() => Date.now());
  const setT = opts.setTimeout || ((f, ms) => setTimeout(f, ms));
  const clearT = opts.clearTimeout || ((t) => clearTimeout(t));
  let seq = 0;                // logical clock: strictly increasing, so "started after the trigger" never ties
  const tick = () => ++seq;
  let timer = null;
  let triggerAt = 0;          // seq of the latest trigger
  let pendingSince = null;    // now() of the first trigger not yet served (max wait)
  let resolvedStart = 0;      // seq at which the most recently resolved home() call started (its caller sets `home` next)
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
      return Promise.resolve(orig.apply(this, args)).then((v) => { resolvedStart = started; return v; });
    };
    try { engine.home = wrapped; } catch { wrapped = null; }
    if (engine.home !== wrapped) wrapped = null;
  }

  async function load() {
    if (stopped || typeof engine.home !== 'function') return null;
    if (inflight) { again = true; return inflight; }
    inflight = (async () => {
      try {
        const home = await engine.home();
        if (!stopped && home) store.set({ home });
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

  const offs = [
    store.on('home', () => { homeFrom = wrapped && engine.home === wrapped ? resolvedStart : 0; }),
    store.on('libraryTick', () => schedule(TICK_DEBOUNCE_MS, TICK_MAX_WAIT_MS)),
    store.on('roots', () => schedule(CHANGE_DELAY_MS)),
    store.on('settings', (v, old) => {
      if (HOME_SETTINGS.some((k) => !same((v || {})[k], (old || {})[k]))) schedule(CHANGE_DELAY_MS);
    }),
  ];
  schedule(BOOT_DELAY_MS);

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
      offs.forEach((f) => f());
      if (wrapped && engine.home === wrapped) { try { if (hadOwn) engine.home = orig; else delete engine.home; } catch { /* ignore */ } }
      if (current === api) current = null;
    },
    get triggerAt() { return triggerAt; },
    get pending() { return timer != null; },
  };
  current = api;
  return api;
}

/** Ask the running instance to re-read Home (no-op before start). */
export function refreshHome(opts) {
  return current ? current.refresh(opts) : Promise.resolve(null);
}
