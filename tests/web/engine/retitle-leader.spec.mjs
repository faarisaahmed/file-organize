// The leader's start-up call of engine/web/retitle.js, in the browser with the real index in OPFS: an index left by the
// first release (a password as a stored title, no mark) is refreshed after a reload. The rules themselves:
// retitle.test.mjs. The password is invented. Owner: TITLES.
import { test, expect } from 'playwright/test';
import { startServer } from '../lib.mjs';
import { clearOrigin, openHarness, routeFixtures, startEngine } from './_browser.mjs';

const OLD = 'WiFi Password: lighthouse4821';
const KEY = 'titles.refresh';
let srv;
test.beforeAll(async () => { srv = await startServer(); });
test.afterAll(async () => { if (srv) await srv.close(); });
test.beforeEach(async ({ context, page }) => { await routeFixtures(context); await clearOrigin(page, srv); });

const q = (page, sql, params = []) => page.evaluate(([s, p]) => window.__p07.q(s, p), [sql, params]);
const mark = async (page) => JSON.parse((await q(page, 'SELECT value FROM settings WHERE key = ?', [KEY]))[0]?.value ?? 'null');

test('an index of the first release gets its titles worked out again after a reload, once', async ({ page }) => {
  await openHarness(page, srv);
  await startEngine(page);
  await expect.poll(() => mark(page)).toMatchObject({ done: true });              // a fresh index: only the mark
  await page.evaluate(async (line) => {
    const dir = await window.__p07.tree('docs', { 'IMG_4821.txt': `${line}\nthe guest network of the flat` });
    await window.__p07.engine.addRoot({ source: 'handle', handle: dir });
  }, OLD);
  const title = async () => (await q(page, 'SELECT f.smart_title AS a, d.title AS b FROM files f JOIN doc_text d ON d.file_id = f.id'))[0];
  await expect.poll(async () => (await title())?.a).toBe('Wi-Fi password');
  await page.evaluate(() => window.__p07.flush());

  // the index as the first release left it (the page is reloaded, so the engine lets go of the files first)
  await openHarness(page, srv);
  const made = await page.evaluate((msg) => new Promise((resolve, reject) => {
    const w = new Worker(new URL('./retitle-worker.js', location.href), { type: 'module' });
    w.onerror = (e) => reject(new Error(e.message));
    w.onmessage = (e) => { w.terminate(); resolve(e.data); };
    w.postMessage(msg);
  }), { line: OLD, key: KEY, word: 'lighthouse4821' });
  expect(made).toEqual({ found: 1 });

  await openHarness(page, srv);
  await startEngine(page);
  await expect.poll(async () => (await title())?.a, { timeout: 20_000 }).toBe('Wi-Fi password');
  expect((await title()).b).toBe('Wi-Fi password');
  expect(await mark(page)).toMatchObject({ done: true });
  expect(await q(page, "SELECT rowid FROM fts_docs WHERE fts_docs MATCH 'title:lighthouse4821'")).toEqual([]);
  const hits = await page.evaluate(async () => (await window.__p07.engine.search('lighthouse4821', {})).hits);
  expect(hits).toHaveLength(1);                                                    // still found by its own text
  expect(hits[0].smartTitle).toBe('Wi-Fi password');
});
