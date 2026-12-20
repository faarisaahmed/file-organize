// P07 sqlite-wasm + opfs-sahpool in a real dedicated worker (docs/SPEC.md §5.3, §5.4, §10.4): open + migrate the
// three databases (initialCapacity 12, TRUNCATE journal), a second holder retries then reports pool_busy, a newer
// index opens read-only, a corrupt index is rebuilt, export starts with the SQLite header.
import { test, expect } from 'playwright/test';
import { startServer } from '../lib.mjs';
import { routeFixtures, clearOrigin } from './_browser.mjs';

let srv;
test.beforeAll(async () => { srv = await startServer(); });
test.afterAll(async () => { if (srv) await srv.close(); });
test.beforeEach(async ({ context, page }) => { await routeFixtures(context); await clearOrigin(page, srv); });

/** Start a db worker in the page; returns a handle id. */
async function worker(page) {
  return page.evaluate(() => {
    window.__w = window.__w || [];
    const w = new Worker(new URL('./dbworker.js', location.href), { type: 'module' });
    window.__w.push(w);
    return window.__w.length - 1;
  });
}
function cmd(page, i, msg) {
  return page.evaluate(([i, msg]) => new Promise((resolve) => {
    const w = window.__w[i];
    w.onmessage = (e) => resolve(e.data);
    w.postMessage(msg);
  }), [i, msg]);
}

test('opens, migrates and reopens the three databases on sahpool (capacity >= 12, TRUNCATE)', async ({ page }) => {
  const a = await worker(page);
  const r = await cmd(page, a, { cmd: 'open' });
  expect(r).toMatchObject({ ok: true, vfs: 'sahpool', initial: 12, uv: 1, readonly: false, rebuilt: false, jm: 'truncate' });
  expect(r.capacity).toBeGreaterThanOrEqual(12);
  expect(r.tables).toBeGreaterThan(10);
  expect(r.files).toEqual(expect.arrayContaining(['/index.db', '/journal.db', '/thumbs.db']));
  expect((await cmd(page, a, { cmd: 'write' })).v).toBe('1');
  expect((await cmd(page, a, { cmd: 'export' })).head).toBe('SQLite format 3');
  await cmd(page, a, { cmd: 'close' });
  const b = await worker(page);
  const r2 = await cmd(page, b, { cmd: 'open' });
  expect(r2.ok).toBe(true);
  expect((await cmd(page, b, { cmd: 'write' })).v).toBe('2');          // data survived
});

test('a second holder retries with backoff and reports pool_busy; succeeds once the first lets go', async ({ page }) => {
  const a = await worker(page);
  expect((await cmd(page, a, { cmd: 'open' })).ok).toBe(true);
  const b = await worker(page);
  const t0 = Date.now();
  const busy = await cmd(page, b, { cmd: 'open', retrySec: 1.2 });
  expect(busy).toMatchObject({ ok: false, code: 'E_CONFLICT', poolBusy: true });
  expect(Date.now() - t0).toBeGreaterThanOrEqual(700);                  // 250 + 500 ms of backoff at least
  // retry while the first worker closes during the backoff window
  const pending = cmd(page, b, { cmd: 'open', retrySec: 5 });
  await new Promise((r) => setTimeout(r, 400));
  await cmd(page, a, { cmd: 'close' });
  expect((await pending).ok).toBe(true);
});

test('a newer index opens read-only; a corrupt index is rebuilt (journal kept)', async ({ page }) => {
  const a = await worker(page);
  await cmd(page, a, { cmd: 'open' });
  await cmd(page, a, { cmd: 'bump' });
  await cmd(page, a, { cmd: 'close' });
  const b = await worker(page);
  const r = await cmd(page, b, { cmd: 'open' });
  expect(r).toMatchObject({ ok: true, readonly: true, uv: 99 });
  expect(r.notices).toContain('readonly_index');
  const w = await cmd(page, b, { cmd: 'write' });
  expect(w).toMatchObject({ ok: false, code: 'E_READONLY_INDEX' });
  await cmd(page, b, { cmd: 'corrupt' });
  const c = await worker(page);
  const r3 = await cmd(page, c, { cmd: 'open' });
  expect(r3).toMatchObject({ ok: true, rebuilt: true, readonly: false, uv: 1 });
  expect(r3.notices).toContain('index_rebuilt');
});
