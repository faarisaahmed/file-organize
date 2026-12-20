// P07 leader services on sqlite-wasm in Node (docs/SPEC.md §7.1-§7.5, §8.9, §5.4-§5.6, §10.8): scheduler (claim/run,
// crash accounting, orderly stop, pause, ML lanes need a SW controller, battery), search adapter + supersession +
// FileDetail, render cache, user data (snapshot row, rebuild re-import, export/import/pending), settings validation.
import { test, expect } from 'playwright/test';
import { memoryDbs, coreDeps, sharedData, fakeStage, mod, addRoot, sleep, until } from './_node.mjs';

let W; let S; let Q; let R; let U; let dbs; let deps; let shared;
test.beforeAll(async () => {
  [W, S, Q, R, U] = await Promise.all(['writer', 'scheduler', 'search', 'render', 'storage'].map((m) => mod(`engine/web/${m}.js`)));
  deps = await coreDeps();
  shared = sharedData();
});
test.beforeEach(async () => { dbs = await memoryDbs(); });
test.afterEach(() => dbs.close());

function setup({ stages, swControlled = true, isModelReady = () => true, concurrency } = {}) {
  const db = dbs.index;
  const repo = W.createRepo({ deps, shared, stages, isModelReady, isRootLive: () => true });
  const writer = W.createWriter({ db, constants: shared.constants });
  const events = [];
  const scheduler = S.createScheduler({ db, writer, repo, stages, constants: shared.constants, isModelReady, swControlled,
    concurrency, emit: (t, d) => events.push([t, d]),
    ctxFor: (file, t, signal) => ({ getFile: async () => new Blob(['x']), signal, settings: {} }) });
  const root = addRoot(db);
  const file = (rel, extra = {}) => repo.upsertFile(db, { root_id: root, rel_path: rel, path: `/Docs/${rel}`, name: rel, kind: 'text', size: 1, mtime: 1, ...extra });
  return { db, repo, writer, scheduler, events, file };
}

test('scheduler runs meta -> text through the writer rule; status counts lanes and stages', async () => {
  const ran = [];
  const stages = [
    fakeStage('meta', { run: async (f) => { ran.push(['meta', f.name]); return { files: { lang: null } }; } }),
    fakeStage('text', { requires: ['meta'], lane: 'extract', run: async (f) => { ran.push(['text', f.name]); return { doc: { content: `body of ${f.name}` } }; } }),
  ];
  const { db, repo, scheduler, file } = setup({ stages });
  const ids = [file('a.txt'), file('b.txt')];
  for (const id of ids) repo.enqueue(db, id, { meta: 1 });
  scheduler.start();
  await until(() => db.value("SELECT count(*) FROM tasks WHERE stage = 'text' AND state = 2") === 2);
  expect(ran.filter((r) => r[0] === 'meta').length).toBe(2);
  expect(db.value("SELECT rowid FROM fts_docs WHERE fts_docs MATCH 'body'")).toBeTruthy();
  const st = scheduler.status();
  expect(st.stages.text.done).toBe(2);
  expect(st.lanes.extract.done).toBe(2);
  expect(st.coverage.text).toBe(2);
  scheduler.stop();
});

test('stage errors, timeouts and blocked models', async () => {
  const stages = [
    fakeStage('meta', { run: async () => { throw Object.assign(new Error('bad'), { code: 'E_CORRUPT' }); } }),
    fakeStage('slow', { lane: 'extract', timeoutMs: 50, run: () => new Promise(() => {}) }),
  ];
  const { db, repo, scheduler, file } = setup({ stages });
  const a = file('a.txt');
  repo.enqueue(db, a, { meta: 1, slow: 1 });
  scheduler.start();
  await until(() => db.value("SELECT state FROM tasks WHERE file_id = ? AND stage = 'meta'", [a]) === 3);
  expect(db.value('SELECT error FROM files WHERE id = ?', [a])).toBe('E_CORRUPT');
  await until(() => db.value("SELECT attempts FROM tasks WHERE file_id = ? AND stage = 'slow'", [a]) === 1, 3000);
  expect(db.get("SELECT state, error FROM tasks WHERE file_id = ? AND stage = 'slow'", [a])).toEqual({ state: 0, error: 'E_TIMEOUT' });
  scheduler.stop();
});

test('ML lanes start only under a service-worker controller (§10.6); io lanes still run', async () => {
  let ocrRuns = 0;
  const stages = [fakeStage('meta'), fakeStage('ocr', { lane: 'ocr', run: async () => { ocrRuns++; return { doc: { ocr: 'x' } }; } })];
  const { db, repo, scheduler, file } = setup({ stages, swControlled: false });
  const a = file('a.png', { kind: 'image' });
  repo.enqueue(db, a, { meta: 1, ocr: 2 });
  scheduler.start();
  await until(() => db.value("SELECT state FROM tasks WHERE stage = 'meta'") === 2);
  await sleep(100);
  expect(ocrRuns).toBe(0);
  expect(db.value("SELECT state FROM tasks WHERE stage = 'ocr'")).toBe(0);
  scheduler.setSwControlled(true);
  await until(() => ocrRuns === 1);
  scheduler.stop();
});

test('battery below 20% and discharging pauses heavy lanes only', async () => {
  let ocrRuns = 0;
  const stages = [fakeStage('meta'), fakeStage('ocr', { lane: 'ocr', run: async () => { ocrRuns++; return {}; } })];
  const { db, repo, scheduler, file } = setup({ stages });
  scheduler.setBattery({ charging: false, level: 0.1 });
  const a = file('a.png', { kind: 'image' });
  repo.enqueue(db, a, { meta: 1, ocr: 2 });
  scheduler.start();
  await until(() => db.value("SELECT state FROM tasks WHERE stage = 'meta'") === 2);
  await sleep(100);
  expect(ocrRuns).toBe(0);
  expect(scheduler.status()).toMatchObject({ paused: true, pauseReason: 'battery' });
  scheduler.setBattery({ charging: true, level: 0.1 });
  await until(() => ocrRuns === 1);
  scheduler.stop();
});

test('pause/resume persist in settings; pause stops claiming', async () => {
  let runs = 0;
  const stages = [fakeStage('meta', { run: async () => { runs++; return {}; } })];
  const { db, repo, scheduler, file } = setup({ stages });
  scheduler.start();
  const st = await scheduler.pause({ until: null });
  expect(st.paused).toBe(true);
  expect(JSON.parse(db.value("SELECT value FROM settings WHERE key = 'queue.paused'"))).toBe(true);
  repo.enqueue(db, file('a.txt'), { meta: 1 });
  scheduler.wake(0);
  await sleep(100);
  expect(runs).toBe(0);
  await scheduler.resume();
  await until(() => runs === 1);
  expect(JSON.parse(db.value("SELECT value FROM settings WHERE key = 'queue.paused'"))).toBe(false);
  scheduler.stop();
});

test('crash accounting (§7.2): unclean session fails heavy suspects with E_TOO_LARGE, others attempts+1; orderly stop is clean', async () => {
  const stages = [fakeStage('meta'), fakeStage('speech', { lane: 'speech' })];
  const { db, repo, scheduler, file } = setup({ stages });
  const a = file('a.txt');
  const b = file('b.m4a', { kind: 'audio' });
  repo.enqueue(db, a, { meta: 1 });
  repo.enqueue(db, b, { speech: 5 });
  db.run('UPDATE tasks SET state = 1');
  repo.setSetting(db, 'session.clean', 0);
  const rec = scheduler.recover();
  expect(rec).toEqual({ suspects: 2, failed: 1 });
  expect(db.get("SELECT state, attempts FROM tasks WHERE stage = 'meta'")).toEqual({ state: 0, attempts: 1 });
  expect(db.get("SELECT state, error FROM tasks WHERE stage = 'speech'")).toEqual({ state: 3, error: 'E_TOO_LARGE' });
  expect(JSON.parse(db.value("SELECT value FROM settings WHERE key = 'session.clean'"))).toBe(0);
  // orderly stop: running rows back to queued WITHOUT attempts+1, then session.clean = 1
  db.run("UPDATE tasks SET state = 1 WHERE stage = 'meta'");
  scheduler.stop();
  expect(db.get("SELECT state, attempts FROM tasks WHERE stage = 'meta'")).toEqual({ state: 0, attempts: 1 });
  expect(JSON.parse(db.value("SELECT value FROM settings WHERE key = 'session.clean'"))).toBe(1);
});

test('crash accounting: a session the page reported closed (pagehide marker) is clean; any other id is a crash (§7.2)', async () => {
  const stages = [fakeStage('meta'), fakeStage('ocr', { lane: 'ocr' })];
  const { db, repo, scheduler, file } = setup({ stages });
  const a = file('a.png', { kind: 'image' });
  repo.enqueue(db, a, { ocr: 2 });
  const s1 = scheduler.recover({ session: 'S1' });
  expect(s1.session).toBe('S1');
  expect(JSON.parse(db.value("SELECT value FROM settings WHERE key = 'session.id'"))).toBe('S1');
  // session S1 ends by a tab close: the worker dies before its orderly stop, so session.clean stays 0
  db.run('UPDATE tasks SET state = 1');
  const s2 = scheduler.recover({ closedSession: 'S1', session: 'S2' });
  expect(s2).toEqual({ suspects: 0, failed: 0 });
  expect(db.get("SELECT state, attempts, error FROM tasks WHERE stage = 'ocr'")).toEqual({ state: 0, attempts: 0, error: null });
  // session S2 crashes; the marker still names S1, so the running OCR row is a crash suspect
  db.run('UPDATE tasks SET state = 1');
  const s3 = scheduler.recover({ closedSession: 'S1' });
  expect(s3).toEqual({ suspects: 1, failed: 1 });
  expect(db.get("SELECT state, error FROM tasks WHERE stage = 'ocr'")).toEqual({ state: 3, error: 'E_TOO_LARGE' });
  expect(typeof s3.session).toBe('string');
  expect(s3.session).not.toBe('S2');
  // no marker at all (storage blocked) behaves as before
  db.run("UPDATE tasks SET state = 1, error = NULL, attempts = 0");
  expect(scheduler.recover({}).suspects).toBe(1);
});

test('model ready releases needs_model rows; prioritize moves pending tasks to P0 and include enqueues with force', async () => {
  const stages = [fakeStage('meta'), fakeStage('video', { lane: 'video', priority: 6 })];
  const { db, repo, scheduler, file } = setup({ stages });
  const a = file('a.mp4', { kind: 'video' });
  repo.enqueue(db, a, { meta: 1 }, null, { blocked: { meta: 'needs_model:x' } });
  expect(db.value('SELECT state FROM tasks')).toBe(5);
  await scheduler.modelReady('x');
  expect(db.value('SELECT state FROM tasks')).toBe(0);
  await scheduler.prioritize([a], { include: ['video'] });
  expect(db.all('SELECT stage, priority, args FROM tasks ORDER BY stage')).toEqual([
    { stage: 'meta', priority: 0, args: null }, { stage: 'video', priority: 0, args: '{"force":true}' }]);
  const r = await scheduler.retry(null);
  expect(r).toEqual({ requeued: 0 });
});

test('search: supersession rejects the older waiting call on the same channel; other channels unaffected', async () => {
  const calls = [];
  const flow = {
    runSearch: (a, q) => { calls.push(q); a.check(); return { q, total: 0, hits: [], tookMs: 0 }; },
    runFacets: (a, q) => ({ total: 0 }),
    runHome: () => ({ recent: [] }), runMatches: () => [], runGetText: () => ({ text: '' }),
  };
  const writer = W.createWriter({ db: dbs.index, constants: shared.constants });
  const s = Q.createSearch({ db: dbs.index, flow, shared, writer });
  const p1 = s.search('a');
  const p2 = s.search('ab');
  const p3 = s.search('x', { channel: 'tag' });
  await expect(p1).rejects.toMatchObject({ code: 'E_SUPERSEDED' });
  expect((await p2).q).toBe('ab');
  expect((await p3).q).toBe('x');
  expect(calls).toEqual(['ab', 'x']);
  expect(writer.userIdle()).toBe(false);
  await expect(s.getText(1, { col: 'title' })).rejects.toMatchObject({ code: 'E_BAD_REQUEST' });
});

test('getFile builds a FileDetail (path, tags, labels, stages, duplicates, textStats in code points)', async () => {
  const db = dbs.index;
  const { categories } = { categories: await mod('engine/core/categories.js') };
  const repo = W.createRepo({ deps, shared });
  const root = addRoot(db);
  const mk = (rel, extra) => repo.upsertFile(db, { root_id: root, rel_path: rel, path: `/Docs/${rel}`, name: rel.split('/').pop(), kind: 'image', size: 5, mtime: 1, ...extra });
  const a = mk('Pics/a.jpg', { content_hash: 'h1' });
  const b = mk('Pics/b.jpg', { content_hash: 'h1' });
  repo.tagFiles(db, [a], ['holiday']);
  repo.setLabels(db, a, [{ label: 'dog', confidence: 0.9 }], 'mobileclip');
  repo.setDoc(db, a, { content: '😀 hi' });
  repo.enqueue(db, a, { ocr: 2 });
  const s = Q.createSearch({ db, flow: {}, shared, categories });
  const d = s.fileDetail(a);
  expect(d.path).toBe('/Docs/Pics/a.jpg');
  expect(d.relPath).toBe('Pics/a.jpg');
  expect(d.group).toBe('photos');
  expect(d.tags).toEqual(['holiday']);
  expect(d.labels).toEqual([{ label: 'dog', confidence: 0.9, source: 'mobileclip' }]);
  expect(d.stages).toEqual({ ocr: 'queued' });
  expect(d.pendingDeep).toBe(true);
  expect(d.hasThumb).toBe(true);
  expect(d.duplicates).toEqual([{ id: b, path: '/Docs/Pics/b.jpg' }]);
  expect(d.textStats.content).toBe(4);
  expect(Array.isArray(d.suggestedTags)).toBe(true);
  expect(() => s.fileDetail(999)).toThrow(/no such file/);
});

test('render: cache hit, shared in-flight renders, names-only never rendered, invalidate', async () => {
  const db = dbs.index;
  const repo = W.createRepo({ deps, shared });
  const root = addRoot(db);
  const a = repo.upsertFile(db, { root_id: root, rel_path: 'a.jpg', path: '/Docs/a.jpg', name: 'a.jpg', kind: 'image', size: 5, mtime: 1 });
  const p = repo.upsertFile(db, { root_id: root, rel_path: '.ssh/k.png', path: '/Docs/.ssh/k.png', name: 'k.png', kind: 'image', size: 5, mtime: 1, sensitivity: 1 });
  let renders = 0;
  const extract = { renderThumb: async () => { renders++; await sleep(20); return { mime: 'image/webp', bytes: new Uint8Array([1, 2, 3]) }; },
    renderPage: async () => null };
  const fs = { getFile: async () => new Blob(['x']) };
  const r = R.createRender({ thumbs: dbs.thumbs, db, fs, extract, waitSec: 2 });
  const [x, y] = await Promise.all([r.render(a, 's256'), r.render(a, 's256')]);
  expect(renders).toBe(1);
  expect([...x.bytes]).toEqual([1, 2, 3]);
  expect(y.mime).toBe('image/webp');
  await r.render(a, 's256');
  expect(renders).toBe(1);
  expect(await r.render(p, 's256')).toBe(null);
  expect(await r.render(a, 'bogus')).toBe(null);
  r.invalidate([a]);
  await r.render(a, 's256');
  expect(renders).toBe(2);
  expect(R.parseVariant('p3w1200')).toEqual({ type: 'page', page: 3, width: 1200 });
  expect(R.parseVariant('f1500')).toEqual({ type: 'frame', ms: 1500, width: 640 });
  expect(R.parseVariant('f1500w320')).toEqual({ type: 'frame', ms: 1500, width: 320 });
});

test('render: a render that outlasts render.waitSec returns null, still finishes, and the next request gets it from the cache', async () => {
  const db = dbs.index;
  const repo = W.createRepo({ deps, shared });
  const root = addRoot(db);
  const v = repo.upsertFile(db, { root_id: root, rel_path: 'slow.mov', path: '/Docs/slow.mov', name: 'slow.mov', kind: 'video', size: 5, mtime: 1 });
  let renders = 0;
  const ml = { posterFrame: async () => { renders++; await sleep(1500); return { mime: 'image/webp', bytes: new Uint8Array([7, 8]) }; } };
  const r = R.createRender({ thumbs: dbs.thumbs, db, fs: { getFile: async () => new Blob(['x']) }, ml, waitSec: 1 });
  expect(await r.render(v, 's256')).toBe(null);                    // gave up waiting after 1 s
  const again = await r.render(v, 's256');                         // shares the render still running
  expect(again && [...again.bytes]).toEqual([7, 8]);
  expect(renders).toBe(1);
  expect(r.cached(v, 's256')).not.toBe(null);
});

test('user data: snapshot row rewritten after changes, rebuilt index re-imports it, pending entries match after a scan', async () => {
  const db = dbs.index;
  let ud;
  const repo = W.createRepo({ deps, shared, onUserData: () => ud && ud.touched() });
  const writer = W.createWriter({ db, constants: shared.constants });
  const constants = { ...shared.constants, userdata: { snapshotDebounceSec: 0.05 } };
  ud = U.createUserData({ db, journal: dbs.journal, writer, repo, constants });
  const root = addRoot(db);
  const a = repo.upsertFile(db, { root_id: root, rel_path: 'Taxes/a.pdf', path: '/Docs/Taxes/a.pdf', name: 'a.pdf', kind: 'pdf', size: 99, mtime: 1, quick_hash: 'q1' });
  await writer.submit((d) => repo.tagFiles(d, [a], ['tax 2024']));
  await writer.submit((d) => repo.setFavorite(d, [a], true));
  await writer.submit((d) => repo.savedCreate(d, 'Taxes', 'tag:"tax 2024"'));
  await until(() => dbs.journal.get('SELECT doc FROM userdata WHERE id = 1'), 2000);
  const snap = JSON.parse(dbs.journal.value('SELECT doc FROM userdata WHERE id = 1'));
  expect(snap.format).toBe('sift-userdata');
  expect(snap.files).toEqual([{ relPath: 'Taxes/a.pdf', rootName: 'Docs', size: 99, quickHash: 'q1', contentHash: null,
    tags: ['tax 2024'], favorite: true, dismissedLabels: [] }]);
  expect(snap.savedSearches).toEqual([{ name: 'Taxes', query: 'tag:"tax 2024"', pinned: true }]);

  // index lost: a fresh index + the same journal
  const fresh = await memoryDbs();
  const repo2 = W.createRepo({ deps, shared });
  const writer2 = W.createWriter({ db: fresh.index, constants: shared.constants });
  const ud2 = U.createUserData({ db: fresh.index, journal: dbs.journal, writer: writer2, repo: repo2, constants });
  const out = await ud2.restoreAfterRebuild();
  expect(out).toEqual({ matched: 0, pending: 1 });
  expect(repo2.savedList(fresh.index).map((s) => s.name)).toEqual(['Taxes']);
  // the folder is added again under another name; size + quick_hash match
  const root2 = addRoot(fresh.index, 'Documents');
  const id2 = repo2.upsertFile(fresh.index, { root_id: root2, rel_path: 'x/a.pdf', path: '/Documents/x/a.pdf', name: 'a.pdf', kind: 'pdf', size: 99, mtime: 1, quick_hash: 'q1' });
  expect(await ud2.retryPending()).toEqual({ matched: 1, pending: 0 });
  expect(fresh.index.value('SELECT favorite FROM files WHERE id = ?', [id2])).toBe(1);
  expect(repo2.listTags(fresh.index).map((t) => t.name)).toEqual(['tax 2024']);
  fresh.close();
});

test('export / import: union tags, OR favorites, unmatched kept as import.pending; bad documents refused', async () => {
  const db = dbs.index;
  const repo = W.createRepo({ deps, shared });
  const writer = W.createWriter({ db, constants: shared.constants });
  const ud = U.createUserData({ db, journal: dbs.journal, writer, repo, constants: shared.constants });
  const root = addRoot(db);
  const a = repo.upsertFile(db, { root_id: root, rel_path: 'a.txt', path: '/Docs/a.txt', name: 'a.txt', kind: 'text', size: 1, mtime: 1 });
  repo.tagFiles(db, [a], ['old']);
  const doc = { format: 'sift-userdata', version: 1, tags: [{ name: 'new', createdAt: 5 }], savedSearches: [],
    files: [{ relPath: 'a.txt', rootName: 'Docs', size: 1, tags: ['new'], favorite: true, dismissedLabels: ['receipt'] },
      { relPath: 'zzz.txt', rootName: 'Gone', size: 7, tags: ['x'] }] };
  expect(await ud.importDoc(doc)).toEqual({ matched: 1, pending: 1 });
  expect(db.all('SELECT t.name FROM file_tags ft JOIN tags t ON t.id = ft.tag_id WHERE ft.file_id = ? ORDER BY t.name', [a]).map((r) => r.name)).toEqual(['new', 'old']);
  expect(db.value('SELECT favorite FROM files WHERE id = ?', [a])).toBe(1);
  expect(db.value("SELECT dismissed FROM file_labels WHERE file_id = ? AND label = 'receipt'", [a])).toBe(1);
  const pending = JSON.parse(db.value("SELECT value FROM settings WHERE key = 'import.pending'"));
  expect(pending[0]).toMatchObject({ relPath: 'zzz.txt', origin: 'import' });
  const exported = ud.buildDoc();
  expect(exported.engine).toBe('web');
  expect(exported.files[0].tags.sort()).toEqual(['new', 'old']);
  await expect(ud.importDoc({ format: 'nope' })).rejects.toMatchObject({ code: 'E_BAD_REQUEST' });
  await expect(ud.importDoc('not json')).rejects.toMatchObject({ code: 'E_BAD_REQUEST' });
});

test('settings: defaults, validation, internal keys hidden', () => {
  const db = dbs.index;
  expect(U.readSettings(db)['reading.ocrLanguages']).toEqual(['eng']);
  expect(() => U.validateSettings({ 'import.pending': [] })).toThrow(/unknown setting/);
  expect(() => U.validateSettings({ 'ui.sort': 'oldest' })).toThrow(/invalid value/);
  expect(() => U.validateSettings({ 'history.keepDays': 0 })).toThrow();
  expect(U.validateSettings({ 'ui.sort': 'newest', 'backup.autoExport': true })).toEqual({ 'ui.sort': 'newest', 'backup.autoExport': true });
  db.run("INSERT INTO settings(key, value) VALUES ('session.clean', '1'), ('ui.sort', '\"newest\"')");
  const s = U.readSettings(db);
  expect(s['ui.sort']).toBe('newest');
  expect('session.clean' in s).toBe(false);
});

test('claims only what a lane can start: state=1 means running, so a tab crash blames only the file being read (§7.2)', async () => {
  let release;
  const gate = new Promise((r) => { release = r; });
  let ocrStarted = 0;
  const stages = [fakeStage('ocr', { lane: 'ocr', run: async () => { ocrStarted++; await gate; return { doc: { ocr: 'x' } }; } }),
    fakeStage('meta', { run: async () => { await gate; return {}; } })];
  const { db, repo, writer, scheduler, file } = setup({ stages, concurrency: { ocr: 1, io: 2 } });
  for (let i = 0; i < 25; i++) repo.enqueue(db, file(`p${i}.png`, { kind: 'image' }), { ocr: 2, meta: 1 });
  scheduler.start();
  await until(() => ocrStarted === 1 && db.value("SELECT count(*) FROM tasks WHERE stage = 'meta' AND state = 1") === 2);
  await sleep(100);
  expect(db.value("SELECT count(*) FROM tasks WHERE stage = 'ocr' AND state = 1")).toBe(1);
  expect(db.value("SELECT count(*) FROM tasks WHERE stage = 'meta' AND state = 1")).toBe(2);
  expect(scheduler.status().lanes.ocr).toMatchObject({ running: 1, queued: 24 });
  // the tab dies here: the next leader start sees exactly 3 suspects; only the one OCR file fails at once
  repo.setSetting(db, 'session.clean', 0);
  const next = S.createScheduler({ db, writer, repo, stages, constants: shared.constants, emit: () => {}, ctxFor: () => ({}) });
  expect(next.recover()).toEqual({ suspects: 3, failed: 1 });
  expect(db.value("SELECT count(*) FROM tasks WHERE stage = 'ocr' AND state = 3 AND error = 'E_TOO_LARGE'")).toBe(1);
  expect(db.value("SELECT count(*) FROM tasks WHERE stage = 'meta' AND attempts = 1")).toBe(2);
  expect(db.value("SELECT count(*) FROM tasks WHERE attempts > 0")).toBe(3);
  scheduler.stop();
  release();
});

test('an idle model-heavy lane never starves the other: speech runs while the ml lane has nothing to do (P13 e2e)', async () => {
  // The ml lane comes first in lane order and claims (finding nothing) on every tick; its claim in flight used to block
  // the speech lane in the same tick, so speech tasks stayed queued forever once the labels work was done.
  const live = { speech: 0, ml: 0 };
  let overlap = 0;
  const heavy = (lane) => async () => {
    live[lane]++;
    if (live.speech && live.ml) overlap++;
    await sleep(30);
    live[lane]--;
    return { doc: lane === 'speech' ? { transcript: 'spoken words' } : {} };
  };
  const stages = [fakeStage('meta'), fakeStage('labels', { lane: 'ml', run: heavy('ml') }), fakeStage('speech', { lane: 'speech', run: heavy('speech') })];
  const { db, repo, scheduler, file } = setup({ stages });
  const a = file('a.m4a', { kind: 'audio' });
  repo.enqueue(db, a, { meta: 1, speech: 5 });
  scheduler.start();
  await until(() => db.value("SELECT state FROM tasks WHERE file_id = ? AND stage = 'speech'", [a]) === 2, 6000);
  // both lanes with work: they alternate, never together
  const ids = ['b.jpg', 'c.jpg', 'd.jpg'].map((n) => file(n, { kind: 'image' }));
  const sp = ['e.m4a', 'f.m4a', 'g.m4a'].map((n) => file(n, { kind: 'audio' }));
  for (const id of ids) repo.enqueue(db, id, { labels: 3 });
  for (const id of sp) repo.enqueue(db, id, { speech: 3 });
  scheduler.wake();
  await until(() => db.value("SELECT count(*) FROM tasks WHERE stage IN ('labels', 'speech') AND state = 2") === 7, 15000);
  expect(overlap).toBe(0);
  scheduler.stop();
});

test('a battery pause leaves no claimed rows behind: waiting heavy work stays queued, not running', async () => {
  let release;
  const gate = new Promise((r) => { release = r; });
  let runs = 0;
  const stages = [fakeStage('ocr', { lane: 'ocr', run: async () => { runs++; await gate; return {}; } })];
  const { db, repo, scheduler, file } = setup({ stages, concurrency: { ocr: 1 } });
  for (let i = 0; i < 10; i++) repo.enqueue(db, file(`p${i}.png`, { kind: 'image' }), { ocr: 2 });
  scheduler.start();
  await until(() => runs === 1);
  scheduler.setBattery({ charging: false, level: 0.1 });
  release();
  await until(() => db.value("SELECT count(*) FROM tasks WHERE state = 2") === 1);
  await sleep(150);
  expect(runs).toBe(1);
  expect(db.value('SELECT count(*) FROM tasks WHERE state = 1')).toBe(0);
  expect(scheduler.status()).toMatchObject({ paused: true, pauseReason: 'battery', lanes: { ocr: { running: 0, queued: 9 } } });
  scheduler.stop();
});

test('prioritize accepts the §6.7 ctx form (ids, include[]) and the RPC form (ids, {include})', async () => {
  const stages = [fakeStage('meta'), fakeStage('video', { lane: 'video', priority: 6 }), fakeStage('speech', { lane: 'speech', priority: 5 })];
  const { db, repo, scheduler, file } = setup({ stages });
  const a = file('a.mp4', { kind: 'video' });
  repo.enqueue(db, a, { meta: 1 });
  await scheduler.prioritize([a], ['video']);
  await scheduler.prioritize([a], { include: ['speech'] });
  expect(db.all('SELECT stage, priority, args FROM tasks ORDER BY stage')).toEqual([
    { stage: 'meta', priority: 0, args: null }, { stage: 'speech', priority: 0, args: '{"force":true}' },
    { stage: 'video', priority: 0, args: '{"force":true}' }]);
});

test('hash stage reads constants limits.hashMaxBytesWeb from ctx.limits', async () => {
  const { stage, HASH_MAX_BYTES } = await mod('engine/web/stages/hash.js');
  expect(HASH_MAX_BYTES).toBe(shared.constants.limits.hashMaxBytesWeb);
  const ctx = { limits: { hashMaxBytesWeb: 4 }, getFile: async () => new Blob(['hello']), settings: {} };
  expect(await stage.run({ size: 5, sensitivity: 0 }, ctx)).toEqual({ skip: 'E_TOO_LARGE' });
  const ok = await stage.run({ size: 5, sensitivity: 0 }, { ...ctx, limits: shared.constants.limits });
  expect(ok.files.content_hash).toBe('2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824');
});

test('importing the same document twice keeps one pending entry per file', async () => {
  const db = dbs.index;
  const repo = W.createRepo({ deps, shared });
  const writer = W.createWriter({ db, constants: shared.constants });
  const ud = U.createUserData({ db, journal: dbs.journal, writer, repo, constants: shared.constants });
  const doc = { format: 'sift-userdata', version: 1, tags: [], savedSearches: [],
    files: [{ relPath: 'zzz.txt', rootName: 'Gone', size: 7, tags: ['x'] }, { relPath: 'yyy.txt', rootName: 'Gone', size: 3, tags: ['y'] }] };
  expect(await ud.importDoc(doc)).toEqual({ matched: 0, pending: 2 });
  doc.files[0].tags = ['x', 'z'];
  expect(await ud.importDoc(doc)).toEqual({ matched: 0, pending: 2 });
  const pending = JSON.parse(db.value("SELECT value FROM settings WHERE key = 'import.pending'"));
  expect(pending.map((p) => p.relPath)).toEqual(['zzz.txt', 'yyy.txt']);
  expect(pending[0].tags).toEqual(['x', 'z']);
});

test('notices: a dismissed notice stays quiet while its condition lasts and returns after it cleared', async () => {
  const { createNotices } = await mod('engine/web/leader.js');
  const events = [];
  const n = createNotices((t, v) => events.push(v.id));
  const full = { code: 'storage_full', level: 'warn', message: 'Browser storage is almost full.' };
  n.raise(full);
  n.raise(full);
  expect(events).toEqual(['storage_full']);
  n.dismiss('storage_full');
  n.raise(full);                       // the next 60 s storage tick
  expect(n.list()).toEqual([]);
  expect(events).toEqual(['storage_full']);
  n.clear('storage_full');             // usage dropped below 80%
  n.raise(full);                       // and rose again later
  expect(n.list().map((x) => x.id)).toEqual(['storage_full']);
  expect(events).toEqual(['storage_full', 'storage_full']);
});

test('pending entries are user data: export, the journal row and a second index loss keep them (§5.4, §5.6)', async () => {
  const db = dbs.index;
  let ud;
  const repo = W.createRepo({ deps, shared, onUserData: () => ud && ud.touched() });
  const writer = W.createWriter({ db, constants: shared.constants });
  const constants = { ...shared.constants, userdata: { snapshotDebounceSec: 0.05 } };
  let t = 1000;
  ud = U.createUserData({ db, journal: dbs.journal, writer, repo, constants, now: () => t });
  const root = addRoot(db);
  const a = repo.upsertFile(db, { root_id: root, rel_path: 'a.txt', path: '/Docs/a.txt', name: 'a.txt', kind: 'text', size: 5, mtime: 1, quick_hash: 'qa' });
  await writer.submit((d) => repo.tagFiles(d, [a], ['kept']));
  // an organize move outside every root parks the file's data in import.pending (origin organize, never expires)
  await writer.submit((d) => repo.setSetting(d, 'import.pending', [{ relPath: 'Out/b.pdf', rootName: 'Elsewhere', size: 9, quickHash: 'qb',
    contentHash: null, tags: ['moved'], favorite: true, dismissedLabels: [], origin: 'organize', at: 10 }]));
  const exported = ud.buildDoc();
  expect(exported.files).toHaveLength(2);
  expect(exported.files[1]).toEqual({ relPath: 'Out/b.pdf', rootName: 'Elsewhere', size: 9, quickHash: 'qb', tags: ['moved'],
    favorite: true, dismissedLabels: [], origin: 'organize', at: 10 });
  // the pending write alone rewrites the journal row
  await until(() => { const r = dbs.journal.get('SELECT doc FROM userdata WHERE id = 1'); return r && JSON.parse(r.doc).files.length === 2; }, 2000);

  // index lost: everything waits in import.pending (no roots yet); waiting entries keep their origin and date on restore
  const fresh = await memoryDbs();
  let ud2;
  const repo2 = W.createRepo({ deps, shared, onUserData: () => ud2 && ud2.touched() });
  const writer2 = W.createWriter({ db: fresh.index, constants: shared.constants });
  t = 5000;
  ud2 = U.createUserData({ db: fresh.index, journal: dbs.journal, writer: writer2, repo: repo2, constants, now: () => t });
  expect(await ud2.restoreAfterRebuild()).toEqual({ matched: 0, pending: 2 });
  const pend = JSON.parse(fresh.index.value("SELECT value FROM settings WHERE key = 'import.pending'"));
  expect(pend.map((p) => [p.relPath, p.origin, p.at])).toEqual([['a.txt', 'import', 5000], ['Out/b.pdf', 'organize', 10]]);
  // a tag change on the near-empty index rewrites the journal row: the waiting entries must still be in it
  const other = repo2.upsertFile(fresh.index, { root_id: addRoot(fresh.index, 'New'), rel_path: 'n.txt', path: '/New/n.txt', name: 'n.txt', kind: 'text', size: 1, mtime: 1 });
  await writer2.submit((d) => repo2.tagFiles(d, [other], ['fresh']));
  await sleep(200);
  await ud2.flushSnapshot();
  const row = JSON.parse(dbs.journal.value('SELECT doc FROM userdata WHERE id = 1'));
  expect(row.files.map((f) => f.relPath).sort()).toEqual(['Out/b.pdf', 'a.txt', 'n.txt']);
  // a second index loss still restores all three
  const third = await memoryDbs();
  const repo3 = W.createRepo({ deps, shared });
  const ud3 = U.createUserData({ db: third.index, journal: dbs.journal, writer: W.createWriter({ db: third.index, constants: shared.constants }), repo: repo3, constants });
  expect(await ud3.restoreAfterRebuild()).toEqual({ matched: 0, pending: 3 });
  // the organize entry never expires; the import entry expires 30 days after it started waiting
  t = 1000 + 31 * 86400;
  const r3 = await ud2.retryPending();
  expect(r3.pending).toBe(1);
  expect(JSON.parse(fresh.index.value("SELECT value FROM settings WHERE key = 'import.pending'")).map((p) => p.origin)).toEqual(['organize']);
  fresh.close();
  third.close();
});

test('import applies backup settings only where still default; export carries every user setting (§5.6, Mac parity)', async () => {
  const db = dbs.index;
  const repo = W.createRepo({ deps, shared });
  const writer = W.createWriter({ db, constants: shared.constants });
  const seen = [];
  const ud = U.createUserData({ db, journal: dbs.journal, writer, repo, constants: shared.constants, onSettings: (s) => seen.push(s) });
  repo.setSetting(db, 'history.keepDays', 30);            // the user changed this one: an import must not overwrite it
  const doc = { format: 'sift-userdata', version: 1, engine: 'mac', tags: [], savedSearches: [], files: [],
    settings: { 'ui.sort': 'newest', 'history.keepDays': 365, 'reading.videoTextAuto': false, 'reading.ocrLanguages': ['ja-JP', 'en-US'],
      'backup.autoExport': true, 'reading.pauseOnBattery': true, 'privacy.sensitiveDefaults': 'yes', 'log.level': 'debug' } };
  expect(await ud.importDoc(doc)).toEqual({ matched: 0, pending: 0 });
  const s = U.readSettings(db);
  expect(s['ui.sort']).toBe('newest');
  expect(s['reading.videoTextAuto']).toBe(false);
  expect(s['history.keepDays']).toBe(30);
  expect(s['reading.ocrLanguages']).toEqual(['eng']);
  expect(s['backup.autoExport']).toBe(false);
  expect(s['reading.pauseOnBattery']).toBe(false);
  expect(s['privacy.sensitiveDefaults']).toBe(true);       // invalid value ignored
  expect(s['log.level']).toBe('info');                     // not a user setting
  expect(seen).toHaveLength(1);
  expect(seen[0]['ui.sort']).toBe('newest');
  // nothing left to apply: no settings callback
  await ud.importDoc(doc);
  expect(seen).toHaveLength(1);
  const out = ud.buildDoc();
  expect(Object.keys(out.settings).sort()).toEqual([...U.EXPORT_SETTINGS].sort());
  expect(out.settings['reading.ocrLanguages']).toEqual(['eng']);
  expect(out.settings['backup.autoExport']).toBe(false);
  // junk entries are dropped, not parked
  const r = await ud.importDoc({ format: 'sift-userdata', version: 1, files: [{ relPath: 'x', rootName: 'R', tags: [] }, { tags: ['t'] }, 'junk',
    { relPath: 'y', rootName: 'R', tags: ['t'], evil: { big: 1 } }] });
  expect(r).toEqual({ matched: 0, pending: 1 });
  const pend = JSON.parse(db.value("SELECT value FROM settings WHERE key = 'import.pending'"));
  expect(pend).toHaveLength(1);
  expect('evil' in pend[0]).toBe(false);
});

test('engine capabilities from the worker follow §6.5 (Chromium column)', async () => {
  const { workerCaps } = await mod('engine/web/leader.js');
  const c = workerCaps();
  expect(c).toMatchObject({ snapshotRoots: false, webgpu: false, ocrImages: true, imageLabels: true, transcribeAudio: true,
    pdfPageRender: true, serviceWorker: true, fileInput: true, jobsSurviveReload: true, exportIndex: true });
  expect(c.videoText).toBe(typeof globalThis.VideoDecoder === 'function');
  expect(c.frameExtraction).toBe(true);                    // §6.5: true in every browser column
  const { VERSION } = await mod('engine/web/leader.js');
  const { readFileSync } = await import('node:fs');
  expect(VERSION).toBe(JSON.parse(readFileSync(new URL('../../../package.json', import.meta.url), 'utf8')).version);
});
