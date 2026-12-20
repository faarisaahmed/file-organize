// Sift browser engine: the database worker.  (spike - written to be lifted)
//
//   page  --postMessage {id, op, args}-->  this dedicated MODULE worker  -->  SQLite WASM (FTS5)  -->  OPFS
//
// * SQLite is the official @sqlite.org/sqlite-wasm build, loaded from OUR origin (./vendor/sqlite/).
// * Persistence uses the "opfs-sahpool" VFS: it needs neither SharedArrayBuffer nor COOP/COEP, so it works on
//   GitHub Pages.  It only works inside a dedicated worker and it takes an EXCLUSIVE lock on its files, so
//   exactly one worker in the whole origin may have the database open.
// * Two tabs: every tab starts this worker; the workers elect ONE leader with the Web Locks API. The leader
//   opens the database; the others ("followers") forward every request to the leader over a BroadcastChannel.
//   When the leader's tab closes the lock is released, the next worker becomes leader and re-opens the file.
// * The schema is the SAME schema.sql the Mac app's Python engine uses, and upsert/search below are 1:1 ports
//   of search.py:upsert_file / _run / _decorate (same SQL text, same bm25 weights).
import sqlite3InitModule from './vendor/sqlite/sqlite3.mjs';

const BM25_WEIGHTS = [10.0, 6.0, 5.0, 2.0, 3.0, 1.0, 0.8, 0.6];       // name,title,tags,path,symbols,content,ocr,transcript
const W = BM25_WEIGHTS.map(w => w.toFixed(1)).join(', ');
const FTS_COLS = ['name', 'title', 'tags', 'path', 'symbols', 'content', 'ocr', 'transcript'];
const HL_OPEN = '\x02', HL_CLOSE = '\x03';
const RANK_CAP = 20000;
const SHORT_FIELDS = '{name title tags path symbols}: ';
const SORTS = { relevance: 'score', newest: 'f.mtime DESC', oldest: 'f.mtime ASC', largest: 'f.size DESC', name: 'f.name COLLATE NOCASE ASC' };

const DEFAULTS = {
  vfs: 'sahpool',            // 'sahpool' (persistent, OPFS) | 'memory' (fallback when OPFS sync handles are missing)
  dir: '/sift',              // OPFS directory that holds the pool (opaque file names; not a browsable folder)
  file: '/sift.db',          // virtual file name inside the pool
  journal: 'truncate',       // see FINDINGS.md for the measured variants; WAL needs locking_mode=EXCLUSIVE here
  synchronous: 'normal',
  cacheKb: 65536,
  schemaUrl: './schema.sql',
  lock: 'sift-db-leader', channel: 'sift-db',
};

let sqlite3 = null, pool = null, db = null, cfg = null, st = null;
const me = Math.random().toString(36).slice(2);

// ---------------------------------------------------------------------------------------------- open / close
async function openDb() {
  const t0 = performance.now();
  sqlite3 ??= await sqlite3InitModule();
  const tInit = performance.now() - t0;
  if (cfg.vfs === 'memory') db = new sqlite3.oo1.DB(':memory:');
  else {
    // initialCapacity = number of SQLite files that may exist at once (db + journal + spare). Cheap; grows on demand.
    pool ??= await sqlite3.installOpfsSAHPoolVfs({ name: 'sift-sahpool', directory: cfg.dir, initialCapacity: 8 });
    db = new pool.OpfsSAHPoolDb(cfg.file);
  }
  if (cfg.journal === 'wal') db.exec('PRAGMA locking_mode=EXCLUSIVE');   // WAL without shared memory
  db.exec(`PRAGMA journal_mode=${cfg.journal}; PRAGMA synchronous=${cfg.synchronous}; PRAGMA foreign_keys=ON;
           PRAGMA cache_size=-${cfg.cacheKb}; PRAGMA temp_store=MEMORY;`);
  const schema = await (await fetch(new URL(cfg.schemaUrl, import.meta.url))).text();   // same-origin
  db.exec(schema);
  db.exec({ sql: `INSERT INTO fts_docs(fts_docs, rank) VALUES('rank', ?)`, bind: [`bm25(${W})`] });
  st = {
    file: db.prepare(`INSERT INTO files(path, folder, name, ext, kind, lang, size, mtime, content_hash, duration,
                             has_text, has_ocr, has_speech, indexed_at)
           VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)
           ON CONFLICT(path) DO UPDATE SET folder=excluded.folder, name=excluded.name, ext=excluded.ext,
               kind=excluded.kind, lang=excluded.lang, size=excluded.size, mtime=excluded.mtime,
               content_hash=excluded.content_hash, duration=excluded.duration, has_text=excluded.has_text,
               has_ocr=excluded.has_ocr, has_speech=excluded.has_speech, indexed_at=excluded.indexed_at
           RETURNING id`),
    delTags: db.prepare('DELETE FROM file_tags WHERE file_id = ?'),
    tag: db.prepare('INSERT OR IGNORE INTO tags(name) VALUES (?)'),
    fileTag: db.prepare('INSERT OR IGNORE INTO file_tags(file_id, tag_id) SELECT ?, id FROM tags WHERE name = ?'),
    doc: db.prepare(`INSERT INTO doc_text(file_id, name, title, tags, path, symbols, content, ocr, transcript)
           VALUES (?,?,?,?,?,?,?,?,?)
           ON CONFLICT(file_id) DO UPDATE SET name=excluded.name, title=excluded.title, tags=excluded.tags,
               path=excluded.path, symbols=excluded.symbols, content=excluded.content, ocr=excluded.ocr,
               transcript=excluded.transcript`),
    delSegs: db.prepare('DELETE FROM segments WHERE file_id = ?'),
    seg: db.prepare('INSERT INTO segments(file_id, col, char_start, char_end, t_start, t_end, page) VALUES (?,?,?,?,?,?,?)'),
  };
  return { sqlite: sqlite3.version.libVersion, vfs: cfg.vfs, initMs: Math.round(tInit), openMs: Math.round(performance.now() - t0),
    journal: db.selectValue('PRAGMA journal_mode'), files: db.selectValue('SELECT count(*) FROM files') };
}
function closeDb() {
  if (st) for (const s of Object.values(st)) s.finalize();
  st = null; db?.close(); db = null;
}

// ---------------------------------------------------------------------------------------------- indexing
// Port of search.py:split_identifiers  ('getUserName' -> 'get user name')
const CAMEL = /[A-Z]+(?=[A-Z][a-z])|[A-Z]?[a-z]+|[A-Z]+|\d+/g;
const IDENT = /[A-Za-z_][A-Za-z0-9_]{2,}/g;
function splitIdentifiers(code, limit = 20000) {
  const out = [], seen = new Set();
  for (const ident of code.match(IDENT) || []) {
    if (seen.has(ident)) continue;
    seen.add(ident);
    const parts = ident.match(CAMEL) || [];
    if (parts.length > 1) out.push(parts.join(' ').toLowerCase());
    if (out.length >= limit) break;
  }
  return out.join(' ');
}
const clean = s => s ? s.replace(/[\x00\x02\x03]/g, ' ') : '';
// PITFALL: segments.char_start/char_end are Unicode CODE POINTS (Python str indexes). JS string .length counts
// UTF-16 units, so anything outside the BMP (emoji...) must be counted per code point or offsets drift.
const SURR = /[\uD800-\uDBFF]/;
const cpLen = s => SURR.test(s) ? Array.from(s).length : s.length;

// Port of search.py:upsert_file. Does NOT commit: callers batch several hundred per transaction.
function upsertFile(rec) {
  const path = rec.path, cut = path.lastIndexOf('/');
  const folder = cut < 0 ? '' : path.slice(0, cut), name = path.slice(cut + 1);
  const ext = rec.ext || (name.includes('.') ? name.slice(name.lastIndexOf('.') + 1).toLowerCase() : '');
  const tags = rec.tags || [];
  const segRows = [];
  const join = (parts, col, sep, meta) => {
    const buf = []; let pos = 0;
    parts.forEach((part, i) => {
      const [raw, m] = meta(part); const text = clean(raw);
      if (i) pos += sep.length;
      const n = cpLen(text);
      segRows.push([col, pos, pos + n, ...m]); buf.push(text); pos += n;
    });
    return buf.join(sep);
  };
  let content = clean(rec.content), ocr = clean(rec.ocr);
  if (rec.pages?.length) content = join(rec.pages.map((t, i) => [i + 1, t]), 'content', '\n\n', p => [p[1], [null, null, p[0]]]);
  if (rec.frames?.length) ocr = join(rec.frames, 'ocr', '\n', f => [f[1], [f[0], f[0], null]]);
  const transcript = join(rec.segments || [], 'transcript', ' ', s => [s[2], [s[0], s[1], null]]);
  const symbols = rec.kind === 'code' ? splitIdentifiers(content) : '';

  st.file.bind([path, folder, name, ext, rec.kind, rec.lang ?? null, rec.size ?? 0, rec.mtime, rec.hash ?? null, rec.duration ?? null,
    content ? 1 : 0, ocr ? 1 : 0, transcript ? 1 : 0, Date.now() / 1000]);
  st.file.step(); const fid = st.file.get(0); st.file.reset();
  st.delTags.bind([fid]).stepReset();
  for (const t of tags) { st.tag.bind([t]).stepReset(); st.fileTag.bind([fid, t]).stepReset(); }
  st.doc.bind([fid, name, clean(rec.title), tags.join(' '), folder, symbols, content, ocr, transcript]).stepReset();
  st.delSegs.bind([fid]).stepReset();
  for (const r of segRows) st.seg.bind([fid, ...r]).stepReset();
  return fid;
}

// Stream the benchmark corpus (JSONL parts, same-origin) and index it in transactions of `batch` files.
async function indexCorpus({ manifestUrl, batch = 500, limit = Infinity }, progress) {
  const base = new URL(manifestUrl, self.location.href);
  const manifest = await (await fetch(base)).json();
  let n = 0, sqlMs = 0, fetchParseMs = 0, t0 = performance.now(), inTx = false;
  const commit = () => { if (inTx) { const t = performance.now(); db.exec('COMMIT'); sqlMs += performance.now() - t; inTx = false; } };
  outer: for (const part of manifest.parts) {
    let tA = performance.now();
    const reader = (await fetch(new URL(part, base))).body.pipeThrough(new TextDecoderStream()).getReader();
    let tail = '';
    for (;;) {
      const { value, done } = await reader.read();
      const lines = ((tail + (value || '')).split('\n'));
      tail = done ? '' : lines.pop();
      const recs = []; for (const l of lines) if (l) recs.push(JSON.parse(l));
      fetchParseMs += performance.now() - tA;
      const t = performance.now();
      for (const rec of recs) {
        if (!inTx) { db.exec('BEGIN'); inTx = true; }
        upsertFile(rec);
        if (++n % batch === 0) { db.exec('COMMIT'); inTx = false; }
        if (n >= limit) break;
      }
      sqlMs += performance.now() - t; tA = performance.now();
      if (n % 2500 < recs.length) progress({ event: 'progress', phase: 'index', done: n, total: Math.min(limit, manifest.n), sec: (performance.now() - t0) / 1000 });
      if (done || n >= limit) { if (n >= limit) { commit(); break outer; } break; }
    }
  }
  commit();
  return { docs: n, textMb: manifest.text_mb, wallSec: +((performance.now() - t0) / 1000).toFixed(2), sqlSec: +(sqlMs / 1000).toFixed(2),
    fetchParseSec: +(fetchParseMs / 1000).toFixed(2), docsPerSec: Math.round(n / ((performance.now() - t0) / 1000)) };
}

// Port of search.py:rebuild_vocab + the 'optimize' step of bench_build.py
function finalize({ optimize = true, vacuum = false } = {}) {
  const r = {}; let t = performance.now();
  db.exec('BEGIN'); db.exec('DELETE FROM vocab');
  db.exec({ sql: `INSERT INTO vocab(term, docs) SELECT term, doc FROM fts_docs_vocab WHERE length(term) >= ? AND term NOT GLOB '*[0-9]*' ORDER BY doc DESC`, bind: [4] });
  db.exec(`INSERT INTO vocab_tri(vocab_tri) VALUES('rebuild')`); db.exec('COMMIT');
  r.vocabTerms = db.selectValue('SELECT COUNT(*) FROM vocab'); r.vocabSec = +((performance.now() - t) / 1000).toFixed(2);
  if (optimize) { t = performance.now(); db.exec(`INSERT INTO fts_docs(fts_docs) VALUES('optimize'); INSERT INTO fts_names(fts_names) VALUES('optimize');`); r.optimizeSec = +((performance.now() - t) / 1000).toFixed(2); }
  if (vacuum) { t = performance.now(); db.exec('VACUUM'); r.vacuumSec = +((performance.now() - t) / 1000).toFixed(2); }
  t = performance.now(); db.exec('ANALYZE'); r.analyzeSec = +((performance.now() - t) / 1000).toFixed(2);
  return r;
}

// ---------------------------------------------------------------------------------------------- search
// cq = { match: string|null, where: string, params: [] } - the output of the query-language compiler
// (query_parser.py:compile_query on the Mac; its JS twin in the browser - both tested by query-vectors.json).
// PITFALL: unlike Python's sqlite3, the WASM API throws "This statement has no bindable parameters" when it is
// given an EMPTY bind array for a statement without '?'. Pass undefined instead (B() does that).
const B = bind => (Array.isArray(bind) && bind.length === 0) ? undefined : bind;
const rows = (sql, bind) => db.exec({ sql, bind: B(bind), rowMode: 'object', returnValue: 'resultRows' });
const base = r => ({ id: r.id, path: r.path, name: r.name, kind: r.kind, lang: r.lang, size: r.size, mtime: r.mtime });
const esc = s => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#x27;');
const toHtml = marked => esc(marked).replaceAll(HL_OPEN, '<mark>').replaceAll(HL_CLOSE, '</mark>');

function ranked(match, where, params, limit, offset) {
  if (where === '1')
    return rows('SELECT rowid AS id, rank AS score FROM fts_docs WHERE fts_docs MATCH ? ORDER BY rank LIMIT ? OFFSET ?', [match, limit, offset]);
  return rows(`SELECT f.id AS id, bm25(fts_docs, ${W}) AS score FROM fts_docs JOIN files f ON f.id = fts_docs.rowid ` +
    `WHERE fts_docs MATCH ? AND ${where} ORDER BY score LIMIT ? OFFSET ?`, [match, ...params, limit, offset]);
}
function count(match, where, params) {
  if (where === '1') return db.selectValue('SELECT COUNT(*) FROM fts_docs WHERE fts_docs MATCH ?', [match]);
  return db.selectValue(`SELECT COUNT(*) FROM fts_docs JOIN files f ON f.id = fts_docs.rowid WHERE fts_docs MATCH ? AND ${where}`, [match, ...params]);
}
function search({ cq, limit = 30, offset = 0, sort = 'relevance', snippets = true }) {
  const t0 = performance.now();
  let order = SORTS[sort] || 'score';                         // whitelist, never user text
  if (cq.match == null) {
    if (order === 'score') order = 'f.mtime DESC';
    const rs = rows(`SELECT f.*, NULL AS score FROM files f WHERE ${cq.where} ORDER BY ${order} LIMIT ? OFFSET ?`, [...cq.params, limit, offset]);
    const total = db.selectValue(`SELECT COUNT(*) FROM files f WHERE ${cq.where}`, B(cq.params));
    return { results: rs.map(r => ({ ...base(r), score: null, snippet: null, fields: [], hits: [] })), total, broad: false, ms: performance.now() - t0, stage1Ms: performance.now() - t0 };
  }
  const total = count(cq.match, cq.where, cq.params);
  let broad = false, rs;
  if (order !== 'score') {
    rs = rows(`SELECT f.id AS id, NULL AS score FROM fts_docs JOIN files f ON f.id = fts_docs.rowid WHERE fts_docs MATCH ? AND ${cq.where} ORDER BY ${order} LIMIT ? OFFSET ?`,
      [cq.match, ...cq.params, limit, offset]);
  } else if (total <= RANK_CAP) rs = ranked(cq.match, cq.where, cq.params, limit, offset);
  else {
    broad = true;
    const short = SHORT_FIELDS + '(' + cq.match + ')';
    const n1 = count(short, cq.where, cq.params);
    rs = offset < n1 ? ranked(short, cq.where, cq.params, limit, offset) : [];
    if (rs.length < limit) {
      const rest = '(' + cq.match + ') NOT (' + short + ')';
      rs = rs.concat(rows(`SELECT f.id AS id, NULL AS score FROM fts_docs JOIN files f ON f.id = fts_docs.rowid WHERE fts_docs MATCH ? AND ${cq.where} ORDER BY f.mtime DESC LIMIT ? OFFSET ?`,
        [rest, ...cq.params, limit - rs.length, Math.max(0, offset - n1)]));
    }
  }
  const stage1Ms = performance.now() - t0;
  const results = [];
  for (const r of rs) {
    const f = rows('SELECT * FROM files f WHERE id = ?', [r.id])[0];
    const item = { ...base(f), score: r.score, snippet: null, fields: [], hits: [] };
    if (snippets) decorate(cq.match, item, f);
    results.push(item);
  }
  return { results, total, broad, ms: performance.now() - t0, stage1Ms };
}
function decorate(match, item, f) {
  // Named parameters work exactly as in Python's sqlite3 (keys carry the ':' prefix in the WASM API).
  const s = rows(`SELECT highlight(fts_docs, 0, :o, :c) AS name, highlight(fts_docs, 1, :o, :c) AS title,
                  highlight(fts_docs, 2, :o, :c) AS tags, highlight(fts_docs, 3, :o, :c) AS path,
                  snippet(fts_docs, 4, :o, :c, '…', 12) AS symbols,
                  snippet(fts_docs, 5, :o, :c, '…', 24) AS content,
                  snippet(fts_docs, 6, :o, :c, '…', 24) AS ocr,
                  snippet(fts_docs, 7, :o, :c, '…', 24) AS transcript
           FROM fts_docs WHERE fts_docs MATCH :m AND rowid = :id`, { ':o': HL_OPEN, ':c': HL_CLOSE, ':m': match, ':id': item.id })[0];
  if (!s) return;
  item.fields = FTS_COLS.filter(c => s[c] && s[c].includes(HL_OPEN));
  item.name_html = toHtml(s.name);
  for (const c of ['content', 'ocr', 'transcript', 'symbols', 'title', 'tags', 'path'])
    if (item.fields.includes(c)) { item.snippet = { field: c, html: toHtml(s[c]) }; break; }
  for (const [col, idx] of [['transcript', 7], ['ocr', 6], ['content', 5]]) {
    if (item.fields.includes(col) && (f.duration || col === 'content')) {
      if (db.selectValue('SELECT 1 FROM segments WHERE file_id = ? AND col = ? LIMIT 1', [item.id, col])) {
        const full = db.selectValue(`SELECT highlight(fts_docs, ${idx}, ?, ?) FROM fts_docs WHERE fts_docs MATCH ? AND rowid = ?`, [HL_OPEN, HL_CLOSE, match, item.id]);
        item.hits.push(...locateHits(item.id, col, full));
      }
    }
  }
}
// Port of search.py:locate_hits: map highlight() offsets back to timestamps / pages (code-point offsets!).
function locateHits(fileId, col, highlighted, maxHits = 5) {
  const segs = db.exec({ sql: 'SELECT char_start, char_end, t_start, t_end, page FROM segments WHERE file_id = ? AND col = ? ORDER BY char_start', bind: [fileId, col], rowMode: 'array', returnValue: 'resultRows' });
  if (!segs.length) return [];
  const cps = Array.from(highlighted);                        // code points
  const plain = []; const hitPos = [];
  for (const ch of cps) { if (ch === HL_OPEN) hitPos.push(plain.length); else if (ch !== HL_CLOSE) plain.push(ch); }
  const hits = [], seen = new Set();
  for (const pos of hitPos) {
    let lo = 0, hi = segs.length;                             // bisect_right(starts, pos) - 1
    while (lo < hi) { const mid = (lo + hi) >> 1; if (segs[mid][0] <= pos) lo = mid + 1; else hi = mid; }
    const i = Math.max(0, lo - 1);
    if (seen.has(i)) continue; seen.add(i);
    const s = segs[i];
    hits.push({ col, t_start: s[2], t_end: s[3], page: s[4], text: plain.slice(s[0], s[1]).join('') });
    if (hits.length >= maxHits) break;
  }
  return hits;
}
// Substring search on names/titles/tags/paths through the trigram index (search.py:name_search step 1).
const ftsQuote = s => '"' + s.replaceAll('"', '""') + '"';
function nameSearch({ text, limit = 20 }) {
  const t0 = performance.now();
  const r = rows(`SELECT fts_names.rowid AS id, rank AS score, f.path AS path FROM fts_names JOIN files f ON f.id = fts_names.rowid WHERE fts_names MATCH ? ORDER BY rank LIMIT ?`, [ftsQuote(text), limit]);
  return { results: r, total: db.selectValue('SELECT COUNT(*) FROM fts_names WHERE fts_names MATCH ?', [ftsQuote(text)]), ms: performance.now() - t0 };
}
// Infix search inside CONTENT words via the term dictionary (search.py:expand_substring).
function expandSubstring({ part, limit = 12 }) {
  const t0 = performance.now();
  const terms = db.selectValues('SELECT v.term FROM vocab_tri JOIN vocab v ON v.id = vocab_tri.rowid WHERE vocab_tri MATCH ? LIMIT ?', [ftsQuote(part.toLowerCase()), limit]);
  return { terms, ms: performance.now() - t0 };
}

// ---------------------------------------------------------------------------------------------- maintenance
function stats() {
  const pageSize = db.selectValue('PRAGMA page_size'), pages = db.selectValue('PRAGMA page_count');
  const groups = {};
  for (const [name, size] of db.exec({ sql: 'SELECT name, SUM(pgsize) FROM dbstat GROUP BY name', rowMode: 'array', returnValue: 'resultRows' })) {
    let key = name;
    for (const p of ['fts_docs', 'fts_names', 'vocab_tri']) if (name === p || name.startsWith(p + '_')) key = p + ' (index)';
    groups[key] = (groups[key] || 0) + size;
  }
  const mb = b => +(b / 1e6).toFixed(1);
  return { files: db.selectValue('SELECT COUNT(*) FROM files'), segments: db.selectValue('SELECT COUNT(*) FROM segments'), dbMb: mb(pageSize * pages), pageSize,
    sizesMb: Object.fromEntries(Object.entries(groups).sort((a, b) => b[1] - a[1]).slice(0, 8).map(([k, v]) => [k, mb(v)])),
    wasmHeapMb: mb(sqlite3.wasm.heap8u().length),   // WASM linear memory never shrinks, so this is also the peak
    jsHeapMb: self.performance.memory ? mb(self.performance.memory.usedJSHeapSize) : null,
    poolFiles: pool ? pool.getFileNames() : null, poolCapacity: pool ? pool.getCapacity() : null };
}
// The whole index as one ordinary SQLite file (opens in the Mac app, DB Browser, python...). Transferred, not copied.
async function exportDb() {
  if (cfg.journal === 'wal') db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
  const bytes = pool ? await pool.exportFile(cfg.file) : sqlite3.capi.sqlite3_js_db_export(db);
  return { __transfer: [bytes.buffer], bytes };
}
async function importDb({ bytes }) {
  closeDb();
  if (pool) await pool.importDb(cfg.file, bytes);
  return openDb();
}
// The user's own work (tags, favourites, saved searches) as a small JSON document keyed by PATH, so it can be
// re-applied to a re-built index or moved between the browser app and the Mac app.
function exportUserData() {
  return { format: 'sift-userdata', version: 1, exportedAt: new Date().toISOString(),
    tags: db.selectValues('SELECT name FROM tags ORDER BY name'),
    fileTags: rows(`SELECT f.path AS path, group_concat(t.name, char(31)) AS tags FROM file_tags ft JOIN files f ON f.id = ft.file_id JOIN tags t ON t.id = ft.tag_id GROUP BY f.id`).map(r => ({ path: r.path, tags: r.tags.split('\x1f') })),
    favorites: db.selectValues('SELECT path FROM files WHERE favorite = 1'),
    savedSearches: rows('SELECT name, query FROM saved_searches') };
}
function importUserData({ data }) {
  let applied = 0, missing = 0;
  db.transaction(() => {
    for (const t of data.tags || []) st.tag.bind([t]).stepReset();
    for (const ft of data.fileTags || []) {
      const fid = db.selectValue('SELECT id FROM files WHERE path = ?', [ft.path]);
      if (fid == null) { missing++; continue; }
      for (const t of ft.tags) { st.tag.bind([t]).stepReset(); st.fileTag.bind([fid, t]).stepReset(); }
      // keep the searchable copy of the tags in step (fires the FTS update trigger)
      db.exec({ sql: `UPDATE doc_text SET tags = (SELECT coalesce(group_concat(t.name, ' '), '') FROM file_tags x JOIN tags t ON t.id = x.tag_id WHERE x.file_id = ?1) WHERE file_id = ?1`, bind: [fid] });
      applied++;
    }
    for (const p of data.favorites || []) db.exec({ sql: 'UPDATE files SET favorite = 1 WHERE path = ?', bind: [p] });
    for (const s of data.savedSearches || []) db.exec({ sql: 'INSERT INTO saved_searches(name, query) VALUES (?, ?) ON CONFLICT(name) DO UPDATE SET query = excluded.query', bind: [s.name, s.query] });
  });
  return { applied, missing };
}
// "Delete all data": drop the database pool (every OPFS file it owns). The page then clears IndexedDB, caches, etc.
async function wipe() {
  closeDb();
  if (pool) { await pool.wipeFiles(); await pool.removeVfs(); pool = null; }
  return { wiped: true };
}

const OPS = {
  ping: () => ({ role, me }),
  indexCorpus: (a, progress) => indexCorpus(a, progress),
  upsertMany: ({ recs }) => { db.transaction(() => recs.forEach(upsertFile)); return { n: recs.length }; },
  finalize, search, nameSearch, expandSubstring, stats, exportDb, importDb, exportUserData, importUserData, wipe,
  sql: ({ sql, bind }) => rows(sql, bind),                      // spike/benchmark only - do not expose to UI code
  reopen: async () => { closeDb(); return openDb(); },
};

// ---------------------------------------------------------------------------------------------- leader election + RPC
let role = 'starting', leaderKnown = false, release = null;
let chan = null, onLeaderHeard = null;
const waiting = new Map();          // rid -> { msg, resolve, reject }   (follower side, requests in flight)
const post = (m, transfer) => self.postMessage(m, transfer || []);

async function run(op, args, progress) {
  if (!OPS[op]) throw new Error('unknown op ' + op);
  return OPS[op](args || {}, progress);
}
function becomeLeader() {
  return new Promise((resolveStarted, rejectStarted) => {
    navigator.locks.request(cfg.lock, async () => {
      try {
        const info = await openDb();
        role = 'leader'; leaderKnown = true;
        chan.postMessage({ type: 'leader-ready', leader: me });
        post({ event: 'role', role, info });
        // re-run anything this worker had forwarded to a previous leader that died
        for (const [rid, w] of waiting) { waiting.delete(rid); run(w.msg.op, w.msg.args, w.progress).then(w.resolve, w.reject); }
        resolveStarted(info);
      } catch (e) { rejectStarted(e); throw e; }
      await new Promise(r => { release = r; });      // hold the lock for as long as this worker lives
    }).catch(() => {});
  });
}
function setupChannel() {
  chan = new BroadcastChannel(cfg.channel);
  chan.onmessage = async ({ data: m }) => {
    if (m.type === 'who' && role === 'leader') chan.postMessage({ type: 'leader-ready', leader: me });
    else if (m.type === 'leader-ready' && role !== 'leader') {
      const changed = leaderKnown !== m.leader; leaderKnown = m.leader;
      if (role !== 'follower') { role = 'follower'; post({ event: 'role', role }); }
      onLeaderHeard?.();
      if (changed) for (const w of waiting.values()) chan.postMessage(w.msg);      // (re)send requests in flight
    } else if (m.type === 'req' && role === 'leader') {
      try {
        let res = await run(m.op, m.args, p => chan.postMessage({ type: 'progress', to: m.from, rid: m.rid, p }));
        if (res && res.__transfer) res = { bytes: res.bytes };                  // BroadcastChannel copies instead of transferring
        chan.postMessage({ type: 'res', to: m.from, rid: m.rid, ok: true, result: res });
      } catch (e) { chan.postMessage({ type: 'res', to: m.from, rid: m.rid, ok: false, error: String(e.message || e) }); }
    } else if (m.type === 'res' && m.to === me) {
      const w = waiting.get(m.rid); if (!w) return; waiting.delete(m.rid);
      m.ok ? w.resolve(m.result) : w.reject(new Error(m.error));
    } else if (m.type === 'progress' && m.to === me) waiting.get(m.rid)?.progress(m.p);
    else if (m.type === 'event') post(m.event);                                 // leader -> all tabs (e.g. index progress)
  };
}
function forward(op, args, progress) {
  return new Promise((resolve, reject) => {
    const rid = me + ':' + Math.random().toString(36).slice(2);
    const msg = { type: 'req', from: me, rid, op, args };
    waiting.set(rid, { msg, resolve, reject, progress });
    if (leaderKnown) chan.postMessage(msg); else chan.postMessage({ type: 'who' });
  });
}

self.onmessage = async ({ data: { id, op, args } }) => {
  const progress = p => post({ id, ...p });
  try {
    let result;
    if (op === 'open') {
      cfg = { ...DEFAULTS, ...(args || {}) };
      if (cfg.solo) { result = await openDb(); role = 'leader'; }              // benchmark mode: no election
      else {
        setupChannel();
        // Ask for the lock (granted at once if no other tab has it, otherwise when the current leader goes away)
        // and, meanwhile, ask who the leader is. Whichever answers first decides this worker's role.
        const started = becomeLeader();
        const heard = new Promise(r => { onLeaderHeard = r; });
        chan.postMessage({ type: 'who' });
        result = await Promise.race([started, heard.then(() => ({ follower: true }))]);
        started.catch(e => post({ event: 'error', error: String(e && e.message || e) }));
      }
      result = { ...result, role, me };
    } else if (op === 'close') { closeDb(); release?.(); result = { closed: true }; }
    else result = role === 'leader' ? await run(op, args, progress) : await forward(op, args, progress);
    if (result && result.__transfer) { const t = result.__transfer; delete result.__transfer; post({ id, ok: true, result }, t); }
    else post({ id, ok: true, result });
  } catch (e) { post({ id, ok: false, error: String(e && e.message || e), stack: String(e && e.stack || '') }); }
};
