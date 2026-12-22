// Meaning search worker: the potion-base-8M int8 table, the document embedder and the vector matrix
// (docs/V2-PLAN.md §5.3, §5.4, §7.4). Owner: W2-MEANING.
//
// One worker for the whole session, started by providers/semantic.js the first time the table is installed and something
// needs it. It is a "light" model (7.7 MB table + about 260 bytes per text chunk), so it may stay loaded next to a heavy one.
//
//   load({id})                         table + vocabulary from Cache Storage (ml/models.js put them there), re-hashed against
//                                      models-web.json; never the network -> {rows, dims, ms}
//   embedDoc(doc, {chunkChars, maxChunks})
//                                      doc {title, content, ocr, transcript} -> [{col, charStart, charEnd, vec: float16 LE}]
//   addRows(page)                      stored vectors (a page of the embeddings table) -> {rows, files}
//   refresh([{id, title, rows}])       replaces the vectors of each file (rows: null drops it) -> ids whose stored title
//                                      vector is not the one of `title` any more (a renamed file: embed it again)
//   search(text, {top, minCos, relCos})-> [{id, score, col, charStart, charEnd}], best chunk per file, best first
//   stats()                            {rows, files, capacity, loaded}
//
// The matrix is int8: each stored vector is scaled by its largest component and the exact norm of the int8 row is kept, so
// the score is the true cosine between the query and the quantised row (within 0.005 of the float one). A query is one
// pass over rows * 256 int8 values: about 10 ms for 25,000 chunks.
import { createRpc, withTransfer } from '../../rpc.js';
import { ERR, SiftError } from '../../contract.js';
import { createSha256, toHex } from '../../core/sha256.js';
import { COLUMNS, DIMS, chunks, embed, fromF16, loadVocab, readTable, toF16 } from '../../core/embed.js';
import { loadCatalog } from './catalog.js';
import { CATALOG_URL, MODELS_CACHE, modelFileUrl } from './paths.js';

export const TABLE_FILE = 'embeddings.int8.bin';
export const VOCAB_FILE = 'vocab.txt';
const MIN_CAPACITY = 1024;
const COL_INDEX = new Map(COLUMNS.map((c, i) => [c, i]));
const TITLE = COL_INDEX.get('title');

// ----------------------------------------------------------------------------------------------- matrix
/** Growable int8 matrix of L2-normalised vectors, several rows per file, rows of a file replaced or dropped at once. */
export class VectorMatrix {
  constructor(dims = DIMS) {
    this.dims = dims;
    this.clear();
  }

  clear() {
    this.n = 0;                               // rows in use: [0, n), without holes
    this.cap = 0;
    this.q = new Int8Array(0);
    this.inv = new Float64Array(0);           // 1 / |q row|
    this.file = new Float64Array(0);          // file id of the row
    this.col = new Uint8Array(0);             // index into core/embed COLUMNS
    this.start = new Uint32Array(0);
    this.end = new Uint32Array(0);
    this.rowsOf = new Map();                  // file id -> [row]
  }

  get files() { return this.rowsOf.size; }

  reserve(n) {
    if (n <= this.cap) return;
    const cap = Math.max(MIN_CAPACITY, n, Math.ceil(this.cap * 1.5));
    const grow = (a, len) => { const b = new a.constructor(len); b.set(a); return b; };
    this.q = grow(this.q, cap * this.dims);
    for (const k of ['inv', 'file', 'col', 'start', 'end']) this[k] = grow(this[k], cap);
    this.cap = cap;
  }

  /** Add one row; false when the vector has the wrong length, is zero or not finite, or the column is not text. */
  add(fileId, col, charStart, charEnd, vec) {
    const { dims } = this;
    const c = COL_INDEX.get(col);
    if (c === undefined || !vec || vec.length !== dims) return false;
    let max = 0;
    for (let d = 0; d < dims; d++) {
      const a = Math.abs(vec[d]);
      if (!(a <= Number.MAX_VALUE)) return false;
      if (a > max) max = a;
    }
    if (max === 0) return false;
    this.reserve(this.n + 1);
    const row = this.n;
    const base = row * dims;
    const k = 127 / max;
    let ss = 0;
    for (let d = 0; d < dims; d++) {
      const v = Math.round(vec[d] * k);
      this.q[base + d] = v;
      ss += v * v;
    }
    this.inv[row] = 1 / Math.sqrt(ss);
    this.file[row] = fileId;
    this.col[row] = c;
    this.start[row] = charStart;
    this.end[row] = charEnd;
    this.n++;
    const own = this.rowsOf.get(fileId);
    if (own) own.push(row); else this.rowsOf.set(fileId, [row]);
    return true;
  }

  /** Remove every row of a file; the last rows move into the holes. */
  drop(fileId) {
    const own = this.rowsOf.get(fileId);
    if (!own) return 0;
    this.rowsOf.delete(fileId);
    for (const row of own.slice().sort((a, b) => b - a)) {
      const last = --this.n;
      if (row === last) continue;
      const { dims } = this;
      this.q.copyWithin(row * dims, last * dims, (last + 1) * dims);
      for (const k of ['inv', 'file', 'col', 'start', 'end']) this[k][row] = this[k][last];
      const moved = this.rowsOf.get(this.file[row]);
      moved[moved.indexOf(last)] = row;
    }
    return own.length;
  }

  /** The cosine of `query` (any scale) with one row. */
  score(query, row) {
    const { dims, q } = this;
    const base = row * dims;
    let dot = 0; let nq = 0;
    for (let d = 0; d < dims; d++) { dot += query[d] * q[base + d]; nq += query[d] * query[d]; }
    return nq > 0 ? (dot * this.inv[row]) / Math.sqrt(nq) : 0;
  }

  /**
   * Best chunk per file, best first (ties: lower file id). minCos: absolute floor; relCos: also at least this share of
   * the best score (0: off), so one strong answer is not followed by a tail of loosely related files.
   * A file ranks by its best chunk; when that is its title, the place reported is its best text chunk above minCos, if
   * it has one (the row already shows the title: the passage says more, and it can be opened at that place).
   */
  search(query, { top = 50, minCos = 0, relCos = 0 } = {}) {
    const { dims, n, q, inv, file } = this;
    if (!n || !query || query.length !== dims) return [];
    let nq = 0;
    for (let d = 0; d < dims; d++) nq += query[d] * query[d];
    if (!(nq > 0)) return [];
    const v = new Float32Array(dims);
    const norm = Math.sqrt(nq);
    for (let d = 0; d < dims; d++) v[d] = query[d] / norm;
    const best = new Map();                    // file id -> [score, row]
    const whole = dims - (dims % 8);
    let max = -1;
    for (let row = 0, base = 0; row < n; row++, base += dims) {
      let a = 0; let b = 0;
      let d = 0;
      for (; d < whole; d += 8) {
        const p = base + d;
        a += v[d] * q[p] + v[d + 1] * q[p + 1] + v[d + 2] * q[p + 2] + v[d + 3] * q[p + 3];
        b += v[d + 4] * q[p + 4] + v[d + 5] * q[p + 5] + v[d + 6] * q[p + 6] + v[d + 7] * q[p + 7];
      }
      for (; d < dims; d++) a += v[d] * q[base + d];
      const s = (a + b) * inv[row];
      if (s < minCos) continue;
      if (s > max) max = s;
      const id = file[row];
      const cur = best.get(id);
      if (cur === undefined) best.set(id, [s, row]);
      else if (s > cur[0] || (s === cur[0] && this._before(row, cur[1]))) { cur[0] = s; cur[1] = row; }
    }
    const floor = relCos > 0 ? max * relCos : -Infinity;
    return [...best.entries()].filter(([, [s]]) => s >= floor)
      .sort((x, y) => (y[1][0] - x[1][0]) || (x[0] - y[0]))
      .slice(0, Math.max(0, top))
      .map(([id, [s, best0]]) => {
        const row = this.col[best0] === TITLE ? this._passage(id, v, minCos, best0) : best0;
        return { id, score: Math.round(s * 1e6) / 1e6, col: COLUMNS[this.col[row]], charStart: this.start[row], charEnd: this.end[row] };
      });
  }

  /** The best text row of a file at or above minCos, else `fallback`. */
  _passage(id, v, minCos, fallback) {
    let best = fallback;
    let top = -Infinity;
    for (const row of this.rowsOf.get(id)) {
      if (this.col[row] === TITLE) continue;
      const s = this.score(v, row);
      if (s >= minCos && (s > top || (s === top && this._before(row, best)))) { best = row; top = s; }
    }
    return best;
  }

  /** Equal scores: the earlier column, then the earlier position (rows move when files are dropped). */
  _before(a, b) {
    return this.col[a] < this.col[b] || (this.col[a] === this.col[b] && this.start[a] < this.start[b]);
  }
}

// ----------------------------------------------------------------------------------------------- embedder
/**
 * The vectors of one document. The title chunk stands for the whole title (file name words + smart title, joined by the
 * caller), which is no slice of a stored column: its offsets are 0, 0 and search_flow then shows the whole title.
 */
export function embedDocument(doc, vocab, table, { chunkChars, maxChunks } = {}) {
  const out = [];
  for (const c of chunks(doc, { chunkChars, maxChunks })) {
    const v = embed(c.text, vocab, table);
    if (!v) continue;
    const title = c.col === 'title';
    out.push({ col: c.col, charStart: title ? 0 : c.charStart, charEnd: title ? 0 : c.charEnd, vec: toF16(v) });
  }
  return out;
}

/** Bytes of one installed model file, re-hashed (size + SHA-256 of the catalogue); throws when missing or different. */
export async function readModelFile(entry, name, { cachesApi = globalThis.caches, base } = {}) {
  const f = entry.files.find((x) => x.name === name);
  const cache = cachesApi && (await cachesApi.open(MODELS_CACHE));
  const res = f && cache && (await cache.match(base ? modelFileUrl(entry.id, name, base) : modelFileUrl(entry.id, name)));
  if (!res) throw new SiftError(ERR.UNSUPPORTED, `${entry.id}: ${name} is not installed`, { model: entry.id });
  const buf = await res.arrayBuffer();
  let hex;
  const subtle = globalThis.crypto && globalThis.crypto.subtle;
  if (subtle) hex = toHex(new Uint8Array(await subtle.digest('SHA-256', buf)));
  else hex = createSha256().update(new Uint8Array(buf)).hex();
  if (buf.byteLength !== f.bytes || hex !== f.sha256) {
    throw new SiftError(ERR.HASH_MISMATCH, `${entry.id}: ${name} is not the published file`, { model: entry.id, file: name });
  }
  return buf;
}

/** The RPC handlers over one embedder + matrix (exported for the Node tests; the worker serves one instance). */
export function createSemanticWorker({ readFile = readModelFile, catalog = () => loadCatalog(CATALOG_URL) } = {}) {
  let vocab = null;
  let table = null;
  let matrix = new VectorMatrix(DIMS);
  const need = () => { if (!table) throw new SiftError(ERR.UNSUPPORTED, 'the meaning table is not loaded'); };

  /** Does the file's stored title vector still belong to `title`? (float16 storage: equal up to rounding) */
  function titleIsStale(title, rows) {
    const [c] = embedDocument({ title }, vocab, table);
    const own = rows.find((r) => r.col === 'title');
    if (!c || !own) return Boolean(c) !== Boolean(own);
    if (own.vec.byteLength !== c.vec.byteLength) return true;
    for (let i = 0; i < c.vec.length; i++) if (c.vec[i] !== own.vec[i]) return true;
    return false;
  }

  return {
    async load([{ id } = {}]) {
      const t0 = performance.now();
      if (!table) {
        const entry = (await catalog()).find((m) => m.id === id);
        if (!entry) throw new SiftError(ERR.UNSUPPORTED, `${id} is not in the catalogue`, { model: id });
        const [t, v] = await Promise.all([readFile(entry, TABLE_FILE), readFile(entry, VOCAB_FILE)]);
        const tab = readTable(t);
        const voc = loadVocab(v);
        if (voc.size !== tab.rows) throw new SiftError(ERR.CORRUPT, `${id}: ${voc.size} words for ${tab.rows} rows`);
        if (tab.dims !== matrix.dims) matrix = new VectorMatrix(tab.dims);
        table = tab;
        vocab = voc;
      }
      return { rows: table.rows, dims: table.dims, ms: performance.now() - t0 };
    },
    embedDoc([doc, opts]) {
      need();
      const out = embedDocument(doc || {}, vocab, table, opts || {});
      return withTransfer(out, out.map((e) => e.vec.buffer));
    },
    addRows([{ ids, cols, starts, ends, vecs }]) {
      const size = matrix.dims * 2;
      for (let i = 0; i < ids.length; i++) {
        matrix.add(ids[i], cols[i], starts[i], ends[i], fromF16(vecs.subarray(i * size, (i + 1) * size)));
      }
      return { rows: matrix.n, files: matrix.files };
    },
    refresh([files]) {
      const stale = [];
      for (const f of files || []) {
        matrix.drop(f.id);
        if (!f.rows) continue;
        for (const r of f.rows) if (r.vec.byteLength === matrix.dims * 2) matrix.add(f.id, r.col, r.charStart, r.charEnd, fromF16(r.vec));
        if (table && f.title != null && titleIsStale(f.title, f.rows)) stale.push(f.id);
      }
      return stale;
    },
    search([text, opts]) {
      need();
      const v = embed(text, vocab, table);
      return v ? matrix.search(v, opts || {}) : [];
    },
    stats() { return { rows: matrix.n, files: matrix.files, capacity: matrix.cap, loaded: Boolean(table) }; },
  };
}

if (typeof WorkerGlobalScope !== 'undefined' && globalThis instanceof WorkerGlobalScope) createRpc(globalThis, createSemanticWorker());
