// P07 writer (docs/SPEC.md §6.6, §6.7, §7.2, §7.3, §11.1): the repo port on sqlite-wasm with the real schema and the
// real core/derive.js, the "who enqueues what" rule, task transitions, offsets, and the adaptive write queue.
// Node-side (no browser): sqlite-wasm in-memory.
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { test, expect } from 'playwright/test';
import { memoryDbs, coreDeps, sharedData, fakeStage, mod, addRoot, sleep, ROOT } from './_node.mjs';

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

// ------------------------------------------------------------------ v2 (W1-ENGINE): embeddings, embed re-queue, D1
const f16 = (vals) => { const u = new Uint8Array(vals.length * 2); const dv = new DataView(u.buffer); vals.forEach((v, i) => dv.setUint16(i * 2, v, true)); return u; };
const embRows = (db, id) => db.all('SELECT col, char_start, char_end, model, vec FROM embeddings WHERE file_id = ? ORDER BY id', [id])
  .map((r) => ({ ...r, vec: Array.from(new Uint16Array(new Uint8Array(r.vec).buffer)) }));

test('embeddings: a StageResult writes rows, replaces that file + model only, embeddingModel clears, private drops', async () => {
  const db = dbs.index;
  const { stage: embed } = await mod('engine/web/stages/embed.js');
  const repo = repoWith({ stages: [fakeStage('meta'), embed] });
  const root = addRoot(db);
  const id = newFile(repo, db, root, 'lease.txt');
  const other = newFile(repo, db, root, 'other.txt');
  const M = 'potion-base-8M@bf8b0566';
  repo.enqueue(db, id, { embed: 8 });
  run(db, id, 'embed');
  expect(repo.applyResult(db, id, 'embed', { embeddings: [
    { col: 'title', charStart: 0, charEnd: 5, model: M, vec: f16([0x3c00, 0x0000]) },
    { col: 'content', charStart: 3, charEnd: 40, model: M, vec: f16([0x3800, 0xb800]).buffer },
    { col: 'image', charStart: 0, charEnd: 0, model: 'tinyclip-39m@3db5c5bb', vec: f16([0x3c00]) },
    { col: 'content', charStart: 0, charEnd: 1, model: M, vec: new Uint8Array(3) },          // odd length: refused
    { col: '', charStart: 0, charEnd: 1, model: M, vec: f16([1]) },                           // no col: refused
  ] })).toBe('done');
  expect(embRows(db, id)).toEqual([
    { col: 'title', char_start: 0, char_end: 5, model: M, vec: [0x3c00, 0] },
    { col: 'content', char_start: 3, char_end: 40, model: M, vec: [0x3800, 0xb800] },
    { col: 'image', char_start: 0, char_end: 0, model: 'tinyclip-39m@3db5c5bb', vec: [0x3c00] },
  ]);
  // other files are untouched by a replace
  repo.setEmbeddings(db, other, [{ col: 'content', charStart: 0, charEnd: 2, model: M, vec: f16([7]) }]);
  // a new result replaces every row of this file + model; the other model's rows stay
  run(db, id, 'embed');
  repo.applyResult(db, id, 'embed', { embeddings: [{ col: 'ocr', charStart: 1, charEnd: 9, model: M, vec: f16([0x4000]) }] });
  expect(embRows(db, id).map((r) => [r.col, r.model])).toEqual([['image', 'tinyclip-39m@3db5c5bb'], ['ocr', M]]);
  // embeddingModel with an empty list: the file's text went away, its vectors go too
  run(db, id, 'embed');
  repo.applyResult(db, id, 'embed', { embeddings: [], embeddingModel: M });
  expect(embRows(db, id).map((r) => r.model)).toEqual(['tinyclip-39m@3db5c5bb']);
  expect(embRows(db, other).length).toBe(1);
  // a result without embeddings leaves them alone
  run(db, id, 'embed');
  repo.applyResult(db, id, 'embed', { skip: 'not ready' });
  expect(embRows(db, id).length).toBe(1);
  // extracted text with a private key: names-only, no vectors
  repo.enqueue(db, other, { meta: 1 });
  run(db, other, 'meta');
  repo.applyResult(db, other, 'meta', { doc: { content: '-----BEGIN RSA PRIVATE KEY-----\nabc' } });
  expect(embRows(db, other)).toEqual([]);
  // made private by a rule change elsewhere (fs.js): setFlags drops the vectors
  repo.setEmbeddings(db, id, [{ col: 'content', charStart: 0, charEnd: 2, model: M, vec: f16([7]) }]);
  db.run('UPDATE files SET sensitivity = 1 WHERE id = ?', [id]);
  repo.setFlags(db, id);
  expect(embRows(db, id)).toEqual([]);
  // a deleted file takes its vectors with it (ON DELETE CASCADE)
  repo.setEmbeddings(db, other, [{ col: 'content', charStart: 0, charEnd: 2, model: M, vec: f16([7]) }]);
  repo.deleteFiles(db, [other]);
  expect(db.value('SELECT count(*) FROM embeddings WHERE file_id = ?', [other])).toBe(0);
});

test('embed is re-queued when content, ocr or transcript change (never for private files, never without the stage)', async () => {
  const db = dbs.index;
  const { stage: realEmbed } = await mod('engine/web/stages/embed.js');
  const stubEmbed = { ...realEmbed, stub: true, async run() { return { skip: 'not ready' }; } };      // the W1 stub's shape
  const embed = { ...stubEmbed, stub: false };
  const stages = [fakeStage('meta'), fakeStage('text', { requires: ['meta'] }), fakeStage('ocr', { requires: ['meta'], lane: 'ocr' }), embed];
  const repo = repoWith({ stages });
  const root = addRoot(db);
  const id = newFile(repo, db, root, 'notes.txt');
  repo.enqueue(db, id, { meta: 1 });
  run(db, id, 'meta');
  repo.applyResult(db, id, 'meta', {});
  // applies() is false while the text stage has not finished: the generic rule does not queue embed before it
  expect(task(db, id, 'embed')).toBeFalsy();
  run(db, id, 'text');
  repo.applyResult(db, id, 'text', { doc: { content: 'the rent is due on the first' } });
  expect(task(db, id, 'embed')).toMatchObject({ state: 0, priority: 8 });
  // the stub skips; the same text again does not queue it again
  run(db, id, 'embed');
  expect(repo.applyResult(db, id, 'embed', await embed.run())).toBe('skipped');
  expect(task(db, id, 'embed')).toMatchObject({ state: 4, error: 'not ready' });
  run(db, id, 'text');
  repo.applyResult(db, id, 'text', { doc: { content: 'the rent is due on the first' } });
  expect(task(db, id, 'embed').state).toBe(4);
  // new OCR text: queued again; a running embed is reset (its stale result is then dropped)
  run(db, id, 'ocr');
  repo.applyResult(db, id, 'ocr', { doc: { ocr: 'TOTAL 12.50' } });
  expect(task(db, id, 'embed')).toMatchObject({ state: 0, error: null, attempts: 0 });
  run(db, id, 'embed');
  run(db, id, 'ocr');
  repo.applyResult(db, id, 'ocr', { doc: { ocr: 'TOTAL 13.00' } });
  expect(task(db, id, 'embed').state).toBe(0);
  expect(repo.applyResult(db, id, 'embed', { skip: 'not ready' })).toBe('dropped');
  // setDoc counts too
  db.run("UPDATE tasks SET state = 2 WHERE file_id = ? AND stage = 'embed'", [id]);
  repo.setDoc(db, id, { transcript: 'we said hello' });
  expect(task(db, id, 'embed').state).toBe(0);
  // a private file never gets an embed task
  const p = newFile(repo, db, root, 'secret.txt');
  db.run('UPDATE files SET sensitivity = 1 WHERE id = ?', [p]);
  repo.setDoc(db, p, { content: 'anything at all here' });
  expect(task(db, p, 'embed')).toBeFalsy();
  // without the stage registered nothing is queued
  const bare = repoWith({ stages: [fakeStage('meta'), fakeStage('text', { requires: ['meta'] })] });
  const q = newFile(bare, db, root, 'plain.txt');
  bare.enqueue(db, q, { text: 1 });
  run(db, q, 'text');
  bare.applyResult(db, q, 'text', { doc: { content: 'some words in here' } });
  expect(task(db, q, 'embed')).toBeFalsy();
  // the W1 stub (`stub: true`) is never queued: v1 work exactly, nothing counts as 'Reading'
  expect(stubEmbed.stub).toBe(true);
  const stubbed = repoWith({ stages: [fakeStage('meta'), fakeStage('text', { requires: ['meta'] }), stubEmbed] });
  const r = newFile(stubbed, db, root, 'stubbed.txt');
  stubbed.enqueue(db, r, { text: 1 });
  run(db, r, 'text');
  stubbed.applyResult(db, r, 'text', { doc: { content: 'words that change the text' } });
  expect(task(db, r, 'embed')).toBeFalsy();
  expect(stubbed.backfillEmbed(db, 100)).toBe(0);
});

test('backfillEmbed: a real embed stage gets a row for every file without one (not private, not gone), in batches', async () => {
  const db = dbs.index;
  const { stage: stubEmbed } = await mod('engine/web/stages/embed.js');
  const repo = repoWith({ stages: [fakeStage('meta'), { ...stubEmbed, stub: false }] });
  const root = addRoot(db);
  const ids = ['a.txt', 'b.txt', 'c.txt', 'd.txt', 'e.txt'].map((n) => newFile(repo, db, root, n));
  db.run('UPDATE files SET sensitivity = 1 WHERE id = ?', [ids[1]]);
  db.run("UPDATE files SET status = 'missing' WHERE id = ?", [ids[2]]);
  repo.enqueue(db, ids[3], { embed: 8 });
  db.run("UPDATE tasks SET state = 2 WHERE file_id = ? AND stage = 'embed'", [ids[3]]);
  expect(repo.backfillEmbed(db, 1)).toBe(1);
  expect(task(db, ids[0], 'embed')).toMatchObject({ state: 0, priority: 8 });
  expect(repo.backfillEmbed(db, 100)).toBe(1);
  expect(task(db, ids[4], 'embed')).toMatchObject({ state: 0 });
  expect(repo.backfillEmbed(db, 100)).toBe(0);
  expect(task(db, ids[1], 'embed')).toBeFalsy();
  expect(task(db, ids[2], 'embed')).toBeFalsy();
  expect(task(db, ids[3], 'embed').state).toBe(2);                 // an existing row is left alone
});

test('D1: a stage whose primary model is not offered blocks as unavailable:<stage>, never needs_model', async () => {
  const db = dbs.index;
  const labels = { ...fakeStage('labels', { requires: ['meta'], lane: 'ml', needsModel: 'mobileclip-s0', applies: (f) => f.kind === 'image' }) };
  const speech = { ...fakeStage('speech', { requires: ['meta'], lane: 'speech', needsModel: 'whisper-tiny.en', applies: (f) => f.kind === 'image' }) };
  const declared = { ...fakeStage('photos', { requires: ['meta'], lane: 'ml', applies: (f) => f.kind === 'image' }), models: [{ id: 'tinyclip-39m', role: 'primary' }] };
  let offered = null;
  const repo = repoWith({ stages: [fakeStage('meta'), labels, speech, declared], isModelReady: () => false,
    isModelOffered: (id) => (offered === null ? null : offered.includes(id)) });
  const root = addRoot(db);
  // catalogue not known yet: v1 behaviour
  const a = newFile(repo, db, root, 'a.jpg', { kind: 'image' });
  repo.enqueue(db, a, { meta: 1 });
  run(db, a, 'meta');
  repo.applyResult(db, a, 'meta', {});
  expect(task(db, a, 'labels').error).toBe('needs_model:mobileclip-s0');
  expect(task(db, a, 'photos').state).toBe(0);
  // known: whisper is offered (waits for its download), MobileCLIP and TinyCLIP are not
  offered = ['whisper-tiny.en'];
  const b = newFile(repo, db, root, 'b.jpg', { kind: 'image' });
  repo.enqueue(db, b, { meta: 1 });
  run(db, b, 'meta');
  repo.applyResult(db, b, 'meta', {});
  expect(task(db, b, 'labels')).toMatchObject({ state: 5, error: 'unavailable:labels' });
  expect(task(db, b, 'speech')).toMatchObject({ state: 5, error: 'needs_model:whisper-tiny.en' });
  expect(task(db, b, 'photos')).toMatchObject({ state: 5, error: 'unavailable:photos' });
  expect(repo.blockFor(labels, repo.fileRow(db, b))).toBe('unavailable:labels');
});

// ------------------------------------------------------------------ v2 (W3-MAC): FTS write coalescing
// Twin of tests/py/db/test_fts_coalesce.py. legacyWriter is the v1 write order (stage columns, then title and labels, once
// per input that changed), kept here as the reference.
function legacyWriter(repo, tz) {
  const writeDoc = (db, id, cols) => {
    const names = Object.keys(cols);
    db.run(`INSERT INTO doc_text(file_id, ${names.join(', ')}) VALUES (?, ${names.map(() => '?').join(', ')})
      ON CONFLICT(file_id) DO UPDATE SET ${names.map((n) => `${n} = excluded.${n}`).join(', ')}`, [id, ...names.map((n) => cols[n])]);
  };
  const flags = (db, id) => {
    const f = db.get('SELECT * FROM files WHERE id = ?', [id]);
    const text = db.get('SELECT content, ocr, transcript FROM doc_text WHERE file_id = ?', [id]);
    const segs = {};
    for (const x of db.all("SELECT * FROM segments WHERE file_id = ? AND col IN ('ocr', 'symbol') ORDER BY col, char_start", [id])) (segs[x.col] ||= []).push(x);
    f.speech_done = Boolean(db.get("SELECT 1 AS x FROM tasks WHERE file_id = ? AND stage = 'speech' AND state = 2", [id]));
    const labels = db.all('SELECT label, confidence, source, dismissed FROM file_labels WHERE file_id = ?', [id]);
    const o = deps.derive(f, text, segs, labels, shared, tz);
    db.run('UPDATE files SET best_date = ?, has_text = ?, has_ocr = ?, has_speech = ?, cats = ?, junk_name = ?, smart_title = ? WHERE id = ?',
      [o.best_date, o.has_text, o.has_ocr, o.has_speech, o.cats, o.junk_name, o.smart_title, id]);
    const ex = db.get('SELECT title, labels FROM doc_text WHERE file_id = ?', [id]);
    if (ex.title !== o.doc_title || ex.labels !== o.doc_labels) db.run('UPDATE doc_text SET title = ?, labels = ? WHERE file_id = ?', [o.doc_title, o.doc_labels, id]);
  };
  return {
    apply(db, id, stage, r) {
      for (const [k, v] of Object.entries(r.files || {})) db.run(`UPDATE files SET ${k} = ? WHERE id = ?`, [v, id]);
      if (r.doc) {
        // eslint-disable-next-line no-control-regex
        writeDoc(db, id, Object.fromEntries(Object.entries(r.doc).map(([k, v]) => [k, String(v ?? '').replace(/[\x02\x03]/g, '')])));
        flags(db, id);
      }
      for (const [col, segs] of Object.entries(r.segments || {})) { repo.setSegments(db, id, col, segs, { flags: false }); flags(db, id); }
      if (r.labels) { repo.setLabels(db, id, r.labels, 'mobileclip', { flags: false }); flags(db, id); }
      db.run('UPDATE tasks SET state = 2 WHERE file_id = ? AND stage = ?', [id, stage]);
      flags(db, id);
    },
  };
}

/** Counts the doc_text rows written while fn() runs (inserts and updates). */
function docWrites(db, fn) {
  db.exec(`CREATE TEMP TABLE IF NOT EXISTS w(n);
    CREATE TEMP TRIGGER IF NOT EXISTS w_i AFTER INSERT ON main.doc_text BEGIN INSERT INTO w VALUES (1); END;
    CREATE TEMP TRIGGER IF NOT EXISTS w_u AFTER UPDATE ON main.doc_text BEGIN INSERT INTO w VALUES (1); END;
    DELETE FROM w;`);
  fn();
  return db.value('SELECT count(*) FROM w');
}

function ftsDump(db) {
  const out = { docs: db.all('SELECT * FROM doc_text ORDER BY file_id'), labels: db.all('SELECT * FROM file_labels ORDER BY file_id, label') };
  for (const t of ['fts_docs', 'fts_names']) {
    db.run(`INSERT INTO ${t}(${t}, rank) VALUES ('integrity-check', 1)`);
    db.exec(`CREATE VIRTUAL TABLE temp.v_${t} USING fts5vocab(main, ${t}, 'instance')`);
    out[t] = db.all(`SELECT term, doc, col, "offset" AS o FROM temp.v_${t} ORDER BY term, doc, col, o`).map((r) => Object.values(r).join('|'));
  }
  return out;
}

test('FTS coalescing: over the vectors corpus the rows and the FTS index are those of the v1 writer, with one write per result', async () => {
  const other = await memoryDbs();
  try {
    const { tables } = JSON.parse(readFileSync(path.join(ROOT, 'tests/vectors/corpus.json'), 'utf8'));
    const rows = (name) => { const t = tables.find((x) => x.name === name); return t.rows.map((r) => Object.fromEntries(t.columns.map((c, i) => [c, r[i]]))); };
    const docs = new Map(rows('doc_text').map((d) => [d.file_id, d]));
    const labels = rows('file_labels');
    const stages = ['meta', 'text', 'ocr', 'speech', 'labels'].map((n) => fakeStage(n, { applies: () => false }));
    const repo = repoWith({ stages });
    const legacy = legacyWriter(repo, undefined);
    const [a, b] = [dbs.index, other.index];
    for (const db of [a, b]) addRoot(db);
    let nNew = 0; let nOld = 0;
    for (const f of rows('files')) {
      const d = docs.get(f.id) || {};
      const extra = Object.fromEntries(['kind', 'ext', 'size', 'mtime', 'taken_at', 'duration', 'width', 'height', 'camera', 'embedded_title'].filter((k) => f[k] != null).map((k) => [k, f[k]]));
      let id = 0;
      expect(docWrites(a, () => { id = newFile(repo, a, 1, f.rel_path, extra); })).toBe(1);
      expect(newFile(repo, b, 1, f.rel_path, extra)).toBe(id);
      const text = { doc: { content: d.content, symbols: d.symbols, meta: d.meta } };
      const results = [['meta', { doc: { meta: d.meta } }], ['text', text], ['ocr', { doc: { ocr: d.ocr } }], ['speech', { doc: { transcript: d.transcript } }],
        ['labels', { labels: labels.filter((l) => l.file_id === f.id).map((l) => ({ label: l.label, confidence: l.confidence, source: 'mobileclip' })) }],
        ['text', text], ['labels', { labels: [] }], ['text', { doc: { content: `\x02Harbour\x03 lease, second version ${(d.content || '').slice(0, 50)}` } }]];
      for (const [stage, r] of results) {
        for (const db of [a, b]) db.run('INSERT INTO tasks(file_id, stage, state, priority, updated_at) VALUES (?, ?, 1, 1, 0) ON CONFLICT(file_id, stage) DO UPDATE SET state = 1', [id, stage]);
        const n = docWrites(a, () => expect(repo.applyResult(a, id, stage, r)).toBe('done'));
        expect(n).toBeLessThanOrEqual(1);
        nNew += n;
        nOld += docWrites(b, () => legacy.apply(b, id, stage, r));
      }
    }
    const [x, y] = [ftsDump(a), ftsDump(b)];
    expect(x.docs).toEqual(y.docs);
    expect(x.labels).toEqual(y.labels);
    for (const t of ['fts_docs', 'fts_names']) {
      expect(x[t].length).toBeGreaterThan(1000);
      expect(x[t].join('\n') === y[t].join('\n')).toBe(true);
    }
    const files = 'SELECT best_date, has_text, has_ocr, has_speech, cats, junk_name, smart_title FROM files ORDER BY id';
    expect(a.all(files)).toEqual(b.all(files));
    expect(nNew).toBeLessThan(nOld * 0.75);
  } finally { other.close(); }
});

test('FTS coalescing: nothing changed writes nothing; a rename and a private file write once', () => {
  const db = dbs.index;
  const repo = repoWith({ stages: [fakeStage('text', { applies: () => false }), fakeStage('ocr', { applies: () => false })] });
  const id = newFile(repo, db, addRoot(db), 'a/IMG_1.jpg', { kind: 'image' });
  const res = { doc: { content: 'the lease of the flat' }, segments: { content: [{ char_start: 0, char_end: 9 }] } };
  repo.enqueue(db, id, { text: 1, ocr: 1 });
  repo.takeChanges();
  run(db, id, 'text');
  expect(docWrites(db, () => repo.applyResult(db, id, 'text', res))).toBe(1);
  expect(repo.takeChanges().docs).toBe(1);
  run(db, id, 'text');
  expect(docWrites(db, () => repo.applyResult(db, id, 'text', res))).toBe(0);
  expect(repo.takeChanges().docs).toBe(0);
  expect(docWrites(db, () => { repo.setFlags(db, id); repo.setDoc(db, id, { content: 'the lease of the flat' }); })).toBe(0);
  expect(docWrites(db, () => newFile(repo, db, 1, 'a/IMG_1.jpg', { kind: 'image' }))).toBe(0);
  run(db, id, 'ocr');
  expect(docWrites(db, () => repo.applyResult(db, id, 'ocr', { doc: { ocr: '-----BEGIN RSA PRIVATE KEY-----\nabc' } }))).toBe(1);
  expect(db.get('SELECT content, ocr FROM doc_text WHERE file_id = ?', [id])).toEqual({ content: '', ocr: '' });
  expect(db.all("SELECT rowid FROM fts_docs WHERE fts_docs MATCH 'lease'")).toEqual([]);
});
