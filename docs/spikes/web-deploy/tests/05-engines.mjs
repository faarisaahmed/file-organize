// (5) One UI, two engines. The SAME scenario function drives the SAME UI files twice:
//   * BrowserEngine: static GitHub-Pages-like server at /file-organize/app/ (Worker + WASM, blob: thumbnails)
//   * HttpEngine:    toy local engine server at / (fetch + Server-Sent Events + cookie session, URL thumbnails)
// Checked for both: detection, capability-driven UI, long job progress, cancel, search, thumbnails.
// Checked for HTTP: token handling, session cookie, Host/Origin guards, no service worker.
import path from 'node:path';
import { browsers, buildSite, reporter, settled, appReady, sampleFiles, watch } from './lib.mjs';
import { startStaticServer } from '../server/static-server.mjs';
import { startToyHttpEngine } from '../server/toy-http-engine.mjs';

const t = reporter('05-engines');
const only = process.argv[2];
const site = buildSite('_site-engines');

/** The engine-agnostic part: only touches the DOM, never an engine-specific API. */
async function scenario(page, tag, { addSources, expectTotal, query, expectHit }) {
  await addSources();
  // long job, cancelled half way
  await page.click('#index-start');
  await page.waitForFunction(() => Number(document.getElementById('index-progress').value) >= 2);
  const mid = await page.evaluate(() => ({ label: document.getElementById('index-label').textContent, cancelVisible: !document.getElementById('index-cancel').hidden }));
  await page.click('#index-cancel');
  await page.waitForSelector('#index-label[data-state=cancelled]');
  const cancelled = await page.textContent('#index-label');
  const doneAtCancel = Number(/\((\d+)\//.exec(cancelled)[1]);
  t.ok(mid.cancelVisible && doneAtCancel >= 2 && doneAtCancel < expectTotal, `${tag} job progress events + cancel mid-way`, `progress "${mid.label}" -> "${cancelled}"`);
  // run to completion
  await page.click('#index-start');
  await page.waitForSelector('#index-label[data-state=done]');
  t.ok((await page.textContent('#index-label')) === `done (${expectTotal}/${expectTotal})`, `${tag} job runs to completion`, await page.textContent('#index-label'));
  await page.fill('#q', query);
  await page.waitForFunction(() => document.querySelectorAll('#results li').length === 1);
  t.ok((await page.textContent('#results li .name')) === expectHit, `${tag} search`, await page.textContent('#results li .name'));
  await page.fill('#q', '');
  await page.waitForFunction((n) => document.querySelectorAll('#results img').length === n && [...document.querySelectorAll('#results img')].every((i) => i.complete && i.naturalWidth > 0), expectTotal);
  // round-trip latency of a small call through the seam
  return page.evaluate(async () => {
    const times = [];
    for (let i = 0; i < 100; i++) { const t0 = performance.now(); await __sift.engine.search('a'); times.push(performance.now() - t0); }
    times.sort((a, b) => a - b);
    return { searchP50: +times[50].toFixed(2), searchP95: +times[95].toFixed(2), thumb: document.querySelector('#results img').src,
      ui: { fileInput: !document.querySelector('[data-cap=fileInput]').hidden, addFolder: !document.getElementById('add-folder').hidden, reveal: document.querySelectorAll('#results .reveal').length },
      kind: __sift.engine.kind, caps: __sift.engine.capabilities, sw: (await navigator.serviceWorker?.getRegistrations())?.length ?? 0, hash: location.hash, startupMs: __sift.startupMs };
  });
}

for (const [bname, btype] of Object.entries(browsers)) {
  if (only && only !== bname) continue;
  const browser = await btype.launch();

  // ================= BrowserEngine
  {
    const tag = `[${bname} browser-engine]`;
    const server = await startStaticServer({ root: site, prefix: '/file-organize/' });
    const context = await browser.newContext(); const rec = watch(context);
    const page = await context.newPage();
    try {
      await page.goto(server.url + 'app/?delay=120'); await settled(page);
      const r = await scenario(page, tag, { addSources: () => page.setInputFiles('#file-input', sampleFiles()), expectTotal: 7, query: 'passport', expectHit: 'notes.txt' });
      t.ok(r.kind === 'browser', `${tag} detected from static engine.json`, `startup ${r.startupMs} ms`);
      t.ok(r.thumb.startsWith('blob:'), `${tag} thumbnails are blob: object URLs`, r.thumb.slice(0, 40));
      t.ok(r.ui.fileInput && !r.ui.addFolder && r.ui.reveal === 0, `${tag} capability-driven UI: file input shown; native folder dialog and "Reveal in Finder" hidden`, JSON.stringify(r.ui));
      t.info(`${tag} capabilities`, Object.entries(r.caps).filter(([, v]) => v).map(([k]) => k).join(', '));
      t.info(`${tag} RPC round trip (search, postMessage)`, `p50 ${r.searchP50} ms, p95 ${r.searchP95} ms`);
      const tab2 = await context.newPage();
      await tab2.goto(server.url + 'app/'); await settled(tab2);
      const p2 = await tab2.evaluate(() => __sift.engine.capabilities.primary);
      t.ok(r.caps.primary === true && p2 === false, `${tag} Web Lock: first tab owns the engine, second tab knows it does not`, `tab1 primary=${r.caps.primary}, tab2 primary=${p2}`);
      t.ok(rec.console.length + rec.errors.length === 0, `${tag} no console errors`, [...rec.console, ...rec.errors].join(' | ').slice(0, 200));
    } catch (e) { t.ok(false, `${tag} completed`, String(e).split('\n')[0]); }
    await context.close(); await server.close();
  }

  // ================= HttpEngine
  {
    const tag = `[${bname} http-engine]`;
    const eng = await startToyHttpEngine({ appDir: path.join(site, 'app') });
    const context = await browser.newContext(); const rec = watch(context);
    const page = await context.newPage();
    try {
      await page.goto(eng.launchUrl.replace('/#', '/?delay=120#')); await appReady(page);
      const r = await scenario(page, tag, { addSources: () => page.click('#add-folder'), expectTotal: 6, query: 'passport', expectHit: 'notes.txt' });
      t.ok(r.kind === 'http', `${tag} detected from the server's dynamic engine.json`, `startup ${r.startupMs} ms`);
      t.ok(r.thumb.startsWith(eng.origin + '/api/files/'), `${tag} thumbnails are plain same-origin URLs (cookie-authenticated)`, r.thumb.replace(eng.origin, ''));
      t.ok(!r.ui.fileInput && r.ui.addFolder && r.ui.reveal === 6, `${tag} capability-driven UI: native folder dialog + "Reveal in Finder" shown, file input hidden`, JSON.stringify(r.ui));
      t.ok(r.sw === 0, `${tag} no service worker registered on the loopback origin`, `${r.sw} registrations`);
      t.ok(r.hash === '' && !page.url().includes(eng.token), `${tag} launch token removed from the URL`, page.url());
      await page.click('#results .reveal');
      await page.waitForTimeout(200);
      t.ok(eng.calls.some((c) => /POST \/api\/files\/h1\/reveal/.test(c)), `${tag} "Reveal in Finder" reaches the engine`);
      t.info(`${tag} RPC round trip (search, HTTP on loopback)`, `p50 ${r.searchP50} ms, p95 ${r.searchP95} ms`);
      // reload: no token in the URL any more - the session cookie carries on
      await page.reload(); await appReady(page);
      t.ok(await page.evaluate(() => __sift.engine.kind === 'http' && __sift.engine.capabilities.revealInFileManager), `${tag} reload without token still authenticated (HttpOnly cookie)`);
      const cookieVisible = await page.evaluate(() => document.cookie);
      t.ok(!cookieVisible.includes('sift_session'), `${tag} session cookie is not readable from JavaScript`, JSON.stringify(cookieVisible));
      // guards, checked from outside the browser
      const api = (p, init) => fetch(eng.origin + p, init).then((x) => x.status);
      t.ok(await api('/api/search?q=a') === 401, `${tag} API without session cookie -> 401`);
      t.ok(await api('/api/session', { method: 'POST', headers: { Authorization: 'Bearer wrong', Origin: eng.origin } }) === 401, `${tag} wrong launch token -> 401`);
      t.ok(await api('/api/session', { method: 'POST', headers: { Authorization: 'Bearer ' + eng.token, Origin: 'http://evil.example' } }) === 403, `${tag} cross-origin POST (wrong Origin) -> 403`);
      const viaOtherHost = await fetch(eng.origin.replace('127.0.0.1', 'localhost') + '/api/capabilities').then((x) => x.status, () => 'refused');
      t.ok(viaOtherHost === 403 || viaOtherHost === 'refused', `${tag} wrong Host header (DNS rebinding) -> 403`, String(viaOtherHost));
      // a real CSP header exists here, so framing is blocked by the browser itself
      const csp = (await fetch(eng.origin + '/')).headers.get('content-security-policy') || '';
      t.ok(csp.includes("frame-ancestors 'none'") && csp.includes("connect-src 'self'"), `${tag} server sends the CSP as a real header (incl. frame-ancestors)`);
      t.ok(rec.console.length + rec.errors.length === 0, `${tag} no console errors`, [...rec.console, ...rec.errors].join(' | ').slice(0, 200));
    } catch (e) { t.ok(false, `${tag} completed`, String(e).split('\n')[0]); console.log(rec.console.join('\n')); }
    await context.close(); await eng.close();
  }
  await browser.close();
}
t.done();
