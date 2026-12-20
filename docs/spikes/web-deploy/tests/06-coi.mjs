// (3b) Cross-origin isolation on a host that cannot send COOP/COEP.
//   a. the stock `coi-serviceworker` package under the sub-path: does it work? (baseline)
//   b. why it cannot coexist with a separate offline service worker (one registration per scope)
//   c. cost of the unified worker: first-visit time with isolation (install + reload) vs without
//   d. what breaks: hard reload, service workers blocked, private browsing
//   e. WebGPU presence in this (headless) browser
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { browsers, buildSite, regenPrecache, reporter, settled, appReady, ROOT } from './lib.mjs';
import { startStaticServer } from '../server/static-server.mjs';

const t = reporter('06-coi');
const only = process.argv[2];
const median = (a) => [...a].sort((x, y) => x - y)[Math.floor(a.length / 2)];

const site = buildSite('_site-coi');
// --- a/b fixtures: stock coi-serviceworker in its own directory (own scope), plus a naive second SW
const stock = path.join(site, 'coi-stock');
fs.mkdirSync(stock, { recursive: true });
fs.copyFileSync(path.join(ROOT, 'node_modules/coi-serviceworker/coi-serviceworker.js'), path.join(stock, 'coi-serviceworker.js'));
fs.writeFileSync(path.join(stock, 'index.html'), `<!doctype html><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'self'; connect-src 'self'">
<script src="./coi-serviceworker.js"></script><script type="module" src="./page.js"></script><body>stock coi-serviceworker`);
fs.writeFileSync(path.join(stock, 'page.js'), `
window.__state = async () => { const r = await navigator.serviceWorker.getRegistration(); return { isolated: crossOriginIsolated, sab: typeof SharedArrayBuffer, script: r?.active?.scriptURL.split('/').pop(), scope: r?.scope }; };
window.__registerOffline = async () => { const r = await navigator.serviceWorker.register('./offline-sw.js'); await new Promise((res) => { const w = r.installing || r.waiting || r.active; if (w.state === 'activated') return res(); w.addEventListener('statechange', () => w.state === 'activated' && res()); }); };
document.documentElement.dataset.ready = '1';`);
fs.writeFileSync(path.join(stock, 'offline-sw.js'), `// a typical stand-alone offline worker (no COOP/COEP)
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (e) => e.waitUntil(self.clients.claim()));
self.addEventListener('fetch', (e) => e.respondWith(fetch(e.request)));`);
// --- c fixture: a heavier shell (20 MB of incompressible "vendored WASM" that gets precached + hashed)
const heavy = buildSite('_site-coi-heavy');
fs.mkdirSync(path.join(heavy, 'app/vendor/big'), { recursive: true });
for (let i = 0; i < 4; i++) fs.writeFileSync(path.join(heavy, `app/vendor/big/runtime-${i}.wasm`), crypto.randomBytes(5 * 1024 * 1024));
regenPrecache(heavy);

for (const [bname, btype] of Object.entries(browsers)) {
  if (only && only !== bname) continue;
  const tag = `[${bname}]`;
  const browser = await btype.launch();
  const server = await startStaticServer({ root: site, prefix: '/file-organize/' });
  try {
    // ---- a. stock coi-serviceworker under /file-organize/coi-stock/
    let ctx = await browser.newContext(), page = await ctx.newPage();
    let t0 = Date.now();
    await page.goto(server.url + 'coi-stock/');
    await page.waitForFunction(() => crossOriginIsolated && document.documentElement.dataset.ready === '1', null, { timeout: 15000 }).catch(() => {});
    const st = await page.evaluate(() => __state());
    t.ok(st.isolated && st.scope === server.url + 'coi-stock/', `${tag} stock coi-serviceworker@0.1.7 works under the sub-path`, `${JSON.stringify(st)} after ${Date.now() - t0} ms`);
    // ---- b. add a second, independent SW at the same scope
    await page.evaluate(() => __registerOffline());
    const afterReg = await page.evaluate(() => __state());
    await page.reload(); await page.waitForFunction(() => document.documentElement.dataset.ready === '1');
    await page.waitForTimeout(1500);
    const afterReload = await page.evaluate(() => __state()).catch(() => ({ note: 'page kept reloading' }));
    t.ok(afterReg.script === 'offline-sw.js', `${tag} registering a second SW at the same scope REPLACES coi-serviceworker`, `active script is now ${afterReg.script}`);
    t.info(`${tag} ...state after the next reload`, JSON.stringify(afterReload) + ' (the two scripts fight over the registration => they must be ONE file)');
    await ctx.close();

    // ---- c. first-visit cost of the unified worker
    const firstVisit = async (root, query, runs) => {
      server.setRoot(root);
      const times = [], reloads = [];
      for (let i = 0; i < runs; i++) {
        const c = await browser.newContext(), p = await c.newPage();
        let navs = 0; p.on('framenavigated', (f) => { if (f === p.mainFrame()) navs++; });
        const start = Date.now();
        await p.goto(server.url + 'app/' + query);
        await appReady(p, 60000);
        const s = await p.evaluate(() => ({ readyAt: __sift.readyAt, isolated: crossOriginIsolated, ctl: !!navigator.serviceWorker?.controller, threads: __sift.engine.capabilities.threads, reason: __sift.sw.reason }));
        times.push(s.readyAt - start); reloads.push(navs - 1);
        if (i === runs - 1) firstVisit.last = s;
        await c.close();
      }
      return { ms: median(times), reloads: median(reloads), all: times };
    };
    const coi = await firstVisit(site, '', 5);
    const lastCoi = firstVisit.last;
    const nocoi = await firstVisit(site, '?coi=0', 5);
    const lastNoCoi = firstVisit.last;
    const nosw = await firstVisit(site, '?sw=0', 5);
    t.ok(lastCoi.isolated && lastCoi.threads && coi.reloads === 1, `${tag} unified SW: first visit ends isolated after exactly one automatic reload`, `median ${coi.ms} ms (runs: ${coi.all.join(', ')})`);
    t.ok(!lastNoCoi.isolated && lastNoCoi.ctl && nocoi.reloads === 0, `${tag} ?coi=0: offline-capable, no reload, single-threaded`, `median ${nocoi.ms} ms`);
    t.info(`${tag} first-visit time to interactive (tiny shell, loopback)`, `no SW ${nosw.ms} ms | SW without isolation ${nocoi.ms} ms | SW + isolation reload ${coi.ms} ms  => isolation costs ~${coi.ms - nocoi.ms} ms`);
    const heavyCoi = await firstVisit(heavy, '', 3);
    t.info(`${tag} first visit with a 20 MB precached shell (download from loopback + SHA-256 + cache write)`, `median ${heavyCoi.ms} ms (runs: ${heavyCoi.all.join(', ')})`);
    server.setRoot(site);

    // ---- d1. hard reload (Shift+Reload) bypasses the service worker
    ctx = await browser.newContext(); page = await ctx.newPage();
    await page.goto(server.url + 'app/'); await settled(page);
    if (bname === 'chromium') {
      const cdp = await ctx.newCDPSession(page);
      await cdp.send('Page.reload', { ignoreCache: true });
      await page.waitForFunction(() => document.documentElement.dataset.ready === '1' && performance.getEntriesByType('navigation')[0].type === 'reload');
      const h = await page.evaluate(async () => ({ ctl: !!navigator.serviceWorker.controller, isolated: crossOriginIsolated, threads: __sift.engine.capabilities.threads, reason: __sift.sw.reason, wasm: (await __sift.engine.selfTest()).wasm }));
      t.ok(!h.ctl && !h.isolated && h.wasm === 5, `${tag} hard reload: page is NOT controlled/isolated, app still starts single-threaded (no reload loop)`, JSON.stringify(h));
      await page.reload(); await settled(page);
      t.ok(await page.evaluate(() => crossOriginIsolated), `${tag} ...and a normal reload restores isolation`);
    }
    // ---- e. WebGPU
    const gpu = await page.evaluate(async () => { if (!('gpu' in navigator)) return 'navigator.gpu missing'; try { const a = await navigator.gpu.requestAdapter(); return a ? 'adapter: ' + (a.info?.vendor || 'yes') + ' ' + (a.info?.architecture || '') : 'navigator.gpu present, requestAdapter() -> null'; } catch (e) { return 'error ' + e.message; } });
    t.info(`${tag} WebGPU in this headless build`, gpu);
    await ctx.close();

    // ---- d2. service workers blocked (stands in for "storage blocked" / unsupported / some private modes)
    ctx = await browser.newContext({ serviceWorkers: 'block' }); page = await ctx.newPage();
    t0 = Date.now();
    await page.goto(server.url + 'app/'); await appReady(page, 30000);
    const blocked = await page.evaluate(async () => ({ sw: __sift.sw, threads: __sift.engine.capabilities.threads, offline: __sift.engine.capabilities.offline, wasm: (await __sift.engine.selfTest()).wasm, readyAt: __sift.readyAt }));
    t.ok(blocked.wasm === 5 && !blocked.threads && !blocked.offline, `${tag} service workers blocked: app degrades to online-only + single-threaded, and says so in capabilities`, `ready after ${blocked.readyAt - t0} ms; sw=${JSON.stringify(blocked.sw).slice(0, 140)}`);
    await ctx.close();
  } catch (e) { t.ok(false, `${tag} completed`, String(e).split('\n').slice(0, 2).join(' ')); }
  await browser.close(); await server.close();
}

// ---- d3. Firefox private browsing (real private window via the autostart pref)
if (!only || only === 'firefox') {
  const tag = '[firefox private-window]';
  const server = await startStaticServer({ root: site, prefix: '/file-organize/' });
  const userDir = fs.mkdtempSync(path.join(ROOT, 'work/ff-private-'));
  try {
    const ctx = await browsers.firefox.launchPersistentContext(userDir, { firefoxUserPrefs: { 'browser.privatebrowsing.autostart': true } });
    const page = ctx.pages()[0] || await ctx.newPage();
    const t0 = Date.now();
    await page.goto(server.url + 'app/'); await appReady(page, 30000);
    await page.waitForTimeout(500);
    const s = await page.evaluate(async () => ({ hasApi: 'serviceWorker' in navigator, sw: __sift.sw, isolated: crossOriginIsolated, threads: __sift.engine.capabilities.threads, wasm: (await __sift.engine.selfTest()).wasm,
      idb: await new Promise((res) => { try { const r = indexedDB.open('x'); r.onsuccess = () => res('ok'); r.onerror = () => res('error'); } catch (e) { res('throws'); } }),
      opfs: await navigator.storage?.getDirectory?.().then(() => 'ok', (e) => 'rejected: ' + e.name), quota: (await navigator.storage.estimate()).quota }));
    t.info(tag, `app ready after ${Date.now() - t0} ms: wasm=${s.wasm} isolated=${s.isolated} threads=${s.threads} serviceWorker API=${s.hasApi} sw=${JSON.stringify({ supported: s.sw.supported, controlled: s.sw.controlled, reason: s.sw.reason })} indexedDB=${s.idb} OPFS=${s.opfs} quota=${(s.quota / 1048576).toFixed(0)} MB`);
    t.ok(s.wasm === 5, `${tag} app starts`);
    await ctx.close();
  } catch (e) { t.ok(false, `${tag} completed`, String(e).split('\n').slice(0, 2).join(' ')); }
  await server.close();
}
t.done();
