// Does the service-worker COOP/COEP trick work under /file-organize/ with a header-less host?
//   node scripts/test-coi.mjs [chromium|firefox|webkit|chrome]
import { startServer } from './serve.mjs';
import { launch, recordRequests } from './lib.mjs';
const kind = process.argv[2] || 'chromium';
const srv = await startServer();
const browser = await launch(kind);
const ctx = await browser.newContext();
const rec = recordRequests(ctx, srv.origin);
const page = await ctx.newPage();
const navs = []; page.on('framenavigated', (f) => { if (f === page.mainFrame()) navs.push(f.url()); });
page.on('pageerror', (e) => console.log('[pageerror]', e.message));
const state = () => page.evaluate(() => ({ coi: self.crossOriginIsolated, sab: typeof SharedArrayBuffer !== 'undefined', controlled: !!navigator.serviceWorker?.controller }));
const waitCoi = (ms = 15000) => page.waitForFunction(() => self.crossOriginIsolated === true && !!window.bench, null, { timeout: ms }).then(() => true, () => false);
const R = { browser: kind, version: browser.version() };
// every step gets a deadline so one hung browser feature is reported instead of blocking the script
const within = (p, ms, what) => Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new Error(what + ' timed out after ' + ms + ' ms')), ms))]);
const step = (s) => console.error('[step]', s, JSON.stringify(R).slice(0, 300));
try {
  const t0 = Date.now();
  await page.goto(srv.url + 'bench-coi.html');
  R.firstVisitIsolated = await waitCoi();
  R.firstVisitMs = Date.now() - t0; R.navigationsOnFirstVisit = navs.length; R.state = await state();
  // 5 plain reloads
  let ok = 0; for (let i = 0; i < 5; i++) { await page.reload(); if (await waitCoi(8000)) ok++; }
  R.isolatedAfterReload = `${ok}/5`;
  // a new tab in the same profile
  const p2 = await ctx.newPage(); await p2.goto(srv.url + 'bench-coi.html');
  R.newTabIsolatedImmediately = await p2.evaluate(() => self.crossOriginIsolated); await p2.close();
  // what still works under COEP: blob: URLs (used for previews of the user's files), blob workers, threads
  step('underCoep');
  R.underCoep = await within(page.evaluate(async () => {
    const out = {};
    const png = await (await fetch('data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==')).blob();
    out.blobImg = await new Promise((r) => { const i = new Image(); i.onload = () => r(true); i.onerror = () => r(false); i.src = URL.createObjectURL(png); });
    const wav = await (await fetch('media/speech60.wav')).blob();
    out.blobAudio = await new Promise((r) => { const a = new Audio(); a.onloadedmetadata = () => r(+a.duration.toFixed(1)); a.onerror = () => r(false); a.src = URL.createObjectURL(wav); setTimeout(() => r('timeout'), 5000); });
    out.blobWorkerIsolated = await new Promise((r) => { const w = new Worker(URL.createObjectURL(new Blob(['postMessage(self.crossOriginIsolated)'], { type: 'text/javascript' }))); w.onmessage = (e) => r(e.data); w.onerror = () => r('error'); });
    out.moduleWorkerIsolated = await new Promise((r) => { const w = new Worker(URL.createObjectURL(new Blob(['postMessage([self.crossOriginIsolated, typeof SharedArrayBuffer])'], { type: 'text/javascript' })), { type: 'module' }); w.onmessage = (e) => r(e.data.join()); w.onerror = () => r('error'); });
    try { const m = new WebAssembly.Memory({ initial: 1, maximum: 2, shared: true }); out.sharedWasmMemory = m.buffer instanceof SharedArrayBuffer; } catch (e) { out.sharedWasmMemory = String(e); }
    out.opfs = await navigator.storage?.getDirectory?.().then(() => true, (e) => String(e)) ?? 'n/a';
    out.cacheStorage = await caches.open('x').then(() => true, (e) => String(e));
    out.measureMemory = typeof performance.measureUserAgentSpecificMemory;
    return out;
  }), 30000, 'underCoep');
  // real threaded inference
  try {
    step('threadedRun');
    const r = await within(page.evaluate(() => bench.run({ model: 'onnx-community/whisper-tiny.en', media: 'media/speech60.wav', threads: 4 })), 240000, 'threadedRun');
    R.threadedRun = { threads: r.threads, transcribeMs: r.transcribeMs, xRealtime: r.xRealtime, text: r.text.slice(0, 80) };
  } catch (e) { R.threadedRun = { error: String(e.message).slice(0, 300) }; }
  // shift-reload bypasses the service worker -> page is NOT isolated; register-sw.js recovers with one more reload
  if (kind === 'chromium' || kind === 'chrome') {
    const cdp = await ctx.newCDPSession(page);
    const n0 = navs.length;
    await cdp.send('Page.reload', { ignoreCache: true });
    await page.waitForLoadState('load');
    R.hardReloadRecovered = await waitCoi(10000); R.hardReloadNavigations = navs.length - n0;
  }
  // offline: reload with the network cut; model must come from Cache Storage
  step('offline');
  await ctx.setOffline(true);
  try {
    await page.reload(); R.offlineIsolated = await waitCoi(10000);
    const r = await within(page.evaluate(() => bench.run({ model: 'onnx-community/whisper-tiny.en', media: 'media/speech60.wav', threads: 4 })), 240000, 'offlineRun').catch((e) => ({ error: String(e.message).slice(0, 300) }));
    R.offlineRun = r.error ? r : { ok: true, loadMs: r.loadMs, transcribeMs: r.transcribeMs, downloadedBytes: r.downloadedBytes };
  } catch (e) { R.offline = String(e.message).slice(0, 200); }
  await ctx.setOffline(false);
  R.caches = await within(page.evaluate(async () => { const o = {}; for (const k of await caches.keys()) o[k] = (await (await caches.open(k)).keys()).map((r) => r.url.replace(location.origin, '')); const e = await navigator.storage.estimate(); return { buckets: o, usageMb: +(e.usage / 1e6).toFixed(1), quotaGb: +(e.quota / 1e9).toFixed(1), persisted: await navigator.storage.persisted?.() }; }), 20000, 'caches').catch((e) => String(e));
} catch (e) { R.error = String(e.message).slice(0, 400); }
R.requests = rec.summary();
console.log(JSON.stringify(R, null, 1));
await browser.close(); await srv.close();
