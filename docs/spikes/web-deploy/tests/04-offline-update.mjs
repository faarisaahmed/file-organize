// (4) Offline / PWA / update flow.
//   a. first visit: install-first boot (precache + verify + one reload) - time and bytes
//   b. repeat visit: served from the SW cache - time, and what still hits the network
//   c. offline: server unreachable + browser offline, later the server shut down for good; on-demand model cached, Range served
//   d. update: new deploy -> downloaded + verified in the background -> banner -> one click -> all tabs on v2;
//      until the click every reload still gets a complete v1; model cache survives
//   e. broken / still-propagating deploy (hash mismatch) -> install refuses, app stays on the old version
//   f. installability (Chromium): manifest parses, no installability errors
import fs from 'node:fs';
import path from 'node:path';
import { browsers, buildSite, regenPrecache, reporter, settled, sampleFiles, ROOT } from './lib.mjs';
import { startStaticServer } from '../server/static-server.mjs';

const t = reporter('04-offline-update');
const only = process.argv[2];
const mb = (n) => (n / 1048576).toFixed(2) + ' MB';

function variant(name, mutate) {                       // copy of the built site with a change, manifest regenerated
  const dir = buildSite(name);
  mutate?.(dir);
  return { dir, version: regenPrecache(dir) };
}
const setMarker = (dir, marker) => {                   // touches TWO shell files so a half-update would be visible
  const html = path.join(dir, 'app/index.html'), ui = path.join(dir, 'app/ui.js');
  fs.writeFileSync(html, fs.readFileSync(html, 'utf8').replace('<strong>Sift</strong>', `<strong>Sift ${marker}</strong>`));
  fs.writeFileSync(ui, fs.readFileSync(ui, 'utf8') + `\ndocument.documentElement.dataset.ui = ${JSON.stringify(marker)};\n`);
};
const versionsOnPage = (page) => page.evaluate(() => ({ html: document.querySelector('header strong').textContent, ui: document.documentElement.dataset.ui || 'v1', sw: __sift.sw.version }));

for (const [bname, btype] of Object.entries(browsers)) {
  if (only && only !== bname) continue;
  const tag = `[${bname}]`;
  const v1 = variant('_site-v1');
  const v2 = variant('_site-v2', (d) => setMarker(d, 'v2'));
  const v3 = variant('_site-v3', (d) => setMarker(d, 'v3'));
  const server = await startStaticServer({ root: v1.dir, prefix: '/file-organize/' });
  const appUrl = server.url + 'app/';
  const browser = await btype.launch();
  const context = await browser.newContext();
  const page = await context.newPage();
  try {
    // ---- a. first visit
    let t0 = Date.now();
    await page.goto(appUrl);
    await settled(page);
    const first = Date.now() - t0, firstReqs = server.log.length, firstBytes = server.bytesSent;
    const st = await page.evaluate(async () => ({ isolated: crossOriginIsolated, ctl: !!navigator.serviceWorker.controller, caches: await caches.keys() }));
    t.ok(st.ctl && st.isolated, `${tag} first visit ends controlled + cross-origin isolated`, `${first} ms, ${firstReqs} requests, ${mb(firstBytes)} from server; caches: ${st.caches.join(', ')}`);
    const dup = server.log.map((l) => l.url).filter((u, i, a) => a.indexOf(u) !== i && !/sw\.js|precache-manifest|\/app\/$|app\.js|app\.css|boot\.js|engine\.json|engine\/index\.js|manifest|icon/.test(u));
    t.ok(dup.length === 0, `${tag} first visit downloads the UI/engine modules once (by the SW), not twice`, dup.join(' ') || 'only the bootstrap files (index.html, app.css, app.js, boot.js, engine/index.js, engine.json, icon, manifest) are fetched twice');

    // ---- b. repeat visit
    server.log.length = 0;
    t0 = Date.now();
    await page.goto(appUrl); await settled(page);
    const repeat = Date.now() - t0;
    await page.waitForTimeout(2000);
    t.ok(server.log.every((l) => /sw\.js|precache-manifest\.js|engine\.json/.test(l.url)), `${tag} repeat visit: only the SW update check + engine.json touch the network`, `${repeat} ms; network: ${server.log.map((l) => l.url.split('/').pop()).join(', ') || 'nothing'}`);

    // ---- c. offline
    const modelBytes = await page.evaluate(async () => (await (await fetch('./models/toy-model-v1/weights.bin')).arrayBuffer()).byteLength);
    await page.waitForTimeout(500);                                  // let the background cache.put finish
    // "Offline" = the server stops listening (connection refused) AND the browser is told it is offline.
    // context.setOffline() alone is not enough: in Chromium it does not apply to fetches made by the
    // service worker itself (measured: an uncached URL still reached the server).
    await server.pause();
    // (Playwright WebKit: offline emulation fails navigations before they reach the SW -
    //  "WebKit encountered an internal error" - so there only the unreachable server is used.)
    if (bname !== 'webkit') await context.setOffline(true);
    server.log.length = 0;
    await page.reload(); await settled(page);
    await page.setInputFiles('#file-input', sampleFiles());
    await page.click('#index-start');
    await page.waitForSelector('#index-label[data-state=done]');
    await page.fill('#q', 'listener');
    await page.waitForFunction(() => document.querySelectorAll('#results li').length === 1);
    const offlineHit = await page.textContent('#results li .name');
    t.ok(offlineHit === 'server.rs (Rust)', `${tag} OFFLINE: app loads, indexes and searches with the network disabled`, offlineHit);
    const off = await page.evaluate(async () => {
      const full = await fetch('./models/toy-model-v1/weights.bin');
      const part = await fetch('./models/toy-model-v1/weights.bin', { headers: { Range: 'bytes=100-199' } });
      const missing = await fetch('./models/not-downloaded-yet.bin').then((r) => 'HTTP ' + r.status, () => 'network error');
      const est = await navigator.storage.estimate();
      return { full: (await full.arrayBuffer()).byteLength, partStatus: part.status, part: (await part.arrayBuffer()).byteLength, missing,
        usage: est.usage, quota: est.quota, persisted: await navigator.storage.persisted?.() };
    });
    t.ok(off.full === modelBytes && off.full === 8388608, `${tag} OFFLINE: on-demand model served from cache`, mb(off.full));
    t.ok(off.partStatus === 206 && off.part === 100, `${tag} OFFLINE: Range request answered from the cached model`, `status ${off.partStatus}, ${off.part} bytes`);
    t.ok(off.missing === 'network error', `${tag} OFFLINE: a model never downloaded fails cleanly`, off.missing);
    t.ok(server.log.length === 0, `${tag} OFFLINE: zero requests reached the server`, `${server.log.length}`);
    t.info(`${tag} storage`, `usage ${mb(off.usage)} of quota ${(off.quota / 1073741824).toFixed(1)} GB, persisted=${off.persisted}`);
    await context.setOffline(false);
    await server.resume();

    // ---- d. update v1 -> v2 with two tabs open
    const tabB = await context.newPage();
    await tabB.goto(appUrl); await settled(tabB);
    server.setRoot(v2.dir);                                          // "deploy"
    server.log.length = 0;
    await page.evaluate(() => navigator.serviceWorker.getRegistration().then((r) => r.update()));
    await page.waitForSelector('#update-banner:not([hidden])', { timeout: 15000 });
    await tabB.waitForSelector('#update-banner:not([hidden])', { timeout: 15000 });
    t.ok(true, `${tag} UPDATE: new version downloaded in the background, banner shown in both tabs`);
    await page.reload(); await settled(page);                        // a plain reload must NOT mix versions
    let v = await versionsOnPage(page);
    t.ok(v.html === 'Sift' && v.ui === 'v1' && v.sw === v1.version, `${tag} UPDATE: before the click a reload still gets a complete v1`, JSON.stringify(v));
    await page.waitForSelector('#update-banner:not([hidden])');      // banner re-offered after the reload (reg.waiting)
    const navB = tabB.waitForEvent('framenavigated');
    await page.click('#update-now');
    await page.waitForFunction((ver) => globalThis.__sift?.sw.version === ver && document.documentElement.dataset.ready === '1', v2.version, { timeout: 15000 });
    v = await versionsOnPage(page);
    t.ok(v.html === 'Sift v2' && v.ui === 'v2' && v.sw === v2.version, `${tag} UPDATE: one click -> complete v2`, JSON.stringify(v));
    await navB; await tabB.waitForFunction((ver) => globalThis.__sift?.sw.version === ver, v2.version, { timeout: 15000 });
    const vb = await versionsOnPage(tabB);
    t.ok(vb.html === 'Sift v2' && vb.ui === 'v2', `${tag} UPDATE: the other open tab reloaded itself onto v2 too`, JSON.stringify(vb));
    const after = await page.evaluate(async () => ({ caches: await caches.keys(), model: !!(await (await caches.open('sift-models-v1')).match(new URL('./models/toy-model-v1/weights.bin', location.href).href)) }));
    t.ok(after.caches.filter((c) => c.startsWith('sift-shell-')).length === 1 && after.model, `${tag} UPDATE: old shell cache deleted, model cache kept`, after.caches.join(', '));
    t.ok(!server.log.some((l) => l.url.includes('weights.bin')), `${tag} UPDATE: the 8 MB model was not downloaded again`);
    await tabB.close();

    // ---- e. broken deploy: manifest says v3 but one file is still the old/garbled copy
    const brokenDir = path.join(ROOT, 'work/_site-v3-broken');
    fs.rmSync(brokenDir, { recursive: true, force: true }); fs.cpSync(v3.dir, brokenDir, { recursive: true });
    fs.copyFileSync(path.join(v2.dir, 'app/ui.js'), path.join(brokenDir, 'app/ui.js'));     // CDN still serving v2's ui.js
    server.setRoot(brokenDir);
    const outcome = await page.evaluate(async () => {
      const reg = await navigator.serviceWorker.getRegistration();
      await reg.update().catch(() => {});
      const w = reg.installing;
      if (w) await new Promise((res) => { if (w.state === 'redundant' || w.state === 'installed') return res(); w.addEventListener('statechange', () => (w.state === 'redundant' || w.state === 'installed') && res()); });
      return { state: w?.state ?? 'no installing worker', waiting: !!reg.waiting, caches: await caches.keys() };
    });
    await page.reload(); await settled(page);
    v = await versionsOnPage(page);
    t.ok(outcome.state === 'redundant' && !outcome.waiting && v.ui === 'v2' && v.html === 'Sift v2', `${tag} BROKEN DEPLOY: hash mismatch -> install refused, app stays on a complete v2`, `${JSON.stringify(outcome)} page=${JSON.stringify(v)}`);
    t.ok(outcome.caches.filter((c) => c.startsWith('sift-shell-')).length === 1, `${tag} BROKEN DEPLOY: no half-built cache left behind`, outcome.caches.join(', '));
    server.setRoot(v3.dir);                                          // the CDN caught up
    await page.evaluate(() => navigator.serviceWorker.getRegistration().then((r) => r.update()));
    await page.waitForSelector('#update-banner:not([hidden])', { timeout: 15000 });
    await page.click('#update-now');
    await page.waitForFunction((ver) => globalThis.__sift?.sw.version === ver, v3.version, { timeout: 15000 });
    t.ok((await versionsOnPage(page)).ui === 'v3', `${tag} BROKEN DEPLOY: once the files match, the next check installs v3 normally`);

    // ---- f. installability (CDP, Chromium only)
    if (bname === 'chromium') {
      const cdp = await context.newCDPSession(page);
      const man = await cdp.send('Page.getAppManifest');
      const errs = await cdp.send('Page.getInstallabilityErrors');
      t.ok(man.url.endsWith('manifest.webmanifest') && man.errors.length === 0, `${tag} PWA: manifest parses without errors`, man.url);
      t.info(`${tag} PWA: installability errors reported by Chromium`, JSON.stringify(errs.installabilityErrors.map((e) => e.errorId)) + ' (headless shell cannot show the install prompt; [] or only "in-incognito" style ids are expected)');
    }

    // ---- c2. the server is really gone (not just "offline" emulation)
    await server.close();
    const cold = await context.newPage();
    await cold.goto(appUrl); await settled(cold);
    t.ok((await versionsOnPage(cold)).ui === 'v3', `${tag} OFFLINE: with the server shut down a brand-new tab still opens the app`);
    t.info(`${tag} timings`, `first visit ${first} ms (${firstReqs} requests, ${mb(firstBytes)}), repeat visit ${repeat} ms`);
  } catch (e) { t.ok(false, `${tag} completed`, String(e).split('\n').slice(0, 3).join(' ')); await server.close().catch(() => {}); }
  await browser.close();
}
t.done();
