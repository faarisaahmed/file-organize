// Live/local check + screenshots of the sample-files preview (docs/progress/PREVIEW.md). Owner: PREVIEW.
//   node tests/web/preview/shoot-demo.mjs <demoUrl> <outDir> [allowedOrigin]
//   e.g. node tests/web/preview/shoot-demo.mjs 'https://faarisaahmed.github.io/file-organize/app/?demo' docs/screenshots
// Prints {errors, external, shots}; errors = console errors/warnings, page errors, failed or >= 400 requests;
// external = requests to any origin other than allowedOrigin (data:/blob: excluded). Exit code 1 if either is non-empty.
import { chromium } from 'playwright';
const [url, out, allowed] = process.argv.slice(2);
const allowOrigin = allowed || new URL(url).origin;
const browser = await chromium.launch();
const report = { errors: [], external: [], requests: 0, shots: [] };
async function session(scheme, steps) {
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, colorScheme: scheme, deviceScaleFactor: 1 });
  const page = await ctx.newPage();
  page.on('console', (m) => { if (m.type() === 'error' || m.type() === 'warning') report.errors.push(`[${scheme}] ${m.type()}: ${m.text()}`); });
  page.on('pageerror', (e) => report.errors.push(`[${scheme}] pageerror: ${e.message}`));
  page.on('request', (r) => { report.requests++; const u = r.url(); if (/^(data|blob):/.test(u)) return; if (new URL(u).origin !== allowOrigin) report.external.push(u); });
  page.on('requestfailed', (r) => { if (!/^(data|blob):/.test(r.url())) report.errors.push(`[${scheme}] requestfailed: ${r.url()} ${r.failure() && r.failure().errorText}`); });
  page.on('response', (r) => { if (r.status() >= 400) report.errors.push(`[${scheme}] HTTP ${r.status()} ${r.url()}`); });
  await page.goto(url);
  await page.waitForFunction(() => globalThis.__sift && globalThis.__sift.ready === true, null, { timeout: 30000 });
  const startErrors = await page.evaluate(() => (globalThis.__sift.errors || []).map((e) => `${e.view || ''} ${e.code || ''} ${e.message || e}`));
  report.errors.push(...startErrors.map((s) => `[${scheme}] start: ${s}`));
  await page.waitForTimeout(800);
  for (const s of steps) await s(page);
  await ctx.close();
}
const shot = (name) => async (page) => { await page.waitForTimeout(700); const p = `${out}/preview-${name}.png`; await page.screenshot({ path: p }); report.shots.push(p); };
const search = (q, pick) => async (page) => {
  const input = page.locator('#search-input');
  await input.click();
  await page.keyboard.press('Meta+A'); await page.keyboard.press('Backspace');
  for (let i = 0; i < 4; i++) await page.keyboard.press('Backspace');
  await page.waitForTimeout(150);
  await input.pressSequentially(q, { delay: 40 });
  await page.keyboard.press('Enter');
  await page.waitForTimeout(900);
  const rows = await page.locator('[role=option]').count();
  report.shots.push(`  search "${q}" -> ${rows} rows`);
  if (pick != null && rows) { await page.locator('[role=option]').nth(pick).click(); await page.waitForTimeout(900); }
};
await session('light', [shot('01-home-light'), search('wifi password', 0), shot('02-text-in-photo-light'), search('blue drawer', 0), shot('03-said-in-recording-light')]);
await session('dark', [search('quota exceeded', 0), shot('04-on-screen-in-video-dark'), search('lang:python invoice', 0), shot('05-code-language-dark'), search('type:photo', 0), shot('06-photos-grid-dark')]);
await browser.close();
console.log(JSON.stringify(report, null, 1));
if (report.errors.length || report.external.length) process.exitCode = 1;
