// Stored titles worked out again after an update (engine/web/retitle.js): the real writer, derive code and search over
// sqlite-wasm in memory. No browser, no files, no network: neither exists here. The leader's start-up call:
// retitle-leader.spec.mjs. Mac twin: tests/py/pipeline/test_retitle.py. Every password is invented. Owner: TITLES.
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { test, before, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { ROOT, addRoot, coreDeps, fakeStage, memoryDbs, mod, sharedData } from './_node.mjs';

const NOW = 1797700000;
const SECRET = 'lighthouse4821';
const LINE = `WiFi Password: ${SECRET}`;
const EMBED = 'potion-base-8M@bf8b0566';

let W; let R; let F; let deps; let shared; let dbs; let db;
before(async () => {
  [W, R] = await Promise.all(['writer', 'retitle'].map((m) => mod(`engine/web/${m}.js`)));
  F = await mod('engine/core/search_flow.js');
  deps = await coreDeps();
  shared = sharedData();
});
beforeEach(async () => { dbs = await memoryDbs(); db = dbs.index; });
afterEach(() => dbs.close());

/** A session of the engine over the index: repo + writer; derived = the file ids derived in it. */
function session({ derive = deps.derive, ...writerOpts } = {}) {
  const s = { derived: [], userWrites: 0 };
  s.repo = W.createRepo({ deps: { ...deps, derive: (f, ...rest) => { s.derived.push(f.id); return derive(f, ...rest); } }, shared,
    now: () => NOW, stages: [fakeStage('embed', { requires: ['meta'], priority: 8 })], onUserData: () => { s.userWrites++; } });
  s.writer = W.createWriter({ db, constants: shared.constants, ...writerOpts });
  s.refresh = (o = {}) => R.refreshTitles({ db, repo: s.repo, writer: s.writer }, { startMs: 0, ...o });
  return s;
}

const col = (id, c) => db.value(`SELECT ${c} FROM files WHERE id = ?`, [id]);
const docTitle = (id) => db.value('SELECT title FROM doc_text WHERE file_id = ?', [id]);
const inTitle = (table, word) => db.all(`SELECT rowid AS id FROM ${table} WHERE ${table} MATCH ?`, [`title:"${word}"`]).map((r) => r.id);
const mark = () => JSON.parse(db.value('SELECT value FROM settings WHERE key = ?', [R.KEY]) ?? 'null');
const search = (q) => F.runSearch({ all: (sql, p) => db.all(sql, p || []), check() {} }, q, {}, NOW, shared);
const task = (id) => db.get("SELECT state FROM tasks WHERE file_id = ? AND stage = 'embed'", [id])?.state;

/** A photo as the first release left it: its text, and the password in its stored title. */
function oldPhoto(repo, root, name, { line = LINE, title = line, ...cols } = {}) {
  const id = repo.upsertFile(db, { root_id: root, rel_path: name, path: `/Docs/${root}/${name}`, name, ext: 'jpg', kind: 'image', size: 9, mtime: 1709474520, ...cols });
  if (cols.sensitivity !== 1) {
    repo.setDoc(db, id, { ocr: line });
    repo.setSegments(db, id, 'ocr', [{ char_start: 0, char_end: line.length, box: [0.1, 0.1, 0.8, 0.2] }]);
  }
  setOld(id, title);
  return id;
}
function setOld(id, title) {
  db.run('UPDATE files SET smart_title = ? WHERE id = ?', [title, id]);
  db.run('UPDATE doc_text SET title = ? WHERE file_id = ?', [title, id]);
}
function vector(id, c, model = EMBED) {
  db.run('INSERT INTO embeddings(file_id, col, char_start, char_end, model, vec) VALUES (?, ?, 0, 0, ?, ?)', [id, c, model, new Uint8Array(4)]);
}
function finished(id, ...stages) {
  for (const s of stages) {
    db.run('INSERT INTO tasks(file_id, stage, state, priority, updated_at) VALUES (?, ?, 2, 2, 0) ON CONFLICT(file_id, stage) DO UPDATE SET state = 2', [id, s]);
  }
}

test('1. a stored title with a password is replaced everywhere; the text of the photo stays searchable', async () => {
  const s = session();
  const id = oldPhoto(s.repo, addRoot(db), 'IMG_4821.jpg');
  for (const c of ['title', 'ocr']) vector(id, c);
  vector(id, 'image', 'clip');
  finished(id, 'embed');
  assert.deepEqual([inTitle('fts_docs', SECRET), inTitle('fts_names', SECRET)], [[id], [id]]);
  assert.equal(search(SECRET).hits[0].smartTitle, LINE);
  s.repo.takeChanges();

  const r = await s.refresh();
  assert.deepEqual([r.files, r.changed, r.skipped], [1, 1, 0]);
  assert.equal(col(id, 'smart_title'), 'Wi-Fi password card');
  assert.equal(docTitle(id), 'Wi-Fi password card');
  assert.deepEqual([inTitle('fts_docs', SECRET), inTitle('fts_names', SECRET), inTitle('fts_names', 'house48')], [[], [], []]);
  for (const t of ['fts_docs', 'fts_names']) db.exec(`INSERT INTO ${t}(${t}, rank) VALUES ('integrity-check', 1)`);
  const hits = search(SECRET).hits;
  assert.deepEqual(hits.map((h) => h.id), [id]);                      // found by the text in the photo ...
  assert.equal(hits[0].reason.kind, 'photo_text');                            // ... which says so
  assert.equal(hits[0].smartTitle, 'Wi-Fi password card');
  assert.equal(search(`title:${SECRET}`).hits.length, 0);
  assert.ok(!JSON.stringify(F.runHome({ all: (q, p) => db.all(q, p || []), check() {} }, NOW, shared).recent).includes(SECRET));
  // the title's vector is gone, the others stay, and the file is embedded again
  assert.deepEqual(db.all('SELECT col FROM embeddings ORDER BY id').map((x) => x.col), ['ocr', 'image']);
  assert.equal(task(id), 0);
  assert.deepEqual(s.repo.takeChanges().changed, [id]);                // open pages and search providers hear of it
});

test('2. once per title-rule version: a second start does nothing, a raised version runs again', async () => {
  let s = session();
  const id = oldPhoto(s.repo, addRoot(db), 'IMG_1.jpg');
  s = session();
  await s.refresh();
  assert.deepEqual(s.derived, [id]);
  assert.deepEqual(mark(), { rules: R.TITLE_RULES, done: true });
  setOld(id, LINE);
  s = session();
  assert.equal(await s.refresh(), null);
  assert.deepEqual(s.derived, []);
  s.repo.setSetting(db, R.KEY, { rules: R.TITLE_RULES - 1, done: true });          // finished under the rules before these
  await s.refresh();
  assert.equal(col(id, 'smart_title'), 'Wi-Fi password card');
  s.repo.setSetting(db, R.KEY, { rules: R.TITLE_RULES, after: 'x' });               // a damaged mark starts over
  assert.deepEqual(R.pendingTitles(db, s.repo), { rules: R.TITLE_RULES, after: 0, upTo: id });
});

test('2. closed in the middle: the next start goes on from there, no file is done twice', async () => {
  let s = session();
  const root = addRoot(db);
  const ids = Array.from({ length: 240 }, (_, i) => oldPhoto(s.repo, root, `IMG_${1000 + i}.jpg`));
  s = session({ onCommit: () => { if (s.derived.length > 0) s.writer.close(); } });
  await assert.rejects(s.refresh(), (e) => e.code === 'E_CANCELLED');
  const first = s.derived;
  assert.ok(first.length > 0 && first.length < ids.length, String(first.length));
  assert.deepEqual(mark(), { rules: R.TITLE_RULES, after: first.at(-1), upTo: ids.at(-1) });
  // a file added after the update has a current title: it is not derived again
  const later = oldPhoto(session().repo, root, 'IMG_9999.jpg');
  s = session();
  await s.refresh();
  assert.deepEqual([...first, ...s.derived], ids);
  assert.ok(!s.derived.includes(later));
  assert.equal(db.value("SELECT count(*) FROM files WHERE smart_title LIKE '%lighthouse%' AND id <> ?", [later]), 0);
  assert.equal(mark().done, true);
});

test('2. a fresh index gets the mark and no work, also for the files added right after', async () => {
  const s = session();
  const running = s.refresh();
  const root = addRoot(db);
  const id = s.repo.upsertFile(db, { root_id: root, rel_path: 'a.txt', path: '/Docs/a.txt', name: 'a.txt', ext: 'txt', kind: 'text', size: 1, mtime: 1 });
  s.derived.length = 0;
  assert.equal((await running).files, 0);
  assert.deepEqual(s.derived, []);
  assert.deepEqual(mark(), { rules: R.TITLE_RULES, done: true });
  assert.ok(id > 0);
  assert.equal(await session().refresh(), null);
});

test('2. a read-only index is left alone', async () => {
  const s = session();
  oldPhoto(s.repo, addRoot(db), 'IMG_1.jpg');
  assert.equal(await R.refreshTitles({ db, repo: s.repo, writer: s.writer, readonly: true }), null);
  assert.equal(mark(), null);
});

test('3. files that cannot be read now are refreshed too, from stored text only', async (t) => {
  const s = session();
  const roots = ['handle', 'snapshot', 'handle'].map((k, i) => addRoot(db, `R${i}`, k));
  db.run("UPDATE roots SET state = 'needs_permission' WHERE id = ?", [roots[2]]);
  const ids = [oldPhoto(s.repo, roots[0], 'IMG_1.jpg', { status: 'offline' }), oldPhoto(s.repo, roots[1], 'IMG_2.jpg'),
    oldPhoto(s.repo, roots[2], 'IMG_3.jpg'), oldPhoto(s.repo, roots[0], 'IMG_4.jpg', { status: 'missing', missing_since: 5 })];
  for (const id of ids) {
    vector(id, 'title');
    finished(id, 'embed', 'ocr');
  }
  const fetched = t.mock.method(globalThis, 'fetch', async () => { throw new Error('no network'); });
  await s.refresh();
  assert.equal(fetched.mock.callCount(), 0);
  for (const id of ids) assert.equal(col(id, 'smart_title'), 'Wi-Fi password card');
  assert.deepEqual(ids.map((id) => col(id, 'status')), ['offline', 'ok', 'ok', 'missing']);
  assert.equal(db.value('SELECT count(*) FROM embeddings'), 0);
  assert.deepEqual(ids.map(task), [0, 0, 0, 0]);                       // embedded again when the file is back
  assert.equal(db.value("SELECT count(*) FROM tasks WHERE stage <> 'embed' AND state <> 2"), 0);      // nothing is read again
});

test('4. small batches through the writer, other jobs and searches come in between', async () => {
  const s = session();
  const root = addRoot(db);
  for (let i = 0; i < 100; i++) oldPhoto(s.repo, root, `IMG_${1000 + i}.jpg`);
  const running = s.refresh();
  let between = 0;
  let over = false;
  running.finally(() => { over = true; });
  while (!over) {
    s.writer.noteSearch();                                             // someone types all the time
    await s.writer.submit((d) => d.value('SELECT 1'), { urgent: true });
    if (!over && !mark()?.done) between++;
    await new Promise((r) => { setTimeout(r, 5); });
  }
  const r = await running;
  assert.equal(r.files, 100);
  assert.ok(r.batches >= 4 && between >= r.batches, `${r.batches} batches, ${between} jobs in between`);
});

test('4. one file the rules cannot handle is passed over; a full disk stops and is tried again', async () => {
  const bad = { id: 0, error: () => new TypeError('odd file') };
  let s = session();
  const root = addRoot(db);
  const ids = [1, 2, 3].map((i) => oldPhoto(s.repo, root, `IMG_${i}.jpg`));
  bad.id = ids[1];
  const derive = (f, ...rest) => { if (f.id === bad.id) throw bad.error(); return deps.derive(f, ...rest); };
  const { SiftError } = await mod('engine/contract.js');
  bad.error = () => new SiftError('E_QUOTA', 'full');
  s = session({ derive });
  await assert.rejects(s.refresh({ batchMs: 60000 }), (e) => e.code === 'E_QUOTA');      // one batch, however slow the machine
  assert.equal(mark(), null);
  assert.equal(col(ids[0], 'smart_title'), LINE);                      // the batch went back as a whole
  bad.error = () => new TypeError('odd file');
  const r = await session({ derive }).refresh();
  assert.deepEqual([r.files, r.changed, r.skipped], [3, 2, 1]);
  assert.deepEqual(ids.map((id) => col(id, 'smart_title')), ['Wi-Fi password card', LINE, 'Wi-Fi password card']);
});

test('5. names, tags, stars, saved searches and settings of the user are untouched', async () => {
  const s = session();
  const root = addRoot(db);
  // the user renamed one photo, with the password in the name: that is their choice
  const ids = [oldPhoto(s.repo, root, 'IMG_1.jpg'), oldPhoto(s.repo, root, `Router ${SECRET}.jpg`)];
  s.repo.tagFiles(db, ids, [`wifi ${SECRET}`, 'home']);
  s.repo.setFavorite(db, [ids[0]], true);
  s.repo.savedCreate(db, 'Mine', SECRET);
  s.repo.setSetting(db, 'ui.sort', 'newest');
  s.userWrites = 0;
  const mine = () => ({ files: db.all('SELECT id, root_id, rel_path, path, folder, name, name_key, favorite, sensitivity, status, first_seen FROM files ORDER BY id'),
    tags: db.all('SELECT * FROM tags'), fileTags: db.all('SELECT * FROM file_tags'), saved: db.all('SELECT * FROM saved_searches'),
    docs: db.all('SELECT file_id, name, tags, path, symbols, meta, content, ocr, transcript FROM doc_text'), segments: db.all('SELECT * FROM segments'),
    settings: db.all('SELECT * FROM settings WHERE key <> ?', [R.KEY]) });
  const was = mine();
  assert.equal((await s.refresh()).changed, 2);
  assert.deepEqual(mine(), was);
  assert.equal(s.userWrites, 0);
  assert.equal(col(ids[1], 'junk_name'), 0);                           // a name of the user's own is what is shown
});

test('6. a file hidden as sensitive stays names-only: no text, no vectors, no tasks', async () => {
  const s = session();
  const id = oldPhoto(s.repo, addRoot(db), 'IMG_1.jpg', { sensitivity: 1, title: 'Photo \u00b7 3 Mar 2024, 14:02' });
  await s.refresh();
  assert.equal(col(id, 'sensitivity'), 1);
  assert.equal(col(id, 'smart_title'), 'Photo \u00b7 3 Mar 2024');
  assert.equal(db.value('SELECT content || ocr || transcript FROM doc_text WHERE file_id = ?', [id]), '');
  assert.equal(db.value('SELECT count(*) FROM embeddings'), 0);
  assert.equal(db.value('SELECT count(*) FROM tasks'), 0);
});

test('both engines name the same rule version and settings row; neither module writes to a console', () => {
  const js = readFileSync(path.join(ROOT, 'site/app/engine/web/retitle.js'), 'utf8');
  const py = readFileSync(path.join(ROOT, 'mac/sift/pipeline/retitle.py'), 'utf8');
  assert.equal(Number(/^TITLE_RULES = (\d+)$/m.exec(py)[1]), R.TITLE_RULES);
  assert.equal(/^KEY = "([^"]+)"/m.exec(py)[1], R.KEY);
  assert.ok(!/console\./.test(js) && !/\bprint\(/.test(py));
});
