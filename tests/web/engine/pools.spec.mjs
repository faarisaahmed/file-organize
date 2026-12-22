// W2-SPEED (docs/V2-PLAN.md §5.4, §6): worker pools sized for the machine, page thumbnails in a worker of their own,
// hashing in a worker with WebAssembly, queue counters that equal the full query, typing holds the heavy lanes, no
// `queue` events while hidden, 512 px thumbnails, the perf job's helpers. Node part: the real modules over sqlite-wasm in
// memory and fake workers. Browser part (CI): thumbnails while a slow document is read, big files through the real worker.
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { test, expect } from 'playwright/test';
import { startServer } from '../lib.mjs';
import { notRunNotes, parseArgs, percentile, stageRates, toMarkdown } from '../../e2e/perf.mjs';
import { textPng } from '../../e2e/perf/library.mjs';
import { APP, addRoot, coreDeps, fakeStage, memoryDbs, mod, sharedData, sleep, until } from './_node.mjs';
import { openHarness, routeFixtures, startEngine } from './_browser.mjs';

/** SHA-256 of dist/sha256.umd.min.js of hash-wasm 4.13.0 after its banner comment, i.e. what core.json carries. */
const HASH_WASM_BODY = '4d89c610353d5efc6b42d8c799abfd06f08519d9bb7b3887f49a0ce8296c7e0b';

test.describe('node: pools and counters', () => {
  let W; let S; let X; let L; let HW; let R; let SHA; let deps; let shared; let dbs;
  test.beforeAll(async () => {
    [W, S, X, L, HW, R, SHA] = await Promise.all(['web/writer', 'web/scheduler', 'web/extract/client', 'web/leader', 'web/extract/worker', 'web/render',
      'core/sha256'].map((m) => mod(`engine/${m}.js`)));
    deps = await coreDeps();
    shared = sharedData();
  });
  test.beforeEach(async () => { dbs = await memoryDbs(); });
  test.afterEach(() => dbs.close());

  function setup({ stages, ...extra } = {}) {
    const db = dbs.index;
    const repo = W.createRepo({ deps, shared, stages, isModelReady: () => true, isRootLive: () => true });
    const events = [];
    let scheduler = null;
    const writer = W.createWriter({ db, constants: shared.constants, onCommit: () => { if (scheduler) scheduler.changed(); } });
    scheduler = S.createScheduler({ db, writer, repo, stages, constants: shared.constants, isModelReady: () => true, swControlled: true,
      emit: (t, d) => events.push([t, d]), ctxFor: (file, t, signal, clock) => ({ signal, clock, settings: {} }), ...extra });
    const root = addRoot(db);
    const file = (rel, more = {}) => repo.upsertFile(db, { root_id: root, rel_path: rel, path: `/Docs/${rel}`, name: rel, kind: 'text', size: 1, mtime: 1, ...more });
    return { db, repo, writer, scheduler, events, file, root };
  }

  test('pool sizes for several machines', () => {
    const rows = [
      // cores, memory, shrink -> io, extract, ocr
      [2, 4, 0, 4, 1, 1], [3, 8, 0, 4, 1, 1], [4, 8, 0, 4, 1, 1], [6, 8, 0, 4, 2, 2], [8, 8, 0, 4, 2, 2], [10, 8, 0, 4, 3, 3],
      [12, 8, 0, 4, 4, 4], [32, 32, 0, 4, 4, 4], [12, 4, 0, 4, 4, 3], [12, 2, 0, 4, 4, 1], [12, 1, 0, 4, 4, 1], [12, 0.25, 0, 4, 4, 1],
      [12, undefined, 0, 4, 4, 3], [undefined, undefined, 0, 4, 1, 1],
      [12, 8, 1, 2, 2, 2], [12, 8, 2, 1, 1, 1], [12, 8, 9, 1, 1, 1], [4, 8, 1, 2, 1, 1],
    ];
    for (const [cores, memoryGb, shrink, io, extract, ocr] of rows) {
      const p = S.poolSizes({ cores: cores ?? 0, memoryGb: memoryGb ?? 0, shrink });
      expect([cores, memoryGb, shrink, p.io, p.extract, p.ocr]).toEqual([cores, memoryGb, shrink, io, extract, ocr]);
      expect(p).toMatchObject({ ml: 1, speech: 1, video: 1, embed: 1 });               // one heavy model at a time, always
      expect(p.ocr * S.OCR_WORKER_MB).toBeLessThanOrEqual(Math.max(S.OCR_WORKER_MB, ((memoryGb || 4) * 1024) / 4));
    }
  });

  test('pools shrink a step after crash_recovered and grow back after a session without one', () => {
    expect(L.nextShrink(0, { suspects: 1, failed: 1 })).toBe(1);
    expect(L.nextShrink(1, { suspects: 3, failed: 2 })).toBe(2);
    expect(L.nextShrink(2, { suspects: 1, failed: 1 })).toBe(2);
    expect(L.nextShrink(2, { suspects: 0, failed: 0 })).toBe(1);
    expect(L.nextShrink(1, { suspects: 2, failed: 0 })).toBe(1);        // a crash that failed nothing: stay
    expect(L.nextShrink(0, { suspects: 0, failed: 0 })).toBe(0);
    expect(L.nextShrink('junk', { suspects: 0, failed: 0 })).toBe(0);
  });

  test('ORT threads: min(4, cores - 1) when cross-origin isolated, else 1', async () => {
    const { threadCount } = await mod('engine/web/ml/tf.js');
    const at = (cores, isolated = true) => threadCount({ cores, isolated });
    expect([at(1), at(2), at(4), at(8), at(16), at(8, false)]).toEqual([1, 1, 3, 4, 4, 1]);
  });

  test('a helper that becomes ready while its task runs does not leave the task blocked; a failing one does not loop', async () => {
    let runs = 0;
    let finish = null;
    const embed = fakeStage('embed', { lane: 'embed', run: () => {
      runs++;
      if (runs === 1) return new Promise((r) => { finish = () => r({ blocked: 'needs_model:m' }); });
      return runs === 2 ? { blocked: 'needs_model:m' } : {};
    } });
    const { db, repo, scheduler, file } = setup({ stages: [embed] });
    const id = file('a.txt');
    const row = () => db.get('SELECT state, error FROM tasks WHERE file_id = ?', [id]);
    repo.enqueue(db, id, { embed: 1 });
    scheduler.start();
    await until(() => finish);
    await scheduler.modelReady('other');
    await scheduler.modelReady('m');                       // releases the blocked rows: this one is still running
    finish();
    await until(() => runs === 2 && row().state === 5);    // it ran again; blocked again with no new release: it waits
    await sleep(150);
    expect([runs, row()]).toEqual([2, { state: 5, error: 'needs_model:m' }]);
    expect(scheduler.status().blockedByReason).toEqual({ 'needs_model:m': 1 });
    await scheduler.modelReady('m');
    await until(() => row().state === 2);
    expect(runs).toBe(3);
    scheduler.stop();
  });

  // ---------------------------------------------------------------- counters
  /** The v1 full query of computeStatus, written out again here on purpose. */
  function countsByHand(db) {
    const out = {};
    for (const r of db.all("SELECT t.stage, t.state, count(*) AS n FROM tasks t JOIN files f ON f.id = t.file_id WHERE (t.state IN (2, 3, 4) OR f.status = 'ok') " +
      "AND NOT (t.state = 5 AND t.error LIKE 'unavailable:%') GROUP BY t.stage, t.state")) {
      const k = { 0: 'queued', 1: 'running', 2: 'done', 3: 'failed', 4: 'done', 5: 'blocked' }[r.state];
      (out[r.stage] ||= { queued: 0, running: 0, done: 0, failed: 0, blocked: 0 })[k] += r.n;
    }
    return out;
  }

  test('counters equal the full query after every kind of write, a rollback included', async () => {
    const stages = [fakeStage('meta'), fakeStage('text', { lane: 'extract', requires: ['meta'] }), fakeStage('ocr', { lane: 'ocr', applies: (f) => f.kind === 'image' })];
    const { db, repo, scheduler, file, root } = setup({ stages });
    const c = scheduler.counts;
    expect(c.live).toBe(true);
    const sorted = (rows) => rows.filter((r) => r.n).map((r) => JSON.stringify([r.stage, r.state, r.root, r.live, r.reason, r.n])).sort();
    const same = (what) => {
      const full = c.full();
      expect(sorted(c.rows()), what).toEqual(sorted(full.tasks));
      expect(c.files(), what).toEqual(full.files);
      scheduler.changed();
      const st = scheduler.status();
      for (const [stage, want] of Object.entries(countsByHand(db))) expect(st.stages[stage], `${what}: ${stage}`).toMatchObject(want);
      expect(c.reconcile(), what).toBe(0);
    };
    const other = addRoot(db, 'Other');
    const ids = [];
    for (let i = 0; i < 30; i++) ids.push(file(`f${i}.${i % 3 ? 'txt' : 'png'}`, { kind: i % 3 ? 'text' : 'image', size: 5 }));
    for (const id of ids) { repo.enqueue(db, id, { meta: 1 }); repo.enqueueHashes(db, id); }
    same('enqueue');
    const run = (id, stage) => db.run('UPDATE tasks SET state = 1 WHERE file_id = ? AND stage = ?', [id, stage]);
    for (const id of ids.slice(0, 20)) { run(id, 'meta'); repo.applyResult(db, id, 'meta', { files: { lang: null } }); }
    same('results and follow-up stages');
    for (const id of ids.slice(0, 6)) { if (db.get("SELECT 1 AS x FROM tasks WHERE file_id = ? AND stage = 'text'", [id])) { run(id, 'text'); repo.applyResult(db, id, 'text', { doc: { content: `words of ${id}` } }); } }
    run(ids[20], 'meta'); repo.applyResult(db, ids[20], 'meta', { error: { code: 'E_CORRUPT', message: 'x', retry: false } });
    run(ids[21], 'meta'); repo.applyResult(db, ids[21], 'meta', { error: { code: 'E_IO', message: 'x', retry: true } });
    run(ids[22], 'meta'); repo.applyResult(db, ids[22], 'meta', { skip: 'E_DATALESS' });
    run(ids[23], 'meta'); repo.applyResult(db, ids[23], 'meta', { blocked: 'needs_model:m' });
    run(ids[24], 'meta'); repo.applyResult(db, ids[24], 'meta', { blocked: 'unavailable:meta' });
    same('text, failure, retry, skip, blocked');
    expect(scheduler.status().failedByReason).toEqual({ E_CORRUPT: 1, E_DATALESS: 1 });
    expect(scheduler.status().blockedByReason).toMatchObject({ 'needs_model:m': 1, 'unavailable:meta': 1 });
    repo.markMissing(db, ids.slice(0, 3), 5);
    db.run("UPDATE files SET status = 'offline' WHERE id = ?", [ids[4]]);
    db.run('UPDATE files SET root_id = ? WHERE id = ?', [other, ids[5]]);
    db.run('UPDATE files SET sensitivity = 1 WHERE id = ?', [ids[6]]);
    same('missing, offline, moved to another root, private');
    db.run("DELETE FROM tasks WHERE file_id = ? AND stage <> 'meta'", [ids[7]]);
    repo.deleteFiles(db, ids.slice(8, 12));
    same('rows and files deleted');
    expect(() => db.tx(() => { repo.deleteFiles(db, ids.slice(12, 16)); repo.enqueue(db, ids[17], { ocr: 1 }); throw new Error('no'); })).toThrow('no');
    same('rolled back');
    try { db.savepoint(() => { db.run('UPDATE tasks SET state = 3'); throw new Error('no'); }); } catch { /* wanted */ }
    same('savepoint rolled back');
    db.run('DELETE FROM roots WHERE id = ?', [root]);
    same('root deleted (cascade)');
    expect(c.files().files).toBe(1);
  });

  test('reconcile repairs counters that went wrong; a read-only index answers from the full query', async () => {
    const { db, repo, scheduler, file } = setup({ stages: [fakeStage('meta')] });
    const id = file('a.txt');
    repo.enqueue(db, id, { meta: 1 });
    db.run('UPDATE temp.sift_task_counts SET n = 7');
    expect(scheduler.counts.reconcile()).toBeGreaterThan(0);
    expect(scheduler.counts.queued(['meta'])).toBe(1);
    expect(scheduler.counts.reconcile()).toBe(0);
    const ro = S.createQueueCounts(Object.assign(Object.create(db), { readonly: true }));
    expect(ro.install()).toBe(false);
    expect(ro.queued(['meta'])).toBe(null);
    expect(ro.rows()).toEqual([{ stage: 'meta', state: 0, root: 1, live: 2, reason: '', n: 1 }]);
  });

  test('one- and two-letter searches read the names alone, never the pages with the text; the page cache fits the machine', async () => {
    const plan = await mod('engine/core/plan.js');
    const { compileQuery, parse } = await mod('engine/core/query.js');
    const { db, repo, file } = setup({ stages: [] });
    const id = file('harbour plan.txt');
    file('other.txt');
    const cq = compileQuery(parse('ha', 1e9, { shared, prefixLast: true }));
    const ask = (o) => plan.planNames(cq, o);
    const how = () => [{ count: true }, { limit: 20 }].map((o) => { const [sql, p] = ask(o); return db.all(`EXPLAIN QUERY PLAN ${sql}`, p).map((r) => r.detail).join(' | '); });
    const before = db.all(...ask({ limit: 20 }));
    expect(before).toEqual([{ id }]);
    L.tuneIndex(db, { memoryGb: 8 });
    L.tuneIndex(db, { memoryGb: 8 });                                  // every start
    for (const p of how()) expect(p).toContain('SCAN d USING COVERING INDEX doc_text_name');
    expect(db.all(...ask({ limit: 20 }))).toEqual(before);
    repo.setDoc(db, id, { name: 'lighthouse' });
    expect(db.all(...ask({ limit: 20 }))).toEqual([]);
    expect(db.value('PRAGMA cache_size')).toBe(-96 * 1024);
    expect([8, 4, 2, undefined].map((memoryGb) => L.indexCacheMb({ memoryGb }))).toEqual([96, 64, 32, 64]);
    expect(L.indexCacheMb({ memoryGb: 8, shrink: 1 })).toBe(32);
  });

  // ---------------------------------------------------------------- scheduler
  test('claims read the pick index in order and never sort the queue', async () => {
    const seen = [];
    const { db, repo, scheduler, file } = setup({ concurrency: { io: 1 }, stages: [fakeStage('meta', { run: async (f) => { seen.push(f.name); return {}; } }),
      fakeStage('extra', { applies: () => false, run: async (f) => { seen.push(`x-${f.name}`); return {}; } })] });
    const plans = [];
    const all = db.all.bind(db);
    db.all = (sql, p) => { if (/FROM tasks t CROSS JOIN/.test(sql) && !/EXPLAIN/.test(sql)) plans.push(all(`EXPLAIN QUERY PLAN ${sql}`, p).map((r) => r.detail).join(' | ')); return all(sql, p); };
    // newest first within a priority, urgent before everything, over both stages of the lane
    for (let i = 0; i < 6; i++) repo.enqueue(db, file(`${i}.txt`, { mtime: 100 + i }), { meta: i === 0 ? 0 : 2 });
    repo.enqueue(db, file('9.txt', { mtime: 1 }), { extra: 1 });
    scheduler.start();
    // 8 runs: the writer rule also adds `meta` for 9.txt once its `extra` is done; when that one runs is not the point here
    await until(() => seen.length === 8);
    expect(seen.filter((n) => n !== '9.txt')).toEqual(['0.txt', 'x-9.txt', '5.txt', '4.txt', '3.txt', '2.txt', '1.txt']);
    expect(plans.length).toBeGreaterThan(0);
    for (const p of plans) { expect(p).toContain('tasks_pick'); expect(p).not.toContain('TEMP B-TREE'); }
    scheduler.stop();
  });

  test('a slot is refilled while the last result is stored, and never holds two running tasks', async () => {
    let live = 0;
    let peak = 0;
    const { db, repo, writer, scheduler, file } = setup({ concurrency: { io: 1 }, stages: [fakeStage('meta', { run: async () => { live++; peak = Math.max(peak, live); await sleep(3); live--; return {}; } })] });
    for (let i = 0; i < 40; i++) repo.enqueue(db, file(`${i}.txt`), { meta: 1 });
    scheduler.start();
    await until(() => db.value('SELECT count(*) FROM tasks WHERE state = 2') === 40);
    expect(peak).toBe(1);
    expect(writer.stats.transactions).toBeLessThan(60);                 // v1: a claim and a result transaction per task
    expect(db.value('SELECT count(*) FROM tasks WHERE state = 1')).toBe(0);
    scheduler.stop();
  });

  test('a crash while results wait for the writer fails one file per slot of a heavy lane, and no light one', async () => {
    const { db, repo, writer, scheduler, file } = setup({ concurrency: { io: 1, ocr: 1 }, stages: [fakeStage('meta', { applies: () => false }),
      ...['ocr', 'labels', 'speech', 'video'].map((n) => fakeStage(n, { lane: n === 'labels' ? 'ml' : n, applies: () => false }))] });
    scheduler.recover();                                               // the session starts, as in the leader
    // the writer is held: results (never urgent) wait, claims go through
    const real = writer.submit;
    const held = [];
    let hold = true;
    writer.submit = (fn, o) => (hold && !(o && o.urgent) ? new Promise((ok, no) => { held.push(() => real(fn, o).then(ok, no)); }) : real(fn, o));
    for (const kind of ['meta', 'ocr', 'labels', 'speech', 'video']) for (let i = 0; i < 6; i++) repo.enqueue(db, file(`${kind}${i}.x`), { [kind]: 1 });
    scheduler.start();
    const running = () => Object.fromEntries(db.all('SELECT stage, count(*) AS n FROM tasks WHERE state = 1 GROUP BY stage').map((r) => [r.stage, r.n]));
    await until(() => running().meta === 5 && running().ocr);
    await sleep(100);
    const now = running();
    expect(now.meta).toBe(5);                                          // one just read, four waiting to be stored
    expect(now.ocr).toBe(1);
    expect(now.video).toBe(1);
    expect((now.labels || 0) + (now.speech || 0)).toBe(1);             // one model at a time
    // what the next session finds after a crash at this moment
    const failed = () => db.all('SELECT stage, count(*) AS n FROM tasks WHERE state = 3 GROUP BY stage ORDER BY stage').map((r) => [r.stage, r.n]);
    const rec = S.createScheduler({ db, writer, repo, stages: [], constants: shared.constants, ctxFor: () => ({}), emit: () => {} }).recover();
    expect(rec).toMatchObject({ suspects: 8, failed: 3 });
    expect(failed().filter(([st]) => st === 'ocr' || st === 'video')).toEqual([['ocr', 1], ['video', 1]]);
    expect(db.all("SELECT state, attempts, count(*) AS n FROM tasks WHERE stage = 'meta' GROUP BY 1, 2 ORDER BY attempts")).toEqual([{ state: 0, attempts: 0, n: 1 }, { state: 0, attempts: 1, n: 5 }]);
    hold = false;
    held.forEach((go) => go());
    scheduler.stop();
  });

  test('a typing search holds the heavy lanes for a moment, not reading', async () => {
    const ran = [];
    const { db, repo, scheduler, file } = setup({ typingHoldMs: 400, stages: [fakeStage('meta', { applies: () => false, run: async () => { ran.push('meta'); return {}; } }),
      ...['ocr', 'labels', 'speech', 'video'].map((n) => fakeStage(n, { lane: n === 'labels' ? 'ml' : n, applies: () => false, run: async () => { ran.push(n); return {}; } }))] });
    scheduler.start();
    const t0 = Date.now();
    scheduler.noteTyping();
    const id = file('a.txt');
    repo.enqueue(db, id, { meta: 1, ocr: 1, labels: 1, speech: 1, video: 1 });
    scheduler.wake(0);
    await until(() => ran.includes('meta'));
    await sleep(150);
    expect(ran).toEqual(['meta']);
    expect(scheduler.status()).toMatchObject({ paused: false, pauseReason: null });       // not a pause the user sees
    await until(() => ran.length === 5);
    expect(Date.now() - t0).toBeGreaterThanOrEqual(390);
    scheduler.stop();
  });

  test('between keystrokes nothing starts, then reading goes on one file at a time, then at full width again', async () => {
    let live = 0;
    let peak = 0;
    const { db, repo, scheduler, file } = setup({ typingHoldMs: 1000, concurrency: { io: 4 }, stages: [fakeStage('meta', { run: async () => { live++; peak = Math.max(peak, live); await sleep(15); live--; return {}; } })] });
    for (let i = 0; i < 160; i++) repo.enqueue(db, file(`${i}.txt`), { meta: 1 });
    const done = () => db.value('SELECT count(*) FROM tasks WHERE state = 2');
    scheduler.noteTyping();
    scheduler.start();
    await sleep(120);
    scheduler.noteTyping();                                            // the next key, in time: still quiet
    await sleep(120);
    expect(peak).toBe(0);
    await sleep(360);
    expect(peak).toBe(1);
    expect(done()).toBeGreaterThan(1);
    await until(() => done() === 160);
    expect(peak).toBe(4);
    scheduler.stop();
  });

  test('no queue events while the page is hidden; one with the state of now when it returns', async () => {
    const { db, repo, scheduler, events, file } = setup({ stages: [fakeStage('meta')] });
    scheduler.start();
    await until(() => events.length > 0);
    scheduler.setVisible(false);
    await sleep(20);
    events.length = 0;
    for (let i = 0; i < 5; i++) repo.enqueue(db, file(`${i}.txt`), { meta: 1 });
    scheduler.wake(0);
    await until(() => db.value('SELECT count(*) FROM tasks WHERE state = 2') === 5);
    await sleep(700);
    expect(events).toEqual([]);
    scheduler.setVisible(true);
    expect(events.map((e) => e[0])).toEqual(['queue']);
    expect(events[0][1].stages.meta).toMatchObject({ queued: 0, running: 0, done: 5 });
    scheduler.stop();
  });

  test('a time budget does not run while the task waits for a worker', async () => {
    const { db, repo, scheduler, file } = setup({ stages: [
      fakeStage('meta', { timeoutMs: 120, applies: () => false, run: async (f, ctx) => { ctx.clock.pause(); await sleep(400); ctx.clock.resume(); return {}; } }),
      fakeStage('slow', { timeoutMs: 120, applies: () => false, run: () => new Promise(() => {}) })] });
    repo.enqueue(db, file('a.txt'), { meta: 1, slow: 1 });
    scheduler.start();
    await until(() => db.value("SELECT state FROM tasks WHERE stage = 'meta'") === 2);
    expect(db.get("SELECT state, error FROM tasks WHERE stage = 'slow'")).toEqual({ state: 0, error: 'E_TIMEOUT' });
    scheduler.stop();
  });

  // ---------------------------------------------------------------- extract client lanes
  /** Workers that answer after `ms(method)`; each records the calls it ran. */
  function fakeWorkers(ms = () => 0) {
    const made = [];
    const spawnWorker = (url, { name }) => {
      const ls = { message: [], error: [] };
      const w = { name, calls: [], dead: false, addEventListener: (t, fn) => ls[t] && ls[t].push(fn), removeEventListener() {}, terminate() { w.dead = true; },
        postMessage(m) {
          if (m.t !== 'req') return;
          if (m.method !== 'configure') w.calls.push(m.method);
          const v = m.method === 'renderThumb' ? { mime: 'image/png', bytes: new Uint8Array(1) } : m.method === 'sha256' ? 'ab' : {};
          setTimeout(() => { if (!w.dead) for (const fn of ls.message) fn({ data: { t: 'res', id: m.id, ok: true, v } }); }, m.method === 'configure' ? 0 : ms(m.method));
        } };
      made.push(w);
      return w;
    };
    return { made, spawnWorker };
  }
  const F = () => new File(['x'], 'a.pdf');

  test('page renders have a worker of their own: they do not wait for a slow document', async () => {
    const { made, spawnWorker } = fakeWorkers((m) => (m === 'extract' ? 1500 : 5));
    const x = X.createExtractClient({ spawnWorker, count: 2, interactive: true, limits: { a: 1 } });
    const slow = [x.extract(F(), {}), x.extract(F(), {}), x.extract(F(), {})];
    const t0 = Date.now();
    expect(await x.renderThumb(F(), {}, 256)).toMatchObject({ mime: 'image/png' });
    await x.renderPage(F(), {}, 1, 600);
    await x.imageSize(F(), {});
    expect(Date.now() - t0).toBeLessThan(1000);
    await sleep(1);                                               // a worker is free again just after its answer
    expect(x.stats().lanes).toMatchObject({ bulk: { size: 2, workers: 2, busy: 2, queued: 1 }, render: { workers: 1, busy: 0 }, hash: { workers: 0 } });
    expect(made.map((w) => w.name)).toEqual(['sift-extract', 'sift-extract', 'sift-extract-render']);
    expect(made[2].calls).toEqual(['renderThumb', 'renderPage', 'imageSize']);
    // a stage's own page renders (OCR of a scanned PDF) are bulk work: they never hold up the page's thumbnails
    const bg = x.forTask({ pause() {}, resume() {} }).renderPage(F(), {}, 2, 2000);
    expect(x.stats().lanes.bulk.queued).toBe(2);
    await Promise.all([...slow, bg]);
    expect(made[2].calls).toHaveLength(3);
    x.close();
    expect(made.every((w) => w.dead)).toBe(true);
  });

  test('text is read alongside metadata: after two metadata jobs a waiting document goes next', async () => {
    const { made, spawnWorker } = fakeWorkers();
    const x = X.createExtractClient({ spawnWorker, count: 1, interactive: true });
    await Promise.all([...Array.from({ length: 7 }, () => x.meta(F(), {})), x.extract(F(), {}), x.extract(F(), {}), x.decodeImage(F(), {}, 100)]);
    expect(made[0].calls).toEqual(['meta', 'decodeImage', 'meta', 'extract', 'meta', 'meta', 'extract', 'meta', 'meta', 'meta']);
    x.close();
  });

  test('without `interactive` renders share the bulk workers (v1 behaviour)', async () => {
    const { made, spawnWorker } = fakeWorkers();
    const x = X.createExtractClient({ spawnWorker, count: 1 });
    await x.extract(F(), {});
    await x.renderThumb(F(), {}, 256);
    expect(made).toHaveLength(1);
    x.close();
  });

  test('resize lets busy workers finish; a waiting call pauses the task clock until it is dispatched', async () => {
    const { made, spawnWorker } = fakeWorkers(() => 60);
    const x = X.createExtractClient({ spawnWorker, count: 3, interactive: true });
    const three = [0, 1, 2].map(() => x.extract(F(), {}));
    x.resize(1);
    expect(x.stats().lanes.bulk).toMatchObject({ size: 1, workers: 3, busy: 3 });
    const log = [];
    const waiting = x.forTask({ pause: () => log.push('pause'), resume: () => log.push('resume') }).meta(F(), {}, { timeoutMs: 5000 });
    expect(log).toEqual(['pause']);
    await Promise.all(three);
    await waiting;
    expect(log).toEqual(['pause', 'resume']);
    expect(x.stats().lanes.bulk.workers).toBe(1);
    // cancelled while it waited: the clock must run again, or the task would have no time limit any more
    const busy = x.extract(F(), {});
    const ac = new AbortController();
    const gone = x.forTask({ pause: () => log.push('pause'), resume: () => log.push('resume') }).meta(F(), {}, { signal: ac.signal });
    ac.abort();
    await gone.catch(() => {});
    expect(log).toEqual(['pause', 'resume', 'pause', 'resume']);
    await busy;
    expect(made.filter((w) => !w.dead)).toHaveLength(1);
    x.close();
  });

  test('a hash that takes too long is an error and its worker is replaced; an aborted one is cancelled', async () => {
    const { made, spawnWorker } = fakeWorkers((m) => (m === 'sha256' ? 5000 : 1));
    const x = X.createExtractClient({ spawnWorker, interactive: true });
    await expect(x.sha256(new Blob(['a']), { timeoutMs: 100 })).rejects.toMatchObject({ code: 'E_TIMEOUT' });
    const ac = new AbortController();
    const p = x.sha256(new Blob(['a']), { signal: ac.signal });
    ac.abort();
    await expect(p).rejects.toMatchObject({ code: 'E_CANCELLED' });
    expect(made.map((w) => [w.name, w.dead])).toEqual([['sift-extract-hash', true], ['sift-extract-hash', true]]);
    x.close();
  });

  // ---------------------------------------------------------------- hashing
  test('the hash worker gives the same digests as core/sha256, with WebAssembly and without', async () => {
    const chunk = 4 * 1024 * 1024;
    const bytes = new Uint8Array(chunk * 2 + 77);
    for (let i = 0; i < bytes.length; i++) bytes[i] = (i * 31 + (i >> 11)) & 255;
    let loads = 0;
    const wasm = HW.createHashHandlers({ load: () => { loads++; return import(path.join(APP, 'vendor/hash-wasm/sha256.mjs')); } });
    const js = HW.createHashHandlers({ load: () => Promise.reject(new Error('blocked')) });
    for (const n of [0, 1, 63, 64, 65, chunk - 1, chunk, chunk + 1, bytes.length]) {
      const b = new Blob([bytes.subarray(0, n)]);
      const want = createHash('sha256').update(bytes.subarray(0, n)).digest('hex');
      expect(await wasm.sha256([b]), `wasm ${n}`).toBe(want);
      expect(await js.sha256([b]), `js ${n}`).toBe(want);
      expect(await SHA.sha256Blob(b), `core ${n}`).toBe(want);
    }
    expect(loads).toBe(1);
    const blobs = [0, 10, 70000, 200000, 500000].map((n) => new Blob([bytes.subarray(0, n)]));
    const broken = { size: 5, slice() { throw new Error('gone'); } };
    expect(await wasm.quickHashes([[...blobs, broken]])).toEqual([...await Promise.all(blobs.map((b) => SHA.quickHash(b))), null]);
  });

  test('the vendored hash-wasm is the published file, listed as MIT', () => {
    const text = readFileSync(path.join(APP, 'vendor/hash-wasm/sha256.mjs'), 'utf8');
    const body = text.slice(text.indexOf('!function'), text.lastIndexOf('\nexport const createSHA256'));
    expect(createHash('sha256').update(body).digest('hex')).toBe(HASH_WASM_BODY);
    const md = readFileSync(path.join(APP, '../../LICENSES/THIRD_PARTY.md'), 'utf8');
    expect(md).toMatch(/### hash-wasm [^\n]*\n\nLicense: MIT \(version 4\.13\.0\)/);
  });

  test('the hash stage sends files over 8 MB to the worker and hashes small ones itself', async () => {
    const { stage, HASH_WHOLE_MAX } = await mod('engine/web/stages/hash.js');
    const asked = [];
    const extract = { sha256: async (blob, o) => { asked.push([blob.size, o.timeoutMs]); return 'worker'; } };
    const at = async (n) => { const b = new Blob([new Uint8Array(n)]); return stage.run({ size: n, sensitivity: 0 }, { getFile: async () => b, extract, limits: shared.constants.limits }); };
    expect(await at(HASH_WHOLE_MAX + 1)).toEqual({ files: { content_hash: 'worker' }, producer: 'wasm-sha256' });
    expect(asked).toEqual([[HASH_WHOLE_MAX + 1, 10000]]);
    expect(await at(3)).toEqual({ files: { content_hash: createHash('sha256').update(Buffer.alloc(3)).digest('hex') }, producer: 'subtle-sha256' });
    expect(asked).toHaveLength(1);
    // a client without a hash worker (tests, older clients): the same digest in JS
    const b = new Blob([new Uint8Array(HASH_WHOLE_MAX + 1)]);
    const r = await stage.run({ size: b.size }, { getFile: async () => b, extract: {} });
    expect(r).toEqual({ files: { content_hash: createHash('sha256').update(Buffer.alloc(b.size)).digest('hex') }, producer: 'js-sha256' });
  });

  test('quick-hash backfill: hashed by the client in batches, private, changed and unreadable files passed over', async () => {
    const { db, writer, file, root } = setup({ stages: [] });
    const body = (n) => 'x'.repeat(n);
    for (let i = 1; i <= 7; i++) file(`${i}.txt`, { size: i });
    db.run("UPDATE files SET sensitivity = 1 WHERE rel_path = '1.txt'");
    const batches = [];
    const h = HW.createHashHandlers();
    const o = { db, writer, fs: { isSnapshotLive: () => false, async getFile(r) {
      if (r.rel_path === '2.txt') throw new Error('locked');
      return new Blob([body(r.rel_path === '3.txt' ? 99 : r.size)]);
    } }, extract: { quickHashes: async (blobs) => { batches.push(blobs.length); return h.quickHashes([blobs]); } } };
    const fill = L.createQuickHashBackfill(o);
    expect(await fill(3)).toBe(1);                      // 2 locked, 3 changed size, 4
    expect(await fill(3)).toBe(3);
    expect(await fill(3)).toBe(0);
    expect(batches).toEqual([1, 3]);
    const got = db.all('SELECT rel_path, quick_hash FROM files WHERE quick_hash IS NOT NULL ORDER BY id');
    expect(got).toEqual(await Promise.all([4, 5, 6, 7].map(async (i) => ({ rel_path: `${i}.txt`, quick_hash: await SHA.quickHash(new Blob([body(i)])) }))));
    db.run("UPDATE roots SET state = 'needs_permission' WHERE id = ?", [root]);
    db.run('UPDATE files SET quick_hash = NULL');
    expect(await fill(3)).toBe(0);
  });

  // ---------------------------------------------------------------- thumbnails, perf helpers
  test('thumbnail sizes: 512 exists, a request gets the smallest size that is big enough', async () => {
    const { THUMB_SIZES } = await mod('engine/contract.js');
    expect(R.THUMB_SIZES).toEqual([...THUMB_SIZES]);
    expect([1, 96, 97, 256, 300, 512, 513, 1024, 4000, undefined, 0, 'x'].map(R.thumbVariant))
      .toEqual(['s96', 's96', 's256', 's256', 's512', 's512', 's1024', 's1024', 's1024', 's256', 's256', 's256']);
    expect(R.parseVariant('s512')).toEqual({ type: 'thumb', size: 512 });
    expect(R.parseVariant('s511')).toBe(null);
  });

  test('perf job helpers', () => {
    expect(parseArgs(['--files', '100k', '--minutes', '5'])).toMatchObject({ files: 100000, minutes: 5, helpers: false });
    expect(parseArgs(['--files', '5k', '--helpers'])).toMatchObject({ files: 5000, helpers: true });
    expect(notRunNotes([{ stage: 'labels', state: 5, error: 'needs_model:m', n: 9 }, { stage: 'text', state: 3, error: 'E_IO', n: 1 }]))
      .toEqual(['labels: 9 files not read (needs_model:m), so there is no rate for it']);
    expect(() => parseArgs(['--files', 'many'])).toThrow('bad file count');
    expect(() => parseArgs(['--nope'])).toThrow('unknown argument');
    expect([percentile([5, 1, 3], 50), percentile([1, 2, 3, 4], 95), percentile([], 50)]).toEqual([3, 4, null]);
    expect(stageRates([{ stage: 'meta', b: 1, n: 50 }, { stage: 'meta', b: 9, n: 70 }]).meta).toEqual({ done: 120, activeMin: 0.17, perMin: 720 });
    const md = toMarkdown({ label: 'x', minutes: 1, library: { files: 1, bytes: 1 }, env: { cores: 3, isolated: true, ua: 'c' }, notes: [], stages: {} });
    expect(md).toContain('| Names searchable | not measured |');
  });
});

// ------------------------------------------------------------------ browser (CI)
test.describe('browser: the real workers', () => {
  let srv;
  test.beforeAll(async () => { srv = await startServer(); });
  test.afterAll(async () => { if (srv) await srv.close(); });

  // served in place of extract/worker.js: the real worker code, except that reading any document takes 20 s of solid work
  const SLOW_WORKER = `import { createRpc } from '../../rpc.js';
import { createHandlers } from './handlers.js';
const h = createHandlers();
createRpc(self, { ...h, async extract() { const end = Date.now() + 20000; while (Date.now() < end) { /* a parser that never yields */ } return { text: 'late' }; } });`;
  const REAL_STAGES = "export { STAGES } from '../engine/web/stages/index.js';";
  // the slow-stages fixture (its OCR runs until it is stopped), with the real metadata and text stages
  const SLOW_STAGES = `import { STAGES as SLOW } from './slow-stages.js';
import { STAGES as REAL } from '../engine/web/stages/index.js';
export const STAGES = SLOW.map((s) => (s.name === 'meta' ? REAL.find((r) => r.name === 'meta') : s)).concat(REAL.find((r) => r.name === 'text'));`;
  // loaded by the leader before it sizes its pools: a 12-core machine with 8 GB, and a client that tells its options
  const BIG_ML = `import { createMlClient as fake } from './ml.js';
for (const [k, value] of [['hardwareConcurrency', 12], ['deviceMemory', 8]]) Object.defineProperty(navigator, k, { value, configurable: true });
export const createMlClient = (o) => ({ ...fake(o), _debug: () => ({ ocrWorkers: o.ocrWorkers }) });`;

  async function serve(context) {
    await routeFixtures(context);
    for (const [name, body] of Object.entries({ 'pools-stages.js': REAL_STAGES, 'pools-slow.js': SLOW_STAGES, 'pools-ml.js': BIG_ML })) {
      await context.route(new RegExp(`/__p07__/${name.replace('.', '\\.')}$`), (r) => r.fulfill({ status: 200, contentType: 'text/javascript; charset=utf-8', body }));
    }
  }
  const query = (page, sql) => page.evaluate((q) => window.__p07.q(q), sql);

  // extract: null = no test client: the leader makes the real one, with the options it gives it in the shipped app
  test('the leader sizes every pool for the machine', async ({ page, context }) => {
    await serve(context);
    await openHarness(page, srv);
    await startEngine(page, { extract: null, ml: '__p07__/pools-ml.js', stages: '__p07__/pools-stages.js' });
    const [pools, ml] = await page.evaluate(() => Promise.all(['_pools', '_mlDebug'].map((m) => window.__p07.engine._rpc.call(m, []))));
    expect(pools).toMatchObject({ cores: 12, memoryGb: 8, lanes: { io: 4, extract: 4, ocr: 4, ml: 1, speech: 1, video: 1, embed: 1 },
      extract: { bulk: { size: 4 }, render: { size: 1 }, hash: { size: 1 } } });
    expect(ml).toEqual({ ocrWorkers: 4 });
  });

  test('thumbnails appear while a slow document is being read', async ({ page, context }) => {
    await serve(context);
    await context.route(/\/engine\/web\/extract\/worker\.js$/, (r) => r.fulfill({ status: 200, contentType: 'text/javascript; charset=utf-8', body: SLOW_WORKER }));
    await openHarness(page, srv);
    await startEngine(page, { extract: null, stages: '__p07__/pools-slow.js' });
    const png = textPng(['HARBOUR REPORT']).toString('base64');
    await page.evaluate(async (b64) => {
      const bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
      const dir = await window.__p07.tree('Pools', { 'a.txt': 'one', 'b.txt': 'two', 'c.txt': 'three', 'd.txt': 'four', 'e.txt': 'five', 'shot.png': bytes });
      await window.__p07.engine.addRoot({ source: 'handle', handle: dir });
    }, png);
    const running = (stage = 'text') => query(page, `SELECT count(*) AS n FROM tasks WHERE stage = '${stage}' AND state = 1`).then((r) => r[0].n);
    // the only bulk worker of a small machine is taken, or on a bigger one as many as there are documents
    await expect.poll(running, { timeout: 30000 }).toBeGreaterThan(0);
    const bulk = () => page.evaluate(() => window.__p07.engine._rpc.call('_pools', [])).then((p) => p.extract.bulk);
    await expect.poll(async () => { const b = await bulk(); return b.busy === b.size; }, { timeout: 15000 }).toBe(true);
    const out = await page.evaluate(async () => {
      const id = (await window.__p07.q("SELECT id FROM files WHERE rel_path = 'shot.png'"))[0].id;
      const t0 = performance.now();
      const made = [];
      for (const size of [96, 512]) {
        const u = await window.__p07.engine.thumbnailUrl(id, { size });
        const im = new Image();
        if (u) { im.src = u; await im.decode(); }
        made.push(im.naturalWidth);
      }
      return { made, ms: performance.now() - t0 };
    });
    expect(await running()).toBeGreaterThan(0);                   // the document is still being read
    expect(out.made).toEqual([96, 512]);
    expect(out.ms).toBeLessThan(8000);
  });

  test('files over 8 MB are hashed in the worker with WebAssembly; quick hashes are filled in', async ({ page, context }) => {
    test.skip(!existsSync(path.join(APP, 'vendor/hash-wasm/sha256.mjs')), 'vendor files missing');
    await serve(context);
    await openHarness(page, srv);
    await startEngine(page, { extract: null, stages: '__p07__/pools-stages.js' });
    const n = 9 * 1024 * 1024;
    await page.evaluate(async (size) => {
      const a = new Uint8Array(size).fill(7);
      const dir = await window.__p07.tree('Big', { 'one.bin': a, 'two.bin': a });
      await window.__p07.engine.addRoot({ source: 'handle', handle: dir });
    }, n);
    await expect.poll(async () => (await query(page, "SELECT count(*) AS n FROM tasks WHERE stage = 'hash' AND state = 2"))[0].n, { timeout: 30000 }).toBe(2);
    expect(await query(page, "SELECT DISTINCT f.content_hash AS h, t.producer AS p FROM files f JOIN tasks t ON t.file_id = f.id WHERE t.stage = 'hash'"))
      .toEqual([{ h: createHash('sha256').update(Buffer.alloc(n, 7)).digest('hex'), p: 'wasm-sha256' }]);
    await page.evaluate(() => window.__p07.maintain());
    expect((await query(page, 'SELECT count(DISTINCT quick_hash) AS n, count(quick_hash) AS k FROM files'))[0]).toEqual({ n: 1, k: 2 });
  });
});
