// P10 in Chromium through the real WebEngine + leader worker + sqlite-wasm/sahpool (P07), with OPFS directory
// handles standing in for picked folders (real FileSystemDirectoryHandles; the "smoke fallback" of §14.1 — the
// real-directory run is organize-real.spec.mjs): rename / move / trash / undo / emptySiftTrash end to end, the
// R2 probe, a page closed between ops (fault hook) and recovered by (size, lastModified) on reopen, and "Restore
// from _Sift Trash" after Sift's own storage is gone. No external requests.
import { test, expect } from 'playwright/test';
import { startServer, requestLog } from '../lib.mjs';
import { routeFixtures, openHarness, startEngine, clearSift, installPageHelpers } from './_browser.mjs';

let srv;
test.beforeAll(async () => { srv = await startServer(); });
test.afterAll(async () => { if (srv) await srv.close(); });
test.beforeEach(async ({ context, page }) => {
  await routeFixtures(context);
  await clearSift(page, srv, { keepFolders: false });
});

const TREE = {
  'notes/IMG_0001.txt': 'alpha text',
  'notes/b.txt': 'beta',
  'pics/p1.png': 'pixels one',
  'pics/p2.png': 'pixels two',
  'old/report.pdf': 'pdf body',
};

async function boot(page, extra = {}) {
  const h = await openHarness(page, srv);
  await startEngine(page, extra);
  await installPageHelpers(page);
  return h;
}

async function addTree(page, tree, { clear = true } = {}) {
  return page.evaluate(async ([t, c]) => {
    const dir = await window.__p07.tree('Docs', t, { clear: c });
    const root = await window.__p07.engine.addRoot({ source: 'handle', handle: dir });
    await window.__p07.flush();
    return root;
  }, [tree, clear]);
}

const idOf = (page, rel) => page.evaluate(async (r) => (await window.__p07.q('SELECT id FROM files WHERE rel_path = ?', [r]))[0]?.id ?? null, rel);
const diskFiles = (page) => page.evaluate(async () => window.__p10.files(await window.__p07.dirAt('p07/Docs')));

test('rename, move, trash, undo and empty Sift Trash through the real engine', async ({ page }) => {
  const reqs = requestLog(page, srv.origin);
  const h = await boot(page);
  const root = await addTree(page, TREE);
  const a = await idOf(page, 'notes/IMG_0001.txt');
  const p1 = await idOf(page, 'pics/p1.png');
  const p2 = await idOf(page, 'pics/p2.png');
  const rep = await idOf(page, 'old/report.pdf');
  const out = await page.evaluate(async ([rootId, a, p1, p2, rep]) => {
    const e = window.__p07.engine;
    const res = {};
    const run = async (req) => {
      const plan = await e.planOrganize(req);
      const { batchId } = await e.applyPlan(plan.planId, plan.planHash);
      const end = await window.__p10.waitBatch(batchId);
      return { plan, batchId, end };
    };
    res.rename = await run({ op: 'rename', items: [{ id: a, newName: 'Lighthouse notes.txt' }] });
    res.move = await run({ op: 'move', ids: [p1, p2], dest: { rootId, rel: 'Sorted' }, template: null });
    res.trash = await run({ op: 'trash', ids: [rep] });
    res.batches = await e.listBatches();
    res.afterTrash = await window.__p07.q('SELECT status, rel_path FROM files WHERE id = ?', [rep]);
    const undo = await e.planOrganize({ op: 'undo', batchId: res.trash.batchId });
    const u = await e.applyPlan(undo.planId, undo.planHash);
    res.undo = { plan: undo, end: await window.__p10.waitBatch(u.batchId) };
    res.afterUndo = await window.__p07.q('SELECT status, rel_path FROM files WHERE id = ?', [rep]);
    const t2 = await run({ op: 'trash', ids: [p2] });
    res.disk = await window.__p10.files(await window.__p07.dirAt('p07/Docs'));
    res.empty = await e.emptySiftTrash(rootId);
    res.disk2 = await window.__p10.files(await window.__p07.dirAt('p07/Docs'));
    res.p2row = await window.__p07.q('SELECT count(*) AS n FROM files WHERE id = ?', [p2]);
    res.t2 = t2.batchId;
    res.search = (await e.search('Lighthouse', { mode: 'submit' })).hits.map((x) => x.name);
    return res;
  }, [root.id, a, p1, p2, rep]);
  expect(out.rename.end).toMatchObject({ state: 'done', done: 1, total: 1, failed: 0 });
  expect(out.rename.plan.items[0]).toMatchObject({ dst: 'notes/Lighthouse notes.txt', displayDst: 'Docs/notes/Lighthouse notes.txt' });
  expect(out.move.end.state).toBe('done');
  expect(out.trash.end.state).toBe('done');
  expect(out.afterTrash).toEqual([{ status: 'trashed', rel_path: `_Sift Trash/${out.trash.batchId}/old/report.pdf` }]);
  expect(out.batches.map((b) => b.op)).toEqual(['trash', 'move', 'rename']);
  expect(out.undo.end.state).toBe('done');
  expect(out.undo.plan.items[0]).toMatchObject({ kind: 'restore', dst: 'old/report.pdf' });
  expect(out.afterUndo).toEqual([{ status: 'ok', rel_path: 'old/report.pdf' }]);
  const user = Object.fromEntries(Object.entries(out.disk).filter(([p]) => !p.startsWith('_Sift Trash/journal/')));
  expect(user).toEqual({
    'notes/Lighthouse notes.txt': 'alpha text', 'notes/b.txt': 'beta', 'Sorted/p1.png': 'pixels one',
    'old/report.pdf': 'pdf body', [`_Sift Trash/${out.t2}/Sorted/p2.png`]: 'pixels two',
  });
  expect(Object.keys(out.disk).filter((p) => p.startsWith('_Sift Trash/journal/')).length).toBe(5);
  expect(out.empty).toEqual({ removed: 1, bytes: 10 });
  expect(Object.keys(out.disk2).filter((p) => !p.startsWith('_Sift Trash/journal/')).sort()).toEqual(['Sorted/p1.png', 'notes/Lighthouse notes.txt', 'notes/b.txt', 'old/report.pdf']);
  expect(out.p2row[0].n).toBe(0);
  expect(out.search).toContain('Lighthouse notes.txt');
  expect(h.errors).toEqual([]);
  expect(reqs.external()).toEqual([]);
});

test('R2 probe on OPFS, and move() never overwrites: a name taken after planning gets a suffix', async ({ page }) => {
  await boot(page);
  const root = await addTree(page, { 'a.txt': 'mine', 'dest/keep.txt': 'k' });
  const a = await idOf(page, 'a.txt');
  const r = await page.evaluate(async ([rootId, a]) => {
    const { probeMoveOverwrites } = await window.__p07.mod('engine/web/organize/fsa-ops.js');
    const dir = await window.__p07.dirAt('p07/Docs');
    const overwrites = await probeMoveOverwrites(dir);
    const e = window.__p07.engine;
    const plan = await e.planOrganize({ op: 'move', ids: [a], dest: { rootId, rel: 'dest' } });
    await window.__p07.write(await window.__p07.dirAt('p07/Docs/dest'), 'a.txt', 'theirs');
    const { batchId } = await e.applyPlan(plan.planId, plan.planHash);
    const end = await window.__p10.waitBatch(batchId);
    return { overwrites, plan: plan.items[0].dst, end, disk: await window.__p10.files(await window.__p07.dirAt('p07/Docs/dest')) };
  }, [root.id, a]);
  expect(typeof r.overwrites === 'boolean' || r.overwrites === null).toBe(true);
  console.log(`R2 (OPFS, Chromium): FileSystemFileHandle.move() overwrites an existing file: ${r.overwrites}`);
  expect(r.plan).toBe('dest/a.txt');
  expect(r.end.state).toBe('done');
  expect(r.disk).toEqual({ 'keep.txt': 'k', 'a.txt': 'theirs', 'a (2).txt': 'mine' });
});

test('page closed between ops (fault hook): reopen raises organize_interrupted; finish completes by identity', async ({ context, page }) => {
  await boot(page, { organize: '__p10__/fault.js?fault=2:after_op' });
  const root = await addTree(page, { 'in/one.txt': 'one', 'in/two.txt': 'two!', 'in/three.txt': 'three' });
  const ids = await Promise.all(['in/one.txt', 'in/two.txt', 'in/three.txt'].map((r) => idOf(page, r)));
  const batchId = await page.evaluate(async ([rootId, ids]) => {
    const hit = new Promise((r) => { const bc = new BroadcastChannel('sift-p10-fault'); bc.onmessage = (m) => r(m.data); });
    const e = window.__p07.engine;
    const plan = await e.planOrganize({ op: 'move', ids, dest: { rootId, rel: 'dest' } });
    const { batchId } = await e.applyPlan(plan.planId, plan.planHash);
    const h = await hit;
    return h.batchId === batchId ? batchId : null;
  }, [root.id, ids]);
  expect(batchId).toMatch(/^[0-9A-HJKMNP-TV-Z]{26}$/);
  await page.close({ runBeforeUnload: false });
  const page2 = await context.newPage();
  await boot(page2);
  const r = await page2.evaluate(async (batchId) => {
    // the notice is raised at start and updated once the intents are resolved by identity
    const n = await window.__p10.waitNotice('organize_interrupted', 20000, (x) => x.data.done === 2);
    const e = window.__p07.engine;
    const before = await window.__p10.files(await window.__p07.dirAt('p07/Docs'));
    const fin = await e.recoverBatch(batchId, 'finish');
    const a = await e.applyPlan(fin.planId, fin.planHash);
    const end = await window.__p10.waitBatch(a.batchId);
    const after = await window.__p10.files(await window.__p07.dirAt('p07/Docs'));
    const rows = await window.__p07.q("SELECT rel_path FROM files WHERE rel_path LIKE 'dest/%' ORDER BY rel_path");
    const st = await e.status();
    return { n, before, fin, a, end, after, rows, notices: st.notices.map((x) => x.code), batches: await e.listBatches() };
  }, batchId);
  expect(r.n.data).toEqual({ batchId, done: 2, total: 3 });
  expect(r.n.actions.map((x) => x.args[1])).toEqual(['undo', 'finish', 'leave']);
  expect(Object.keys(r.before).filter((p) => !p.startsWith('_Sift')).sort()).toEqual(['dest/one.txt', 'dest/two.txt', 'in/three.txt']);
  expect(r.fin.items.map((i) => i.seq)).toEqual([3]);
  expect(r.a.batchId).toBe(batchId);
  expect(r.end.state).toBe('done');
  expect(Object.entries(r.after).filter(([p]) => !p.startsWith('_Sift')).sort()).toEqual([['dest/one.txt', 'one'], ['dest/three.txt', 'three'], ['dest/two.txt', 'two!']]);
  expect(r.rows.map((x) => x.rel_path)).toEqual(['dest/one.txt', 'dest/three.txt', 'dest/two.txt']);
  expect(r.notices).not.toContain('organize_interrupted');
  expect(r.batches[0]).toMatchObject({ id: batchId, state: 'done', canUndo: true, counts: { total: 3, done: 3, skipped: 0, failed: 0 } });
});

test('Restore from _Sift Trash after Sift storage is gone: re-adding the folder offers the undo', async ({ context, page }) => {
  await boot(page);
  const root = await addTree(page, { 'a.txt': 'apple', 'sub/b.txt': 'banana', 'c.txt': 'cherry' });
  const ids = await Promise.all(['a.txt', 'sub/b.txt'].map((r) => idOf(page, r)));
  const batchId = await page.evaluate(async (ids) => {
    const e = window.__p07.engine;
    const plan = await e.planOrganize({ op: 'trash', ids });
    const { batchId } = await e.applyPlan(plan.planId, plan.planHash);
    await window.__p10.waitBatch(batchId);
    return batchId;
  }, ids);
  await page.close({ runBeforeUnload: false });
  // "eviction": OPFS /sift and IndexedDB sift are gone; the folder and its _Sift Trash stay
  const page2 = await context.newPage();
  await clearSift(page2, srv, { keepFolders: true });
  await boot(page2);
  const r = await page2.evaluate(async (batchId) => {
    const e = window.__p07.engine;
    const empty = await e.listBatches();
    const dir = await window.__p07.dirAt('p07/Docs');
    const root = await e.addRoot({ source: 'handle', handle: dir });
    await window.__p07.flush();
    const n = await window.__p10.waitNotice('sift_trash_found');
    const plan = await e.recoverBatch(batchId, 'undo');
    const a = await e.applyPlan(plan.planId, plan.planHash);
    const end = await window.__p10.waitBatch(a.batchId);
    await new Promise((res) => setTimeout(res, 300));
    await window.__p07.flush();
    const disk = await window.__p10.files(dir);
    const rows = await window.__p07.q("SELECT rel_path, status FROM files WHERE rel_path NOT LIKE '_Sift%' ORDER BY rel_path");
    return { empty, root, n, plan, end, disk, rows };
  }, batchId);
  expect(r.empty).toEqual([]);
  expect(r.n).toMatchObject({ code: 'sift_trash_found', data: { rootId: r.root.id, batches: [batchId] } });
  expect(r.n.actions[0]).toMatchObject({ method: 'recoverBatch', args: [batchId, 'undo'] });
  expect(r.plan.items.map((i) => [i.kind, i.dst, i.status])).toEqual([['restore', 'sub/b.txt', 'ok'], ['restore', 'a.txt', 'ok']]);
  expect(r.end.state).toBe('done');
  expect(Object.entries(r.disk).filter(([p]) => !p.startsWith('_Sift')).sort()).toEqual([['a.txt', 'apple'], ['c.txt', 'cherry'], ['sub/b.txt', 'banana']]);
  expect(r.rows).toEqual([{ rel_path: 'a.txt', status: 'ok' }, { rel_path: 'c.txt', status: 'ok' }, { rel_path: 'sub/b.txt', status: 'ok' }]);
});
