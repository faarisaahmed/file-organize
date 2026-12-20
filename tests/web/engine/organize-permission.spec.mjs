// WebEngine asks for readwrite inside the click before every organize call that changes the folder (docs/SPEC.md
// §10.5, §11.6; P10 SPEC-GAP 1-2): emptySiftTrash and recoverBatch, not only applyPlan, and a plan's own rootId is
// used for "Restore from _Sift Trash" after eviction (items without file ids). Chromium, real WebEngine + leader with
// OPFS folders. OPFS handles always report 'granted', so the page-side permission API is replaced by a recorder that
// answers readwrite requests as the test says (the leader worker keeps the real one): a refusal must surface as
// E_PERMISSION readwrite_denied from WebEngine without reaching the worker.
import { test, expect } from 'playwright/test';
import { startServer } from '../lib.mjs';
import { routeFixtures, openHarness, startEngine } from './_browser.mjs';

let srv;
test.beforeAll(async () => { srv = await startServer(); });
test.afterAll(async () => { if (srv) await srv.close(); });
test.beforeEach(async ({ context }) => { await routeFixtures(context); });

async function clear(page, { keepFolders }) {
  await page.goto(srv.appUrl + '__p07__/harness.html');
  await page.evaluate(async (keep) => {
    const root = await navigator.storage.getDirectory();
    for (const n of keep ? ['sift'] : ['sift', 'p07']) { try { await root.removeEntry(n, { recursive: true }); } catch { /* none */ } }
    await new Promise((r) => { const q = indexedDB.deleteDatabase('sift'); q.onsuccess = q.onerror = q.onblocked = () => r(); });
  }, keepFolders);
}

/** Boot the harness and install the page-side permission recorder and small helpers. */
async function boot(page) {
  await openHarness(page, srv);
  await startEngine(page);
  await page.evaluate(() => {
    const P = FileSystemHandle.prototype;
    const query = P.queryPermission;
    window.__perm = { answer: 'granted', calls: [] };
    P.queryPermission = async function q(o = {}) { return o.mode === 'readwrite' ? 'prompt' : query.call(this, o); };
    P.requestPermission = async function r(o = {}) { window.__perm.calls.push(o.mode || 'read'); return o.mode === 'readwrite' ? window.__perm.answer : 'granted'; };
    window.__t = {
      async files(dir, prefix = '') {
        const out = {};
        for await (const [name, h] of dir.entries()) {
          const p = prefix ? `${prefix}/${name}` : name;
          if (h.kind === 'directory') Object.assign(out, await window.__t.files(h, p));
          else out[p] = await (await h.getFile()).text();
        }
        return out;
      },
      async until(fn, ms = 20000) {
        const end = Date.now() + ms;
        for (;;) {
          const v = await fn();
          if (v) return v;
          if (Date.now() > end) throw new Error('timed out');
          await new Promise((r) => setTimeout(r, 50));
        }
      },
      waitBatch(batchId) {
        return window.__t.until(() => {
          const ev = window.__p07.events.filter((e) => e.type === 'batch' && e.data.batchId === batchId && e.data.state !== 'applying');
          return ev.length ? ev[ev.length - 1].data : null;
        });
      },
      async caught(p) { try { await p; return null; } catch (e) { return { code: e.code, reason: e.details && e.details.reason, rootId: e.details && e.details.rootId }; } },
      async trash(ids) {
        const e = window.__p07.engine;
        const plan = await e.planOrganize({ op: 'trash', ids });
        const { batchId } = await e.applyPlan(plan.planId, plan.planHash);
        await window.__t.waitBatch(batchId);
        return batchId;
      },
    };
  });
}

const idOf = (page, rel) => page.evaluate(async (r) => (await window.__p07.q('SELECT id FROM files WHERE rel_path = ?', [r]))[0]?.id ?? null, rel);

test('Empty Sift Trash asks for readwrite inside the click; a refusal is E_PERMISSION readwrite_denied and deletes nothing', async ({ page }) => {
  await clear(page, { keepFolders: false });
  await boot(page);
  const root = await page.evaluate(async () => {
    const dir = await window.__p07.tree('Docs', { 'a.txt': 'apple', 'b.txt': 'banana' });
    const r = await window.__p07.engine.addRoot({ source: 'handle', handle: dir });
    await window.__p07.flush();
    return r;
  });
  const a = await idOf(page, 'a.txt');
  const r = await page.evaluate(async ([rootId, a]) => {
    const e = window.__p07.engine;
    const out = {};
    out.batchId = await window.__t.trash([a]);
    const trashOf = async () => Object.keys(await window.__t.files(await window.__p07.dirAt('p07/Docs'))).filter((p) => p.startsWith('_Sift Trash/') && p.endsWith('/a.txt'));
    out.before = await trashOf();
    window.__perm.answer = 'denied';
    window.__perm.calls = [];
    out.denied = await window.__t.caught(e.emptySiftTrash(rootId));
    out.deniedCalls = [...window.__perm.calls];
    out.afterDenied = await trashOf();
    window.__perm.answer = 'granted';
    window.__perm.calls = [];
    out.empty = await e.emptySiftTrash(rootId);
    out.grantedCalls = [...window.__perm.calls];
    out.after = await trashOf();
    return out;
  }, [root.id, a]);
  expect(r.before).toHaveLength(1);
  expect(r.denied).toEqual({ code: 'E_PERMISSION', reason: 'readwrite_denied', rootId: root.id });
  expect(r.deniedCalls).toEqual(['readwrite']);
  expect(r.afterDenied).toEqual(r.before);
  expect(r.grantedCalls).toEqual(['readwrite']);
  expect(r.empty).toMatchObject({ removed: 1 });
  expect(r.after).toEqual([]);
});

test('Restore from _Sift Trash after eviction: recoverBatch and the plan\'s rootId make the page ask for readwrite', async ({ context, page }) => {
  await clear(page, { keepFolders: false });
  await boot(page);
  await page.evaluate(async () => {
    const dir = await window.__p07.tree('Docs', { 'a.txt': 'apple', 'sub/b.txt': 'banana', 'c.txt': 'cherry' });
    await window.__p07.engine.addRoot({ source: 'handle', handle: dir });
    await window.__p07.flush();
  });
  const ids = [await idOf(page, 'a.txt'), await idOf(page, 'sub/b.txt')];
  const batchId = await page.evaluate((ids) => window.__t.trash(ids), ids);
  await page.close({ runBeforeUnload: false });
  // "eviction": Sift's OPFS pool and IndexedDB are gone; the folder and its _Sift Trash stay
  const page2 = await context.newPage();
  await clear(page2, { keepFolders: true });
  await boot(page2);
  const r = await page2.evaluate(async (batchId) => {
    const e = window.__p07.engine;
    const out = {};
    const dir = await window.__p07.dirAt('p07/Docs');
    out.root = await e.addRoot({ source: 'handle', handle: dir });
    await window.__p07.flush();
    await window.__t.until(async () => (await e.status()).notices.find((n) => n.code === 'sift_trash_found'));
    // recoverBatch: readwrite on the batch's root first
    window.__perm.answer = 'denied';
    window.__perm.calls = [];
    out.recoverDenied = await window.__t.caught(e.recoverBatch(batchId, 'undo'));
    out.recoverDeniedCalls = [...window.__perm.calls];
    window.__perm.answer = 'granted';
    out.plan = await e.recoverBatch(batchId, 'undo');
    // the plan's items have no file ids: the page still knows its root (plan.rootId) and asks before applying
    window.__perm.answer = 'denied';
    window.__perm.calls = [];
    out.applyDenied = await window.__t.caught(e.applyPlan(out.plan.planId, out.plan.planHash));
    out.applyDeniedCalls = [...window.__perm.calls];
    out.diskAfterDenied = Object.keys(await window.__t.files(dir)).filter((p) => !p.startsWith('_Sift')).sort();
    // the same through planOrganize({op:'undo'})
    const plan2 = await e.planOrganize({ op: 'undo', batchId });
    out.plan2Roots = (e._planRoots.get(plan2.planId) || []).map((x) => x.rootId);
    window.__perm.answer = 'granted';
    window.__perm.calls = [];
    const a = await e.applyPlan(plan2.planId, plan2.planHash);
    out.applyCalls = [...window.__perm.calls];
    out.end = await window.__t.waitBatch(a.batchId);
    out.disk = Object.entries(await window.__t.files(dir)).filter(([p]) => !p.startsWith('_Sift')).sort();
    return out;
  }, batchId);
  expect(r.recoverDenied).toEqual({ code: 'E_PERMISSION', reason: 'readwrite_denied', rootId: r.root.id });
  expect(r.recoverDeniedCalls).toEqual(['readwrite']);
  expect(r.plan.items.every((i) => i.id == null)).toBe(true);
  expect(r.plan.rootId).toBe(r.root.id);
  expect(r.applyDenied).toEqual({ code: 'E_PERMISSION', reason: 'readwrite_denied', rootId: r.root.id });
  expect(r.applyDeniedCalls).toEqual(['readwrite']);
  expect(r.diskAfterDenied).toEqual(['c.txt']);
  expect(r.plan2Roots).toEqual([r.root.id]);
  expect(r.applyCalls).toEqual(['readwrite']);
  expect(r.end.state).toBe('done');
  expect(r.disk).toEqual([['a.txt', 'apple'], ['c.txt', 'cherry'], ['sub/b.txt', 'banana']]);
});
