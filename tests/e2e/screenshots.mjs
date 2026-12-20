// Screenshots of the real browser app over the real fixture library (docs/SPEC.md §14.7, P13 browser). Owner: P13.
//
//   node tests/e2e/screenshots.mjs [outDir=docs/screenshots] [--channel chrome] [--final]
//
// Builds the site (tools/build-site.mjs), serves it with tools/dev-server.mjs, opens the real app (real BrowserEngine,
// service worker, self-hosted models) in Playwright Chromium at 1440x900, drops the generated fixture folder
// (tools/make_fixtures.py) on the Welcome sheet with the "speech and photos" checkbox on, waits until every file is
// read (OCR, speech, video text, labels), then shoots each scene in light and dark as <outDir>/web-<nn>-<scene>-<theme>.png.
// With --final it shoots instead the curated README set, light theme only, as <outDir>/final-<n>-<scene>.png: the
// landing page, text in a photo, said in a recording, on screen in a video, a code search with a language filter and a
// grid of photos and videos (posters, text pictures fitted in the tile). The CI workflow's `screenshots` job
// (workflow_dispatch) runs it in Google Chrome on macOS and uploads the PNGs.
// With --final it also shoots a design-audit set (light and dark) into <outDir>/audit/a-<nn>-<scene>-<theme>.png: the
// Welcome sheet, Home, the results/preview scenes, no results, More filters, a selection, the Settings, Activity and
// Shortcuts sheets, a document preview and a narrow window. Audit failures are reported, never fail the job.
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
const FINAL = args.includes('--final');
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
// --final: [file name, query, fixture to select | null]
const FINAL_SCENES = [
  ['final-1-web-text-in-photo', 'wifi password', 'photos/IMG_4821.jpg'],
  ['final-2-web-said-in-recording', 'spare key', 'audio/Kitchen memo.m4a'],
  ['final-3-web-on-screen-in-video', 'disk quota', 'video/Screen Recording 2024-06-02.mov'],
  ['final-4-web-code-search', 'lang:python berth allocation', 'code/harbour_master.py'],
  ['final-8-web-grid-photos-videos', 'type:photo,video', null],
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

// design audit (--final only): [scene, query | null, fixture to select | null]
const AUDIT_SCENES = [
  ['text-in-photo', 'wifi password', 'photos/IMG_4821.jpg'],
  ['said-in-recording', 'spare key', 'audio/Kitchen memo.m4a'],
  ['on-screen-in-video', 'disk quota', 'video/Screen Recording 2024-06-02.mov'],
  ['scanned-page', 'parking permit', 'scans/scan0012.pdf'],
  ['document-pdf', 'security deposit', 'docs/Lease agreement - Draft 2.pdf'],
  ['document-docx', 'zebracorn', 'docs/Untitled 3.docx'],
  ['code-symbol', 'lang:python berth allocation', 'code/harbour_master.py'],
  ['grid', 'type:photo,video', null],
];

const report = { shots: [], errors: [], external: [], models: null, videos: [], audit: [] };
const env = await setupSite();
const browser = await chromium.launch({ channel });
try {
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1, serviceWorkers: 'allow' });
  const net = await guardNetwork(context, env.srv.origin);
  const page = await context.newPage();
  const errors = collectErrors(page);
  page.on('console', (m) => { if (m.type() === 'warning') console.error('console warning:', m.text()); });
  const shoot = async (name) => {
    for (const theme of FINAL ? ['light'] : ['light', 'dark']) {
      await page.emulateMedia({ colorScheme: theme });
      await page.waitForTimeout(400);
      const file = path.join(out, FINAL ? `${name}.png` : `web-${name}-${theme}.png`);
      await page.screenshot({ path: file });
      const kb = Math.round(statSync(file).size / 1024);
      report.shots.push(`${path.relative(ROOT, file)} (${kb} KB)`);
      if (kb >= 400) report.errors.push(`${file} is ${kb} KB (limit 400 KB)`);
    }
    await page.emulateMedia({ colorScheme: 'light' });
  };
  // audit shots: light and dark, never fail the job (a note in report.audit instead)
  const auditDir = path.join(out, 'audit');
  let auditN = 1;
  const shootAudit = async (name) => {
    mkdirSync(auditDir, { recursive: true });
    const nn = String(auditN++).padStart(2, '0');
    for (const theme of ['light', 'dark']) {
      await page.emulateMedia({ colorScheme: theme });
      await page.waitForTimeout(400);
      const file = path.join(auditDir, `a-${nn}-${name}-${theme}.png`);
      await page.screenshot({ path: file });
      report.audit.push(`${path.relative(ROOT, file)} (${Math.round(statSync(file).size / 1024)} KB)`);
    }
    await page.emulateMedia({ colorScheme: 'light' });
  };
  const auditStep = async (name, fn, keepOpen = false) => {
    try { await fn(); await shootAudit(name); } catch (e) { report.audit.push(`${name}: FAILED ${String(e && e.message || e).slice(0, 200)}`); }
    if (keepOpen) return;
    for (let i = 0; i < 3 && await page.locator('[role="dialog"]:visible').count(); i++) { await page.keyboard.press('Escape'); await page.waitForTimeout(250); }
  };
  const selectHit = async (q, rel) => {
    const res = await runQuery(page, q);
    const hit = res.hits.find((h) => h.relPath === rel);
    if (!hit) throw new Error(`${q}: ${rel} not found`);
    await page.locator(`#hit-${hit.id}`).click();
    await page.locator('.pv-loading').first().waitFor({ state: 'detached', timeout: 30000 }).catch(() => {});
    await page.waitForTimeout(1500);
  };
  const waitThumbs = async () => {
    await page.waitForFunction(() => [...document.querySelectorAll('#results-list .thumb[data-thumb-id]')]
      .every((t) => t.classList.contains('has-img')), null, { timeout: 30000 }).catch(() => {});
    await page.waitForTimeout(1000);
  };

  if (FINAL) {
    await page.goto(env.srv.url);                 // the landing page (static, no service worker)
    await page.locator('#open-web').waitFor({ timeout: 30000 });
    await page.evaluate(() => document.fonts.ready);
    await shoot('final-0-landing');
  }
  await openRealApp(page, env.srv);
  await page.locator('.welcome-speech input[type="checkbox"]').waitFor({ timeout: 30000 });
  if (!FINAL) await shoot('01-welcome');
  else await auditStep('welcome', async () => { await page.waitForTimeout(500); }, true);   // the sheet stays for the drop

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
  if (!FINAL) await shoot('02-home');

  let n = 3;
  for (const [scene, q, rel] of FINAL ? FINAL_SCENES : SCENES) {
    await search(page, q);
    await page.locator('#results-list [role="option"]').first().waitFor({ timeout: 15000 });
    if (rel) {
      const res = await runQuery(page, q);
      const hit = res.hits.find((h) => h.relPath === rel);
      if (!hit) throw new Error(`${q}: ${rel} not found`);
      await page.locator(`#hit-${hit.id}`).click();
      // preview: page render / frame / transcript (the media module replaces .pv-loading when it is done)
      await page.locator('.pv-loading').first().waitFor({ state: 'detached', timeout: 30000 }).catch(() => report.errors.push(`${q}: preview still loading after 30 s`));
      await page.waitForTimeout(1500);
    }
    // thumbnails in view: wait until each has arrived (at most 30 s: render.waitSec, the UI's one retry 5 s later; a
    // file that has none keeps its kind icon)
    await page.waitForFunction(() => [...document.querySelectorAll('#results-list .thumb[data-thumb-id]')]
      .every((t) => t.classList.contains('has-img')), null, { timeout: 30000 }).catch(() => {});
    await page.waitForTimeout(1500);
    await shoot(FINAL ? scene : `${String(n++).padStart(2, '0')}-${scene}`);
  }
  if (FINAL) {
    // design audit: Home, every scene in light and dark, the empty and secondary states, a narrow window
    await auditStep('home', async () => { await page.locator('.tb-brand').click(); await page.waitForTimeout(1500); });
    for (const [scene, q, rel] of AUDIT_SCENES) {
      await auditStep(scene, async () => {
        await search(page, q);
        await page.locator('#results-list [role="option"]').first().waitFor({ timeout: 15000 });
        if (rel) await selectHit(q, rel);
        await waitThumbs();
      });
    }
    await auditStep('no-results', async () => { await search(page, 'qwxzv nothing like this'); await page.waitForTimeout(2000); });
    await auditStep('more-filters', async () => {
      await search(page, 'harbour');
      await page.locator('#results-list [role="option"]').first().waitFor({ timeout: 15000 });
      await page.locator('.chip-more').click();
      await page.locator('.p11-pop.mf').waitFor({ timeout: 5000 });
      await page.waitForTimeout(500);
    });
    await auditStep('selection', async () => {
      await search(page, 'type:document,pdf');
      await page.locator('#results-list [role="option"]').first().waitFor({ timeout: 15000 });
      const rows = page.locator('#results-list [role="option"]');
      await rows.nth(0).click();
      await rows.nth(2).click({ modifiers: ['Shift'] });
      await waitThumbs();
    });
    await page.keyboard.press('Escape');
    for (const sheet of ['settings', 'activity', 'shortcuts']) {
      await auditStep(`sheet-${sheet}`, async () => {
        await page.evaluate((s) => globalThis.__sift.store.set({ popover: null, sheet: s, sheetArgs: {} }), sheet);
        await page.waitForTimeout(1200);
      });
    }
    await auditStep('narrow-900', async () => {
      await page.setViewportSize({ width: 900, height: 800 });
      await search(page, 'wifi password');
      await page.locator('#results-list [role="option"]').first().waitFor({ timeout: 15000 });
      await waitThumbs();
    });
    await page.setViewportSize({ width: 1440, height: 900 });
  }
  // after the shots (so the UI renders its own): every video's thumbnail and a frame through the engine, timed
  for (const hit of (await runQuery(page, 'type:video')).hits) {
    const d = await page.evaluate(async (id) => {
      const e = globalThis.__sift.engine;
      // decoded size of the render (the app's CSP allows blob: images, not fetch of blob: URLs)
      const size = (u) => (u ? new Promise((r) => { const im = new Image(); im.onload = () => r(`${im.naturalWidth}x${im.naturalHeight}`); im.onerror = () => r('undecodable'); im.src = u; }) : null);
      const t0 = performance.now();
      const thumb = await size(await e.thumbnailUrl(id, { size: 256 }));
      const t1 = performance.now();
      const frame = await size(await e.frameUrl(id, 1));
      return { thumb, thumbMs: Math.round(t1 - t0), frame, frameMs: Math.round(performance.now() - t1) };
    }, hit.id);
    report.videos.push({ relPath: hit.relPath, ...d });
    console.error('video render', hit.relPath, JSON.stringify(d));
  }

  report.errors.push(...errors);
  report.external = net.external().map((e) => e.url);
} finally {
  await browser.close();
  await env.close();
}
console.log(JSON.stringify(report, null, 1));
if (report.errors.length || report.external.length) process.exitCode = 1;
