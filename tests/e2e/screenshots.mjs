// Screenshots of the real browser app over the real fixture library (docs/SPEC.md §14.7, P13 browser). Owner: P13.
//
//   node tests/e2e/screenshots.mjs [outDir=docs/screenshots] [--channel chrome]
//
// Builds the site (tools/build-site.mjs), serves it with tools/dev-server.mjs, opens the real app (real BrowserEngine,
// service worker, self-hosted models) in Playwright Chromium at 1440x900, drops the generated fixture folder
// (tools/make_fixtures.py) on the Welcome sheet with the "speech and photos" checkbox on, waits until every file is
// read (OCR, speech, video text, labels), then shoots each scene in light and dark as <outDir>/web-<nn>-<scene>-<theme>.png.
// Fixtures only, never real user data. Fails (exit 1) on console errors, on any request that leaves the origin, or on a
// PNG of 400 KB or more.
import { chromium } from 'playwright';
import { mkdirSync, statSync } from 'node:fs';
import path from 'node:path';
import {
  ROOT, setupSite, guardNetwork, collectErrors, openRealApp, waitIdle, runQuery,
} from '../web/e2e/setup.mjs';

const args = process.argv.slice(2);
const channel = args.includes('--channel') ? args[args.indexOf('--channel') + 1] : (process.env.SIFT_PW_CHANNEL || undefined);
const out = path.resolve(args.find((a, i) => !a.startsWith('--') && args[i - 1] !== '--channel') || path.join(ROOT, 'docs/screenshots'));
mkdirSync(out, { recursive: true });

// [scene, query, fixture to select (relPath) | null, layout]
const SCENES = [
  ['text-in-photo', 'wifi password', 'photos/IMG_4821.jpg'],
  ['said-in-recording', 'spare key', 'audio/Kitchen memo.m4a'],
  ['on-screen-in-video', 'disk quota', 'video/Screen Recording 2024-06-02.mov'],
  ['scanned-page', 'parking permit', 'scans/scan0012.pdf'],
  ['code-symbol', 'berth allocation', 'code/harbour_master.py'],
  ['language-filter', 'lang:python', 'code/run-backup'],      // an extension-less script, Python by its shebang
  ['photos-grid', 'type:photo', null],
];

/** Type a query into an empty search field (filters typed earlier became pills: Backspace removes them). */
async function search(page, q) {
  const input = page.locator('#search-input');
  await input.click();
  await input.fill('');
  for (let i = 0; i < 4; i++) await input.press('Backspace');
  await input.fill(q);
  await input.press('Enter');
}

const report = { shots: [], errors: [], external: [], models: null };
const env = await setupSite();
const browser = await chromium.launch({ channel });
try {
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1, serviceWorkers: 'allow' });
  const net = await guardNetwork(context, env.srv.origin);
  const page = await context.newPage();
  const errors = collectErrors(page);
  const shoot = async (name) => {
    for (const theme of ['light', 'dark']) {
      await page.emulateMedia({ colorScheme: theme });
      await page.waitForTimeout(400);
      const file = path.join(out, `web-${name}-${theme}.png`);
      await page.screenshot({ path: file });
      const kb = Math.round(statSync(file).size / 1024);
      report.shots.push(`${path.relative(ROOT, file)} (${kb} KB)`);
      if (kb >= 400) report.errors.push(`${file} is ${kb} KB (limit 400 KB)`);
    }
    await page.emulateMedia({ colorScheme: 'light' });
  };

  await openRealApp(page, env.srv);
  await page.locator('.welcome-speech input[type="checkbox"]').waitFor({ timeout: 30000 });
  await shoot('01-welcome');

  // drop the real fixture folder on the Welcome sheet (a live File System Access handle, real file dates)
  const zone = await page.locator('.drop-zone').first().boundingBox();
  const cdp = await context.newCDPSession(page);
  const data = { items: [], files: [env.fxDir], dragOperationsMask: 1 };
  for (const type of ['dragEnter', 'dragOver', 'drop']) {
    await cdp.send('Input.dispatchDragEvent', { type, x: Math.round(zone.x + zone.width / 2), y: Math.round(zone.y + zone.height / 2), data });
  }
  await cdp.detach();
  const idle = await waitIdle(page, { timeoutMs: 15 * 60000, log: (s) => console.error(s) });
  if (idle.timedOut) throw new Error('indexing did not finish');
  report.models = Object.fromEntries(idle.models.map((m) => [m.id, m.state]));
  // close whatever sheet is still open (the Welcome "done" step) and let Home settle
  for (let i = 0; i < 3 && await page.locator('[role="dialog"]:visible').count(); i++) { await page.keyboard.press('Escape'); await page.waitForTimeout(300); }
  await page.waitForTimeout(800);
  await shoot('02-home');

  let n = 3;
  for (const [scene, q, rel] of SCENES) {
    await search(page, q);
    await page.locator('#results-list [role="option"]').first().waitFor({ timeout: 15000 });
    if (rel) {
      const res = await runQuery(page, q);
      const hit = res.hits.find((h) => h.relPath === rel);
      if (!hit) throw new Error(`${q}: ${rel} not found`);
      await page.locator(`#hit-${hit.id}`).click();
      await page.waitForTimeout(1500);          // preview: page render / frame / transcript
    } else await page.waitForTimeout(1500);      // grid thumbnails
    await shoot(`${String(n++).padStart(2, '0')}-${scene}`);
  }
  report.errors.push(...errors);
  report.external = net.external().map((e) => e.url);
} finally {
  await browser.close();
  await env.close();
}
console.log(JSON.stringify(report, null, 1));
if (report.errors.length || report.external.length) process.exitCode = 1;
