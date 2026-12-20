// P00 smoke (docs/SPEC.md §15 item 7): the web placeholder UI boots with the real worker engine answering
// engineInfo, every view renders a placeholder, all key registrations succeed, nothing leaves the origin; the
// FakeEngine harness boots the same UI for both engine kinds. Owner: P00.
import { test, expect } from 'playwright/test';
import { startServer, openApp, pageKeys } from './lib.mjs';

let srv;
test.beforeAll(async () => { srv = await startServer(); });
test.afterAll(async () => { if (srv) await srv.close(); });

const VIEW_COUNT = 15;

test('real web engine: worker answers engineInfo, placeholders render, no external requests', async ({ page }) => {
  const app = await openApp(page, srv, { engine: 'web', query: 'sw=0' });
  const info = await page.evaluate(() => __sift.engine.info);
  expect(info.engine).toBe('web');
  expect(info.capabilities).toBeTruthy();
  await expect(page.locator('.placeholder')).toHaveCount(VIEW_COUNT);
  await expect(page.locator('#app')).toBeVisible();
  const keys = await pageKeys(page);
  expect(keys.length).toBeGreaterThanOrEqual(25);
  expect(keys.find((k) => k.combo === 'Escape').owner).toBe('P00');
  expect(app.requests.external()).toEqual([]);
  expect(app.errors).toEqual([]);
});

for (const kind of ['mac', 'web']) {
  test(`FakeEngine (${kind}) boots the UI and serves canned data`, async ({ page }) => {
    const app = await openApp(page, srv, { fake: { kind } });
    await expect(page.locator('.placeholder')).toHaveCount(VIEW_COUNT);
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
