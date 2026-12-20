// Browser-engine review fixes, Node side (sqlite-wasm in memory, the real db/writer/scheduler/fs/render/journal
// modules and the real OCR stage with fakes):
//   W2  only a damaged index is rebuilt; I/O, quota and other open errors are startup errors that leave index.db alone
//   W3  an index rebuild forgets ids kept outside the index (thumbs, journal); render checks the row before a cache hit
//   W4  OCR of scanned PDF pages never drops a page whose render failed
//   W5  a result the writer cannot apply does not leave its row 'running'
//   W6  only busy access handles count as "another tab"; other pool failures fall back to memory with a notice
//   W7  folder scans wait while an organize batch changes the root
import { test, expect } from 'playwright/test';
import { memoryDbs, coreDeps, sharedData, fakeStage, mod, addRoot, loadSqlite, SQL, sleep, until } from './_node.mjs';

let D; let W; let S; let F; let R; let J; let RC; let OCR; let deps; let shared; let dbs;
test.beforeAll(async () => {
  [D, W, S, F, R, J, RC, OCR] = await Promise.all(['db', 'writer', 'scheduler', 'fs', 'render', 'organize/journal', 'organize/recovery', 'stages/ocr']
    .map((m) => mod(`engine/web/${m}.js`)));
  deps = await coreDeps();
  shared = sharedData();
});
test.beforeEach(async () => { dbs = await memoryDbs(); });
test.afterEach(() => dbs.close());

const sqliteErr = (msg, rc) => Object.assign(new Error(msg), { resultCode: rc });

/**
 * A stand-in for the sahpool utility: every file opens as a fresh in-memory database; `faults[file]` makes the first
 * `times` opens of that file throw `err()` on the first statement starting with `on` (or answer quick_check with a
 * problem when on === 'quick_check').
 */
function fakePool(sqlite3, faults = {}) {
  const unlinked = [];
  const opened = [];
  function OpfsSAHPoolDb(file) {
    const raw = new sqlite3.oo1.DB(':memory:', 'c');
    opened.push(file);
    const f = faults[file];
    if (f && f.times > 0) {
      f.times--;
      if (f.on === 'quick_check') {
        const sv = raw.selectValues.bind(raw);
        raw.selectValues = (sql, ...a) => (/quick_check/.test(sql) ? ['*** in database main ***', 'Page 5: btreeInitPage() returns error code 11'] : sv(sql, ...a));
      } else {
        const exec = raw.exec.bind(raw);
        let armed = true;
        raw.exec = (sql, ...a) => {
          if (armed && typeof sql === 'string' && sql.startsWith(f.on)) { armed = false; throw f.err(); }
          return exec(sql, ...a);
        };
      }
    }
    return raw;
  }
  return { OpfsSAHPoolDb, unlink: (n) => { unlinked.push(n); }, pauseVfs() {}, exportFile() { return new Uint8Array(); }, unlinked, opened };
}

// ------------------------------------------------------------------ W2
test('W2: an I/O error or a full storage while opening the index is a startup error; index.db is never dropped', async () => {
  const sqlite3 = await loadSqlite();
  for (const [err, code] of [
    [() => sqliteErr('SQLITE_IOERR: disk I/O error', 10), 'E_INTERNAL'],
    [() => sqliteErr('SQLITE_FULL: database or disk is full', 13), 'E_QUOTA'],
    [() => sqliteErr('SQLITE_CANTOPEN: unable to open database file', 14), 'E_INTERNAL'],
    [() => sqliteErr('SQLITE_BUSY: database is locked', 5), 'E_INTERNAL'],
  ]) {
    const pool = fakePool(sqlite3, { '/index.db': { on: 'PRAGMA journal_mode', times: 1, err } });
    let thrown = null;
    try { await D.openDatabases({ sqlite3, sql: SQL(), pool }); } catch (e) { thrown = e; }
    expect(thrown, code).not.toBe(null);
    expect(thrown.code).toBe(code);
    expect(thrown.details.reason).toBe('index_open');
    expect(pool.unlinked).toEqual([]);
  }
});

test('W2: a damaged index (NOTADB / CORRUPT, or quick_check not ok) is rebuilt', async () => {
  const sqlite3 = await loadSqlite();
  for (const fault of [
    { on: 'PRAGMA journal_mode', err: () => sqliteErr('SQLITE_NOTADB: file is not a database', 26) },
    { on: 'PRAGMA journal_mode', err: () => sqliteErr('SQLITE_CORRUPT: database disk image is malformed', 11) },
    { on: 'quick_check' },
  ]) {
    const pool = fakePool(sqlite3, { '/index.db': { ...fault, times: 1 } });
    const out = await D.openDatabases({ sqlite3, sql: SQL(), pool });
    expect(out.rebuilt).toBe(true);
    expect(out.notices).toContain('index_rebuilt');
    expect(pool.unlinked).toEqual(['/index.db']);
    expect(out.index.value('PRAGMA user_version')).toBe(1);
    out.close({ pause: false });
  }
  // a healthy index: no rebuild
  const pool = fakePool(sqlite3);
  const ok = await D.openDatabases({ sqlite3, sql: SQL(), pool });
  expect([ok.rebuilt, pool.unlinked]).toEqual([false, []]);
  ok.close({ pause: false });
});

// ------------------------------------------------------------------ W6
test('W6: only busy access handles are pool_busy; quota and missing APIs fail at once and open in memory with a notice', async () => {
  const sqlite3 = await loadSqlite();
  const failing = (mk) => ({ ...sqlite3, installOpfsSAHPoolVfs: async () => { throw mk(); } });
  // busy: retried until the deadline, then pool_busy
  let t0 = Date.now();
  const busy = await D.installPool(failing(() => new DOMException('Access Handles cannot be created if there is another open Access Handle or Writable stream associated with the same file.', 'NoModificationAllowedError')), { retrySec: 0.6 }).catch((e) => e);
  expect(busy.poolBusy).toBe(true);
  expect(busy.code).toBe('E_CONFLICT');
  expect(Date.now() - t0).toBeGreaterThanOrEqual(250);
  // quota / missing sync access handles: not busy, no 10 s wait
  for (const [mk, code] of [
    [() => new DOMException('The operation failed because it would cause the application to exceed its storage quota.', 'QuotaExceededError'), 'E_QUOTA'],
    [() => new Error('Missing required OPFS APIs.'), 'E_INTERNAL'],
  ]) {
    t0 = Date.now();
    const e = await D.installPool(failing(mk), { retrySec: 5 }).catch((x) => x);
    expect(e.poolBusy).toBe(false);
    expect(e.code).toBe(code);
    expect(Date.now() - t0).toBeLessThan(1000);
  }
  // openDatabases: OPFS is there (getDirectory works) but the pool cannot be made -> memory + storage_unavailable
  const nav = globalThis.navigator;
  const hadStorage = Object.getOwnPropertyDescriptor(nav, 'storage');
  const hadFFH = globalThis.FileSystemFileHandle;
  Object.defineProperty(nav, 'storage', { configurable: true, value: { getDirectory: async () => ({}) } });
  globalThis.FileSystemFileHandle = function FileSystemFileHandle() {};
  try {
    const out = await D.openDatabases({ sqlite3: failing(() => new DOMException('quota', 'QuotaExceededError')), sql: SQL(), retrySec: 5 });
    expect(out.vfs).toBe('memory');
    expect(out.notices).toEqual(['storage_unavailable']);
    expect(out.storageError.code).toBe('E_QUOTA');
    out.close();
    const e = await D.openDatabases({ sqlite3: failing(() => new DOMException('busy', 'NoModificationAllowedError')), sql: SQL(), retrySec: 0.3 }).catch((x) => x);
    expect(e.poolBusy).toBe(true);
  } finally {
    if (hadStorage) Object.defineProperty(nav, 'storage', hadStorage); else delete nav.storage;
    if (hadFFH === undefined) delete globalThis.FileSystemFileHandle; else globalThis.FileSystemFileHandle = hadFFH;
  }
});

// ------------------------------------------------------------------ W3
test('W3: render checks the file row before a cache hit (names-only, wrong kind, gone never get a cached image)', async () => {
  const db = dbs.index;
  const repo = W.createRepo({ deps, shared });
  const root = addRoot(db);
  const a = repo.upsertFile(db, { root_id: root, rel_path: 'a.jpg', path: '/Docs/a.jpg', name: 'a.jpg', kind: 'image', size: 5, mtime: 1 });
  let renders = 0;
  const extract = { renderThumb: async () => { renders++; return { mime: 'image/webp', bytes: new Uint8Array([1, 2, 3]) }; }, renderPage: async () => null };
  const r = R.createRender({ thumbs: dbs.thumbs, db, fs: { getFile: async () => new Blob(['x']) }, extract, waitSec: 2 });
  expect((await r.render(a, 's256')).mime).toBe('image/webp');
  expect(r.cached(a, 's256')).not.toBe(null);
  // the same id now names a names-only file, then a plain document, then nothing (e.g. after an index rebuild)
  db.run('UPDATE files SET sensitivity = 1 WHERE id = ?', [a]);
  expect(await r.render(a, 's256')).toBe(null);
  db.run("UPDATE files SET sensitivity = 0, kind = 'text' WHERE id = ?", [a]);
  expect(await r.render(a, 's256')).toBe(null);
  db.run("UPDATE files SET kind = 'image', status = 'missing' WHERE id = ?", [a]);
  expect(await r.render(a, 's256')).toBe(null);
  db.run("UPDATE files SET status = 'ok' WHERE id = ?", [a]);
  expect((await r.render(a, 's256')).mime).toBe('image/webp');
  expect(renders).toBe(1);                                         // the cache still serves the file it belongs to
});

test('W3: an index rebuild empties thumbs and drops journal root/file ids; the folder re-added re-attaches its batches', async () => {
  const sqlite3 = await loadSqlite();
  const pool = fakePool(sqlite3, { '/index.db': { on: 'PRAGMA journal_mode', times: 1, err: () => sqliteErr('SQLITE_NOTADB: file is not a database', 26) } });
  const opened = await D.openDatabases({ sqlite3, sql: SQL(), pool });
  expect(opened.rebuilt).toBe(true);
  opened.close({ pause: false });

  // what openDatabases does on a rebuild, on databases that hold data from before it
  const journal = J.createJournal(dbs.journal, { now: () => 1000 });
  const B1 = '01JABCDEFGHJKMNPQRSTVWXYZ0';
  journal.insertBatch({ id: B1, op: 'dedupe', planHash: 'h', title: 'Remove 1 duplicate', rootId: 3, state: 'applying' }, [
    { seq: 1, kind: 'trash', fileId: 5, src: 'b copy.jpg', resultPath: '_Sift Trash/x/b copy.jpg', state: 'done',
      pre: { size: 1, keep: { id: 4, rootId: 3, rel: 'b.jpg', sameRoot: true } } },
  ]);
  dbs.thumbs.run('INSERT INTO thumbs(file_id, variant, mime, bytes, at) VALUES (5, ?, ?, ?, 0)', ['s256', 'image/webp', new Uint8Array([9])]);
  D.forgetIndexIds(dbs);
  expect(dbs.thumbs.value('SELECT count(*) FROM thumbs')).toBe(0);
  expect(journal.batchRow(B1).root_id).toBe(null);
  const op = journal.ops(B1)[0];
  expect(op.fileId).toBe(null);
  expect(op.pre.keep).toMatchObject({ id: null, rootId: null, rel: 'b.jpg' });

  // the rebuilt index hands out the same ids to other files: recovery must not move whatever row is id 5 now
  const db = dbs.index;
  const repo = W.createRepo({ deps, shared });
  const writer = W.createWriter({ db, constants: shared.constants });
  const other = addRoot(db, 'Other');
  for (let i = 0; i < 6; i++) repo.upsertFile(db, { root_id: other, rel_path: `o${i}.txt`, path: `/Other/o${i}.txt`, name: `o${i}.txt`, kind: 'text', size: 1, mtime: 1 });
  const env = { journal, writer, repo, roots: { row: (id) => { const r = db.get('SELECT * FROM roots WHERE id = ?', [id]); if (!r) throw new Error('no root'); return r; } } };
  await RC.fixIndex(env, journal.batchRow(B1));
  expect(db.all('SELECT rel_path, status FROM files ORDER BY id').map((r) => r.rel_path)).toEqual(['o0.txt', 'o1.txt', 'o2.txt', 'o3.txt', 'o4.txt', 'o5.txt']);

  // the folder is added again (root id 7): its `_Sift Trash/journal/<id>.json` re-attaches the batch
  const doc = journal.exportDoc(B1, 'Photos');
  expect(journal.importDoc(doc, 7)).toBe(true);
  expect(journal.batchRow(B1).root_id).toBe(7);
  expect(journal.ops(B1)[0].pre.keep).toMatchObject({ id: null, rootId: 7 });
  expect(journal.importDoc(doc, 8)).toBe(false);                   // attached once; another root cannot take it
  expect(journal.batchRow(B1).root_id).toBe(7);
});

// ------------------------------------------------------------------ W4
function ocrCtx({ pages, lastAttempt = false }) {
  const calls = [];
  return {
    calls,
    getFile: async () => new Blob(['%PDF']),
    signal: null,
    lastAttempt,
    extract: { renderPage: async (blob, info, p) => { calls.push(p); return pages[p] === false ? null : { mime: 'image/png', bytes: new Uint8Array([p]) }; } },
    ml: { ocr: async (bmp) => ({ lines: [{ text: `words on page ${bmp.page}`, conf: 90, box: [0, 0, 1, 1] }] }) },
  };
}

test('W4: OCR of scanned pages: a page that could not be rendered makes the task a retried error, never a silent gap', async () => {
  const had = globalThis.createImageBitmap;
  globalThis.createImageBitmap = async (blob) => ({ page: new Uint8Array(await blob.arrayBuffer())[0], width: 2000, height: 2600, close() {} });
  try {
    const file = { id: 1, name: 'scan.pdf', ext: 'pdf', kind: 'pdf', pages: 3, size: 10, sensitivity: 0, status: 'ok' };
    // every page fails (pdf.js did not load, the worker crashed): an error, retried, on every attempt
    for (const lastAttempt of [false, true]) {
      const all = await OCR.stage.run(file, ocrCtx({ pages: { 1: false, 2: false, 3: false }, lastAttempt }), { pages: [1, 2, 3] });
      expect(all.error).toMatchObject({ code: 'E_INTERNAL', retry: true });
      expect(all.doc).toBeUndefined();
    }
    // one page timed out: retried; only the last attempt keeps the pages that rendered
    const some = await OCR.stage.run(file, ocrCtx({ pages: { 2: false } }), { pages: [1, 2, 3] });
    expect(some.error).toMatchObject({ code: 'E_INTERNAL', retry: true });
    expect(some.error.message).toContain('1 of 3 pages');
    const last = await OCR.stage.run(file, ocrCtx({ pages: { 2: false }, lastAttempt: true }), { pages: [1, 2, 3] });
    expect(last.error).toBeUndefined();
    expect(last.doc.ocr).toContain('words on page 1');
    expect(last.doc.ocr).toContain('words on page 3');
    // every page rendered: the full text
    const ok = await OCR.stage.run(file, ocrCtx({ pages: {} }), { pages: [1, 2, 3] });
    expect(ok.doc.ocr.split('\n').filter(Boolean)).toHaveLength(3);
  } finally { if (had === undefined) delete globalThis.createImageBitmap; else globalThis.createImageBitmap = had; }
});

// ------------------------------------------------------------------ W5
function schedSetup({ stages, failApply = 0, failCode = 'E_QUOTA', sweepMs } = {}) {
  const db = dbs.index;
  const repo0 = W.createRepo({ deps, shared, stages, isModelReady: () => true, isRootLive: () => true });
  let fails = failApply;
  const repo = { ...repo0, applyResult: (d, ...a) => {
    if (fails > 0) { fails--; throw Object.assign(new Error('The browser storage for Sift is full.'), { code: failCode }); }
    return repo0.applyResult(d, ...a);
  } };
  const writer = W.createWriter({ db, constants: shared.constants });
  const scheduler = S.createScheduler({ db, writer, repo, stages, constants: shared.constants, isModelReady: () => true, swControlled: true,
    emit: () => {}, sweepMs, ctxFor: (file, t, signal) => ({ getFile: async () => new Blob(['x']), signal, settings: {} }) });
  const root = addRoot(db);
  const file = (rel) => repo0.upsertFile(db, { root_id: root, rel_path: rel, path: `/Docs/${rel}`, name: rel, kind: 'text', size: 1, mtime: 1 });
  return { db, repo: repo0, writer, scheduler, file };
}

test('W5: a result the writer cannot apply (storage full) puts the row back to queued with backoff, not running', async () => {
  const stages = [fakeStage('meta', { run: async () => ({ files: { lang: null } }) })];
  const { db, repo, scheduler, file } = schedSetup({ stages, failApply: 1 });
  const a = file('a.txt');
  repo.enqueue(db, a, { meta: 1 });
  scheduler.start();
  await until(() => db.get("SELECT state, error FROM tasks WHERE file_id = ? AND stage = 'meta'", [a]).error === 'E_QUOTA');
  const row = db.get("SELECT state, attempts, not_before FROM tasks WHERE file_id = ? AND stage = 'meta'", [a]);
  expect(row.state).toBe(0);
  expect(row.attempts).toBe(0);                                    // storage full is not the file's fault
  expect(row.not_before).toBeGreaterThan(Date.now() / 1000);
  expect(scheduler.status().stages.meta.running).toBe(0);
  // space freed, backoff over: it runs and is done
  db.run("UPDATE tasks SET not_before = 0 WHERE file_id = ? AND stage = 'meta'", [a]);
  scheduler.wake(0);
  await until(() => db.value("SELECT state FROM tasks WHERE file_id = ? AND stage = 'meta'", [a]) === 2);
  scheduler.stop();
});

test('W5: other write errors count as attempts and end failed; rows left running that no lane runs are swept back', async () => {
  const stages = [fakeStage('meta', { run: async () => ({}) })];
  const { db, repo, scheduler, file } = schedSetup({ stages, failApply: 10, failCode: 'E_INTERNAL', sweepMs: 50 });
  const a = file('a.txt');
  repo.enqueue(db, a, { meta: 1 });
  scheduler.start();
  await until(() => db.value("SELECT attempts FROM tasks WHERE file_id = ? AND stage = 'meta'", [a]) === 1);
  expect(db.value("SELECT state FROM tasks WHERE file_id = ? AND stage = 'meta'", [a])).toBe(0);
  for (let i = 0; i < 2; i++) {
    db.run("UPDATE tasks SET not_before = 0 WHERE file_id = ? AND stage = 'meta'", [a]);
    scheduler.wake(0);
    await until(() => db.value("SELECT attempts FROM tasks WHERE file_id = ? AND stage = 'meta'", [a]) === i + 2);
  }
  expect(db.get("SELECT state, error FROM tasks WHERE file_id = ? AND stage = 'meta'", [a])).toEqual({ state: 3, error: 'E_INTERNAL' });
  // a row stuck in state 1 with nothing running it (e.g. the requeue itself could not be written) is swept back
  const b = file('b.txt');
  repo.enqueue(db, b, { meta: 1 });
  db.run("UPDATE tasks SET state = 1, not_before = ? WHERE file_id = ? AND stage = 'meta'", [Date.now() / 1000 + 3600, b]);
  await until(() => db.value("SELECT state FROM tasks WHERE file_id = ? AND stage = 'meta'", [b]) === 0, 3000);
  scheduler.stop();
});

// ------------------------------------------------------------------ W7
/** A fake directory handle over a live {name: body | subtree} object; `gate` (a promise) holds every listing. */
function dirHandle(name, tree, gate = { p: null }) {
  const fileHandle = (n) => ({ kind: 'file', name: n, async getFile() { return new File([tree[n]], n, { lastModified: 1700000000000 }); } });
  return {
    kind: 'directory', name,
    async queryPermission() { return 'granted'; },
    async *entries() {
      if (gate.p) await gate.p;
      for (const [k, v] of Object.entries(tree)) yield [k, typeof v === 'string' ? fileHandle(k) : dirHandle(k, v, gate)];
    },
    keys() { const it = this.entries(); return { next: async () => { const r = await it.next(); return r.done ? r : { done: false, value: r.value[0] }; }, return: async () => ({ done: true }) }; },
    async getDirectoryHandle(n) { if (typeof tree[n] !== 'object') throw Object.assign(new Error('nf'), { name: 'NotFoundError' }); return dirHandle(n, tree[n], gate); },
    async getFileHandle(n) { if (typeof tree[n] !== 'string') throw Object.assign(new Error('nf'), { name: 'NotFoundError' }); return fileHandle(n); },
    async isSameEntry(o) { return o === this; },
    async resolve() { return null; },
  };
}

function mkFs() {
  const db = dbs.index;
  const repo = W.createRepo({ deps, shared });
  const writer = W.createWriter({ db, constants: shared.constants });
  const store = new Map();
  const idb = { get: async (s, k) => store.get(`${s}:${k}`), put: async (s, k, v) => { store.set(`${s}:${k}`, v); }, delete: async (s, k) => { store.delete(`${s}:${k}`); } };
  const fs = F.createFs({ db, writer, repo, deps, shared, idb, emit: () => {}, settings: () => ({ 'privacy.sensitiveDefaults': true }), notice: () => {} });
  return { db, repo, writer, fs };
}

test('W7: scans of a root wait while an organize batch changes it; a walk caught mid-batch is discarded; one rescan after', async () => {
  const tree = { 'a.txt': 'alpha', 'b.txt': 'bravo', '2024': {} };
  const gate = { p: null };
  const { db, writer, repo, fs } = mkFs();
  const root = (await fs.addRoot({ source: 'handle', handle: dirHandle('Docs', tree, gate) })).id;
  await fs.idle();
  const idOf = (rel) => db.value('SELECT id FROM files WHERE rel_path = ?', [rel]);
  expect(idOf('a.txt')).toBeTruthy();
  // a walk is under way (held at the gate) when the batch starts
  let open; gate.p = new Promise((r) => { open = r; });
  await fs.rescan(root);
  await sleep(20);
  const release = fs.hold(root);
  // the batch moves a.txt into 2024/ and records it in the index (executor); the walk then lists the old tree
  const aId = idOf('a.txt');
  await writer.submit((d) => repo.moveFileRow(d, aId, root, '2024/a.txt', '/Docs/2024/a.txt', 'ok'));
  tree['new.txt'] = 'made by the user meanwhile';
  open(); gate.p = null;
  await sleep(100);
  // observer events during the batch: queued, not run
  await fs.rescan(root);
  await fs.idle();                                                 // held scans do not keep idle() waiting
  await sleep(100);
  expect(db.get('SELECT rel_path, status FROM files WHERE id = ?', [aId])).toEqual({ rel_path: '2024/a.txt', status: 'ok' });
  expect(idOf('new.txt')).toBe(undefined);                         // nothing was diffed while held
  // the disk catches up with the batch, the batch ends: one rescan runs
  tree['2024']['a.txt'] = tree['a.txt'];
  delete tree['a.txt'];
  release();
  release();                                                       // idempotent
  await until(async () => { await fs.idle(); return Boolean(idOf('new.txt')); }, 3000);
  expect(db.get('SELECT rel_path, status FROM files WHERE id = ?', [aId])).toEqual({ rel_path: '2024/a.txt', status: 'ok' });
  expect(db.value("SELECT count(*) FROM files WHERE status <> 'ok'")).toBe(0);
  expect(db.value('SELECT state FROM roots WHERE id = ?', [root])).toBe('ok');
  fs.close();
});
