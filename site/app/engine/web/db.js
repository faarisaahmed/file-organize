// Browser databases: sqlite-wasm 3.55.0 + the opfs-sahpool VFS (docs/SPEC.md §5, §5.3, §5.4, §10.2, §10.4).
// Owner: P07. Lifted from docs/spikes/web-storage/site/db-worker.js and extended.
//
// Three databases live in ONE sahpool (`/sift/pool`, opaque file names): index.db (schema.sql), journal.db
// (journal.sql) and thumbs.db (THUMBS_SQL). Only the leader worker opens them (sahpool holds exclusive sync access
// handles, so a second tab cannot). When OPFS is unavailable (WebKit private window) everything falls back to the
// in-memory VFS and the caller raises the "Private window" notice.
//
//   const dbs = await openDatabases({sqlite3?, vfs?:'sahpool'|'memory', sql?:{schema, journal}, retrySec?})
//   dbs.index / dbs.journal / dbs.thumbs   Db wrappers: all(sql, params) -> rows, get, value, run -> {changes,
//                                         lastId}, exec, tx(fn), savepoint(fn), close()
//   dbs.vfs ('sahpool'|'memory'), dbs.pool (sahpool utility or null), dbs.notices (strings), dbs.close(),
//   dbs.exportIndex() -> Uint8Array, dbs.readonly (index newer than this app)
import { ERR, SiftError } from '../contract.js';

export const POOL = Object.freeze({ name: 'sift-pool', directory: '/sift/pool', initialCapacity: 12 });
export const FILES = Object.freeze({ index: '/index.db', journal: '/journal.db', thumbs: '/thumbs.db' });
export const SCHEMA_VERSION = 1;

/** thumbs.db (browser only, §5.1): thumbnails, page renders and video frames as BLOBs (decision 21). */
export const THUMBS_SQL = `CREATE TABLE IF NOT EXISTS thumbs (
    file_id  INTEGER NOT NULL,
    variant  TEXT    NOT NULL,
    mime     TEXT    NOT NULL,
    bytes    BLOB    NOT NULL,
    at       REAL    NOT NULL,
    PRIMARY KEY (file_id, variant)
) WITHOUT ROWID;`;

/** §5.3 browser columns. */
export const PRAGMAS = Object.freeze({
  index: ['journal_mode=TRUNCATE', 'synchronous=NORMAL', 'foreign_keys=ON', 'cache_size=-32768', 'temp_store=MEMORY',
    'secure_delete=ON'],
  journal: ['journal_mode=TRUNCATE', 'synchronous=FULL', 'foreign_keys=ON', 'cache_size=-2000', 'temp_store=MEMORY',
    'secure_delete=ON'],
  thumbs: ['journal_mode=TRUNCATE', 'synchronous=OFF', 'foreign_keys=ON', 'cache_size=-2000', 'temp_store=MEMORY',
    'secure_delete=OFF'],
});

const STMT_CACHE = 256;

/** Map a sqlite-wasm / OPFS error to a SiftError (quota, read-only, corrupt). */
export function dbError(e) {
  if (e instanceof SiftError) return e;
  const msg = String((e && e.message) || e);
  const rc = e && typeof e.resultCode === 'number' ? e.resultCode & 0xff : null;
  if ((e && e.name === 'QuotaExceededError') || rc === 13 || /SQLITE_FULL|quota/i.test(msg)) {
    return new SiftError(ERR.QUOTA, 'The browser storage for Sift is full.', { sqlite: msg });
  }
  if (rc === 8 || /SQLITE_READONLY|readonly database|query_only/i.test(msg)) {
    return new SiftError(ERR.READONLY_INDEX, 'This index was made by a newer version of Sift.', { sqlite: msg });
  }
  const err = new SiftError(ERR.INTERNAL, msg);
  err.corrupt = rc === 11 || rc === 26 || /SQLITE_CORRUPT|SQLITE_NOTADB|malformed|not a database/i.test(msg);
  err.cause = e;
  return err;
}

function normParam(v) {
  if (v === undefined) return null;
  if (typeof v === 'boolean') return v ? 1 : 0;
  if (typeof v === 'bigint') return Number(v);
  return v;
}

function normRow(row) {
  for (const k in row) if (typeof row[k] === 'bigint') row[k] = Number(row[k]);
  return row;
}

/** Thin synchronous wrapper over an oo1.DB with a prepared-statement cache. */
export class Db {
  /** @param {any} raw oo1.DB @param {{name:string, sqlite3:any, readonly?:boolean}} o */
  constructor(raw, o) {
    this.raw = raw;
    this.name = o.name;
    this.sqlite3 = o.sqlite3;
    this.readonly = Boolean(o.readonly);
    this._stmts = new Map();
    this._depth = 0;
    this._sp = 0;
  }

  _stmt(sql) {
    let st = this._stmts.get(sql);
    if (st) { this._stmts.delete(sql); this._stmts.set(sql, st); return st; }
    st = this.raw.prepare(sql);
    this._stmts.set(sql, st);
    if (this._stmts.size > STMT_CACHE) {
      const [oldSql, old] = this._stmts.entries().next().value;
      this._stmts.delete(oldSql);
      try { old.finalize(); } catch { /* already gone */ }
    }
    return st;
  }

  _bind(st, params) {
    if (params == null) return;
    if (Array.isArray(params)) { if (params.length) st.bind(params.map(normParam)); return; }
    st.bind(params);
  }

  /** Every row as an object. */
  all(sql, params) {
    const st = this._stmt(sql);
    try {
      this._bind(st, params);
      const rows = [];
      while (st.step()) rows.push(normRow(st.get({})));
      return rows;
    } catch (e) { throw dbError(e); } finally { try { st.reset(true); } catch { /* finalized */ } }
  }

  get(sql, params) {
    const st = this._stmt(sql);
    try {
      this._bind(st, params);
      return st.step() ? normRow(st.get({})) : undefined;
    } catch (e) { throw dbError(e); } finally { try { st.reset(true); } catch { /* finalized */ } }
  }

  value(sql, params) {
    const st = this._stmt(sql);
    try {
      this._bind(st, params);
      if (!st.step()) return undefined;
      const v = st.get(0);
      return typeof v === 'bigint' ? Number(v) : v;
    } catch (e) { throw dbError(e); } finally { try { st.reset(true); } catch { /* finalized */ } }
  }

  /** Execute one statement; returns {changes, lastId}. */
  run(sql, params) {
    const st = this._stmt(sql);
    try {
      this._bind(st, params);
      while (st.step()) { /* drain */ }
    } catch (e) { throw dbError(e); } finally { try { st.reset(true); } catch { /* finalized */ } }
    const capi = this.sqlite3.capi;
    return { changes: capi.sqlite3_changes(this.raw), lastId: Number(capi.sqlite3_last_insert_rowid(this.raw)) };
  }

  /** Multi-statement SQL without parameters. */
  exec(sql) {
    try { this.raw.exec(sql); } catch (e) { throw dbError(e); }
  }

  get inTransaction() { return this._depth > 0; }

  /** fn() inside BEGIN/COMMIT (nested calls become savepoints). */
  tx(fn) {
    if (this._depth > 0) return this.savepoint(fn);
    this.exec('BEGIN');
    this._depth++;
    try {
      const out = fn(this);
      if (out && typeof out.then === 'function') throw new Error('Db.tx(fn): fn must be synchronous');
      this._depth--;
      this.exec('COMMIT');
      return out;
    } catch (e) {
      if (this._depth > 0) this._depth--;
      try { this.exec('ROLLBACK'); } catch { /* no transaction */ }
      throw e;
    }
  }

  /** fn() inside a SAVEPOINT: a throw rolls back only fn's changes. */
  savepoint(fn) {
    const name = `sp${++this._sp}`;
    this.exec(`SAVEPOINT ${name}`);
    this._depth++;
    try {
      const out = fn(this);
      this._depth--;
      this.exec(`RELEASE ${name}`);
      return out;
    } catch (e) {
      this._depth--;
      try { this.exec(`ROLLBACK TO ${name}`); this.exec(`RELEASE ${name}`); } catch { /* gone */ }
      throw e;
    }
  }

  close() {
    for (const st of this._stmts.values()) { try { st.finalize(); } catch { /* gone */ } }
    this._stmts.clear();
    try { this.raw.close(); } catch { /* already closed */ }
  }
}

/** PRAGMA quick_check (bounded output, like the Mac's): true when the database answers 'ok'. */
export function quickCheck(raw, rows = 20) {
  const out = raw.selectValues(`PRAGMA quick_check(${rows})`);
  return Array.isArray(out) && out.length === 1 && String(out[0]).toLowerCase() === 'ok';
}

/**
 * After an index rebuild, file ids and root ids start from 1 again, so everything kept outside the index that names
 * them would point at the wrong rows (§5.4): cached renders in thumbs.db are dropped, and journal batches lose their
 * root id and their ops their file ids (as imported journals do, §11.8). A batch without a root is re-attached by
 * the root whose `_Sift Trash/journal/` holds its file once that folder is added again (journal.importDoc); undo and
 * recovery then find rows by path.
 */
export function forgetIndexIds(dbs) {
  try { dbs.thumbs.run('DELETE FROM thumbs'); } catch { /* recreated empty below if broken */ }
  try {
    dbs.journal.tx(() => {
      dbs.journal.run('UPDATE batches SET root_id = NULL WHERE root_id IS NOT NULL');
      dbs.journal.run('UPDATE ops SET file_id = NULL WHERE file_id IS NOT NULL');
      // a dedupe op's kept file: its id belonged to the lost index too (its root id is restored on re-attach)
      dbs.journal.run("UPDATE ops SET pre_json = json_set(pre_json, '$.keep.id', NULL, '$.keep.rootId', NULL) " +
        "WHERE json_valid(pre_json) AND json_type(pre_json, '$.keep') = 'object'");
    });
  } catch { /* journal unreadable: recovery finds rows by path anyway */ }
}

function applyPragmas(raw, list) {
  for (const p of list) raw.exec(`PRAGMA ${p}`);
}

/**
 * Apply schema `sql` to a version-0 database in one transaction ending with PRAGMA user_version = 1 (same algorithm
 * as mac/sift/db/migrate.py; no migrations/NNN.sql exist in v1). Returns {version, readonly}.
 */
export function migrate(raw, sql, { fts = false } = {}) {
  const v = Number(raw.selectValue('PRAGMA user_version'));
  if (v > SCHEMA_VERSION) return { version: v, readonly: true };
  if (v === 0) {
    raw.exec('BEGIN');
    try {
      raw.exec(sql);
      raw.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
      if (fts) raw.exec("INSERT OR IGNORE INTO settings(key, value) VALUES ('schema.fts_tokenizer_version', '1')");
      raw.exec('COMMIT');
    } catch (e) {
      try { raw.exec('ROLLBACK'); } catch { /* none */ }
      throw e;
    }
  }
  return { version: SCHEMA_VERSION, readonly: false };
}

let initPromise = null;
/** Load the vendored sqlite-wasm module once (browser). Node tests pass `sqlite3` instead. */
export function loadSqlite() {
  initPromise ??= (async () => {
    const mod = await import(new URL('../../vendor/sqlite/sqlite3.mjs', import.meta.url).href);
    // Only opfs-sahpool is used: keep the library from auto-installing the "opfs"/"opfs-wl" VFSes, which start an
    // async-proxy worker (not vendored) whenever the page is cross-origin isolated.
    globalThis.sqlite3ApiConfig = { disable: { vfs: { opfs: true, 'opfs-wl': true } }, debug: () => {}, log: () => {} };
    return mod.default({ print: () => {}, printErr: () => {} });
  })();
  return initPromise;
}

/** Fetch the shared schema files (same origin). */
export async function loadSchemaSql() {
  const get = async (n) => {
    const res = await fetch(new URL(`../../shared/${n}`, import.meta.url).href, { cache: 'no-cache' });
    if (!res.ok) throw new SiftError(ERR.INTERNAL, `cannot load ${n}: HTTP ${res.status}`);
    return res.text();
  };
  const [schema, journal] = await Promise.all([get('schema.sql'), get('journal.sql')]);
  return { schema, journal };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * Does this error mean another tab (or a worker of this tab that is still shutting down) holds the pool's sync access
 * handles? Chromium: NoModificationAllowedError "Access Handles cannot be created if there is another open Access
 * Handle…"; Firefox: "No modification allowed"; InvalidStateError while a handle is being closed. Anything else
 * (QuotaExceededError, missing createSyncAccessHandle, other OPFS errors) is not "busy".
 */
export function isPoolBusyError(e) {
  for (let x = e, i = 0; x && i < 4; x = x.cause, i++) {
    const name = String(x.name || '');
    if (name === 'NoModificationAllowedError' || name === 'InvalidStateError') return true;
    if (/access handle|no modification allowed|NoModificationAllowed/i.test(String(x.message || ''))) return true;
  }
  return false;
}

/**
 * Install the sahpool VFS, retrying with backoff 250 ms -> 2 s for `retrySec` while the access handles are busy
 * (§10.4: after a steal the old tab may still hold them for a moment). Any other failure is thrown at once as a
 * non-busy error (err.poolBusy false) so the caller can fall back to the in-memory VFS. preserveOnInitFailure keeps
 * the files when an attempt fails (the library default would DELETE the pool on a failed init).
 */
export async function installPool(sqlite3, { retrySec = 10, signal, opts = POOL } = {}) {
  const deadline = Date.now() + retrySec * 1000;
  let delay = 250;
  let lastErr;
  for (;;) {
    try {
      const pool = await sqlite3.installOpfsSAHPoolVfs({ ...opts, preserveOnInitFailure: true, forceReinitIfPreviouslyFailed: true });
      if (pool.isPaused && pool.isPaused()) await pool.unpauseVfs();
      return pool;
    } catch (e) {
      lastErr = e;
      if (signal && signal.aborted) throw new SiftError(ERR.CANCELLED, 'cancelled');
      if (!isPoolBusyError(e)) {
        const err = dbError(e);
        const out = err.code === ERR.INTERNAL ? new SiftError(ERR.INTERNAL, `Sift could not use this browser's storage: ${err.message}`, { reason: 'pool_unavailable' }) : err;
        out.poolBusy = false;
        out.cause = e;
        throw out;
      }
      if (Date.now() + delay > deadline) break;
      await sleep(delay);
      delay = Math.min(2000, delay * 2);
    }
  }
  const err = new SiftError(ERR.CONFLICT, 'Close the other Sift tab, then try again.', { reason: 'pool_busy', cause: String(lastErr && lastErr.message || lastErr) });
  err.poolBusy = true;
  err.cause = lastErr;
  throw err;
}

/** Is OPFS usable at all (WebKit private windows throw on getDirectory)? */
export async function opfsUsable() {
  try {
    if (!globalThis.navigator || !navigator.storage || !navigator.storage.getDirectory) return false;
    await navigator.storage.getDirectory();
    return typeof globalThis.FileSystemSyncAccessHandle === 'function' || typeof globalThis.FileSystemFileHandle === 'function';
  } catch { return false; }
}

/**
 * Open (and migrate) the three databases. A damaged index (sqlite NOTADB / CORRUPT at open or migrate, or a
 * quick_check that does not answer 'ok') is deleted and rebuilt (`rebuilt: true`; the caller re-imports user data
 * from journal.db, §5.4; ids kept elsewhere are forgotten, forgetIndexIds). Any other error opening the index (I/O,
 * storage full, can't open, busy) rejects with a reportable error and leaves index.db as it is. A newer index is
 * opened read-only. OPFS without a usable sahpool (storage full, no sync access handles) runs in memory with the
 * `storage_unavailable` notice; only busy access handles reject with `poolBusy` (another tab).
 */
export async function openDatabases(o = {}) {
  const sqlite3 = o.sqlite3 || (await loadSqlite());
  const sql = o.sql || (await loadSchemaSql());
  let vfs = o.vfs || 'sahpool';
  const notices = [];
  let pool = null;
  const out0 = {};
  if (o.pool) pool = o.pool;                // tests: a pool installed by the caller
  else if (vfs === 'sahpool') {
    if (!(await opfsUsable())) { vfs = 'memory'; notices.push('private_window'); }
    else {
      try { pool = (await installPool(sqlite3, { retrySec: o.retrySec ?? 10, signal: o.signal })); } catch (e) {
        if (e.poolBusy || (e && e.code === ERR.CANCELLED)) throw e;
        // OPFS is there but the pool cannot be made (storage full, no sync access handles): run in memory and say so
        vfs = 'memory';
        notices.push('storage_unavailable');
        out0.storageError = { code: e.code || ERR.INTERNAL, message: String(e.message || e) };
      }
    }
  }
  const openRaw = (file) => (pool ? new pool.OpfsSAHPoolDb(file) : new sqlite3.oo1.DB(':memory:', 'c'));
  if (pool) vfs = 'sahpool';
  const out = { sqlite3, vfs, pool, notices, rebuilt: false, readonly: false, ...out0 };

  // journal first: it holds the user-data copy needed to rebuild the index
  const jraw = openRaw(FILES.journal);
  applyPragmas(jraw, PRAGMAS.journal);
  migrate(jraw, sql.journal);
  out.journal = new Db(jraw, { name: 'journal', sqlite3 });

  const tryIndex = () => {
    const raw = openRaw(FILES.index);
    try {
      applyPragmas(raw, PRAGMAS.index);
      raw.selectValue('SELECT count(*) FROM sqlite_master');
      const m = migrate(raw, sql.schema, { fts: true });
      if (!quickCheck(raw)) throw Object.assign(new Error('database disk image is malformed (quick_check)'), { resultCode: 11 });
      if (m.readonly) raw.exec('PRAGMA query_only = 1');
      return { raw, readonly: m.readonly };
    } catch (e) {
      try { raw.close(); } catch { /* gone */ }
      throw e;
    }
  };
  let idx;
  try { idx = tryIndex(); } catch (e) {
    const err = dbError(e);
    if (!err.corrupt) {
      // §5.4: only a damaged index (NOTADB / CORRUPT, or quick_check not 'ok') is dropped. Anything else (I/O error,
      // storage full, can't open, busy) is a startup error: report it and leave index.db alone for the next try.
      try { out.journal.close(); } catch { /* closed */ }
      if (pool && !o.pool) { try { pool.pauseVfs(); } catch { /* files still open */ } }
      const fail = err.code === ERR.INTERNAL
        ? new SiftError(ERR.INTERNAL, `Sift could not open its index: ${err.message}`, { reason: 'index_open', sqlite: err.message })
        : new SiftError(err.code, err.message, { ...(err.details || {}), reason: 'index_open' });
      fail.cause = e;
      throw fail;
    }
    // damaged: the index is a cache - drop it and rebuild (§5.4)
    if (pool) { try { pool.unlink(FILES.index); } catch { /* not there */ } }
    out.rebuilt = true;
    out.rebuildReason = String((e && e.message) || e);
    notices.push('index_rebuilt');
    idx = tryIndex();
  }
  out.readonly = idx.readonly;
  if (idx.readonly) notices.push('readonly_index');
  out.index = new Db(idx.raw, { name: 'index', sqlite3, readonly: idx.readonly });

  let traw;
  try {
    traw = openRaw(FILES.thumbs);
    applyPragmas(traw, PRAGMAS.thumbs);
    traw.exec(THUMBS_SQL);
  } catch {
    if (pool) { try { traw && traw.close(); pool.unlink(FILES.thumbs); } catch { /* gone */ } }
    traw = openRaw(FILES.thumbs);
    applyPragmas(traw, PRAGMAS.thumbs);
    traw.exec(THUMBS_SQL);
  }
  out.thumbs = new Db(traw, { name: 'thumbs', sqlite3 });
  if (out.rebuilt) forgetIndexIds(out);

  out.exportIndex = () => {
    if (pool) return pool.exportFile(FILES.index);
    return sqlite3.capi.sqlite3_js_db_export(out.index.raw);
  };
  /** Close all three; pause the VFS (releases the sync access handles for another tab) unless {pause:false}. */
  out.close = ({ pause = true } = {}) => {
    for (const k of ['thumbs', 'index', 'journal']) if (out[k]) { try { out[k].close(); } catch { /* closed */ } out[k] = null; }
    if (pool && pause) { try { pool.pauseVfs(); } catch { /* files still open */ } }
  };
  return out;
}
