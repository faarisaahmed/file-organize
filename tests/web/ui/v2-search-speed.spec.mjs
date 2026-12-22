// From the key press to the rows on screen (ui/views/preview/_search.js, results.js) with the test engine: what the page
// adds to the time of the engine, and that nothing flashes meanwhile. The engine's own time: tests/e2e/perf.mjs and
// tools/bench_search.py. Owner: SEARCH-SPEED.
import { test, expect } from 'playwright/test';
import { startServer, openApp } from '../lib.mjs';

let srv;
test.beforeAll(async () => { srv = await startServer(); });
test.afterAll(async () => { if (srv) await srv.close(); });

/** The engine answers every search after `ms` with 50 rows that carry the query in their names. */
const slowEngine = (page, ms) => page.evaluate((wait) => {
  const e = __siftFake;
  const real = e.search.bind(e);
  const S = window.__speed = { calls: [], wait, rows: [], empty: 0 };
  e.search = async (q, o = {}) => {
    S.calls.push({ q, mode: o.mode, channel: o.channel });
    const base = await real('invoice', { mode: 'submit', channel: 'speed' });
    await new Promise((r) => setTimeout(r, S.wait));
    const hits = Array.from({ length: 50 }, (_, i) => ({ ...base.hits[0], id: base.hits[0].id, name: `${q} ${i}.pdf` }));
    return { ...base, q, chips: [], total: 50, hits: hits.map((x, i) => ({ ...x, id: 1000 + i })), tookMs: S.wait };
  };
  // time from each input event to the first frame that shows rows for that text
  let from = 0;
  let want = '';
  document.querySelector('#search-input').addEventListener('input', (ev) => { from = performance.now(); want = ev.target.value; }, true);
  const look = () => {
    if (document.querySelector('.res-empty:not([hidden])') && want) S.empty++;
    const row = document.querySelector('#results-list [role=option]');
    if (want && row && row.textContent.includes(`${want} 0`)) { S.rows.push(performance.now() - from); want = ''; }
    requestAnimationFrame(look);
  };
  requestAnimationFrame(look);
}, ms);

test('a letter is on screen as soon as the engine answers, without an empty list in between', async ({ page }) => {
  const app = await openApp(page, srv, { fake: { kind: 'mac' } });
  await expect(page.locator('.view-home .home')).toBeVisible();
  await slowEngine(page, 20);
  await page.focus('#search-input');
  await page.keyboard.type('quarterly report', { delay: 170 });
  await expect.poll(() => page.evaluate(() => window.__speed.rows.length)).toBeGreaterThan(10);
  const r = await page.evaluate(() => ({ rows: window.__speed.rows, empty: window.__speed.empty, calls: window.__speed.calls }));
  const ms = [...r.rows].sort((a, b) => a - b);
  const at = (p) => Math.round(ms[Math.min(ms.length - 1, Math.floor(ms.length * p))]);
  console.log(`key to rows with a 20 ms engine: median ${at(0.5)} ms, p95 ${at(0.95)} ms (${ms.length} letters)`);
  expect(at(0.5)).toBeLessThan(120);                    // it was 120 ms of waiting alone, plus the engine, plus drawing
  expect(r.empty).toBe(0);
  expect(app.errors).toEqual([]);
});

test('deleting letters shows the earlier rows before the engine answers', async ({ page }) => {
  const app = await openApp(page, srv, { fake: { kind: 'mac' } });
  await expect(page.locator('.view-home .home')).toBeVisible();
  await slowEngine(page, 5);
  await page.focus('#search-input');
  await page.keyboard.type('leas', { delay: 150 });
  await expect(page.locator('#results-list [role=option]').first()).toContainText('leas 0');
  await page.evaluate(() => { window.__speed.wait = 3000; });
  await page.keyboard.press('Backspace');
  await expect(page.locator('#results-list [role=option]').first()).toContainText('lea 0', { timeout: 1500 });
  expect(app.errors).toEqual([]);
});
