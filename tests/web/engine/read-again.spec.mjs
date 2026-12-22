// Reading photos again when the photo text helper is installed (scheduler.js "reading again", stages/ocr.js `reread`;
// rules in docs/V2-PLAN.md §11.1, 2026-12-22). The real scheduler, writer and ocr stage over sqlite-wasm in memory; only
// the readers are fake. No browser. The same with the real model and a real library: tests/web/ml/ppocr.spec.mjs. Owner: W3-OCR.
import { test, expect } from 'playwright/test';
import { addRoot, coreDeps, fakeStage, memoryDbs, mod, sharedData, sleep, until } from './_node.mjs';

const HELPER = 'ppocr-v5';
const OLD = 'tesseract.js-7-fast-eng';
const NEW = 'pp-ocrv5-mobile-latin';
const KEY = 'ocr.photoHelper';

let W; let S; let ocr; let deps; let shared; let dbs;
test.beforeAll(async () => {
  [W, S] = await Promise.all(['writer', 'scheduler'].map((m) => mod(`engine/web/${m}.js`)));
  ({ stage: ocr } = await mod('engine/web/stages/ocr.js'));
  deps = await coreDeps();
  shared = sharedData();
});
test.beforeEach(async () => { dbs = await memoryDbs(); });
test.afterEach(() => dbs.close());

const lines = (text) => ({ text, lines: [{ text, box: [0.1, 0.1, 0.5, 0.1], conf: 91 }] });

/** One session over the index: `ready` is the installed helper, `photoText`/`tesseract` the two readers. */
function session({ ready = false, photoText = async () => lines('clear words'), tesseract = async () => lines('blurry wrds'), others = [], ...extra } = {}) {
  const db = dbs.index;
  const st = { ready, photoText, tesseract, order: [], events: [], stages: null };
  const stages = [ocr, ...others];
  const isModelReady = (id) => id === HELPER && st.ready;
  const repo = W.createRepo({ deps, shared, stages: [ocr], isModelReady, isRootLive: () => true });
  let scheduler = null;
  const writer = W.createWriter({ db, constants: shared.constants, onCommit: () => { if (scheduler) scheduler.changed(); } });
  const ml = (file) => ({
    isReady: isModelReady,
    ocr: async (_, o) => { st.order.push(`tesseract ${file.name}`); return st.tesseract(file, o); },
    photoText: async (_, o) => { st.order.push(`helper ${file.name}`); return st.photoText(file, o); },
  });
  scheduler = S.createScheduler({ db, writer, repo, stages, constants: shared.constants, isModelReady, isModelOffered: () => true, swControlled: true,
    emit: (t, d) => st.events.push([t, d]), againIdleMs: 40, concurrency: { ocr: 2 },
    ctxFor: (file, t, signal) => ({ signal, settings: {}, getFile: async () => new Blob(['x']), ml: ml(file),
      extract: { decodeImage: async () => ({ width: 800, height: 600, close() {} }), renderPage: async () => null } }), ...extra });
  st.install = async () => { st.ready = true; await scheduler.modelReady(HELPER); };
  /** What the leader does at start: recover, the model announces itself, the catalogue is known. */
  st.start = async () => {
    const rec = scheduler.recover();
    scheduler.start();
    if (st.ready) await scheduler.modelReady(HELPER);
    await scheduler.modelsOffered();
    return rec;
  };
  return Object.assign(st, { db, repo, writer, scheduler });
}

function photo(s, root, name, more = {}) {
  return s.repo.upsertFile(s.db, { root_id: root, rel_path: name, path: `/Docs/${name}`, name, ext: name.split('.').pop(), kind: 'image', size: 1, mtime: 1000, width: 800, height: 600, ...more });
}
const row = (db, id) => db.get('SELECT state, producer, args, priority, error FROM tasks WHERE file_id = ? AND stage = ?', [id, 'ocr']);
const text = (db, id) => db.value('SELECT ocr FROM doc_text WHERE file_id = ?', [id]);
const finds = (db, word) => db.all('SELECT rowid AS id FROM fts_docs WHERE fts_docs MATCH ?', [`ocr:${word}`]).map((r) => r.id);
const undone = (db) => db.value("SELECT count(*) FROM tasks WHERE stage = 'ocr' AND state <> 2");

/** Photos read by Tesseract before the helper was there. */
async function library(s, names, more) {
  const root = addRoot(s.db);
  const ids = names.map((n) => photo(s, root, n, more));
  for (const id of ids) s.repo.enqueue(s.db, id, { ocr: 4 });
  await s.start();
  await until(() => undone(s.db) === 0);
  for (const id of ids) expect(row(s.db, id)).toMatchObject({ state: 2, producer: OLD, args: null });
  s.order.length = 0;
  return { root, ids };
}

test('installing the helper reads the photos again, once: new text, new words found, the user\'s own data untouched', async () => {
  const s = session();
  const { ids } = await library(s, ['a.jpg', 'b.jpg']);
  const { db } = s;
  const [a, b] = ids;
  db.run('UPDATE files SET favorite = 1 WHERE id = ?', [a]);
  db.run("INSERT INTO tags(name, created_at) VALUES ('trip', 1)");
  db.run('INSERT INTO file_tags(file_id, tag_id, added_at) VALUES (?, 1, 1)', [a]);
  const mine = () => [db.all('SELECT id, name, path, folder, favorite FROM files ORDER BY id'), db.all('SELECT file_id, tag_id FROM file_tags')];
  const before = mine();
  await sleep(300);
  expect(s.order).toEqual([]);                                       // nothing happens without the helper
  let atRead = null;
  s.photoText = async () => { atRead ??= [finds(db, 'blurry'), text(db, a)]; return lines('clear words'); };
  await s.install();
  await until(() => row(db, a).producer === NEW && row(db, b).producer === NEW);
  expect(atRead).toEqual([ids, 'blurry wrds']);                      // the old text was found until the new was stored
  expect(ids.map((id) => [row(db, id).state, row(db, id).args, text(db, id)])).toEqual(ids.map(() => [2, null, 'clear words']));
  expect([finds(db, 'clear'), finds(db, 'blurry')]).toEqual([ids, []]);
  expect(mine()).toEqual(before);
  await sleep(300);
  expect(s.order.sort()).toEqual(['helper a.jpg', 'helper b.jpg']);  // no Tesseract, no second round
  s.scheduler.stop();
});

test('a failed reading leaves the old text and is not repeated, not even after a reload; a new install tries again', async () => {
  const bad = async () => { throw new Error('out of memory'); };
  let s = session();
  const { ids: [a] } = await library(s, ['a.jpg']);
  s.photoText = bad;
  await s.install();
  const kept = { state: 2, producer: OLD, args: '{"tried":1}', error: null };
  await until(() => row(s.db, a).args === kept.args);
  expect(row(s.db, a)).toMatchObject(kept);
  expect(text(s.db, a)).toBe('blurry wrds');
  await sleep(200);
  expect(s.order).toEqual(['helper a.jpg']);
  s.scheduler.stop();

  s = session({ ready: true });                                      // the next visit: the helper announces itself again
  await s.start();
  await sleep(250);
  expect(s.order).toEqual([]);
  expect(s.repo.getSetting(s.db, KEY)).toEqual({ n: 1, on: true });
  s.ready = false;                                                   // removed ...
  s.scheduler.wake(0);
  await until(() => s.repo.getSetting(s.db, KEY).on === false);
  expect(row(s.db, a)).toMatchObject(kept);
  await s.install();                                                 // ... and installed again
  await until(() => row(s.db, a).producer === NEW);
  expect(text(s.db, a)).toBe('clear words');
  expect(s.repo.getSetting(s.db, KEY)).toEqual({ n: 2, on: true });
  s.scheduler.stop();
});

test('a helper that was already installed before this version reads the old photos at the next start', async () => {
  let s = session();
  const { ids: [a] } = await library(s, ['a.jpg']);
  s.scheduler.stop();
  s = session({ ready: true });
  await s.start();
  await until(() => row(s.db, a).producer === NEW);
  s.scheduler.stop();
});

test('removing the helper first, closing the tab or a crash: done with the old text', async () => {
  let s = session();
  const { ids } = await library(s, ['a.jpg', 'b.jpg', 'c.jpg']);
  const { db } = s;
  const old = () => ids.map((id) => [row(db, id).state, row(db, id).producer, row(db, id).args, text(db, id)]);
  const asBefore = ids.map(() => [2, OLD, null, 'blurry wrds']);
  let fail = [];
  s.photoText = () => new Promise((_r, reject) => { fail.push(reject); });
  await s.install();
  await until(() => fail.length === 2);                              // two run, one is queued
  s.ready = false;
  s.scheduler.wake(0);
  await until(() => row(db, ids[2]).state === 2 || ids.filter((id) => row(db, id).state === 2).length === 1);
  for (const f of fail) f(new Error('removed'));
  await until(() => undone(db) === 0);
  expect(old()).toEqual(asBefore);
  await sleep(150);
  expect(s.order.filter((x) => x.startsWith('tesseract'))).toEqual([]);

  fail = [];                                                         // an orderly stop in the middle
  await s.install();
  await until(() => fail.length === 2);
  s.scheduler.stop();
  s = session({ ready: true, photoText: () => new Promise(() => {}) });
  expect(s.scheduler.recover()).toEqual({ suspects: 0, failed: 0 });
  expect(old()).toEqual(asBefore);
  s.scheduler.start();
  await s.scheduler.modelReady(HELPER);
  await until(() => s.order.length === 2);                           // the tab crashes now: no stop()
  await until(() => db.value('SELECT count(*) FROM tasks WHERE state = 1') === 2);
  const later = session({ ready: true });
  expect(later.scheduler.recover()).toEqual({ suspects: 2, failed: 0 });
  expect(old().map(([a, b, , d]) => [a, b, d])).toEqual(asBefore.map(([a, b, , d]) => [a, b, d]));
  expect(ids.map((id) => row(db, id).args || '').sort()).toEqual(['', '{"tried":2}', '{"tried":2}']);   // a crash is not repeated
  s.scheduler.stop();
  later.scheduler.stop();
});

test('while a recording holds the slot nothing is queued; a photo that gets no turn waits in done and goes again when it is free', async () => {
  let endSpeech = null;
  const speech = fakeStage('speech', { lane: 'speech', timeoutMs: 60000, run: () => new Promise((r) => { endSpeech = () => r({}); }) });
  const s = session({ others: [speech] });
  const { root, ids: [a] } = await library(s, ['a.jpg']);
  const { db } = s;
  const wav = s.repo.upsertFile(db, { root_id: root, rel_path: 'talk.wav', path: '/Docs/talk.wav', name: 'talk.wav', kind: 'audio', size: 1, mtime: 1 });
  // the recording starts just after the photo did: no turn for it
  const real = globalThis.setTimeout;
  globalThis.setTimeout = (fn, ms, ...x) => real(fn, ms === 40000 ? 60 : ms, ...x);
  try {
    let turns = 0;
    s.photoText = (_f, { signal, onStart }) => {
      if (turns++) { onStart(); return Promise.resolve(lines('clear words')); }
      return s.scheduler.enqueue([wav], { speech: 5 }).then(() => new Promise((_r, reject) => { signal.addEventListener('abort', () => reject(new Error('cancelled'))); }));
    };
    await s.install();
    await until(() => endSpeech && turns === 1 && row(db, a).state === 2);
    expect(row(db, a)).toMatchObject({ producer: OLD, args: null });
    for (let i = 0; i < 8; i++) { s.scheduler.wake(0); await sleep(30); expect(row(db, a).state).toBe(2); }
    expect(turns).toBe(1);                                           // it waits; it is not queued again and again

    // a new photo now: Tesseract reads it at once, and the helper later
    const b = photo(s, root, 'b.jpg');
    s.photoText = (_f, { signal }) => new Promise((_r, reject) => { signal.addEventListener('abort', () => reject(new Error('cancelled'))); });
    await s.scheduler.enqueue([b], { ocr: 4 });
    await until(() => row(db, b).state === 2);
    expect(row(db, b)).toMatchObject({ producer: OLD, args: null });
    expect(text(db, b)).toBe('blurry wrds');
    s.photoText = async (_f, { onStart }) => { onStart(); return lines('clear words'); };
    endSpeech();
    await until(() => row(db, a).producer === NEW && row(db, b).producer === NEW);
  } finally { globalThis.setTimeout = real; }
  s.scheduler.stop();
});

test('new files go first, in batches; pause and typing hold it', async () => {
  const s = session({ concurrency: { ocr: 1 }, typingHoldMs: 400 });
  const { root, ids } = await library(s, Array.from({ length: 120 }, (_, i) => `old${i}.jpg`));
  const { db, scheduler } = s;
  let most = 0;
  let halfway = null;
  s.photoText = async () => {
    most = Math.max(most, undone(db));
    if (s.order.length === 60) await new Promise((r) => { halfway = r; });
    return lines('clear words');
  };
  await scheduler.pause();
  await s.install();
  await sleep(200);
  expect([undone(db), s.order.length]).toEqual([0, 0]);              // paused: not even queued
  await scheduler.resume();
  await until(() => halfway, 15000);
  const fresh = [photo(s, root, 'new1.jpg'), photo(s, root, 'new2.jpg')];
  await scheduler.enqueue(fresh, { ocr: 4 });
  halfway();
  await until(() => s.order.length > 70, 15000);
  expect(s.order.slice(60, 62).sort()).toEqual(['helper new1.jpg', 'helper new2.jpg']);
  scheduler.noteTyping();
  await sleep(60);
  const n = s.order.length;
  await sleep(200);
  expect(s.order.length).toBe(n);
  await until(() => db.value('SELECT count(*) FROM tasks WHERE producer = ?', [NEW]) === ids.length + 2, 20000);
  expect(most).toBeLessThanOrEqual(52);                              // 40 and what was left of the last ten, never all 120
  expect(s.order.filter((x) => x.startsWith('tesseract'))).toEqual([]);
  expect(new Set(s.order).size).toBe(s.order.length);                // each photo once
  scheduler.stop();
});

test('scanned PDFs, private files and files that are gone are not queued; opening a queued photo keeps it a second reading', async () => {
  const s = session();
  const { root, ids: [a, gone, secret] } = await library(s, ['a.jpg', 'gone.jpg', 'secret.jpg']);
  const { db } = s;
  const pdf = photo(s, root, 'scan.pdf', { kind: 'pdf' });
  db.run("INSERT INTO tasks(file_id, stage, state, priority, producer, updated_at) VALUES (?, 'ocr', 2, 2, ?, 1)", [pdf, OLD]);
  db.run("UPDATE files SET status = 'missing' WHERE id = ?", [gone]);
  db.run('UPDATE files SET sensitivity = 1 WHERE id = ?', [secret]);
  let end = null;
  s.photoText = () => new Promise((_r, reject) => { end = reject; });
  await s.install();
  await until(() => end);
  await s.scheduler.prioritize([a], { include: ['ocr'] });
  expect(row(db, a).args).toBe('{"reread":1}');
  end(new Error('no'));
  await until(() => row(db, a).state === 2);
  expect(row(db, a)).toMatchObject({ producer: OLD, args: '{"tried":1}' });
  await sleep(150);
  expect(s.order).toEqual(['helper a.jpg']);
  s.scheduler.stop();
});

test('25,000 photos: finding them and queueing a batch stays short', async () => {
  const s = session();
  const { db } = s;
  const root = addRoot(db);
  db.tx(() => {
    for (let i = 1; i <= 25000; i++) {
      db.run("INSERT INTO files(id, root_id, rel_path, path, folder, name, name_key, ext, kind, size, mtime, best_date, first_seen, status) VALUES (?, ?, ?, ?, '/', ?, ?, 'jpg', 'image', 1, 1, ?, 1, 'ok')",
        [i, root, `${i}.jpg`, `/${i}.jpg`, `${i}.jpg`, `${i}.jpg`, i]);
      db.run("INSERT INTO tasks(file_id, stage, state, priority, producer, sort_key, updated_at) VALUES (?, 'ocr', 2, 4, ?, ?, 1)", [i, OLD, -i]);
    }
  });
  let longest = 0;
  let last = performance.now();
  const beat = setInterval(() => { const t = performance.now(); longest = Math.max(longest, t - last); last = t; }, 5);
  s.photoText = () => new Promise(() => {});
  await s.start();
  last = performance.now(); longest = 0;
  await s.install();
  await until(() => s.order.length === 2);
  clearInterval(beat);
  console.log(`[read-again] longest hold with 25,000 photos: ${Math.round(longest)} ms`);
  expect(undone(db)).toBe(40);
  expect(s.order.sort()).toEqual(['helper 24999.jpg', 'helper 25000.jpg']);        // newest first
  expect(longest).toBeLessThan(1000);
  s.scheduler.stop();
});
