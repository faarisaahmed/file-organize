// web-organize-real (docs/SPEC.md §14.1 P10, §14.5, §13.5): P10 on a REAL directory of the local disk (APFS on
// macOS) through the real WebEngine + leader. Headless Chromium cannot click showDirectoryPicker(), so the real
// FileSystemDirectoryHandle comes from a folder drop dispatched over CDP (Input.dispatchDragEvent →
// DataTransferItem.getAsFileSystemHandle(); the web-storage spike's method). The headless shell auto-denies
// readwrite unless it runs with --enable-experimental-web-platform-features (web-storage FINDINGS §3), so this spec
// launches its own Chromium with that switch. Every check reads the disk from Node:
//   FSA rename / move / trash into `_Sift Trash/<batch>/`, the journal JSON in the folder, mtime kept by move(),
//   the R2 overwrite probe and no overwrite on a name taken after planning, undo with the post_json check,
//   the page closed between ops (fault hook) and recovered by (size, lastModified) on reopen (finish, then undo),
//   with the invariants: multiset of SHA-256 over the folder (incl. _Sift Trash) unchanged, bystanders untouched.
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
test.afterEach(() => { if (tmp) fs.rmSync(tmp, { recursive: true, force: true }); });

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
    expect(Math.round(fs.statSync(path.join(dir, 'Lighthouse notes.txt')).mtimeMs)).toBe(Date.UTC(2024, 2, 3, 10, 0, 0));   // move() keeps mtime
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

test('real folder: page closed between ops, reopened, recovered by (size, lastModified); finish then undo', async () => {
  const dir = path.join(tmp, 'Docs');
  writeTree(dir, { 'in/one.txt': 'one', 'in/two.txt': 'two!', 'in/three.txt': 'three', 'in/four.txt': 'four4', 'other/bystander.txt': 'stay' });
  const before = shaSet(dir);
  const context = await browser.newContext();
  await routeFixtures(context);
  try {
    const { page } = await openPage(context, { organize: '__p10__/fault.js?fault=3:after_intent' });
    const root = await dropAndAdd(context, page, dir);
    const ids = await Promise.all(['in/one.txt', 'in/two.txt', 'in/three.txt', 'in/four.txt'].map((r) => idOf(page, r)));
    const batchId = await page.evaluate(async ([rootId, ids]) => {
      const hit = new Promise((r) => { const bc = new BroadcastChannel('sift-p10-fault'); bc.onmessage = (m) => r(m.data); });
      const e = window.__p07.engine;
      const plan = await e.planOrganize({ op: 'move', ids, dest: { rootId, rel: 'dest' } });
      await e.applyPlan(plan.planId, plan.planHash);
      return (await hit).batchId;
    }, [root.id, ids]);
    await page.close({ runBeforeUnload: false });
    // the disk right after the "crash": two files moved, the rest untouched, journal copy present
    expect(Object.keys(walk(dir)).filter((p) => !p.startsWith('_Sift Trash/')).sort())
      .toEqual(['dest/one.txt', 'dest/two.txt', 'in/four.txt', 'in/three.txt', 'other/bystander.txt']);
    expect(JSON.parse(read(dir, `_Sift Trash/journal/${batchId}.json`)).ops).toHaveLength(4);
    expect(shaSet(dir)).toEqual(before);

    const { page: page2 } = await openPage(context);
    const r = await page2.evaluate(async (batchId) => {
      const e = window.__p07.engine;
      const roots = (await e.status()).roots;
      if (roots[0] && roots[0].state === 'needs_permission') {
        const h = await (await window.__p07.mod('engine/web/fs.js')).idbGet('handles', roots[0].id);
        await h.requestPermission({ mode: 'read' });
        await e.reconnectRoot(roots[0].id);
      }
      const n = await window.__p10.waitNotice('organize_interrupted', 20000, (x) => x.data.done === 2);
      const fin = await e.recoverBatch(batchId, 'finish');
      const a = await e.applyPlan(fin.planId, fin.planHash);
      const end = await window.__p10.waitBatch(a.batchId);
      return { n: n.data, seqs: fin.items.map((i) => i.seq), end };
    }, batchId);
    expect(r.n).toEqual({ batchId, done: 2, total: 4 });
    expect(r.seqs).toEqual([3, 4]);
    expect(r.end.state).toBe('done');
    expect(Object.keys(walk(dir)).filter((p) => !p.startsWith('_Sift Trash/')).sort())
      .toEqual(['dest/four.txt', 'dest/one.txt', 'dest/three.txt', 'dest/two.txt', 'other/bystander.txt']);
    expect(shaSet(dir)).toEqual(before);
    const u = await page2.evaluate(async (batchId) => {
      const e = window.__p07.engine;
      const plan = await e.planOrganize({ op: 'undo', batchId });
      const a = await e.applyPlan(plan.planId, plan.planHash);
      return window.__p10.waitBatch(a.batchId);
    }, batchId);
    expect(u.state).toBe('done');
    expect(Object.keys(walk(dir)).filter((p) => !p.startsWith('_Sift Trash/')).sort())
      .toEqual(['in/four.txt', 'in/one.txt', 'in/three.txt', 'in/two.txt', 'other/bystander.txt']);
    expect(shaSet(dir)).toEqual(before);
    expect(read(dir, 'other/bystander.txt')).toBe('stay');
  } finally {
    await context.close();
  }
});
