// Meaning search provider (docs/V2-PLAN.md §5.3, §7.5). Owner: W2-MEANING.
//
// Owns ml/semantic-worker.js: the potion-base-8M table, the document embedder (used by stages/embed.js through
// embedFile below: the stage context has neither the file's text nor a worker) and the int8 matrix of every stored vector.
//
//   init(ctx)      capabilities.semanticSearch = the catalogue offers the model (this engine can answer meaning searches);
//                  a catalogue that answers late flips it later through ctx.capabilitiesChanged(). Installed: starts loading.
//   warm()         table + vectors into the worker (the leader calls it 2 s after boot, and when the model gets ready)
//   candidates()   the free text of a submitted search -> best chunk per file, best first. Floors: constants
//                  semantic.minCos (absolute) and semantic.relCos (share of the best score). With filter chips the
//                  list is long and the relative floor off: search_flow filters it and keeps the first extraTop.
//                  A search with operators gets none (plainWords).
//   onLibrary(ids) re-reads the vectors of changed files, drops those of removed or private ones, and queues the embed
//                  stage again for a file whose name or smart title no longer matches its stored title vector (a rename
//                  changes no text, so the writer does not), and for a file whose text could not be read (its name still
//                  says something; the generic "who enqueues what" rule stops at a failed stage).
//   close()        ends the worker.
// Until the table is installed nothing is spawned or read. Vectors are loaded in pages of PAGE rows, between other work of
// the leader; a search that arrives meanwhile sees what is loaded so far. The page never waits for any of this.
import { ERR, SiftError } from '../../contract.js';
import { COLUMNS, DIMS } from '../../core/embed.js';
import { createRpc } from '../../rpc.js';

export const MODEL_ID = 'potion-base-8M';
/** `embeddings.model` of every row this build writes and reads (id @ the first 8 digits of the pinned revision). */
export const EMBEDDING_MODEL = 'potion-base-8M@bf8b0566';
const WORKER_URL = new URL('../ml/semantic-worker.js', import.meta.url).href;
const PAGE = 1000;                    // vectors per page of the initial load (about 0.5 MB)
const REFRESH = 200;                  // files per onLibrary batch
const FILTERED_TOP = 1000;            // candidates for a search with filter chips (search.js keeps at most 1,000)
const OFFER_WAIT_MS = 1500;           // init() waits at most this long for the catalogue (engineInfo waits for init)
const RETRY_MS = 30000;               // a worker that failed to load is not tried again before this
const TEXT_COLS = COLUMNS.filter((c) => c !== 'title');
const WORDISH = /[\p{L}\p{N}]/gu;
const CJK = /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uac00-\ud7af]/u;

const macrotask = () => new Promise((r) => setTimeout(r, 0));
const qs = (n) => new Array(n).fill('?').join(', ');

/** 'HarbourPlan_v2-final.docx' -> 'Harbour Plan v2 final' (the words of a file name, without its extension). */
export function nameWords(name, ext = '') {
  let stem = String(name || '');
  const e = String(ext || '').replace(/^\./, '');
  if (e && stem.length > e.length + 1 && stem.toLowerCase().endsWith('.' + e.toLowerCase())) stem = stem.slice(0, -(e.length + 1));
  return stem.replace(/[\s_.\-()[\]{},;:+&#@!~'"]+/gu, ' ').replace(/(\p{Ll})(\p{Lu})/gu, '$1 $2').trim();
}

/** The text of a file's title chunk: the words of its name (unless it is a junk name like IMG_4821) + doc_text.title. */
export function titleText(file, title) {
  return `${file.junk_name ? '' : nameWords(file.name, file.ext)} ${String(title || '').trim()}`.trim();
}

/** Is `text` enough to compare meanings? One or two letters ("r", "go") sit near everything and nothing. */
export function searchable(text) {
  const t = String(text || '');
  return CJK.test(t) || (t.match(WORDISH) || []).length >= 3;
}

/**
 * Is `q` plain words (filter chips aside)? A search that uses operators ("exact phrase", -word, OR, brackets, said:,
 * ocr:, symbol:, name:) asks for exactly that: files that only mean something similar would break it.
 */
export function plainWords(q, chips = []) {
  const a = Array.from(String(q || ''));
  for (const c of chips || []) if (c && Array.isArray(c.span)) a.fill(' ', Math.max(0, c.span[0]), Math.max(0, c.span[1]));
  return !/["()]|(?:^|\s)-\S|(?:^|\s)(?:OR|AND|NOT)(?:\s|$)|(?:^|\s)\p{L}+:\S/u.test(a.join(''));
}

/** A fresh provider (the module's `provider` is the one the leader uses; tests make their own). */
export function createSemanticProvider() {
  let ctx = null;
  let life = 0;                       // changes with init, close and model removal: late async work of an old life stops
  let worker = null;
  let rpc = null;
  let table = null;                   // Promise: worker up and the table loaded
  let rows = null;                    // Promise: every stored vector loaded
  let failedAt = 0;
  let offs = [];
  let pumping = null;
  const changed = new Set();          // file ids waiting for refresh()
  const requeued = new Map();         // file id -> title already queued again for (never twice for the same title)

  const installed = () => Boolean(ctx && ctx.models && ctx.models.isReady(MODEL_ID));
  const E = () => (ctx && ctx.constants && ctx.constants.embed) || {};
  const notInstalled = () => new SiftError(ERR.UNSUPPORTED, 'The meaning search table is not installed.', { model: MODEL_ID });

  function stopWorker() {
    life++;
    if (rpc) { try { rpc.close(); } catch { /* closed */ } }
    if (worker) { try { worker.terminate(); } catch { /* gone */ } }
    worker = null; rpc = null; table = null; rows = null; pumping = null;
    changed.clear();
    requeued.clear();
  }

  /** The worker with its table loaded. Rejects E_UNSUPPORTED (not installed), E_HASH_MISMATCH or a worker error. */
  function ensureTable() {
    if (!installed()) return Promise.reject(notInstalled());
    if (table) return table;
    if (failedAt && Date.now() - failedAt < RETRY_MS) return Promise.reject(notInstalled());
    const mine = life;
    table = (async () => {
      worker = ctx.spawnWorker(WORKER_URL, { name: 'sift-semantic' });
      rpc = createRpc(worker);
      const own = rpc;
      try { await own.call('load', [{ id: MODEL_ID }]); } catch (e) {
        if (mine === life) { stopWorker(); failedAt = Date.now(); }
        throw e;
      }
      if (failedAt) releaseBlocked();
      failedAt = 0;
      return own;
    })();
    return table;
  }

  /** The table loads after all: embed rows that were blocked while it did not run again (no model event says so). */
  function releaseBlocked() {
    if (!ctx.writer || ctx.db.readonly) return;
    ctx.writer.submit((d) => d.run("UPDATE tasks SET state = 0, error = NULL WHERE stage = 'embed' AND state = 5 AND error = ?",
      [`needs_model:${MODEL_ID}`])).catch(() => {});
  }

  function ensureRows() {
    if (!rows) {
      let mine = life;
      const p = (async () => {
        const own = await ensureTable();
        mine = life;
        let last = 0;
        for (;;) {
          const list = ctx.db.all('SELECT id, file_id, col, char_start, char_end, vec FROM embeddings WHERE id > ? AND model = ? ' +
            `AND col <> 'image' AND length(vec) = ${DIMS * 2} ORDER BY id LIMIT ${PAGE}`, [last, EMBEDDING_MODEL]);
          if (!list.length) break;
          last = list[list.length - 1].id;
          const vecs = new Uint8Array(list.length * DIMS * 2);
          list.forEach((r, i) => vecs.set(r.vec, i * DIMS * 2));
          await own.call('addRows', [{ ids: list.map((r) => r.file_id), cols: list.map((r) => r.col),
            starts: list.map((r) => r.char_start), ends: list.map((r) => r.char_end), vecs }], { transfer: [vecs.buffer] });
          await macrotask();
          if (mine !== life) throw new SiftError(ERR.CANCELLED, 'closed');
        }
        // files whose text failed before this load: refresh() queues their names (see onLibrary in the header)
        for (const f of ctx.db.all("SELECT t.file_id AS id FROM tasks t WHERE t.stage = 'text' AND t.state = 3 AND NOT EXISTS " +
          "(SELECT 1 FROM tasks e WHERE e.file_id = t.file_id AND e.stage = 'embed')")) changed.add(f.id);
      })();
      rows = p;
      p.then(() => { if (rows === p) pump(); }, () => { if (rows === p && mine === life) stopWorker(); });
    }
    return rows;
  }

  // ------------------------------------------------------------------ library changes
  /** Refresh the changed files in batches; one pump at a time, after the initial load. */
  function pump() {
    if (pumping || !changed.size) return pumping;
    const mine = life;
    const p = (async () => {
      try {
        await rows;
        while (mine === life && changed.size) {
          const ids = [...changed].slice(0, REFRESH);
          for (const id of ids) changed.delete(id);
          await refresh(ids);
          await macrotask();
        }
      } catch { if (mine === life) stopWorker(); /* worker or database trouble: the next load reads everything again */ }
    })();
    pumping = p;
    p.then(() => { if (pumping === p) { pumping = null; if (mine === life && changed.size) pump(); } });
    return p;
  }

  async function refresh(ids) {
    const { db } = ctx;
    const files = new Map();
    for (const f of db.all('SELECT f.id, f.name, f.ext, f.junk_name, f.sensitivity, d.title, ' +
      "(SELECT state FROM tasks t WHERE t.file_id = f.id AND t.stage = 'embed') AS embed, " +
      "(SELECT state FROM tasks t WHERE t.file_id = f.id AND t.stage = 'text') AS text " +
      `FROM files f LEFT JOIN doc_text d ON d.file_id = f.id WHERE f.id IN (${qs(ids.length)})`, ids)) files.set(f.id, { ...f, rows: [] });
    for (const r of db.all('SELECT file_id, col, char_start, char_end, vec FROM embeddings ' +
      `WHERE file_id IN (${qs(ids.length)}) AND model = ? AND col <> 'image' ORDER BY id`, [...ids, EMBEDDING_MODEL])) {
      const f = files.get(r.file_id);
      if (f) f.rows.push({ col: r.col, charStart: r.char_start, charEnd: r.char_end, vec: r.vec });
    }
    const again = [];
    const list = ids.map((id) => {
      const f = files.get(id);
      if (!f || Number(f.sensitivity) === 1) return { id, rows: null, title: null };
      if (f.embed == null && f.text === 3) again.push(id);
      return { id, rows: f.rows, title: f.embed === 2 ? titleText(f, f.title) : null };   // done rows only: others will run
    });
    const stale = await rpc.call('refresh', [list]);
    for (const id of stale) {
      const f = files.get(id);
      const t = titleText(f, f.title);
      if (requeued.get(id) === t) continue;
      requeued.set(id, t);
      again.push(id);
    }
    if (again.length && ctx.writer && ctx.repo && ctx.repo.enqueueEmbed && !db.readonly) {
      const { repo } = ctx;
      ctx.writer.submit((d) => { for (const id of again) repo.enqueueEmbed(d, id); }).catch(() => {});
    }
  }

  // ------------------------------------------------------------------ is the model offered?
  function offered() {
    try { return ctx.models.list().some((m) => m.id === MODEL_ID); } catch { return false; }
  }

  async function waitOffered() {
    const { ml } = ctx;
    let known = false;
    const ready = ml && typeof ml.ready === 'function' ? Promise.resolve(ml.ready()).then(() => { known = true; }, () => { known = true; }) : null;
    const t0 = Date.now();
    // the catalogue is listed long before ready() (which also re-hashes every installed model)
    while (!offered() && ready && !known && Date.now() - t0 < OFFER_WAIT_MS) await new Promise((r) => setTimeout(r, 25));
    return { on: offered(), ready: known ? null : ready };
  }

  const self = {
    name: 'semantic',
    capabilities: { semanticSearch: false },
    models: [{ id: MODEL_ID, role: 'primary' }],

    async init(c) {
      stopWorker();
      ctx = c;
      failedAt = 0;
      self.capabilities = { semanticSearch: false };
      const mine = life;
      const { on, ready } = await waitOffered();
      if (mine !== life) return;
      self.capabilities.semanticSearch = on;
      if (!on && ready) {
        ready.then(() => {
          if (ctx !== c || self.capabilities.semanticSearch || !offered()) return;
          self.capabilities.semanticSearch = true;
          if (c.capabilitiesChanged) c.capabilitiesChanged();
        });
      }
      if (c.ml && typeof c.ml.on === 'function') {
        // Helpers > Remove: the table leaves memory at once (its vectors stay in the index for the next install)
        offs.push(c.ml.on('models', (m) => { if (m && m.id === MODEL_ID && m.state === 'absent' && worker) stopWorker(); }));
        offs.push(c.ml.on('modelReady', (id) => { if (id === MODEL_ID) failedAt = 0; }));
      }
      if (installed()) ensureRows().catch(() => {});
    },

    async warm() { if (installed()) await ensureRows(); },

    async candidates(q, { text = '', chips = [] } = {}) {
      if (!self.capabilities.semanticSearch || !installed() || !searchable(text) || !plainWords(q, chips)) return [];
      const S = (ctx.constants && ctx.constants.semantic) || {};
      const top = Number(((ctx.constants && ctx.constants.search) || {}).extraTop ?? 50);
      const filtered = Boolean(chips && chips.length);
      const own = await ensureTable();
      ensureRows().catch(() => {});
      return own.call('search', [text, { top: filtered ? FILTERED_TOP : top, minCos: Number(S.minCos ?? 0.32),
        relCos: filtered ? 0 : Number(S.relCos ?? 0) }]);
    },

    onLibrary(ids) {
      if (!ctx || !rows) return;                // not loaded yet: the load reads the current rows
      for (const id of ids || []) changed.add(id);
      pump();
    },

    async close() {
      for (const off of offs.splice(0)) { try { off(); } catch { /* gone */ } }
      stopWorker();
      ctx = null;
      self.capabilities = { semanticSearch: false };
    },

    /**
     * For stages/embed.js: the vectors of one file, [{col, charStart, charEnd, vec: float16 LE}] (none for a file
     * without words). Only the part of the text that can end up in maxChunks chunks is read.
     */
    async embedFile(file, { signal } = {}) {
      const own = await ensureTable();
      const chunkChars = Number(E().chunkChars ?? 1000);
      const maxChunks = Number(E().maxChunks ?? 64);
      const cut = chunkChars * maxChunks * 2;
      const d = ctx.db.get(`SELECT title, ${TEXT_COLS.map((c) => `substr(${c}, 1, ${cut}) AS ${c}`).join(', ')} FROM doc_text WHERE file_id = ?`,
        [file.id]) || {};
      const doc = { ...d, title: titleText(file, d.title) };
      return own.call('embedDoc', [doc, { chunkChars, maxChunks }], { signal });
    },

    /** Tests: {rows, files, capacity, loaded} of the worker, or null when it is not running. */
    async stats() {
      if (!table) return null;
      const own = await table;
      if (rows) await rows;
      while (pumping) await pumping;
      return own.call('stats');
    },
  };
  return self;
}

export const provider = createSemanticProvider();
