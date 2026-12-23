// Folders in Chromium through the real WebEngine, leader and sqlite-wasm over an OPFS folder: createFolder and its undo (an empty
// folder is removed on the disk, a filled one is not), browseFolder with the real scan, and readwrite asked for inside the click.
// Owner: W4-FOLDERS-ENGINE. The cases without a browser are in folders.spec.mjs.
import { test, expect } from 'playwright/test';
import { startServer, requestLog } from '../lib.mjs';
import { clearSift, installPageHelpers } from '../organize/_browser.mjs';
import { routeFixtures, openHarness, startEngine } from './_browser.mjs';

let srv;
test.beforeAll(async () => { srv = await startServer(); });
test.afterAll(async () => { if (srv) await srv.close(); });

/** The harness with one added folder 'Docs'. -> {root, errors} */
async function boot(page, context, tree) {
  await routeFixtures(context);
  await clearSift(page, srv, { keepFolders: false });
  const { errors } = await openHarness(page, srv);
  await startEngine(page);
  await installPageHelpers(page);
  const root = await page.evaluate(async (t) => {
    /** Every folder of 'Docs' on the disk but Sift's own. */
    window.__dirs = async () => {
      const out = [];
      const walk = async (dir, at) => {
        for await (const [name, h] of dir.entries()) {
          if (h.kind !== 'directory' || name === '_Sift Trash') continue;
          out.push(at + name);
          await walk(h, `${at}${name}/`);
        }
      };
      await walk(await window.__p07.dirAt('p07/Docs'), '');
      return out.sort();
    };
    const dir = await window.__p07.tree('Docs', t);
    const r = await window.__p07.engine.addRoot({ source: 'handle', handle: dir });
    await window.__p07.flush();
    return r;
  }, tree);
  return { root, errors };
}

test('createFolder on the disk: a free name, listed at once, undo removes it only while it is empty', async ({ page, context }) => {
  const reqs = requestLog(page, srv.origin);
  const { root, errors } = await boot(page, context, { 'In/a.txt': 'a', 'Trips/x.txt': 'x' });
  const r = await page.evaluate(async (rootId) => {
    const e = window.__p07.engine;
    const out = {};
    const undo = async (batchId) => {
      const plan = await e.planOrganize({ op: 'undo', batchId });
      if (!plan.totals.count) return plan.items.map((i) => [i.kind, i.status, i.reason]);
      const u = await e.applyPlan(plan.planId, plan.planHash);
      return (await window.__p10.waitBatch(u.batchId)).state;
    };
    const names = async (rel) => (await e.browseFolder(rootId, rel)).folders.map((f) => [f.name, f.total]);
    out.start = await window.__dirs();
    out.made = await e.createFolder(rootId, 'In', 'New');
    out.taken = await e.createFolder(rootId, '', 'trips');
    out.dirs = await window.__dirs();
    out.top = await names('');
    out.inside = await names('In');
    await window.__p07.write(await window.__p07.dirAt('p07/Docs/In/New'), 'mine.txt', 'mine');
    out.kept = await undo(out.made.batchId);
    await (await window.__p07.dirAt('p07/Docs/In/New')).removeEntry('mine.txt');
    out.undone = [await undo(out.made.batchId), await undo(out.taken.batchId)];
    out.end = await window.__dirs();
    out.files = Object.keys(await window.__p10.files(await window.__p07.dirAt('p07/Docs'))).filter((p) => !p.startsWith('_Sift Trash/')).sort();
    return out;
  }, root.id);
  expect(r.start).toEqual(['In', 'Trips']);
  expect(r.made).toMatchObject({ rootId: root.id, rel: 'In/New', name: 'New' });
  expect(r.taken).toMatchObject({ rel: 'trips (2)', name: 'trips (2)' });
  expect(r.dirs).toEqual(['In', 'In/New', 'Trips', 'trips (2)']);
  expect(r.top).toEqual([['In', 1], ['Trips', 1], ['trips (2)', 0]]);
  expect(r.inside).toEqual([['New', 0]]);
  expect(r.kept).toEqual([['removeFolder', 'skip', 'not empty']]);
  expect(r.undone).toEqual(['done', 'done']);
  expect(r.end).toEqual(r.start);
  expect(r.files).toEqual(['In/a.txt', 'Trips/x.txt']);
  expect(errors).toEqual([]);
  expect(reqs.external()).toEqual([]);
});

test('createFolder asks for readwrite inside the click; a refusal makes nothing', async ({ page, context }) => {
  const { root } = await boot(page, context, { 'a.txt': 'a' });
  const r = await page.evaluate(async (rootId) => {
    // OPFS handles are always 'granted': the page's side of the permission API is replaced, the leader keeps the real one
    const P = FileSystemHandle.prototype;
    const query = P.queryPermission;
    let answer = 'denied', calls = [];
    P.queryPermission = async function q(o = {}) { return o.mode === 'readwrite' ? 'prompt' : query.call(this, o); };
    P.requestPermission = async function ask(o = {}) {
      calls.push([this.name, o.mode, navigator.userActivation.isActive]);
      return answer;
    };
    const e = window.__p07.engine;
    /** createFolder from a real click handler. */
    const button = document.body.appendChild(document.createElement('button'));
    button.id = 'new-folder';
    button.textContent = 'New folder';                                   // the harness has the app's styles: no size without text
    Object.assign(button.style, { position: 'fixed', top: '0', left: '0', zIndex: '9999' });       // above its splash
    window.__click = (a) => {
      answer = a;
      calls = [];
      window.__result = new Promise((resolve) => {
        button.onclick = () => e.createFolder(rootId, '', 'New').then((x) => x.rel, (x) => ({ code: x.code, reason: x.details?.reason, rootId: x.details?.rootId }))
          .then(async (res) => resolve({ res, calls, dirs: await window.__dirs(), batches: (await e.listBatches()).length }));
      });
    };
    window.__click('denied');
    return true;
  }, root.id);
  expect(r).toBe(true);
  await page.click('#new-folder');
  expect(await page.evaluate(() => window.__result)).toEqual({ res: { code: 'E_PERMISSION', reason: 'readwrite_denied', rootId: root.id },
    calls: [['Docs', 'readwrite', true]], dirs: [], batches: 0 });
  await page.evaluate(() => window.__click('granted'));
  await page.click('#new-folder');
  expect(await page.evaluate(() => window.__result)).toEqual({ res: 'New', calls: [['Docs', 'readwrite', true]], dirs: ['New'], batches: 1 });
});
