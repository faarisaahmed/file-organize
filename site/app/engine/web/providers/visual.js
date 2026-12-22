// Photo search provider (docs/V2-PLAN.md §5.3, §7.5): "dog on a beach" finds the photo. Owner: W2-PHOTOS.
// The labels stage writes one TinyCLIP image vector per photo (`embeddings`, col 'image'); this provider keeps them in
// memory as int8 rows (ml/clip.js createVectorIndex, 0.5 KB a photo), embeds the query with the text tower (a light
// model in its own worker, ml.embedText) and answers with the photos that match well enough (ml/clip.js SEARCH).
//
// Capability imageSearch is on exactly while the "Photo search" helper is installed. init() never waits for the model
// store (it re-hashes every installed model at start): the flag flips when the store reports the model ready or gone,
// and ctx.capabilitiesChanged() tells the page. Files changed while a load or refresh runs are queued, not lost.
import { fromF16 } from '../../core/embed.js';
import { CLIP_MODEL, CLIP_TAG, DIM, createVectorIndex, describes, normalizeRows, queryTexts } from '../ml/clip.js';
import { plainWords } from './semantic.js';

const PAGE = 500;                  // rows per read, so the leader answers other calls in between
const FILTERED_TOP = 400;          // with filter chips: more candidates, search_flow drops those the filters exclude
const CACHE = 50;                  // query vectors kept (paging, sorting and going back repeat a query)
const breathe = () => new Promise((r) => setTimeout(r, 0));

export function createVisualProvider() {
  let ctx = null;
  let offs = [];
  let closed = false;
  let working = null;              // Promise of the read under way (first load, then changed files)
  let loaded = false;
  let awake = false;               // the text tower has answered since the helper was installed
  const stale = new Set();         // file ids to read again
  const vectors = createVectorIndex();
  const queries = new Map();       // text -> unit vector, oldest first

  const installed = () => { try { return Boolean(ctx && ctx.models.isReady(CLIP_MODEL)); } catch { return false; } };

  function setOn(on) {
    if (closed || provider.capabilities.imageSearch === on) return;
    provider.capabilities = { imageSearch: on };
    if (typeof ctx.capabilitiesChanged === 'function') ctx.capabilitiesChanged();
  }

  function put(row) {
    const v = fromF16(row.vec);
    if (v.length !== DIM || !vectors.set(Number(row.file_id), v)) vectors.delete(Number(row.file_id));
  }

  async function read() {
    for (let after = loaded ? null : 0; after !== null && !closed;) {
      const rows = ctx.db.all("SELECT file_id, vec FROM embeddings WHERE model = ? AND col = 'image' AND file_id > ? ORDER BY file_id LIMIT ?", [CLIP_TAG, after, PAGE]);
      for (const r of rows) put(r);
      after = rows.length === PAGE ? Number(rows[rows.length - 1].file_id) : null;
      if (after === null) loaded = true;
      await breathe();
    }
    while (stale.size && !closed) {
      const ids = [...stale].slice(0, PAGE);
      const rows = ctx.db.all(`SELECT file_id, vec FROM embeddings WHERE model = ? AND col = 'image' AND file_id IN (${ids.map(() => '?').join(',')})`, [CLIP_TAG, ...ids]);
      const have = new Set(rows.map((r) => Number(r.file_id)));
      for (const id of ids) { stale.delete(id); if (!have.has(id)) vectors.delete(id); }
      for (const r of rows) put(r);
      await breathe();
    }
  }

  function refresh() {
    if (closed || !ctx) return Promise.resolve();
    if (!working) {
      const run = read().finally(() => { working = null; });
      working = run;
      run.catch(() => { /* the ids stay queued; the next change or search reads them */ });
    }
    return working;
  }

  async function vectorOf(text) {
    const key = text.toLowerCase();
    let v = queries.get(key);
    if (v) queries.delete(key);
    else {
      const parts = await ctx.ml.embedText(queryTexts(text));
      awake = true;
      v = new Float32Array(DIM);
      for (const p of parts) for (let i = 0; i < DIM; i++) v[i] += p[i];
      normalizeRows(v, DIM);
    }
    queries.set(key, v);
    if (queries.size > CACHE) queries.delete(queries.keys().next().value);
    return v;
  }

  const provider = {
    name: 'visual',
    capabilities: { imageSearch: false },
    models: [{ id: CLIP_MODEL, role: 'primary' }],

    /** @param {{db:object, ml:object, models:object, capabilitiesChanged:Function}} c */
    async init(c) {
      ctx = c;
      closed = false;
      provider.capabilities = { imageSearch: installed() };
      if (ctx.ml && typeof ctx.ml.on === 'function') {
        offs = [
          ctx.ml.on('modelReady', (id) => { if (id === CLIP_MODEL) setOn(true); }),
          ctx.ml.on('models', (s) => { if (s && s.id === CLIP_MODEL && (s.state === 'absent' || s.state === 'failed')) { awake = false; setOn(installed()); } }),
        ];
      }
      refresh().catch(() => {});
    },

    /** Loads the text tower and the label table, so the first search is fast. */
    async warm() {
      if (!installed()) return;
      await ctx.ml.labelTable();
      await ctx.ml.embedText(['a photo']);
      awake = true;
    },

    /** The first search of a session loads the model: search.js then waits longer than usual. */
    cold: () => installed() && !awake,

    /** Submitted searches only: [{id, score, col, charStart, charEnd}], best first. */
    async candidates(q, { text, chips = [] } = {}) {
      // "exact words", -word, OR, ocr:… ask for exactly that: a photo that only looks like it would break the search
      if (!ctx || closed || !installed() || !describes(text) || !plainWords(q, chips)) return [];
      if (stale.size || !loaded) await refresh();
      if (!vectors.size) return [];
      const [v, table] = await Promise.all([vectorOf(text), ctx.ml.labelTable()]);
      return vectors.search(v, table, chips && chips.length ? { topK: FILTERED_TOP } : {}).map((h) => ({ ...h, col: 'image', charStart: 0, charEnd: 0 }));
    },

    /** Files changed or removed: read their vectors again. */
    onLibrary(ids) {
      for (const id of ids || []) stale.add(Number(id));
      refresh().catch(() => {});
    },

    async close() {
      closed = true;
      for (const off of offs) { try { off(); } catch { /* gone */ } }
      offs = [];
      provider.capabilities = { imageSearch: false };
      vectors.clear();
      queries.clear();
      stale.clear();
      loaded = false;
      awake = false;
      ctx = null;
    },

    /** Test view. */
    _debug: () => ({ vectors: vectors.size, loaded, stale: stale.size }),
  };
  return provider;
}

export const provider = createVisualProvider();
