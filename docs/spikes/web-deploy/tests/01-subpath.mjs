// (2) Sub-path correctness: the identical files must work
//   A. at  <origin>/file-organize/app/   (GitHub Pages project site: landing at /file-organize/)
//   B. at  <origin>/                     (Mac app / local dev serve the app directory at the root)
// For each mount and each browser: module graph, module worker, WASM (import.meta.url), service
// worker scope, manifest, file input -> index -> search -> thumbnails, and no request outside the mount.
import path from 'node:path';
import { browsers, buildSite, reporter, watch, settled, sampleFiles } from './lib.mjs';
import { startStaticServer } from '../server/static-server.mjs';

const t = reporter('01-subpath');
const site = buildSite('_site-subpath');
const only = process.argv[2];

for (const [bname, btype] of Object.entries(browsers)) {
  if (only && only !== bname) continue;
  const mounts = [
    { label: 'pages', server: await startStaticServer({ root: site, prefix: '/file-organize/' }), app: 'app/' },
    { label: 'root', server: await startStaticServer({ root: path.join(site, 'app'), prefix: '/' }), app: '' },
  ];
  const browser = await btype.launch();
  for (const m of mounts) {
    const tag = `[${bname} ${m.label}]`;
    const appUrl = m.server.url + m.app;
    const context = await browser.newContext();
    const rec = watch(context);
    const page = await context.newPage();
    try {
      if (m.label === 'pages') {                      // enter through the landing page like a visitor
        await page.goto(m.server.origin + '/file-organize');          // no trailing slash -> 301 like Pages
        t.ok(page.url() === m.server.url, `${tag} /file-organize redirects to /file-organize/`, page.url());
        await page.click('#open-web');
        await page.waitForURL(appUrl);
      } else await page.goto(appUrl);
      const s = await settled(page);
      const info = await page.evaluate(async () => {
        const reg = await navigator.serviceWorker.getRegistration();
        const manifestUrl = document.querySelector('link[rel=manifest]').href;
        const manifest = await (await fetch(manifestUrl)).json();
        return {
          kind: __sift.engine.kind, caps: __sift.engine.capabilities, self: await __sift.engine.selfTest(),
          scope: reg.scope, swScript: reg.active.scriptURL, isolated: crossOriginIsolated,
          startUrl: new URL(manifest.start_url, manifestUrl).href, manifestScope: new URL(manifest.scope, manifestUrl).href,
          icons: await Promise.all(manifest.icons.map(async (i) => (await fetch(new URL(i.src, manifestUrl))).status)),
          startupMs: __sift.startupMs, swVersion: __sift.sw.version,
        };
      });
      t.ok(info.kind === 'browser', `${tag} engine.json -> browser engine`);
      t.ok(info.self.wasm === 5, `${tag} module worker + WASM via import.meta.url`, `add(2,3)=${info.self.wasm}`);
      t.ok(info.scope === appUrl, `${tag} service worker scope == app directory`, info.scope);
      t.ok(info.startUrl === appUrl && info.manifestScope === appUrl, `${tag} manifest start_url/scope resolve to app directory`, info.startUrl);
      t.ok(info.icons.every((s) => s === 200), `${tag} manifest icons resolve`, info.icons.join(','));
      t.ok(info.isolated && info.self.threads, `${tag} crossOriginIsolated + SharedArrayBuffer thread after automatic reload`, `isolated=${info.isolated} threads=${info.self.threads} reloadFlag=${s.flag}`);

      await page.setInputFiles('#file-input', sampleFiles());
      await page.click('#index-start');
      await page.waitForSelector('#index-label[data-state=done]');
      await page.fill('#q', 'train');
      await page.waitForFunction(() => document.querySelectorAll('#results li').length === 1);
      const hit = await page.textContent('#results li .name');
      t.ok(hit === 'train.py (Python)', `${tag} add files -> index -> search -> language`, hit);
      await page.fill('#q', '');
      await page.waitForFunction(() => document.querySelectorAll('#results li').length === 7 && [...document.querySelectorAll('#results img')].every((i) => i.complete && i.naturalWidth > 0));
      const thumb = await page.evaluate(() => document.querySelector('#results img').src.slice(0, 5));
      t.ok(thumb === 'blob:', `${tag} thumbnails rendered from blob: URLs under CSP`, thumb);

      const outside = rec.requests.filter((r) => !r.url.startsWith(appUrl) && !r.url.startsWith('blob:') && !(m.label === 'pages' && r.url.startsWith(m.server.origin + '/file-organize')));
      t.ok(outside.length === 0, `${tag} no request outside the mount`, outside.map((r) => r.url).join(' ') || `${rec.requests.length} requests`);
      const bad = m.server.log.filter((l) => l.status >= 400);
      t.ok(bad.length === 0, `${tag} no 4xx from the server`, bad.map((l) => `${l.status} ${l.url}`).join(' '));
      const noise = [...rec.console, ...rec.errors];
      t.ok(noise.length === 0, `${tag} no console errors / CSP violations`, noise.join(' | ').slice(0, 300));
      t.info(`${tag} timings`, `startup ${info.startupMs} ms (after reload), sw v${info.swVersion}`);
    } catch (e) { t.ok(false, `${tag} completed`, String(e).split('\n')[0]); if (rec.console.length) console.log(rec.console.join('\n')); }
    await context.close();
    await m.server.close();
  }
  await browser.close();
}
t.done();
