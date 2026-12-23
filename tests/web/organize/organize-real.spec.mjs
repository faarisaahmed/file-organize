// web-organize-real (docs/SPEC.md §14.1 P10, §14.5, §13.5): P10 on a REAL directory of the local disk (APFS on
// macOS) through the real WebEngine + leader. Headless Chromium cannot click showDirectoryPicker(), so the real
// FileSystemDirectoryHandle comes from a folder drop dispatched over CDP (Input.dispatchDragEvent →
// DataTransferItem.getAsFileSystemHandle(); the web-storage spike's method). The headless shell auto-denies
// readwrite unless it runs with --enable-experimental-web-platform-features (web-storage FINDINGS §3), so this spec
// launches its own Chromium with that switch. Every check reads the disk from Node:
//   FSA rename / move / trash into `_Sift Trash/<batch>/`, the journal JSON in the folder, mtime kept by move(),
//   the R2 overwrite probe and no overwrite on a name taken after planning, undo with the post_json check,
//   the page closed between ops (fault hook) for rename / move / trash at every phase (before_intent, after_intent,
//   after_op, after_done) plus inside the two-step move (at_temp), recovered by (size, lastModified) on reopen
//   (finish, then undo), with the invariants: multiset of SHA-256 over the folder (incl. _Sift Trash) unchanged,
//   bystanders untouched, no temp names left; the order "journal JSON before any file op" and "final name (and temp
//   name) journaled before move()" observed on the disk through the pausing fault hook; "Restore from _Sift Trash"
//   in a fresh browser profile (no Sift storage at all) that re-adds the folder.
// Run with a private --output dir when other Playwright runs share test-results/ (trace files can collide).
import { test, expect, chromium } from 'playwright/test';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startServer } from '../lib.mjs';
import { routeFixtures, openHarness, startEngine, installPageHelpers } from './_browser.mjs';

let srv;
let browser;
let tmp;
test.beforeAll(async () => {
  srv = await startServer();
  browser = await chromium.launch({ args: ['--enable-experimental-web-platform-features'] });
});
test.afterAll(async () => {
  if (browser) await browser.close();
  if (srv) await srv.close();
});
test.beforeEach(() => { tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sift-p10-real-')); });
test.afterEach(() => { if (tmp) fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 }); });

function writeTree(root, tree) {
  for (const [rel, body] of Object.entries(tree)) {
    const p = path.join(root, rel);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, body);
    const t = new Date(Date.UTC(2024, 2, 3, 10, 0, 0));
    fs.utimesSync(p, t, t);
  }
}

function walk(root, prefix = '') {
  const out = {};
  for (const e of fs.readdirSync(path.join(root, prefix), { withFileTypes: true })) {
    const rel = prefix ? `${prefix}/${e.name}` : e.name;
    if (e.isDirectory()) Object.assign(out, walk(root, rel)); else out[rel] = fs.readFileSync(path.join(root, rel));
  }
  return out;
}

/** Multiset of SHA-256 over every file of the folder except Sift's own journal copies. */
const shaSet = (root) => Object.entries(walk(root)).filter(([p]) => !p.startsWith('_Sift Trash/journal/'))
  .map(([, b]) => createHash('sha256').update(b).digest('hex')).sort();
const read = (root, rel) => (fs.existsSync(path.join(root, rel)) ? fs.readFileSync(path.join(root, rel), 'utf8') : null);

async function openPage(context, extra = {}) {
  const page = await context.newPage();
  const h = await openHarness(page, srv);
  await startEngine(page, extra);
  await installPageHelpers(page);
  return { page, h };
}

/** Drop the real folder on the page; returns the root added through the engine. */
async function dropAndAdd(context, page, dir) {
  await page.evaluate(() => {
    window.__dropped = null;
    document.addEventListener('dragover', (e) => e.preventDefault());
    document.addEventListener('drop', (e) => {
      e.preventDefault();
      const it = [...e.dataTransfer.items].find((i) => i.kind === 'file');
      if (it && it.getAsFileSystemHandle) it.getAsFileSystemHandle().then((h) => { window.__dropped = h; });
    });
  });
  const cdp = await context.newCDPSession(page);
  const data = { items: [], files: [dir], dragOperationsMask: 1 };
  for (const type of ['dragEnter', 'dragOver', 'drop']) await cdp.send('Input.dispatchDragEvent', { type, x: 40, y: 40, data });
  await page.waitForFunction(() => window.__dropped && window.__dropped.kind === 'directory', null, { timeout: 15000 });
  return page.evaluate(async () => {
    const h = window.__dropped;
    const rw = await h.requestPermission({ mode: 'readwrite' }).catch((e) => String(e));
    const root = await window.__p07.engine.addRoot({ source: 'handle', handle: h });
    await window.__p07.flush();
    return { ...root, rw };
  });
}

const idOf = (page, rel) => page.evaluate(async (r) => (await window.__p07.q('SELECT id FROM files WHERE rel_path = ?', [r]))[0]?.id ?? null, rel);

test('real folder: rename, move ({yyyy}/{mm}), trash into _Sift Trash, R2 probe, no overwrite, undo with post_json', async () => {
  const dir = path.join(tmp, 'Docs');
  writeTree(dir, { 'IMG_0001.txt': 'alpha', 'pics/p1.png': 'pixels one', 'pics/p2.png': 'pixels two', 'old/report.pdf': 'pdf body', 'keep/bystander.txt': 'stay' });
  const before = shaSet(dir);
  const context = await browser.newContext();
  await routeFixtures(context);
  try {
    const { page, h } = await openPage(context);
    const root = await dropAndAdd(context, page, dir);
    expect(root.rw).toBe('granted');
    const a = await idOf(page, 'IMG_0001.txt');
    const p1 = await idOf(page, 'pics/p1.png');
    const p2 = await idOf(page, 'pics/p2.png');
    const rep = await idOf(page, 'old/report.pdf');
    expect([a, p1, p2, rep].every(Boolean)).toBe(true);
    const run = (req) => page.evaluate(async (rq) => {
      const e = window.__p07.engine;
      const plan = await e.planOrganize(rq);
      const { batchId } = await e.applyPlan(plan.planId, plan.planHash);
      return { plan, batchId, end: await window.__p10.waitBatch(batchId) };
    }, req);
    // R2 on the real disk
    const overwrites = await page.evaluate(async () => {
      const { probeMoveOverwrites } = await window.__p07.mod('engine/web/organize/fsa-ops.js');
      return probeMoveOverwrites(window.__dropped);
    });
    console.log(`R2 (real directory, Chromium ${browser.version()}): FileSystemFileHandle.move() overwrites an existing file: ${overwrites}`);
    expect(overwrites === true || overwrites === false).toBe(true);
    expect(fs.readdirSync(path.join(dir, '_Sift Trash'))).toEqual([]);   // probe files removed

    const rn = await run({ op: 'rename', items: [{ id: a, newName: 'Lighthouse notes.txt' }] });
    expect(rn.end.state).toBe('done');
    expect(read(dir, 'Lighthouse notes.txt')).toBe('alpha');
    expect(fs.existsSync(path.join(dir, 'IMG_0001.txt'))).toBe(false);
    const dated = Math.round(fs.statSync(path.join(dir, 'Lighthouse notes.txt')).mtimeMs);
    if (process.platform !== 'win32') expect(dated).toBe(Date.UTC(2024, 2, 3, 10, 0, 0));                 // move() keeps mtime
    else expect(rn.plan.warnings.map((w) => w.code)).toContain('windows_dates');           // the browser marks the file as downloaded, which dates it now
    const journalDoc = JSON.parse(read(dir, `_Sift Trash/journal/${rn.batchId}.json`));
    expect(journalDoc).toMatchObject({ format: 'sift-journal', batch: { id: rn.batchId, state: 'done' } });
    expect(journalDoc.ops[0]).toMatchObject({ src: 'IMG_0001.txt', resultPath: 'Lighthouse notes.txt', state: 'done' });

    // a name taken after planning: never overwritten, suffix decided at execution
    const mv = await page.evaluate(async ([rootId, ids]) => {
      const e = window.__p07.engine;
      const plan = await e.planOrganize({ op: 'move', ids, dest: { rootId, rel: 'Sorted' }, template: '{yyyy}/{mm}' });
      window.__planMove = plan;
      return plan;
    }, [root.id, [p1, p2]]);
    expect(mv.items.map((i) => i.dst)).toEqual(['Sorted/2024/03/p1.png', 'Sorted/2024/03/p2.png']);
    fs.mkdirSync(path.join(dir, 'Sorted/2024/03'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'Sorted/2024/03/p1.png'), 'theirs');
    const mvEnd = await page.evaluate(async () => {
      const e = window.__p07.engine;
      const { batchId } = await e.applyPlan(window.__planMove.planId, window.__planMove.planHash);
      return { batchId, end: await window.__p10.waitBatch(batchId) };
    });
    expect(mvEnd.end.state).toBe('done');
    expect(read(dir, 'Sorted/2024/03/p1.png')).toBe('theirs');
    expect(read(dir, 'Sorted/2024/03/p1 (2).png')).toBe('pixels one');
    expect(read(dir, 'Sorted/2024/03/p2.png')).toBe('pixels two');
    fs.rmSync(path.join(dir, 'Sorted/2024/03/p1.png'));

    const tr = await run({ op: 'trash', ids: [rep] });
    expect(tr.end.state).toBe('done');
    expect(read(dir, `_Sift Trash/${tr.batchId}/old/report.pdf`)).toBe('pdf body');
    expect(fs.existsSync(path.join(dir, 'old/report.pdf'))).toBe(false);
    expect(await page.evaluate(async (id) => window.__p07.q('SELECT status FROM files WHERE id = ?', [id]), rep)).toEqual([{ status: 'trashed' }]);

    // undo the move after the user edited one of the moved files: that one is left alone
    fs.appendFileSync(path.join(dir, 'Sorted/2024/03/p2.png'), ' edited');
    const un = await run({ op: 'undo', batchId: mvEnd.batchId });
    expect(un.plan.items.map((i) => [i.src, i.status])).toEqual([['Sorted/2024/03/p2.png', 'skip'], ['Sorted/2024/03/p1 (2).png', 'ok']]);
    expect(un.plan.items[0].note).toBe('changed since, will not be undone');
    expect(read(dir, 'pics/p1.png')).toBe('pixels one');
    expect(read(dir, 'Sorted/2024/03/p2.png')).toBe('pixels two edited');
    // undo the trash
    const ut = await run({ op: 'undo', batchId: tr.batchId });
    expect(ut.end.state).toBe('done');
    expect(read(dir, 'old/report.pdf')).toBe('pdf body');
    expect(read(dir, 'keep/bystander.txt')).toBe('stay');
    // the only change to the multiset is the edit the test made
    fs.writeFileSync(path.join(dir, 'Sorted/2024/03/p2.png'), 'pixels two');
    expect(shaSet(dir)).toEqual(before);
    expect(h.errors).toEqual([]);
  } finally {
    await context.close();
  }
});

// ---------------------------------------------------------------- §14.5 on the real disk: the page closed between ops
const TREE = { 'in/one.txt': 'one', 'in/two.txt': 'two!', 'in/three.txt': 'three', 'other/bystander.txt': 'stay' };
const SRC = ['in/one.txt', 'in/two.txt', 'in/three.txt'];
const BODY = ['one', 'two!', 'three'];
/** Final place of the three files per kind ('case' = case-only renames, always two steps through a temp name). */
const FINAL = {
  rename: () => ['in/renamed-0.txt', 'in/renamed-1.txt', 'in/renamed-2.txt'],
  move: () => ['dest/one.txt', 'dest/two.txt', 'dest/three.txt'],
  trash: (b) => SRC.map((r) => `_Sift Trash/${b}/${r}`),
  case: () => ['in/One.txt', 'in/Two.txt', 'in/Three.txt'],
};
function requestFor(kind, rootId, ids) {
  if (kind === 'rename') return { op: 'rename', items: ids.map((id, i) => ({ id, newName: `renamed-${i}.txt` })) };
  if (kind === 'case') return { op: 'rename', items: ids.map((id, i) => ({ id, newName: FINAL.case()[i].slice(3) })) };
  if (kind === 'move') return { op: 'move', ids, dest: { rootId, rel: 'dest' } };
  return { op: 'trash', ids };
}
/** {rel: content} of the user's files (Sift's journal copies left out). */
const userTree = (dir) => Object.fromEntries(Object.entries(walk(dir)).filter(([p]) => !p.startsWith('_Sift Trash/journal/'))
  .map(([p, b]) => [p, b.toString('utf8')]).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
const sorted = (o) => Object.fromEntries(Object.entries(o).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));

/** Reopen after the "crash": a new page of the same profile, folder reconnected if the browser asks again. */
async function reopen(context) {
  const { page } = await openPage(context);
  await page.evaluate(async () => {
    const e = window.__p07.engine;
    const roots = (await e.status()).roots;
    if (roots[0] && roots[0].state === 'needs_permission') {
      const h = await (await window.__p07.mod('engine/web/fs.js')).idbGet('handles', roots[0].id);
      await h.requestPermission({ mode: 'readwrite' });
      await e.reconnectRoot(roots[0].id);
    }
  });
  return page;
}

const CASES = [];
for (const kind of ['rename', 'move', 'trash']) for (const phase of ['before_intent', 'after_intent', 'after_op', 'after_done']) CASES.push([kind, phase]);
CASES.push(['case', 'at_temp'], ['move', 'at_temp_if_r2']);

for (const [kind, phase0] of CASES) {
  test(`real folder: page closed at ${kind} seq 2 ${phase0}; reopened, resolved by (size, lastModified); finish, then undo`, async () => {
    const dir = path.join(tmp, 'Docs');
    writeTree(dir, TREE);
    const before = shaSet(dir);
    const context = await browser.newContext();
    await routeFixtures(context);
    try {
      // 'at_temp_if_r2': a plain move only goes through a temp name when move() overwrites (R2, measured per folder)
      let phase = phase0;
      if (phase0 === 'at_temp_if_r2') phase = 'at_temp';
      const { page } = await openPage(context, { organize: `__p10__/fault.js?fault=2:${phase}` });
      const root = await dropAndAdd(context, page, dir);
      const ids = await Promise.all(SRC.map((r) => idOf(page, r)));
      const started = await page.evaluate(async ([req, wantPhase]) => {
        const hit = new Promise((r) => { const bc = new BroadcastChannel('sift-p10-fault'); bc.onmessage = (m) => r(m.data); });
        const e = window.__p07.engine;
        const plan = await e.planOrganize(req);
        const { batchId } = await e.applyPlan(plan.planId, plan.planHash);
        const first = await Promise.race([hit, window.__p10.waitBatch(batchId).then((end) => ({ end }))]);
        return { batchId, first, wantPhase };
      }, [requestFor(kind, root.id, ids), phase]);
      const { batchId } = started;
      if (started.first.end) {
        // the batch ran without passing the point: only possible for 'at_temp_if_r2' on a folder where move() does not
        // overwrite (direct moves, no temp name). Then there is nothing to crash at; the batch must simply be done.
        expect(phase0).toBe('at_temp_if_r2');
        expect(started.first.end.state).toBe('done');
        expect(userTree(dir)).toEqual(sorted({ ...Object.fromEntries(FINAL.move().map((r, i) => [r, BODY[i]])), 'other/bystander.txt': 'stay' }));
        return;
      }
      expect(started.first).toMatchObject({ seq: 2, phase, batchId });
      await page.close({ runBeforeUnload: false });
      // right after the crash: nothing lost or overwritten, bystander untouched, the journal copy in the folder
      expect(shaSet(dir)).toEqual(before);
      expect(read(dir, 'other/bystander.txt')).toBe('stay');
      const doc = JSON.parse(read(dir, `_Sift Trash/journal/${batchId}.json`));
      expect(doc.ops.map((o) => [o.seq, o.src])).toEqual(SRC.map((r, i) => [i + 1, r]));
      const fin = FINAL[kind](batchId);
      const at = userTree(dir);
      expect(at[fin[0]]).toBe('one');                                     // seq 1 finished before the crash
      if (phase === 'after_op' || phase === 'after_done') expect(at[fin[1]]).toBe('two!');
      if (phase === 'before_intent' || phase === 'after_intent') expect(at['in/two.txt']).toBe('two!');
      if (phase === 'at_temp') expect(Object.entries(at).filter(([p]) => /\.sift-[^/]*\.tmp$/.test(p)).map(([, c]) => c)).toEqual(['two!']);
      expect(at['in/three.txt']).toBe('three');

      const page2 = await reopen(context);
      const doneBefore = phase === 'after_op' || phase === 'after_done' ? 2 : 1;
      const r = await page2.evaluate(async ([batchId, doneBefore]) => {
        const e = window.__p07.engine;
        const n = await window.__p10.waitNotice('organize_interrupted', 20000, (x) => x.data.batchId === batchId && x.data.done === doneBefore);
        const plan = await e.recoverBatch(batchId, 'finish');
        const a = await e.applyPlan(plan.planId, plan.planHash);
        const end = await window.__p10.waitBatch(a.batchId);
        const batches = await e.listBatches();
        return { n: n.data, seqs: plan.items.map((i) => [i.seq, i.status]), a, end, batch: batches.find((b) => b.id === batchId) };
      }, [batchId, doneBefore]);
      expect(r.n).toEqual({ batchId, done: doneBefore, total: 3 });
      expect(r.seqs).toEqual(doneBefore === 2 ? [[3, 'ok']] : [[2, 'ok'], [3, 'ok']]);
      expect(r.a.batchId).toBe(batchId);                                  // finish continues the same batch
      expect(r.end.state).toBe('done');
      expect(r.batch).toMatchObject({ state: 'done', canUndo: true, counts: { total: 3, done: 3, skipped: 0, failed: 0 } });
      expect(userTree(dir)).toEqual(sorted({ ...Object.fromEntries(fin.map((p, i) => [p, BODY[i]])), 'other/bystander.txt': 'stay' }));
      expect(shaSet(dir)).toEqual(before);

      const u = await page2.evaluate(async (batchId) => {
        const e = window.__p07.engine;
        const plan = await e.planOrganize({ op: 'undo', batchId });
        const a = await e.applyPlan(plan.planId, plan.planHash);
        return window.__p10.waitBatch(a.batchId);
      }, batchId);
      expect(u.state).toBe('done');
      expect(userTree(dir)).toEqual(sorted(TREE));                       // every file back, no temp names left
      expect(shaSet(dir)).toEqual(before);
    } finally {
      await context.close();
    }
  });
}

// ---------------------------------------------------------------- order of journal writes and file operations
test('real folder: journal JSON written before any file op; final name (and temp name) journaled before move()', async () => {
  const dir = path.join(tmp, 'Docs');
  writeTree(dir, { 'in/one.txt': 'one', 'in/two.txt': 'two!', 'other/bystander.txt': 'stay' });
  const context = await browser.newContext();
  await routeFixtures(context);
  try {
    const points = ['1:before_intent', '1:after_intent', '1:at_temp', '1:after_op', '1:after_done', '2:before_intent', '2:after_intent', '2:at_temp', '2:after_op'];
    const { page } = await openPage(context, { organize: `__p10__/fault.js?pause=${points.join(',')}` });
    const root = await dropAndAdd(context, page, dir);
    const ids = await Promise.all(['in/one.txt', 'in/two.txt'].map((r) => idOf(page, r)));
    const plan = await page.evaluate(async ([rootId, ids]) => {
      window.__faultQ = [];
      window.__faultBc = new BroadcastChannel('sift-p10-fault');
      window.__faultBc.onmessage = (m) => { if (m.data && m.data.pause) window.__faultQ.push(m.data); };
      const e = window.__p07.engine;
      const plan = await e.planOrganize({ op: 'move', ids, dest: { rootId, rel: 'dest' } });
      const { batchId } = await e.applyPlan(plan.planId, plan.planHash);
      window.__batchId = batchId;
      window.__p10.waitBatch(batchId, 60000).then((end) => { window.__end = end; });
      return { items: plan.items, batchId };
    }, [root.id, ids]);
    expect(plan.items.map((i) => i.dst)).toEqual(['dest/one.txt', 'dest/two.txt']);
    const { batchId } = plan;
    const seen = [];
    for (;;) {
      await page.waitForFunction(() => window.__faultQ.length > 0 || window.__end, null, { timeout: 30000 });
      const m = await page.evaluate(() => window.__faultQ.shift() || null);
      if (!m) break;
      seen.push(m.pause);
      const t = userTree(dir);
      const op = m.op;
      expect(m.batchId).toBe(batchId);
      const [src, name, body] = m.seq === 1 ? ['in/one.txt', 'one.txt', 'one'] : ['in/two.txt', 'two (2).txt', 'two!'];
      if (m.pause === '1:before_intent') {
        // the batch is journaled in the folder before the first file is touched
        const doc = JSON.parse(read(dir, `_Sift Trash/journal/${batchId}.json`));
        expect(doc.batch).toMatchObject({ id: batchId, state: 'applying', op: 'move' });
        expect(doc.ops.map((o) => [o.seq, o.src, o.dst, o.state])).toEqual([[1, 'in/one.txt', 'dest/one.txt', 'pending'], [2, 'in/two.txt', 'dest/two.txt', 'pending']]);
        expect(t).toEqual(sorted({ 'in/one.txt': 'one', 'in/two.txt': 'two!', 'other/bystander.txt': 'stay' }));
      } else if (m.phase === 'before_intent') {
        expect(op.state).toBe('pending');
        // a file another program creates at the planned name now: the executor decides the final name next
        fs.writeFileSync(path.join(dir, 'dest/two.txt'), 'theirs');
      } else if (m.phase === 'after_intent') {
        // the final name decided so far is in the journal while the file is still at its source. For seq 2 the
        // executor's folder view may predate the other program's file: then the probe inside the move finds the name
        // taken and journals 'two (2).txt' BEFORE the file moves (checked at at_temp / after_op below)
        expect(op.state).toBe('intent');
        expect(m.seq === 1 ? [`dest/${name}`] : ['dest/two.txt', `dest/${name}`]).toContain(op.resultPath);
        expect(t[src]).toBe(body);
        expect(t[op.resultPath] === undefined || op.resultPath === 'dest/two.txt').toBe(true);
        expect(t[`dest/${name}`]).toBeUndefined();
        if (op.tempPath) expect(t[op.tempPath]).toBeUndefined();
      } else if (m.phase === 'at_temp') {
        // two-step move (R2): the temp name was journaled before the file went there
        expect(op).toMatchObject({ state: 'intent', resultPath: `dest/${name}`, tempPath: expect.stringMatching(/^dest\/\..*\.sift-.*\.tmp$/) });
        expect(t[op.tempPath]).toBe(body);
        expect(t[src]).toBeUndefined();
        expect(t[`dest/${name}`]).toBeUndefined();
      } else if (m.phase === 'after_op') {
        expect(op).toMatchObject({ state: 'intent', resultPath: `dest/${name}` });
        expect(t[`dest/${name}`]).toBe(body);
        expect(t[src]).toBeUndefined();
      } else if (m.phase === 'after_done') {
        expect(op).toMatchObject({ state: 'done', resultPath: `dest/${name}`, post: { size: body.length } });
      }
      await page.evaluate((k) => window.__faultBc.postMessage({ resume: k }), m.pause);
    }
    const twoStep = seen.includes('1:at_temp');
    expect(seen).toEqual(points.filter((p) => twoStep || !p.endsWith('at_temp')));
    expect(await page.evaluate(() => window.__end.state)).toBe('done');
    expect(userTree(dir)).toEqual(sorted({ 'dest/one.txt': 'one', 'dest/two.txt': 'theirs', 'dest/two (2).txt': 'two!', 'other/bystander.txt': 'stay' }));
  } finally {
    await context.close();
  }
});

// ---------------------------------------------------------------- browser eviction on the real disk
test('real folder: "Restore from _Sift Trash" with empty Sift storage (new profile) re-adding the folder', async () => {
  const dir = path.join(tmp, 'Docs');
  writeTree(dir, { 'a.txt': 'apple', 'sub/b.txt': 'banana', 'c.txt': 'cherry', 'other/bystander.txt': 'stay' });
  const before = shaSet(dir);
  let trashId;
  let renameId;
  const c1 = await browser.newContext();
  await routeFixtures(c1);
  try {
    const { page } = await openPage(c1);
    await dropAndAdd(c1, page, dir);
    const ids = await Promise.all(['a.txt', 'sub/b.txt', 'c.txt'].map((r) => idOf(page, r)));
    [trashId, renameId] = await page.evaluate(async (ids) => {
      const e = window.__p07.engine;
      const run = async (req) => {
        const plan = await e.planOrganize(req);
        const { batchId } = await e.applyPlan(plan.planId, plan.planHash);
        await window.__p10.waitBatch(batchId);
        return batchId;
      };
      return [await run({ op: 'trash', ids: [ids[0], ids[1]] }), await run({ op: 'rename', items: [{ id: ids[2], newName: 'cherry.txt' }] })];
    }, ids);
  } finally {
    await c1.close();
  }
  expect(read(dir, `_Sift Trash/${trashId}/a.txt`)).toBe('apple');
  expect(read(dir, `_Sift Trash/${trashId}/sub/b.txt`)).toBe('banana');
  expect(fs.existsSync(path.join(dir, `_Sift Trash/journal/${trashId}.json`))).toBe(true);

  // a fresh profile: no OPFS index, no journal.sqlite3, no IndexedDB handles; only the folder remembers
  const c2 = await browser.newContext();
  await routeFixtures(c2);
  try {
    const { page } = await openPage(c2);
    expect(await page.evaluate(() => window.__p07.engine.listBatches())).toEqual([]);
    const root = await dropAndAdd(c2, page, dir);
    expect(root.rw).toBe('granted');
    const r = await page.evaluate(async ([trashId, renameId]) => {
      const e = window.__p07.engine;
      const n = await window.__p10.waitNotice('sift_trash_found', 20000);
      const list = await e.listBatches();
      const plan = await e.recoverBatch(trashId, 'undo');
      const a = await e.applyPlan(plan.planId, plan.planHash);
      const end = await window.__p10.waitBatch(a.batchId);
      const plan2 = await e.recoverBatch(renameId, 'undo');
      const a2 = await e.applyPlan(plan2.planId, plan2.planHash);
      const end2 = await window.__p10.waitBatch(a2.batchId);
      return { n, list: list.map((b) => [b.id, b.state, b.canUndo]), items: plan.items.map((i) => [i.kind, i.src, i.dst, i.status]),
        end, items2: plan2.items.map((i) => [i.src, i.dst, i.status]), end2, after: (await e.listBatches()).filter((b) => [trashId, renameId].includes(b.id)).map((b) => [b.id, b.state]) };
    }, [trashId, renameId]);
    expect(r.n).toMatchObject({ code: 'sift_trash_found', data: { rootId: root.id } });
    expect([...r.n.data.batches].sort()).toEqual([trashId, renameId].sort());
    expect(r.n.actions.map((a) => [a.method, a.args])).toEqual([['recoverBatch', [renameId, 'undo']], ['recoverBatch', [trashId, 'undo']]]);
    expect(r.list).toEqual([[renameId, 'done', true], [trashId, 'done', true]]);
    expect(r.items).toEqual([['restore', `_Sift Trash/${trashId}/sub/b.txt`, 'sub/b.txt', 'ok'], ['restore', `_Sift Trash/${trashId}/a.txt`, 'a.txt', 'ok']]);
    expect(r.end.state).toBe('done');
    expect(r.items2).toEqual([['cherry.txt', 'c.txt', 'ok']]);
    expect(r.end2.state).toBe('done');
    expect(r.after.sort()).toEqual([[trashId, 'undone'], [renameId, 'undone']].sort());
    expect(userTree(dir)).toEqual(sorted({ 'a.txt': 'apple', 'sub/b.txt': 'banana', 'c.txt': 'cherry', 'other/bystander.txt': 'stay' }));
    expect(shaSet(dir)).toEqual(before);
  } finally {
    await c2.close();
  }
});
