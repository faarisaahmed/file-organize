// P00 smoke (docs/SPEC.md §15 item 7): the web UI boots with the real worker engine answering engineInfo, every
// view root (#view-<name>) mounts without an error, all key registrations succeed, nothing leaves the origin; the
// FakeEngine harness boots the same UI for both engine kinds. Owner: P00.
import { test, expect } from 'playwright/test';
import { startServer, openApp, pageKeys } from './lib.mjs';

let srv;
test.beforeAll(async () => { srv = await startServer(); });
test.afterAll(async () => { if (srv) await srv.close(); });

const VIEW_NAMES = ['topbar', 'chips', 'home', 'results', 'folders', 'preview', 'selection', 'tagging', 'organize', 'welcome',
  'activity', 'settings', 'helpers', 'skips', 'banners', 'toasts', 'shortcuts',
  // v2 views (docs/V2-PLAN.md §7.8)
  'sidebar', 'suggest', 'quicklook', 'dropzone', 'contextmenu'];

/** Every view of app.js VIEWS has its #view-<name> root and mounted without an error; the shell is visible. */
async function expectViewsMounted(page) {
  const r = await page.evaluate(async () => {
    const app = await import(new URL('ui/app.js', document.baseURI).href);
    const names = Object.keys(app.VIEWS);
    return {
      names,
      missing: names.filter((n) => !document.getElementById('view-' + n)),
      mountErrors: (__sift.errors || []).filter((e) => e && e.view).map((e) => `${e.view}: ${e.message}`),
    };
  });
  expect(r.names).toEqual(VIEW_NAMES);
  expect(r.missing).toEqual([]);
  expect(r.mountErrors).toEqual([]);
  await expect(page.locator('[id^="view-"]')).toHaveCount(VIEW_NAMES.length);
  await expect(page.locator('#app')).toBeVisible();
  await expect(page.locator('#splash')).toBeHidden();
  // views rendered their own DOM (not wave-0 placeholders)
  await expect(page.locator('.placeholder')).toHaveCount(0);
  await expect(page.locator('#view-topbar #search-input')).toBeVisible();
}

async function expectKeys(page) {
  const keys = await pageKeys(page);
  expect(keys.length).toBeGreaterThanOrEqual(25);
  expect(keys.find((k) => k.combo === 'Escape').owner).toBe('P00');
  const dup = keys.map((k) => `${k.scope}:${k.combo}`.toLowerCase()).filter((k, i, a) => a.indexOf(k) !== i);
  expect(dup).toEqual([]);
}

test('real web engine: worker answers engineInfo, every view mounts, keys register, no external requests', async ({ page }) => {
  const app = await openApp(page, srv, { engine: 'web', query: 'sw=0' });
  const info = await page.evaluate(() => __sift.engine.info);
  expect(info.engine).toBe('web');
  expect(info.capabilities).toBeTruthy();
  await expectViewsMounted(page);
  await expectKeys(page);
  expect(app.requests.external()).toEqual([]);
  expect(app.errors).toEqual([]);
});

for (const kind of ['mac', 'web']) {
  test(`FakeEngine (${kind}) boots the UI and serves canned data`, async ({ page }) => {
    const app = await openApp(page, srv, { fake: { kind } });
    await expectViewsMounted(page);
    await expectKeys(page);
    expect(await page.evaluate(() => __sift.engine.info.engine)).toBe(kind);
    const r = await page.evaluate(async () => {
      const e = __sift.engine;
      const s = await e.search('wifi password');
      const t = await e.getText(9, { col: 'transcript', q: 'drawer' });
      let err = null;
      try { await e.getFile(999); } catch (x) { err = { code: x.code, isError: x instanceof Error, name: x.name }; }
      return { kind: e.kind, total: s.total, name: s.hits[0].name, marks: t.marks, err, roots: __sift.store.get('roots').length };
    });
    expect(r.kind).toBe(kind);
    expect(r.total).toBe(1);
    expect(r.name).toMatch(/^Screenshot/);
    expect(r.marks).toEqual([[28, 34]]);
    expect(r.err).toEqual({ code: 'E_NOT_FOUND', isError: true, name: 'SiftError' });
    expect(r.roots).toBe(1);
    await page.evaluate(() => __sift.engine.emit('notice', { id: 'x', level: 'info', code: 'x', message: 'hello', at: 1 }));
    expect(await page.evaluate(() => __sift.store.get('notices').map((n) => n.id))).toContain('x');
    expect(app.requests.external()).toEqual([]);
    expect(app.errors).toEqual([]);
  });
}

test('bye event shows the "Sift stopped working" screen', async ({ page }) => {
  await openApp(page, srv, { fake: { kind: 'mac' } });
  await page.evaluate(() => __sift.engine.emit('bye', { reason: 'quit' }));
  await expect(page.locator('#gone')).toBeVisible();
});
