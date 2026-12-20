// P07 single active tab (docs/SPEC.md §10.4) and the Sift-only wipe (§5.5, §10.9), in Chromium.
import { test, expect } from 'playwright/test';
import { startServer } from '../lib.mjs';
import { routeFixtures, openHarness, startEngine } from './_browser.mjs';

let srv;
test.beforeAll(async () => { srv = await startServer(); });
test.afterAll(async () => { if (srv) await srv.close(); });
test.beforeEach(async ({ context }) => { await routeFixtures(context); });

const CFG = { stages: '__p07__/stages.js', extract: '__p07__/extract.js', ml: '__p07__/ml.js', swControlled: true };

test('second tab shows "Sift is open in another tab"; Use it here steals the lock; the old tab stops and can steal back', async ({ context }) => {
  const p1 = await context.newPage();
  await openHarness(p1, srv);
  await startEngine(p1);
  await p1.evaluate(async () => {
    const dir = await window.__p07.tree('Docs', { 'a.txt': 'alpha' });
    await window.__p07.engine.addRoot({ source: 'handle', handle: dir });
    await window.__p07.flush();
  });
  const p2 = await context.newPage();
  await openHarness(p2, srv);
  await p2.evaluate((cfg) => { window.__p07.start(cfg); }, CFG);
  const screen2 = p2.locator('.sift-tab-screen');
  await expect(screen2).toBeVisible();
  await expect(screen2).toContainText('Sift is open in another tab.');
  await expect(p1.locator('.sift-tab-screen')).toHaveCount(0);
  // p1 still works
  expect((await p1.evaluate(() => window.__p07.engine.status())).roots).toHaveLength(1);
  await screen2.getByRole('button', { name: 'Use it here' }).click();
  const info = await p2.evaluate(() => window.__p07.info());
  expect(info.engine).toBe('web');
  await expect(screen2).toHaveCount(0);
  const st2 = await p2.evaluate(() => window.__p07.engine.status());
  expect(st2.roots.map((r) => r.name)).toEqual(['Docs']);           // same OPFS index, reopened after the steal
  const screen1 = p1.locator('.sift-tab-screen');
  await expect(screen1).toBeVisible();
  await expect(screen1).toContainText('Sift is open in another tab.');
  const err = await p1.evaluate(async () => { try { await window.__p07.engine.status(); return null; } catch (e) { return { code: e.code, reason: e.details && e.details.reason }; } });
  expect(err).toEqual({ code: 'E_CONFLICT', reason: 'other_tab' });
  // the old tab takes it back: reload + steal
  await Promise.all([p1.waitForEvent('load'), screen1.getByRole('button', { name: 'Use it here' }).click()]);
  await p1.waitForFunction(() => window.__p07ready === true);
  await startEngine(p1);
  expect((await p1.evaluate(() => window.__p07.engine.status())).roots).toHaveLength(1);
  await expect(p2.locator('.sift-tab-screen')).toBeVisible();
});

test('wipeAll removes only Sift-named storage; foreign caches, databases, localStorage and SW registrations survive', async ({ page }) => {
  await openHarness(page, srv);
  await startEngine(page);
  await page.evaluate(async () => {
    const dir = await window.__p07.tree('Docs', { 'a.txt': 'alpha' });
    await window.__p07.engine.addRoot({ source: 'handle', handle: dir });
    await window.__p07.flush();
    await (await caches.open('other-cache')).put('/x', new Response('x'));
    await (await caches.open('sift-shell-test')).put('/y', new Response('y'));
    await (await caches.open('sift-models-v1')).put('/z', new Response('z'));
    await new Promise((r) => { const q = indexedDB.open('otherdb', 1); q.onupgradeneeded = () => q.result.createObjectStore('s'); q.onsuccess = () => { q.result.close(); r(); }; });
    localStorage.setItem('foo', '1');
    localStorage.setItem('sift.ui', '{}');
    localStorage.setItem('sift.lastExportAt', '1');
    localStorage.setItem('siftless', 'keep');
    // boot.js's one-reload guard for cross-origin isolation (removed, so the next first install may reload again)
    // and a foreign sessionStorage key (kept: never sessionStorage.clear())
    sessionStorage.setItem('sift.coiReload', '1');
    sessionStorage.setItem('other.session', 'keep');
    await navigator.serviceWorker.register('./noop-sw.js', { scope: './' });
    await navigator.serviceWorker.register('../sw.js', { scope: '../' });
  });
  const before = await page.evaluate(async () => (await navigator.serviceWorker.getRegistrations()).map((r) => new URL(r.scope).pathname).sort());
  expect(before).toEqual(['/file-organize/app/', '/file-organize/app/__p07__/']);
  const bad = await page.evaluate(() => window.__p07.engine.wipeAll('delete').then(() => null, (e) => e.code));
  expect(bad).toBe('E_BAD_REQUEST');
  await Promise.all([page.waitForEvent('load'), page.evaluate(() => { window.__p07.engine.wipeAll('DELETE'); })]);
  await page.waitForFunction(() => window.__p07ready === true);
  const after = await page.evaluate(async () => {
    const root = await navigator.storage.getDirectory();
    const opfs = [];
    for await (const name of root.keys()) opfs.push(name);
    return {
      caches: (await caches.keys()).sort(),
      dbs: (await indexedDB.databases()).map((d) => d.name).sort(),
      ls: Object.keys(localStorage).sort(),
      ss: Object.keys(sessionStorage).sort(),
      regs: (await navigator.serviceWorker.getRegistrations()).map((r) => new URL(r.scope).pathname).sort(),
      opfs: opfs.sort(),
    };
  });
  expect(after.caches).toEqual(['other-cache']);
  expect(after.dbs).toEqual(['otherdb']);
  expect(after.ls).toEqual(['foo', 'siftless']);
  expect(after.ss).toEqual(['other.session']);
  expect(after.regs).toEqual(['/file-organize/app/__p07__/']);
  expect(after.opfs).not.toContain('sift');
  expect(after.opfs).toContain('p07');                                // not Sift's: the user's (fixture) folder survives
  // a fresh engine starts empty
  await startEngine(page);
  expect((await page.evaluate(() => window.__p07.engine.status())).roots).toEqual([]);
});

test('boot.js removeServiceWorkers unregisters only the app-scope registration (§5.5, §10.9)', async ({ page }) => {
  await openHarness(page, srv);
  const r = await page.evaluate(async () => {
    await navigator.serviceWorker.register('./noop-sw.js', { scope: './' });
    await navigator.serviceWorker.register('../sw.js', { scope: '../' });
    const b = await import('../boot.js');
    const n = await b.removeServiceWorkers();
    const regs = (await navigator.serviceWorker.getRegistrations()).map((x) => new URL(x.scope).pathname).sort();
    for (const x of await navigator.serviceWorker.getRegistrations()) await x.unregister();
    return { n, regs };
  });
  expect(r).toEqual({ n: 1, regs: ['/file-organize/app/__p07__/'] });
});
