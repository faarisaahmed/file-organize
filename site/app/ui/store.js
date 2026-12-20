// Tiny observable store (docs/SPEC.md §3.14). Owner: P00. The key list is exact; each key has one owner that sets
// it (see the table in §3.14). API: get(k), set(patch) (unknown keys throw), on(k, fn) -> unsubscribe.

export const STORE_KEYS = Object.freeze([
  'q', 'pills', 'text', 'result', 'facets', 'newMatches', 'home', 'selection', 'previewId', 'layout', 'sort', 'back',
  'forward', 'sheet', 'sheetArgs', 'popover', 'toasts', 'info', 'queue', 'roots', 'models', 'notices', 'storage',
  'settings', 'batch', 'update', 'libraryTick', 'backend',
]);

function initial() {
  return {
    q: '', pills: [], text: '', result: null, facets: null, newMatches: 0, home: null, selection: new Set(),
    previewId: null, layout: 'list', sort: 'relevance', back: [], forward: [], sheet: null, sheetArgs: {},
    popover: null, toasts: [], info: null, queue: null, roots: [], models: [], notices: [], storage: null,
    settings: {}, batch: null, update: null, libraryTick: { n: 0, ids: null }, backend: 'ok',
  };
}

export function createStore(init = {}) {
  const state = initial();
  const listeners = new Map();
  for (const k of Object.keys(init)) {
    if (!STORE_KEYS.includes(k)) throw new Error(`unknown store key ${k}`);
    state[k] = init[k];
  }
  return {
    get(k) {
      if (!STORE_KEYS.includes(k)) throw new Error(`unknown store key ${k}`);
      return state[k];
    },
    set(patch) {
      for (const k of Object.keys(patch)) if (!STORE_KEYS.includes(k)) throw new Error(`unknown store key ${k}`);
      const changed = [];
      for (const [k, v] of Object.entries(patch)) {
        if (state[k] !== v) { changed.push([k, v, state[k]]); state[k] = v; }
      }
      for (const [k, v, old] of changed) {
        for (const fn of [...(listeners.get(k) || [])]) {
          try { fn(v, old); } catch (err) { setTimeout(() => { throw err; }); }
        }
      }
    },
    on(k, fn) {
      if (!STORE_KEYS.includes(k)) throw new Error(`unknown store key ${k}`);
      if (!listeners.has(k)) listeners.set(k, new Set());
      listeners.get(k).add(fn);
      return () => { const s = listeners.get(k); if (s) s.delete(fn); };
    },
    snapshot() { return { ...state }; },
  };
}

/** The app's store. */
export const store = createStore();
