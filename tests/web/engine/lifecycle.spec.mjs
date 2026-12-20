// P07 tab lifecycle and crash accounting in real Chromium tabs (docs/SPEC.md §7.2, §10.4): closing or reloading the
// tab while a heavy stage runs is a normal end of the session (the row goes back to queued, attempts unchanged, no
// notice); only a renderer crash (CDP Page.crash) fails the file being read with E_TOO_LARGE.
import { test, expect } from 'playwright/test';
import { startServer } from '../lib.mjs';
import { routeFixtures, openHarness, clearOrigin } from './_browser.mjs';

let srv;
test.beforeAll(async () => { srv = await startServer(); });
test.afterAll(async () => { if (srv) await srv.close(); });
test.beforeEach(async ({ context, page }) => { await routeFixtures(context); await clearOrigin(page, srv); });

const CFG = { stages: '__p07__/slow-stages.js', extract: '__p07__/extract.js', ml: '__p07__/ml.js', swControlled: true };

async function start(page) {
  await openHarness(page, srv);
  await page.evaluate(async (c) => { await window.__p07.start(c); await window.__p07.info(); }, CFG);
}

/** A root with one image whose OCR task is running (state 1). */
async function startWithRunningOcr(page) {
  await start(page);
  await page.evaluate(async () => {
    const d = await window.__p07.tree('Pics', { 'a.png': 'png bytes' });
    await window.__p07.engine.addRoot({ source: 'handle', handle: d });
  });
  await expect.poll(async () => (await page.evaluate(() => window.__p07.q("SELECT state FROM tasks WHERE stage = 'ocr'")))[0]?.state,
    { timeout: 15000 }).toBe(1);
}

/** Crash the tab's renderer (CDP Page.crash never answers: do not await it). */
async function crash(context, page) {
  const cdp = await context.newCDPSession(page);
  const crashed = page.waitForEvent('crash', { timeout: 10000 });
  cdp.send('Page.crash').catch(() => {});
  await crashed;
}

async function reopen(context) {
  const page = await context.newPage();
  await start(page);
  await page.evaluate(() => window.__p07.flush());
  const ocr = (await page.evaluate(() => window.__p07.q("SELECT t.state, t.error, t.attempts, f.error AS fileError FROM tasks t JOIN files f ON f.id = t.file_id WHERE t.stage = 'ocr'")))[0];
  const notices = (await page.evaluate(() => window.__p07.engine.status())).notices.map((n) => n.code);
  return { page, ocr, notices };
}

for (const runBeforeUnload of [false, true]) {
  test(`closing the tab during OCR is not a crash (runBeforeUnload ${runBeforeUnload})`, async ({ context, page }) => {
    await startWithRunningOcr(page);
    await page.close({ runBeforeUnload });
    const r = await reopen(context);
    expect(r.ocr.attempts).toBe(0);
    expect(r.ocr.error).toBe(null);
    expect(r.ocr.fileError).toBe(null);
    expect([0, 1]).toContain(r.ocr.state);       // queued again (and maybe already re-claimed by the new session)
    expect(r.notices).not.toContain('crash_recovered');
    await r.page.close();
  });
}

test('reloading the tab during OCR is not a crash', async ({ page }) => {
  await startWithRunningOcr(page);
  await page.reload();
  await page.waitForFunction(() => window.__p07ready === true);
  await page.evaluate(async (c) => { await window.__p07.start(c); await window.__p07.info(); }, CFG);
  await page.evaluate(() => window.__p07.flush());
  const ocr = (await page.evaluate(() => window.__p07.q("SELECT state, error, attempts FROM tasks WHERE stage = 'ocr'")))[0];
  expect(ocr.attempts).toBe(0);
  expect(ocr.error).toBe(null);
  expect((await page.evaluate(() => window.__p07.engine.status())).notices.map((n) => n.code)).not.toContain('crash_recovered');
});

test('a renderer crash during OCR fails that file once with E_TOO_LARGE and says so', async ({ context, page }) => {
  await startWithRunningOcr(page);
  // an earlier normal close must not excuse a later crash: the marker names an older session
  await page.evaluate(() => localStorage.setItem('sift.closedSession', 'an-older-session'));
  await crash(context, page);
  await page.close().catch(() => {});
  const r = await reopen(context);
  expect(r.ocr).toMatchObject({ state: 3, error: 'E_TOO_LARGE', attempts: 1, fileError: 'E_TOO_LARGE' });
  expect(r.notices).toContain('crash_recovered');
  await r.page.close();
});

test('a crash after a normal close and reopen is still a crash (the marker is per session)', async ({ context, page }) => {
  await startWithRunningOcr(page);
  await page.close();
  // session 2 picks the OCR task up again, then crashes
  const p2 = await context.newPage();
  await start(p2);
  await expect.poll(async () => (await p2.evaluate(() => window.__p07.q("SELECT state FROM tasks WHERE stage = 'ocr'")))[0]?.state,
    { timeout: 15000 }).toBe(1);
  await crash(context, p2);
  await p2.close().catch(() => {});
  const r = await reopen(context);
  expect(r.ocr).toMatchObject({ state: 3, error: 'E_TOO_LARGE', attempts: 1 });
  await r.page.close();
});
