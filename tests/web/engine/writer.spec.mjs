// P07 writer (docs/SPEC.md §6.6, §6.7, §7.2, §7.3, §11.1): the repo port on sqlite-wasm with the real schema and the
// real core/derive.js, the "who enqueues what" rule, task transitions, offsets, and the adaptive write queue.
// Node-side (no browser): sqlite-wasm in-memory.
import { test, expect } from 'playwright/test';
import { memoryDbs, coreDeps, sharedData, fakeStage, mod, addRoot, sleep } from './_node.mjs';

let W; let dbs; let deps; let shared;
test.beforeAll(async () => { W = await mod('engine/web/writer.js'); deps = await coreDeps(); shared = sharedData(); });
test.beforeEach(async () => { dbs = await memoryDbs(); });
test.afterEach(() => dbs.close());

function repoWith(o = {}) {
  return W.createRepo({ deps, shared, now: () => 1797700000, ...o });
}
function newFile(repo, db, rootId, rel, extra = {}) {
  const name = rel.split('/').pop();
  return repo.upsertFile(db, { root_id: rootId, rel_path: rel, path: `/Docs/${rel}`, name, ext: name.includes('.') ? name.split('.').pop() : '',
    kind: 'text', size: 10, mtime: 1797000000, ...extra });
}
const task = (db, id, stage) => db.get('SELECT * FROM tasks WHERE file_id = ? AND stage = ?', [id, stage]);
const run = (db, id, stage) => db.run('UPDATE tasks SET state = 1 WHERE file_id = ? AND stage = ?', [id, stage]);

test('upsertFile writes name/path doc columns, derived flags and best_date through derive.js', () => {
  const db = dbs.index;
  const repo = repoWith();
  const root = addRoot(db);
  const id = newFile(repo, db, root, 'Taxes/2023/parseInvoice.py', { kind: 'code' });
  const f = db.get('SELECT * FROM files WHERE id = ?', [id]);
  expect(f.folder).toBe('/Docs/Taxes/2023');
  expect(f.name_key).toBe('parseinvoice.py');
  expect(f.best_date).toBe(1797000000);
  const d = db.get('SELECT name, path, title FROM doc_text WHERE file_id = ?', [id]);
  expect(d.name).toContain('parse invoice');
  expect(d.path).toBe('Taxes 2023');
  // update keeps the id
  expect(newFile(repo, db, root, 'Taxes/2023/parseInvoice.py', { size: 20 })).toBe(id);
  expect(db.value('SELECT size FROM files WHERE id = ?', [id])).toBe(20);
});

test('setDoc refuses derived columns; text sets has_text; FTS finds it', () => {
  const db = dbs.index;
  const repo = repoWith();
  const id = newFile(repo, db, addRoot(db), 'a.txt');
  expect(() => repo.setDoc(db, id, { title: 'x' })).toThrow(/derived/);
  repo.setDoc(db, id, { content: 'the lighthouse keeper' });
  expect(db.value('SELECT has_text FROM files WHERE id = ?', [id])).toBe(1);
  expect(db.value("SELECT rowid FROM fts_docs WHERE fts_docs MATCH 'lighthouse'")).toBe(id);
});

test('applyResult: rule 1-3 - files whitelist, doc, segments (UTF-16 -> code points), generic enqueue, overrides', () => {
  const db = dbs.index;
  const stages = [
    fakeStage('meta', { priority: 1 }),
    fakeStage('text', { requires: ['meta'], priority: 1 }),
    fakeStage('ocr', { requires: ['meta'], priority: 2, lane: 'ocr', applies: (f) => f.kind === 'image' }),
    fakeStage('labels', { requires: ['meta'], priority: 3, lane: 'ml', needsModel: 'mobileclip-s0', applies: (f) => f.kind === 'image' }),
  ];
  const repo = repoWith({ stages, isModelReady: () => false });
  const root = addRoot(db);
  const id = newFile(repo, db, root, 'notes.txt');
  repo.enqueue(db, id, { meta: 1 });
  run(db, id, 'meta');
  // meta turns it into an image: text, ocr queued, labels blocked (model not ready)
  expect(repo.applyResult(db, id, 'meta', { files: { kind: 'image', width: 100, height: 50, path: '/evil' } })).toBe('done');
  expect(db.value('SELECT kind FROM files WHERE id = ?', [id])).toBe('image');
  expect(db.value('SELECT path FROM files WHERE id = ?', [id])).toBe('/Docs/notes.txt');   // not whitelisted
  expect(task(db, id, 'text').state).toBe(0);
  expect(task(db, id, 'ocr').state).toBe(0);
  expect(task(db, id, 'ocr').priority).toBe(2);
  expect(task(db, id, 'labels').state).toBe(5);
  expect(task(db, id, 'labels').error).toBe('needs_model:mobileclip-s0');
  // text: astral characters before the segment; offsets converted to code points; override enqueues ocr args
  run(db, id, 'text');
  const content = '😀😀 hello world';
  const u16 = content.indexOf('hello');
  repo.applyResult(db, id, 'text', {
    doc: { content },
    segments: { content: [{ char_start: u16, char_end: u16 + 5, page: 1 }] },
    enqueue: { ocr: 0 }, enqueue_args: { ocr: { pages: [3, 4] } },
  });
  const seg = db.get("SELECT char_start, char_end FROM segments WHERE file_id = ? AND col = 'content'", [id]);
  expect(seg).toEqual({ char_start: 3, char_end: 8 });
  expect(task(db, id, 'ocr').priority).toBe(0);
  expect(JSON.parse(task(db, id, 'ocr').args)).toEqual({ pages: [3, 4] });
  expect(db.value('SELECT indexed_at FROM files WHERE id = ?', [id])).toBe(1797700000);
  // offsets:'cp' leaves them alone
  run(db, id, 'text');
  repo.applyResult(db, id, 'text', { offsets: 'cp', doc: { content }, segments: { content: [{ char_start: 3, char_end: 8 }] } });
  expect(db.get("SELECT char_start FROM segments WHERE file_id = ? AND col = 'content'", [id]).char_start).toBe(3);
});

test('applyResult: snapshot roots without live File objects block as needs_redrop', () => {
  const db = dbs.index;
  const stages = [fakeStage('meta'), fakeStage('text', { requires: ['meta'] })];
  const repo = repoWith({ stages, isRootLive: () => false });
  const root = addRoot(db, 'Drop', 'snapshot');
  const id = newFile(repo, db, root, 'x.txt');
  repo.enqueue(db, id, { meta: 1 });
  run(db, id, 'meta');
  repo.applyResult(db, id, 'meta', {});
  expect(task(db, id, 'text')).toMatchObject({ state: 5, error: 'needs_redrop' });
});

test('task transitions: retry with backoff, final failure sets files.error, done clears it only without other failures', () => {
  const db = dbs.index;
  let t = 1797700000;
  const repo = repoWith({ now: () => t });
  const id = newFile(repo, db, addRoot(db), 'a.pdf');
  repo.enqueue(db, id, { text: 1, meta: 1 });
  run(db, id, 'text');
  expect(repo.applyResult(db, id, 'text', { error: { code: 'E_IO', message: 'x', retry: true } })).toBe('retry');
  expect(task(db, id, 'text')).toMatchObject({ state: 0, attempts: 1, not_before: t + 30 * 4 });
  run(db, id, 'text');
  expect(repo.applyResult(db, id, 'text', { error: { code: 'E_IO', retry: true } })).toBe('retry');
  expect(task(db, id, 'text')).toMatchObject({ state: 0, attempts: 2, not_before: t + 30 * 16 });
  run(db, id, 'text');
  expect(repo.applyResult(db, id, 'text', { error: { code: 'E_IO', retry: true } })).toBe('failed');
  expect(task(db, id, 'text')).toMatchObject({ state: 3, attempts: 3, error: 'E_IO' });
  expect(db.value('SELECT error FROM files WHERE id = ?', [id])).toBe('E_IO');
  expect(db.value('SELECT status FROM files WHERE id = ?', [id])).toBe('ok');
  // non-retryable fails at once
  repo.enqueue(db, id, { ocr: 2 });
  run(db, id, 'ocr');
  expect(repo.applyResult(db, id, 'ocr', { error: { code: 'E_ENCRYPTED', retry: false } })).toBe('failed');
  // a done meta does not clear files.error while text/ocr are failed
  run(db, id, 'meta');
  repo.applyResult(db, id, 'meta', {});
  expect(db.value('SELECT error FROM files WHERE id = ?', [id])).toBe('E_ENCRYPTED');
  db.run("UPDATE tasks SET state = 2 WHERE file_id = ? AND stage IN ('text', 'ocr')", [id]);
  db.run("UPDATE tasks SET state = 1 WHERE file_id = ? AND stage = 'meta'", [id]);
  repo.applyResult(db, id, 'meta', {});
  expect(db.value('SELECT error FROM files WHERE id = ?', [id])).toBe(null);
  // a result for a task that is no longer running is dropped
  expect(repo.applyResult(db, id, 'meta', { doc: { content: 'late' } })).toBe('dropped');
});

test('a private key block in extracted text keeps the file names-only', () => {
  const db = dbs.index;
  const repo = repoWith({ stages: [fakeStage('meta'), fakeStage('text', { requires: ['meta'] })] });
  const id = newFile(repo, db, addRoot(db), 'notes.txt');
  repo.enqueue(db, id, { text: 1 });
  run(db, id, 'text');
  repo.applyResult(db, id, 'text', { doc: { content: 'x\n-----BEGIN OPENSSH PRIVATE KEY-----\nabc' } });
  expect(db.value('SELECT sensitivity FROM files WHERE id = ?', [id])).toBe(1);
  expect(db.value('SELECT content FROM doc_text WHERE file_id = ?', [id])).toBe('');
  expect(db.value("SELECT count(*) FROM activity WHERE kind = 'kept_private'")).toBe(1);
});

test('hash is enqueued by the writer for size collisions only', () => {
  const db = dbs.index;
  const repo = repoWith();
  const root = addRoot(db);
  const a = newFile(repo, db, root, 'a.bin', { size: 4096 });
  expect(repo.enqueueHashes(db, a)).toBe(0);
  const b = newFile(repo, db, root, 'b.bin', { size: 4096 });
  newFile(repo, db, root, 'c.bin', { size: 1234 });
  expect(repo.enqueueHashes(db, b)).toBe(2);
  expect(task(db, a, 'hash').priority).toBe(3);
  expect(task(db, b, 'hash').state).toBe(0);
  db.run("UPDATE tasks SET state = 2 WHERE stage = 'hash'");
  const d = newFile(repo, db, root, 'd.bin', { size: 4096 });
  repo.enqueueHashes(db, d);
  expect(task(db, a, 'hash').state).toBe(2);      // a done hash is not re-run
  expect(task(db, d, 'hash').state).toBe(0);
});

test('enqueue: version bump and reset re-queue; queued rows take the lower priority', () => {
  const db = dbs.index;
  const repo = repoWith();
  const id = newFile(repo, db, addRoot(db), 'a.txt');
  repo.enqueue(db, id, { text: 3 });
  repo.enqueue(db, id, { text: 1 });
  expect(task(db, id, 'text').priority).toBe(1);
  db.run("UPDATE tasks SET state = 2 WHERE file_id = ?", [id]);
  repo.enqueue(db, id, { text: 0 });
  expect(task(db, id, 'text').state).toBe(2);
  repo.enqueue(db, id, { text: 1 }, null, { reset: true });
  expect(task(db, id, 'text')).toMatchObject({ state: 0, priority: 1, attempts: 0 });
});

test('tags: validation, union, rename-merge, untag deletes empty tags, doc_text.tags derived', () => {
  const db = dbs.index;
  let touched = 0;
  const repo = repoWith({ onUserData: () => touched++ });
  const root = addRoot(db);
  const a = newFile(repo, db, root, 'a.txt');
  const b = newFile(repo, db, root, 'b.txt');
  for (const bad of ['', '#x', 'a"b', 'x'.repeat(41), 'tab\there']) expect(() => repo.validateTag(bad)).toThrow();
  repo.tagFiles(db, [a, b], ['tax 2024', 'home']);
  expect(db.value('SELECT tags FROM doc_text WHERE file_id = ?', [a])).toBe('home tax 2024');
  repo.renameTag(db, 'home', 'Tax 2024');               // merges (case-insensitive)
  expect(repo.listTags(db)).toEqual([{ id: expect.any(Number), name: 'tax 2024', count: 2 }]);
  repo.untagFiles(db, [a, b], ['tax 2024']);
  expect(repo.listTags(db)).toEqual([]);
  expect(touched).toBeGreaterThanOrEqual(3);
  expect(() => repo.savedCreate(db, 'x'.repeat(81), 'q')).toThrow();
  repo.savedCreate(db, 'Receipts', 'is:receipt');
  expect(() => repo.savedCreate(db, 'receipts', 'other')).toThrow(/exists/);
});

test('adaptive writer: <= idleRows when the user is idle, <= activeRows after a search, failing job rolls back alone', async () => {
  const db = dbs.index;
  const repo = repoWith();
  const root = addRoot(db);
  const constants = { web: { writer: { idleRows: 1000, activeRows: 100, activeMs: 150, userIdleMs: 5000 } } };
  const writer = W.createWriter({ db, constants });
  const jobs = [];
  for (let i = 0; i < 1500; i++) jobs.push(writer.submit((d) => newFile(repo, d, root, `f${i}.txt`)));
  await Promise.all(jobs);
  expect(writer.stats.maxBatch).toBe(1000);
  writer.noteSearch();
  writer.stats.maxBatch = 0;
  const more = [];
  for (let i = 0; i < 300; i++) more.push(writer.submit((d) => newFile(repo, d, root, `g${i}.txt`)));
  await Promise.all(more);
  expect(writer.stats.maxBatch).toBeLessThanOrEqual(100);
  // one failing job does not take its batch down
  const ok1 = writer.submit((d) => newFile(repo, d, root, 'ok1.txt'));
  const bad = writer.submit((d) => { newFile(repo, d, root, 'bad.txt'); throw new Error('boom'); });
  const ok2 = writer.submit((d) => newFile(repo, d, root, 'ok2.txt'));
  await expect(bad).rejects.toThrow('boom');
  await Promise.all([ok1, ok2]);
  expect(db.value("SELECT count(*) FROM files WHERE name IN ('ok1.txt', 'ok2.txt', 'bad.txt')")).toBe(2);
  expect(db.value('SELECT count(*) FROM files')).toBe(1802);
});

test('adaptive writer yields while searches are pending; urgent jobs go first', async () => {
  const db = dbs.index;
  let pending = true;
  const writer = W.createWriter({ db, constants: {}, shouldYield: () => pending });
  let done = false;
  const p = writer.submit(() => { done = true; });
  await sleep(30);
  expect(done).toBe(false);
  pending = false;
  await p;
  expect(done).toBe(true);
  const order = [];
  const a = writer.submit(() => order.push('normal'));
  const b = writer.submit(() => order.push('urgent'), { urgent: true });
  await Promise.all([a, b]);
  expect(order).toEqual(['urgent', 'normal']);
});

test('setLabels keeps the top labels.maxPerFile and dismissed rows survive', () => {
  const db = dbs.index;
  const repo = repoWith();
  const id = newFile(repo, db, addRoot(db), 'p.jpg', { kind: 'image' });
  repo.dismissLabel(db, id, 'dog');
  const labels = Array.from({ length: 12 }, (_, i) => ({ label: `l${i}`, confidence: i / 12 }));
  repo.setLabels(db, id, [...labels, { label: 'dog', confidence: 0.99 }], 'mobileclip');
  const rows = db.all('SELECT label, dismissed FROM file_labels WHERE file_id = ? ORDER BY confidence DESC', [id]);
  expect(rows.find((r) => r.label === 'dog').dismissed).toBe(1);
  // same as repo.set_labels: the top maxPerFile by confidence, the dismissed 'dog' among them keeps dismissed=1
  expect(rows.length).toBe(shared.constants.labels.maxPerFile);
  expect(rows.filter((r) => !r.dismissed).length).toBe(shared.constants.labels.maxPerFile - 1);
});
