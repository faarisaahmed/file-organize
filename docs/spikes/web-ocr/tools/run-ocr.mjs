// OCR benchmark driver:  node tools/run-ocr.mjs [chromium|chrome|webkit|firefox] [quick]
import fs from 'node:fs';
import { open } from './harness.mjs';
const browserName = process.argv[2] || 'chromium';
const quick = process.argv.includes('quick');
const IMAGES = ['doc_clean.png', 'screenshot_small.png', 'photo_noisy.jpg', 'phone_page.jpg', 'rot0.png', 'skew7.png', 'skew20.png', 'rot90.png', 'rot180.png', 'rot270.png'];
const h = await open(browserName, { args: ['--enable-experimental-web-platform-features'] });
const { page } = h;
await page.goto(h.base + 'demos/ocr.html'); await page.waitForFunction('window.ready');
const out = { browser: browserName, env: await page.evaluate(() => api.env()), tesseract: {}, ppocr: {}, textDetector: {}, memoryMB: {} };
const call = (fn, ...a) => page.evaluate(([fn, a]) => window.api[fn](...a), [fn, a]);
const row = r => `recall ${r.recall} prec ${r.precision} cer ${r.cer} ${r.ms} ms` + (r.timing ? ' ' + JSON.stringify(r.timing) + ` det ${r.detSize}` : '');
out.memoryMB.baseline = await h.rendererRssMB();

// ---------- tesseract.js: fast vs best_int vs best ----------
// tessdata_best (float weights) is NOT usable: tesseract.js-core 7 aborts with
// "missing function: tesseract::DotProductSSE" - record that in an isolated page so it cannot break the run.
if (!quick) {
  const p2 = await h.context.newPage(); await p2.goto(h.base + 'demos/ocr.html'); await p2.waitForFunction('window.ready');
  let err = null; p2.on('pageerror', e => { err = e.message; });
  try { await Promise.race([p2.evaluate(async () => { await api.tessInit('best'); return api.tessRun('best', 'doc_clean.png'); }), new Promise((_, rej) => setTimeout(() => rej(new Error('timeout')), 30000))]); }
  catch (e) { err = err || e.message; }
  out.tesseract.best_float = { error: (err || 'no error?!').slice(0, 200) }; console.log('tesseract best (float):', out.tesseract.best_float.error);
  await p2.close();
}
for (const data of quick ? ['fast'] : ['fast', 'best_int']) {
  out.tesseract[data] = { initMs: await call('tessInit', data), images: {} };
  console.log(`tesseract ${data}: init ${out.tesseract[data].initMs} ms`);
  for (const img of IMAGES) {
    const cold = await call('tessRun', data, img);
    let r = await call('tessRun', data, img); const r2 = await call('tessRun', data, img); if (r2.ms < r.ms) r = r2;   // best of 2 warm runs
    r.coldMs = cold.ms; out.tesseract[data].images[img] = r;
    console.log(`  ${img.padEnd(22)} ${row(r)}`);
  }
  out.memoryMB['tesseract_' + data + '_1worker'] = await h.rendererRssMB();
  if (data !== 'fast') await page.evaluate(d => { /* keep 'fast' for later tests */ }, data);
}
// rotateAuto (deskew) and OSD (90/180/270)
out.tesseract.rotateAuto = {};
for (const img of ['skew7.png', 'skew20.png', 'rot90.png', 'rot180.png']) {
  const r = await call('tessRun', 'fast', img, { rotateAuto: true }); out.tesseract.rotateAuto[img] = r; console.log(`  rotateAuto ${img.padEnd(14)} ${row(r)}`);
}
out.tesseract.upscale2x = {};
for (const img of ['screenshot_small.png', 'photo_noisy.jpg']) for (const scale of [2, 3]) {
  const r = await call('tessRun', 'fast', img, { scale }); (out.tesseract.upscale2x[img] ||= {})[scale] = r; console.log(`  upscale x${scale} ${img.padEnd(22)} ${row(r)}`);
}
out.tesseract.osd = {};
for (const img of ['rot0.png', 'rot90.png', 'rot180.png', 'rot270.png', 'photo_noisy.jpg', 'screenshot_small.png']) {
  try { const r = await call('tessOsdRun', img); out.tesseract.osd[img] = r; console.log(`  OSD ${img.padEnd(20)} deg ${r.deg} (conf ${r.osdConf?.toFixed?.(1)}) osd ${r.osdMs} ms, then ${row(r)}`); }
  catch (e) { out.tesseract.osd[img] = { error: e.message.slice(0, 300) }; console.log('  OSD failed', img, e.message.slice(0, 300)); }
}
out.tesseract.sampleLine = out.tesseract.fast.images['doc_clean.png'].sampleLine;
await call('tessTerminate');

// ---------- several workers in parallel ----------
if (!quick) {
  out.tesseract.parallel = [];
  const batch = [...IMAGES.slice(0, 6), ...IMAGES.slice(0, 6)];   // 12 images
  for (const n of [1, 2, 4, 8]) {
    const r = await call('tessPool', n, 'fast', batch); r.rssMB = await h.rendererRssMB(); await call('poolTerminate');
    out.tesseract.parallel.push(r); console.log('  pool', JSON.stringify(r));
  }
}

// ---------- PP-OCR ----------
for (const cfg of quick ? [{ preset: 'en', cls: true }] : [{ preset: 'en', cls: true }, { preset: 'en', cls: false }, { preset: 'latin', cls: true }, { preset: 'en_v4', cls: true }, { preset: 'cjk', cls: true }]) {
  const key = cfg.preset + (cfg.cls ? '+cls' : '');
  const init = await call('ppInit', cfg);
  out.ppocr[key] = { ...init, images: {} };
  console.log(`ppocr ${key}: init ${init.loadMs} ms, threads ${init.numThreads}`);
  for (const img of IMAGES) {
    const cold = await call('ppRun', img); let r = await call('ppRun', img); const r2 = await call('ppRun', img); if (r2.ms < r.ms) r = r2; r.coldMs = cold.ms;
    out.ppocr[key].images[img] = r; console.log(`  ${img.padEnd(22)} ${row(r)}`);
  }
  out.memoryMB['ppocr_' + key] = await h.rendererRssMB();
}
// effect of the detection resolution cap (speed vs small text)
if (!quick) {
  await call('ppInit', { preset: 'en', cls: true }); out.ppocr.detMaxSide = {};
  for (const side of [960, 1280, 1600, 2240]) for (const img of ['screenshot_small.png', 'phone_page.jpg', 'doc_clean.png']) {
    await call('ppRun', img, { detMaxSide: side }); const r = await call('ppRun', img, { detMaxSide: side });
    (out.ppocr.detMaxSide[side] ||= {})[img] = r; console.log(`  detMaxSide ${side} ${img.padEnd(22)} ${row(r)}`);
  }
}
out.ppocr.sampleLine = out.ppocr['en+cls'].images['doc_clean.png'].sampleLine;
await call('ppTerminate');

// ---------- experimental TextDetector ----------
for (const img of IMAGES.slice(0, 4)) { out.textDetector[img] = await call('textDetector', img); console.log('  TextDetector', img, JSON.stringify(out.textDetector[img]).slice(0, 200)); }

out.cspViolations = await page.evaluate(() => api.violations);
out.network = h.networkSummary();
out.requestedPaths = [...new Set(h.requests)].map(u => u.replace(h.origin, ''));
console.log('CSP violations:', out.cspViolations, '\nnetwork:', JSON.stringify(out.network));
fs.writeFileSync(new URL(`../results/ocr-${browserName}${quick ? '-quick' : ''}.json`, import.meta.url), JSON.stringify(out, null, 1));
await h.close();
