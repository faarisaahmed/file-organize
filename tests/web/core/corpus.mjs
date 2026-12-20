// Shared harness for the search_flow vectors (docs/SPEC.md §6.10.6, §14.1 P01). Owner: P01.
// Pure ES module used in two places:
//   - Chromium (tests/web/core/search_flow.spec.mjs, the §14.1 requirement): served to the page by Playwright;
//   - Node (tests/js/core/search_flow.test.mjs): the same sqlite-wasm 3.55.0 build in :memory:, for a fast loop.
// It does exactly what tools/gen_vectors.py load_corpus() does on the Python side: a fresh DB from
// shared/schema.sql (migrate.py algorithm), every corpus table inserted in order with
// `INSERT INTO <name>(<columns>) VALUES (?, …)` (settings emptied first), then each `after` statement.

/** PRAGMAs of the Python "memory" profile (mac/sift/db/connection.py). */
const PRAGMAS = ['foreign_keys=ON', 'temp_store=MEMORY', 'secure_delete=ON'];

export function openCorpus(sqlite3, schemaSql, corpus) {
  const db = new sqlite3.oo1.DB(':memory:', 'c');
  for (const p of PRAGMAS) db.exec(`PRAGMA ${p}`);
  db.exec('BEGIN');
  db.exec(schemaSql);
  db.exec('PRAGMA user_version = 1');
  db.exec('COMMIT');
  if (schemaSql.includes('fts_docs')) {
    db.exec("INSERT OR IGNORE INTO settings(key, value) VALUES ('schema.fts_tokenizer_version', '1')");
  }
  db.exec('BEGIN');
  for (const t of corpus.tables) {
    if (t.name === 'settings') db.exec('DELETE FROM settings');
    const sql = `INSERT INTO ${t.name}(${t.columns.join(', ')}) VALUES (${t.columns.map(() => '?').join(', ')})`;
    const st = db.prepare(sql);
    try {
      for (const row of t.rows) {
        st.bind(row.map(bindable));
        st.stepReset();
        st.clearBindings();
      }
    } finally {
      st.finalize();
    }
  }
  for (const [sql, params] of corpus.after) db.exec({ sql, bind: params.map(bindable) });
  db.exec('COMMIT');
  return db;
}

// Python's sqlite3 binds bool as INTEGER and keeps floats REAL; sqlite-wasm binds JS numbers by value.
function bindable(v) {
  if (v === true) return 1;
  if (v === false) return 0;
  return v;
}

/** The synchronous `db` adapter search_flow expects: all(sql, params) -> row objects; check() never supersedes. */
export function adapter(db) {
  return {
    calls: 0,
    all(sql, params) {
      this.calls++;
      return db.selectObjects(sql, (params || []).map(bindable));
    },
    check() {},
  };
}

/** Python gen_vectors.norm(): the value as written to JSON (sets -> sorted lists, Maps -> objects). */
export function norm(v) {
  return JSON.parse(JSON.stringify(v, (_k, x) => (x instanceof Set ? [...x].sort() : x instanceof Map ? Object.fromEntries(x) : x)));
}

function deepEqual(a, b) {
  if (a === b) return true;
  if (typeof a !== typeof b || a === null || b === null || typeof a !== 'object') return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  if (Array.isArray(a)) return a.length === b.length && a.every((x, i) => deepEqual(x, b[i]));
  const ka = Object.keys(a), kb = Object.keys(b);
  return ka.length === kb.length && ka.every((k) => Object.hasOwn(b, k) && deepEqual(a[k], b[k]));
}

/**
 * Run every search-family vector through search_flow over `db`. Returns {counts, failures} where a failure is
 * {file, index, input, got, want} (at most `maxFailures` collected).
 */
export function runFamily(sf, db, vec, { now, shared, maxFailures = 20 } = {}) {
  const failures = [];
  const counts = {};
  const check = (file, index, input, got, want) => {
    counts[file] = (counts[file] || 0) + 1;
    const g = norm(got);
    if (!deepEqual(g, want) && failures.length < maxFailures) failures.push({ file, index, input, got: g, want });
  };
  vec.search.forEach((e, i) => {
    const r = sf.runSearch(db, e.q, e.opts, now, shared);
    delete r.tookMs;
    check('search.json', i, { q: e.q, opts: e.opts }, r, e.out);
  });
  vec.facets.forEach((e, i) => check('facets.json', i, { q: e.q }, sf.runFacets(db, e.q, now, shared), e.out));
  vec.home.forEach((e, i) => check('home.json', i, { settings: e.settings }, sf.runHome(db, now, shared, e.settings), e.out));
  vec.matches.forEach((e, i) => check('matches.json', i, { id: e.id, q: e.q, limit: e.limit },
    sf.runMatches(db, e.id, e.q, e.limit, now, shared), e.out));
  vec.gettext.forEach((e, i) => check('gettext.json', i, { id: e.id, col: e.col, offset: e.offset, limit: e.limit, q: e.q },
    sf.runGetText(db, e.id, e.col, e.offset, e.limit, e.q, now, shared), e.out));
  return { counts, failures };
}
