// How to make PP-OCR fast on a host without COOP/COEP headers:
//   (a) cross-origin isolation through the service worker (site/sw-coi.js) -> ORT WASM threads
//   (b) N single-threaded workers in parallel (no isolation needed)
// node tools/run-threads.mjs [chromium|chrome|webkit|firefox]
import fs from 'node:fs';
import { open } from './harness.mjs';
const browserName = process.argv[2] || 'chromium';
const IMAGES = ['doc_clean.png', 'screenshot_small.png', 'photo_noisy.jpg', 'phone_page.jpg'];
const out = { browser: browserName, threads: {}, pool: [] };
const call = (page, fn, ...a) => page.evaluate(([fn, a]) => window.api[fn](...a), [fn, a]);
const best = async (page, img, n = 3) => { let b = null; for (let i = 0; i < n; i++) { const r = await call(page, 'ppRun', img); if (!b || r.ms < b.ms) b = r; } return b; };

// ---- (a) isolated via service worker ----
{
  const h = await open(browserName); const { page } = h;
  await page.goto(h.base + 'demos/ocr.html?coi=1');
  await page.waitForFunction('window.ready && window.crossOriginIsolated', null, { timeout: 60000 }).catch(() => {});
  out.env = await page.evaluate(() => ({ crossOriginIsolated, sab: typeof SharedArrayBuffer !== 'undefined', controller: !!navigator.serviceWorker?.controller, cores: navigator.hardwareConcurrency }));
  console.log('after sw-coi.js:', JSON.stringify(out.env));
  if (out.env.crossOriginIsolated) for (const n of [1, 2, 4, 8]) {
    const init = await call(page, 'ppInit', { preset: 'en', cls: true, numThreads: n }); out.threads[n] = { initMs: init.loadMs };
    for (const img of IMAGES) { await call(page, 'ppRun', img); const r = await best(page, img); out.threads[n][img] = { ms: r.ms, timing: r.timing, recall: r.recall }; }
    out.threads[n].rssMB = await h.rendererRssMB();
    console.log(`  numThreads=${n}:`, IMAGES.map(i => `${i} ${out.threads[n][i].ms} ms`).join(', '), `rss ${out.threads[n].rssMB} MB`);
  }
  // tesseract still works when isolated (sanity) + strict CSP still clean
  out.tessIsolated = await page.evaluate(async () => { await api.tessInit('fast'); const r = await api.tessRun('fast', 'doc_clean.png'); return { ms: r.ms, recall: r.recall }; });
  out.cspViolations = await page.evaluate(() => api.violations);
  out.network = h.networkSummary(); console.log('  tesseract when isolated:', JSON.stringify(out.tessIsolated), 'CSP:', out.cspViolations, JSON.stringify(out.network));
  await h.close();
}
// ---- (b) pool of single-threaded workers, not isolated ----
{
  const h = await open(browserName); const { page } = h;
  await page.goto(h.base + 'demos/ocr.html'); await page.waitForFunction('window.ready');
  const batch = [...IMAGES, ...IMAGES, ...IMAGES];
  for (const n of [1, 2, 4, 6]) { const r = await call(page, 'ppPool', n, batch); r.rssMB = await h.rendererRssMB(); await call(page, 'ppPoolTerminate'); out.pool.push(r); console.log('  pool', JSON.stringify(r)); }
  await h.close();
}
fs.writeFileSync(new URL(`../results/threads-${browserName}.json`, import.meta.url), JSON.stringify(out, null, 1));
