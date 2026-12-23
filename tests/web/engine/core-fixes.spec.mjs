// Browser-engine core fixes, Node side (sqlite-wasm in memory, the real writer/scheduler/fs/search/storage/core handlers
// and the leader's exported helpers): quick-hash backfill cursor, walk slot limit, scheduler claims and QueueStatus
// only for available files, empty label results and ghost tags, search/getText options like the Mac, live settings
// for the MlClient, whisper-base standing in for whisper-tiny.en, settings that act at once, the backup_permission
// notice and root-scoped notices.
import { test, expect } from 'playwright/test';
import { memoryDbs, coreDeps, sharedData, fakeStage, mod, addRoot, until } from './_node.mjs';

let W; let S; let F; let Q; let U; let L; let H; let dbs; let deps; let shared;
test.beforeAll(async () => {
  [W, S, F, Q, U, L, H] = await Promise.all(['writer', 'scheduler', 'fs', 'search', 'storage', 'leader', 'handlers/core']
    .map((m) => mod(`engine/web/${m}.js`)));
  deps = await coreDeps();
  shared = sharedData();
});
test.beforeEach(async () => { dbs = await memoryDbs(); });
test.afterEach(() => dbs.close());

// ------------------------------------------------------------------ fakes
/** A fake directory handle over {name: body}; body '!locked' -> NotReadableError on getFile(). */
function dirHandle(name, tree) {
  const fileHandle = (n, body) => ({ kind: 'file', name: n, async getFile() {
    if (tree[n] === '!locked') throw Object.assign(new Error('locked'), { name: 'NotReadableError' });
    return new File([tree[n] ?? body], n, { lastModified: 1700000000000 });
  } });
  return {
    kind: 'directory', name,
    async queryPermission() { return 'granted'; },
    async *entries() { for (const [k, v] of Object.entries(tree)) yield [k, typeof v === 'string' ? fileHandle(k, v) : dirHandle(k, v)]; },
    keys() { const it = this.entries(); return { next: async () => { const r = await it.next(); return r.done ? r : { done: false, value: r.value[0] }; }, return: async () => ({ done: true }) }; },
    async getDirectoryHandle(n) { if (typeof tree[n] !== 'object') throw Object.assign(new Error('nf'), { name: 'NotFoundError' }); return dirHandle(n, tree[n]); },
    async getFileHandle(n) { if (typeof tree[n] !== 'string') throw Object.assign(new Error('nf'), { name: 'NotFoundError' }); return fileHandle(n, tree[n]); },
    async isSameEntry(o) { return o === this; },
    async resolve() { return null; },
  };
}

function mkFs({ constants = shared.constants, onRootRemoved } = {}) {
  const sh = { ...shared, constants };
  const db = dbs.index;
  const repo = W.createRepo({ deps, shared: sh });
  const writer = W.createWriter({ db, constants });
  const store = new Map();
  const idb = { get: async (s, k) => store.get(`${s}:${k}`), put: async (s, k, v) => { store.set(`${s}:${k}`, v); }, delete: async (s, k) => { store.delete(`${s}:${k}`); } };
  const notices = [];
  const fs = F.createFs({ db, writer, repo, deps, shared: sh, idb, emit: () => {}, settings: () => ({ 'privacy.sensitiveDefaults': true }),
    notice: (n) => notices.push(n), onRootRemoved });
  return { db, repo, writer, fs, notices };
}

const classifyAll = { classify: () => 'index', isBundle: () => false, settings: {}, sensitive: true };

// ------------------------------------------------------------------ 2. quick-hash backfill
test('quick-hash backfill passes over rows it cannot read: 150 rows, the first 100 locked -> rows 101-150 get hashes', async () => {
  const tree = {};
  for (let i = 0; i < 150; i++) tree[`f${String(i).padStart(3, '0')}.txt`] = `file number ${i}`;
  const { db, fs } = mkFs();
  await fs.addRoot({ source: 'handle', handle: dirHandle('Docs', tree) });
  await fs.idle();
  const ids = db.all('SELECT id, rel_path FROM files ORDER BY id');
  expect(ids).toHaveLength(150);
  expect(db.value('SELECT count(*) FROM files WHERE quick_hash IS NOT NULL')).toBe(0);
  // the 100 lowest ids become unreadable (another app holds them)
  for (const r of ids.slice(0, 100)) tree[r.rel_path] = '!locked';
  expect(await fs.backfillQuickHashes(100)).toBe(0);           // a whole batch of failures...
  expect(await fs.backfillQuickHashes(100)).toBe(50);          // ...does not hold back the rows after them
  expect(db.value('SELECT count(*) FROM files WHERE quick_hash IS NOT NULL')).toBe(50);
  expect(db.value('SELECT min(id) FROM files WHERE quick_hash IS NOT NULL')).toBe(ids[100].id);
  // the cursor wraps: once readable again, the first rows are hashed on the next pass
  for (const r of ids.slice(0, 100)) tree[r.rel_path] = `file number ${r.rel_path.slice(1, 4) * 1}`;
  for (let i = 0; i < 4 && db.value('SELECT count(*) FROM files WHERE quick_hash IS NULL'); i++) await fs.backfillQuickHashes(100);
  expect(db.value('SELECT count(*) FROM files WHERE quick_hash IS NULL')).toBe(0);
});

test('quick-hash backfill skips snapshot roots without live File objects in SQL (no read attempts, no stall)', async () => {
  const { db, repo, fs } = mkFs();
  const snap = db.run("INSERT INTO roots(kind, path, name, state, added_at) VALUES ('snapshot', NULL, 'Old drop', 'ok', 0)").lastId;
  for (let i = 0; i < 120; i++) repo.upsertFile(db, { root_id: snap, rel_path: `s${i}.txt`, path: `/Old drop/s${i}.txt`, name: `s${i}.txt`, kind: 'text', size: 5, mtime: 1 });
  const live = await fs.addRoot({ source: 'files', files: [new File(['hello'], 'h.txt'), new File(['world!'], 'w.txt')], paths: ['h.txt', 'w.txt'], name: 'New drop' });
  await fs.idle();
  expect(await fs.backfillQuickHashes(100)).toBe(2);
  expect(db.all('SELECT root_id FROM files WHERE quick_hash IS NOT NULL').map((r) => r.root_id)).toEqual([live.id, live.id]);
});

// ------------------------------------------------------------------ 10. walk slot limit
test('walks never add a file past the limit: no slot left -> nothing added, truncated', async () => {
  const tree = { 'a.txt': 'a', 'b.txt': 'b', 'c.txt': 'c' };
  const h = dirHandle('D', tree);
  expect(await F.walkHandle(h, { ...classifyAll, maxFiles: 0 })).toMatchObject({ files: [], truncated: true });
  const two = await F.walkHandle(h, { ...classifyAll, maxFiles: 2 });
  expect([two.files.length, two.truncated]).toEqual([2, true]);
  const all = await F.walkHandle(h, { ...classifyAll, maxFiles: 3 });
  expect([all.files.length, all.truncated]).toEqual([3, false]);
  const files = Object.keys(tree).map((n) => new File([n], n));
  const paths = Object.keys(tree);
  expect(F.walkFiles(files, paths, { ...classifyAll, maxFiles: 0 })).toMatchObject({ files: [], truncated: true });
  const w2 = F.walkFiles(files, paths, { ...classifyAll, maxFiles: 2 });
  expect([w2.files.length, w2.truncated]).toEqual([2, true]);
  const w3 = F.walkFiles(files, paths, { ...classifyAll, maxFiles: 3 });
  expect([w3.files.length, w3.truncated]).toEqual([3, false]);
});

test('a second root added when the first already fills web.maxFiles adds no file (small maxFiles override)', async () => {
  const constants = { ...shared.constants, web: { ...shared.constants.web, maxFiles: 5 } };
  const { db, fs, notices } = mkFs({ constants });
  const big = {};
  for (let i = 0; i < 8; i++) big[`f${i}.txt`] = `f${i}`;
  await fs.addRoot({ source: 'handle', handle: dirHandle('Big', big) });
  await fs.idle();
  expect(db.value('SELECT count(*) FROM files')).toBe(5);
  await fs.addRoot({ source: 'handle', handle: dirHandle('Small', { 'x.txt': 'x' }) });
  await fs.idle();
  expect(db.value('SELECT count(*) FROM files')).toBe(5);
  expect(notices.filter((n) => n.code === 'too_many_files').length).toBe(2);
});

// ------------------------------------------------------------------ 7. scheduler: available files only
test('scheduler claims and counts only tasks of available files (status ok, root live this session)', async () => {
  const db = dbs.index;
  const ran = [];
  const stages = [fakeStage('meta', { run: async (f) => { ran.push(f.name); return {}; } })];
  const live = new Set();
  const repo = W.createRepo({ deps, shared, stages, isRootLive: () => true });
  const writer = W.createWriter({ db, constants: shared.constants });
  const scheduler = S.createScheduler({ db, writer, repo, stages, constants: shared.constants, emit: () => {},
    isRootLive: (id) => live.has(id), ctxFor: (file, t, signal) => ({ getFile: async () => new Blob(['x']), signal, settings: {} }) });
  const root = addRoot(db);
  const snap = addRoot(db, 'Drop', 'snapshot');
  const perm = addRoot(db, 'Locked');
  db.run("UPDATE roots SET state = 'needs_permission' WHERE id = ?", [perm]);
  const mk = (r, rel, status = 'ok') => {
    const id = repo.upsertFile(db, { root_id: r, rel_path: rel, path: `/x/${rel}`, name: rel, kind: 'text', size: 1, mtime: 1 });
    db.run('UPDATE files SET status = ? WHERE id = ?', [status, id]);
    repo.enqueue(db, id, { meta: 1 });
    return id;
  };
  mk(root, 'ok.txt');
  mk(root, 'gone.txt', 'missing');
  mk(root, 'binned.txt', 'trashed');
  const s1 = mk(snap, 'dropped.txt');
  mk(perm, 'locked.txt');
  const st0 = scheduler.status();
  expect(st0.stages.meta.queued).toBe(2);                       // ok.txt + locked.txt (the root comes back later)
  expect(st0.stages.meta.blocked).toBe(1);                      // dropped.txt waits for a re-drop
  expect(st0.blockedByReason).toEqual({ needs_redrop: 1 });
  scheduler.start();
  await until(() => db.value("SELECT state FROM tasks t JOIN files f ON f.id = t.file_id WHERE f.rel_path = 'ok.txt'") === 2);
  await new Promise((r) => setTimeout(r, 300));
  expect(ran).toEqual(['ok.txt']);                              // missing, trashed, dead snapshot, no permission: never claimed
  expect(db.value('SELECT count(*) FROM tasks WHERE state = 1')).toBe(0);
  const st = scheduler.status();
  expect(st.stages.meta).toMatchObject({ queued: 1, running: 0, blocked: 1, done: 1 });
  // the snapshot is dropped again: its task runs
  live.add(snap);
  scheduler.changed();
  scheduler.wake(0);
  await until(() => db.value('SELECT state FROM tasks WHERE file_id = ?', [s1]) === 2);
  expect(ran).toEqual(['ok.txt', 'dropped.txt']);
  // the folder gets its permission back: its task runs; then nothing is left queued
  db.run("UPDATE roots SET state = 'ok' WHERE id = ?", [perm]);
  scheduler.wake(0);
  await until(() => ran.length === 3 && db.value('SELECT count(*) FROM tasks WHERE state <> 2 AND file_id IN (SELECT id FROM files WHERE status = ?)', ['ok']) === 0);
  scheduler.changed();
  const end = scheduler.status();
  expect(end.stages.meta).toMatchObject({ queued: 0, running: 0, blocked: 0 });
  scheduler.stop();
});

// ------------------------------------------------------------------ 8. writer: empty labels, ghost tags
test('labels: [] clears the labels stage\'s earlier labels (dismissed rows stay); the derived doc labels follow', () => {
  const db = dbs.index;
  const stages = [fakeStage('meta'), fakeStage('labels', { lane: 'ml', requires: ['meta'] })];
  const repo = W.createRepo({ deps, shared, stages, isModelReady: () => true });
  const id = repo.upsertFile(db, { root_id: addRoot(db), rel_path: 'p.jpg', path: '/Docs/p.jpg', name: 'p.jpg', kind: 'image', size: 10, mtime: 1 });
  repo.enqueue(db, id, { labels: 3 });
  const run = () => db.run("UPDATE tasks SET state = 1 WHERE file_id = ? AND stage = 'labels'", [id]);
  run();
  repo.applyResult(db, id, 'labels', { labels: [{ label: 'dog', confidence: 0.9, source: 'mobileclip' }, { label: 'beach', confidence: 0.8, source: 'mobileclip' }] });
  repo.dismissLabel(db, id, 'beach');
  expect(db.all('SELECT label, dismissed FROM file_labels WHERE file_id = ? ORDER BY label', [id])).toEqual([{ label: 'beach', dismissed: 1 }, { label: 'dog', dismissed: 0 }]);
  expect(db.value('SELECT labels FROM doc_text WHERE file_id = ?', [id])).toContain('dog');
  // a rerun finds nothing above the threshold (or the image is small): the stale 'dog' goes
  run();
  expect(repo.applyResult(db, id, 'labels', { labels: [] })).toBe('done');
  expect(db.all('SELECT label, dismissed FROM file_labels WHERE file_id = ? ORDER BY label', [id])).toEqual([{ label: 'beach', dismissed: 1 }]);
  expect(db.value('SELECT labels FROM doc_text WHERE file_id = ?', [id])).not.toContain('dog');
  // rule labels of another source survive a labels result that does not carry that source
  db.run("INSERT INTO file_labels(file_id, label, confidence, source, dismissed) VALUES (?, 'receipt', 0.7, 'rule', 0)", [id]);
  run();
  repo.applyResult(db, id, 'labels', { labels: [{ label: 'cat', confidence: 0.9, source: 'mobileclip' }] });
  expect(db.all('SELECT label FROM file_labels WHERE file_id = ? AND dismissed = 0 ORDER BY label', [id]).map((r) => r.label)).toEqual(['cat', 'receipt']);
});

test('tagFiles with unknown ids leaves no tag with 0 files (§11.1)', () => {
  const db = dbs.index;
  const repo = W.createRepo({ deps, shared });
  const id = repo.upsertFile(db, { root_id: addRoot(db), rel_path: 'a.txt', path: '/Docs/a.txt', name: 'a.txt', kind: 'text', size: 1, mtime: 1 });
  repo.tagFiles(db, [999, 1000], ['ghost']);
  expect(repo.listTags(db)).toEqual([]);
  repo.tagFiles(db, [id, 999], ['real']);
  expect(repo.listTags(db).map((t) => [t.name, t.count])).toEqual([['real', 1]]);
});

// ------------------------------------------------------------------ 11. search / getText options
test('search accepts any finite offset/limit (truncated, core clamps) and refuses non-numbers; getText caps limit at 200000', async () => {
  const seen = [];
  const flow = {
    runSearch: (a, q, op) => { seen.push({ offset: op.offset, limit: op.limit }); return { q, total: 0, hits: [], offset: op.offset, limit: op.limit }; },
    runFacets: () => ({}), runHome: () => ({}), runMatches: () => [],
    runGetText: (a, id, col, offset, limit) => ({ offset, limit }),
  };
  const s = Q.createSearch({ db: dbs.index, flow, shared, writer: W.createWriter({ db: dbs.index, constants: shared.constants }) });
  await s.search('x', { offset: -5 });
  await s.search('x', { offset: 2.7, limit: 500 });
  await s.search('x', { limit: -3.9 });
  expect(seen).toEqual([{ offset: -5, limit: undefined }, { offset: 2, limit: 500 }, { offset: undefined, limit: -3 }]);
  for (const bad of [true, 'abc', '5', NaN, Infinity, {}, [1]]) {
    await expect(s.search('x', { offset: bad })).rejects.toMatchObject({ code: 'E_BAD_REQUEST' });
    await expect(s.search('x', { limit: bad })).rejects.toMatchObject({ code: 'E_BAD_REQUEST' });
  }
  expect(await s.getText(1, { limit: 5000000 })).toEqual({ offset: 0, limit: 200000 });
  expect(await s.getText(1, {})).toEqual({ offset: 0, limit: 200000 });
  expect(await s.getText(1, { offset: 10, limit: 50 })).toEqual({ offset: 10, limit: 50 });
  // the real search_flow clamps a negative offset to 0
  const real = await mod('engine/core/search_flow.js');
  const s2 = Q.createSearch({ db: dbs.index, flow: real, shared, writer: W.createWriter({ db: dbs.index, constants: shared.constants }) });
  const r = await s2.search('', { offset: -5 });
  expect(r.offset).toBe(0);
});

// ------------------------------------------------------------------ 5. live settings for the MlClient
test('liveSettings: a client created once sees every later settings object', async () => {
  let cache = { 'reading.videoTextAuto': false };
  const view = L.liveSettings(() => cache);
  expect(view['reading.videoTextAuto']).toBe(false);
  cache = { ...cache, 'reading.videoTextAuto': true };
  expect(view['reading.videoTextAuto']).toBe(true);
  expect('reading.videoTextAuto' in view).toBe(true);
  expect({ ...view }).toEqual(cache);
  expect(Reflect.set(view, 'x', 1)).toBe(false);
  // the real MlClient takes it as its settings object
  const { createMlClient } = await mod('engine/web/ml/client.js');
  const ml = createMlClient({ spawnWorker: () => { throw new Error('no workers in this test'); }, settings: view });
  expect(typeof ml.isReady).toBe('function');
  try { ml.close(); } catch { /* nothing spawned */ }
});

// ------------------------------------------------------------------ 6. whisper-base unblocks speech
test('whisper-base installed alone makes speech (needsModel whisper-tiny.en) runnable and releases its blocked rows', async () => {
  const ready = new Set();
  const fakeMl = { isReady: (id) => ready.has(id) };
  const isModelReady = L.modelReadiness(fakeMl);
  expect(isModelReady('whisper-tiny.en')).toBe(false);
  ready.add('whisper-base');
  expect(isModelReady('whisper-tiny.en')).toBe(true);
  expect(isModelReady('whisper-base')).toBe(true);
  expect(isModelReady('mobileclip-s0')).toBe(false);
  expect(L.modelReadiness({ isReady: () => { throw new Error('x'); } })('whisper-tiny.en')).toBe(false);
  expect(L.modelsReleasedBy('whisper-base')).toEqual(['whisper-base', 'moonshine-base', 'whisper-tiny.en', 'silero-vad']);
  expect(L.modelsReleasedBy('whisper-tiny.en')).toEqual(['whisper-tiny.en', 'moonshine-base', 'silero-vad']);
  expect(L.modelsReleasedBy('moonshine-base')).toEqual(['moonshine-base', 'whisper-tiny.en']);
  expect(L.modelsReleasedBy('silero-vad')).toEqual(['silero-vad']);
  expect(L.modelsReleasedBy('mobileclip-s0')).toEqual(['mobileclip-s0']);

  // end to end with the scheduler and the writer: rows blocked before the install run after it
  ready.clear();
  const db = dbs.index;
  const ran = [];
  const stages = [fakeStage('speech', { lane: 'speech', needsModel: 'whisper-tiny.en', run: async (f) => { ran.push(f.name); return {}; } })];
  const repo = W.createRepo({ deps, shared, stages, isModelReady });
  const writer = W.createWriter({ db, constants: shared.constants });
  const scheduler = S.createScheduler({ db, writer, repo, stages, constants: shared.constants, isModelReady, emit: () => {},
    ctxFor: (file, t, signal) => ({ getFile: async () => new Blob(['x']), signal, settings: {} }) });
  const id = repo.upsertFile(db, { root_id: addRoot(db), rel_path: 'a.m4a', path: '/Docs/a.m4a', name: 'a.m4a', kind: 'audio', size: 1, mtime: 1 });
  repo.enqueue(db, id, { speech: 4 }, null, { blocked: { speech: 'needs_model:whisper-tiny.en' } });
  scheduler.start();
  ready.add('whisper-base');                                     // the user installs whisper-base only
  for (const m of L.modelsReleasedBy('whisper-base')) await scheduler.modelReady(m);
  await until(() => db.value("SELECT state FROM tasks WHERE stage = 'speech'") === 2);
  expect(ran).toEqual(['a.m4a']);
  scheduler.stop();
});

test('Moonshine without its VAD: files wait for silero-vad, and installing whisper-base instead releases them', async () => {
  const { stage } = await mod('engine/web/stages/speech.js');
  const { speechRoute } = await mod('engine/web/ml/moonshine.js');
  const ready = new Set(['moonshine-base']);
  const isModelReady = L.modelReadiness({ isReady: (id) => ready.has(id) });
  expect(isModelReady('silero-vad')).toBe(false);                   // Moonshine does not stand in for its own VAD
  const used = [];
  const ml = { transcribe: async () => {                            // the MlClient's choice of model, without the models
    const route = speechRoute((id) => ready.has(id));
    if (!route.model) throw Object.assign(new Error('not installed'), { code: 'E_UNSUPPORTED', details: { model: route.missing } });
    used.push(route.model);
    return { segments: [{ start: 0, end: 1, text: 'hola' }] };
  } };
  const db = dbs.index;
  const stages = [stage];
  const repo = W.createRepo({ deps, shared, stages, isModelReady });
  const writer = W.createWriter({ db, constants: shared.constants });
  const scheduler = S.createScheduler({ db, writer, repo, stages, constants: shared.constants, isModelReady, emit: () => {},
    ctxFor: (file, t, signal) => ({ getFile: async () => new Blob(['x']), signal, settings: {}, ml }) });
  const id = repo.upsertFile(db, { root_id: addRoot(db), rel_path: 'a.m4a', path: '/Docs/a.m4a', name: 'a.m4a', kind: 'audio', size: 1, mtime: 1 });
  repo.enqueue(db, id, { speech: 4 });
  scheduler.start();
  const task = () => db.get("SELECT state, error FROM tasks WHERE file_id = ? AND stage = 'speech'", [id]);
  await until(() => task().state === 5);
  expect(task().error).toBe('needs_model:silero-vad');
  ready.add('whisper-base');
  for (const m of L.modelsReleasedBy('whisper-base')) await scheduler.modelReady(m);
  await until(() => task().state === 2);
  expect(used).toEqual(['whisper-base']);
  expect(db.value('SELECT transcript FROM doc_text WHERE file_id = ?', [id])).toBe('hola');
  scheduler.stop();
});

// ------------------------------------------------------------------ 4. settings act at once
test('settings changes act at once: sensitiveDefaults rescans, queue.paused/pausedUntil reach the scheduler, videoTextAuto re-queues disabled video', async () => {
  const db = dbs.index;
  const stages = [fakeStage('meta'), fakeStage('video', { lane: 'video', priority: 6, requires: ['meta'] })];
  const repo = W.createRepo({ deps, shared, stages });
  const writer = W.createWriter({ db, constants: shared.constants });
  const scheduler = S.createScheduler({ db, writer, repo, stages, constants: shared.constants, emit: () => {},
    ctxFor: (file, t, signal) => ({ getFile: async () => new Blob(['x']), signal, settings: {} }) });
  const rescans = [];
  const fs = { rescan: async (rootId) => { rescans.push(rootId); } };
  const notices = L.createNotices(() => {});
  let cache = U.readSettings(db);
  const ctx = { db, writer, repo, readonly: false, emit: () => {}, scheduler, fs,
    onSettings: (s, before) => { cache = s; return L.applySettingsChange({ fs, scheduler, writer, repo, stages, notices }, s, before); } };
  const root = addRoot(db);
  const v1 = repo.upsertFile(db, { root_id: root, rel_path: 'a.mp4', path: '/Docs/a.mp4', name: 'a.mp4', kind: 'video', size: 1, mtime: 1 });
  const v2 = repo.upsertFile(db, { root_id: root, rel_path: 'b.mp4', path: '/Docs/b.mp4', name: 'b.mp4', kind: 'video', size: 1, mtime: 1 });
  const gone = repo.upsertFile(db, { root_id: root, rel_path: 'c.mp4', path: '/Docs/c.mp4', name: 'c.mp4', kind: 'video', size: 1, mtime: 1 });
  db.run("UPDATE files SET status = 'missing' WHERE id = ?", [gone]);
  for (const id of [v1, v2, gone]) {
    repo.enqueue(db, id, { video: 6 });
    db.run("UPDATE tasks SET state = 4, error = 'disabled' WHERE file_id = ? AND stage = 'video'", [id]);
  }
  db.run("UPDATE tasks SET error = 'E_TOO_LARGE' WHERE file_id = ? AND stage = 'video'", [v2]);   // skipped for another reason

  // (a) names-only defaults: a full rescan re-evaluates every root
  await H.handlers.setSettings(ctx, { 'privacy.sensitiveDefaults': false });
  await until(() => rescans.length === 1);
  expect(rescans).toEqual([null]);
  await H.handlers.setSettings(ctx, { 'privacy.sensitiveDefaults': false });          // no change: no rescan
  expect(rescans).toEqual([null]);

  // (b) pause / resume through setSettings
  const until1 = Date.now() / 1000 + 3600;
  await H.handlers.setSettings(ctx, { 'queue.paused': true, 'queue.pausedUntil': until1 });
  await until(() => scheduler.status().paused === true);
  expect(scheduler.status()).toMatchObject({ paused: true, pauseReason: 'user', pausedUntil: until1 });
  await H.handlers.setSettings(ctx, { 'queue.paused': false, 'queue.pausedUntil': null });
  await until(() => scheduler.status().paused === false);
  expect(scheduler.paused).toBe(false);

  // (c) video text back on: only rows skipped as 'disabled' (of available files) are queued again
  await H.handlers.setSettings(ctx, { 'reading.videoTextAuto': false });
  await H.handlers.setSettings(ctx, { 'reading.videoTextAuto': true });
  await until(() => db.value("SELECT state FROM tasks WHERE file_id = ? AND stage = 'video'", [v1]) === 0);
  expect(db.get("SELECT state, error, priority FROM tasks WHERE file_id = ? AND stage = 'video'", [v1])).toEqual({ state: 0, error: null, priority: 6 });
  expect(db.get("SELECT state, error FROM tasks WHERE file_id = ? AND stage = 'video'", [v2])).toEqual({ state: 4, error: 'E_TOO_LARGE' });
  expect(db.get("SELECT state, error FROM tasks WHERE file_id = ? AND stage = 'video'", [gone])).toEqual({ state: 4, error: 'disabled' });
  expect(cache['reading.videoTextAuto']).toBe(true);
  scheduler.stop();
  await writer.flush();
});

// ------------------------------------------------------------------ 3. backup_permission + root notices
test('backup_permission: "Allow" (setSettings autoExport true, unchanged) writes the backup at once and clears the notice', async () => {
  const db = dbs.index;
  const repo = W.createRepo({ deps, shared });
  const writer = W.createWriter({ db, constants: shared.constants });
  const raised = [];
  const notices = L.createNotices((t, n) => raised.push(n.id));
  const written = [];
  const handle = {
    perm: 'prompt',
    async queryPermission() { return this.perm; },
    async createWritable() { return { write: async (b) => { written.push(await b.text()); }, close: async () => {} }; },
  };
  const ud = U.createUserData({ db, journal: dbs.journal, writer, repo, constants: shared.constants,
    notice: (n) => notices.raise(n), clearNotice: (id) => notices.clear(id), idbGet: async (s, k) => (s === 'backup' && k === 'file' ? handle : undefined) });
  const ctx = { db, writer, repo, readonly: false, emit: () => {}, onSettings: () => {}, backupNow: () => ud.writeBackup() };
  await H.handlers.setSettings(ctx, { 'backup.autoExport': true });
  // permission lapsed (next session): the backup cannot be written -> notice with the Allow action
  expect(await ud.writeBackup()).toBe('needs_permission');
  expect(notices.list().map((n) => n.id)).toEqual(['backup_permission']);
  expect(notices.list()[0].action).toMatchObject({ method: 'setSettings', args: [{ 'backup.autoExport': true }] });
  written.length = 0;
  // the page asked for readwrite inside the Allow click and the user said yes; the value is already true
  handle.perm = 'granted';
  await H.handlers.setSettings(ctx, { 'backup.autoExport': true });
  expect(written).toHaveLength(1);
  expect(JSON.parse(written[0]).format).toBe('sift-userdata');
  expect(notices.list()).toEqual([]);
  // turning the backup off also drops a pending notice
  handle.perm = 'prompt';
  await ud.writeBackup();
  expect(notices.list().map((n) => n.id)).toEqual(['backup_permission']);
  await L.applySettingsChange({ notices }, { 'backup.autoExport': false }, { 'backup.autoExport': true });
  expect(notices.list()).toEqual([]);
  ud.close();
});

test('removing a root clears too_many_files / large_folder once no remaining root reaches them, and its root-scoped notices', async () => {
  const constants = { ...shared.constants, web: { ...shared.constants.web, maxFiles: 6, warnFiles: 4 } };
  const notices = L.createNotices(() => {});
  let fsRef = null;
  const { db, fs } = mkFs({ constants, onRootRemoved: (id) => L.clearRootNotices({ db: dbs.index, constants, notices }, id) });
  fsRef = fs;
  const big = {};
  for (let i = 0; i < 9; i++) big[`f${i}.txt`] = `f${i}`;
  const small = await fsRef.addRoot({ source: 'handle', handle: dirHandle('Small', { 'a.txt': 'a', 'b.txt': 'b' }) });
  const b = await fsRef.addRoot({ source: 'handle', handle: dirHandle('Big', big) });
  await fsRef.idle();
  expect(db.value('SELECT count(*) FROM files')).toBe(6);
  notices.raise({ id: 'too_many_files', code: 'too_many_files', data: { rootId: b.id } });
  notices.raise({ id: 'large_folder', code: 'large_folder', data: { files: 6 } });
  notices.raise({ id: `sift_trash_found:${b.id}`, code: 'sift_trash_found', data: { rootId: b.id } });
  notices.raise({ id: `sift_trash_found:${small.id}`, code: 'sift_trash_found', data: { rootId: small.id } });
  await fsRef.removeRoot(b.id);
  expect(notices.list().map((n) => n.id)).toEqual([`sift_trash_found:${small.id}`]);
  // a remaining root that still fills the limit keeps them
  notices.raise({ id: 'too_many_files', code: 'too_many_files', data: { rootId: small.id } });
  L.clearRootNotices({ db, constants: { web: { maxFiles: 2, warnFiles: 2 } }, notices }, 999);
  expect(notices.list().map((n) => n.id).sort()).toEqual([`sift_trash_found:${small.id}`, 'too_many_files']);
});
