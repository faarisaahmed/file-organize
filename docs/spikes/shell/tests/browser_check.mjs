// Real-browser verification with Playwright (Chromium + WebKit; WebKit is the
// engine closest to the WKWebView the app runs in).
//   node tests/browser_check.mjs <port> <outDir> <nonceChromium> <nonceWebkit>
// Run through tests/run_browser_check.py, which starts the server and sets
// PLAYWRIGHT_BROWSERS_PATH / NODE_PATH.
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
const require = createRequire(path.join(process.env.PW_NODE_MODULES, 'x.js'));
const { chromium, webkit } = require('playwright');

const [port, outDir, nonceC, nonceW] = process.argv.slice(2);
const ORIGIN = `http://127.0.0.1:${port}`;
fs.mkdirSync(outDir, { recursive: true });
const results = {};

// A hostile site on a DIFFERENT origin (and different site: "localhost" != "127.0.0.1").
const evilPage = (ids) => `<!doctype html><title>evil</title><body><script>
(async () => {
  const T = '${ORIGIN}', out = {};
  const tryFetch = async (name, url, opt) => {
    try { const r = await fetch(url, opt); out[name] = { type: r.type, status: r.status, body: r.type === 'opaque' ? null : (await r.text()).slice(0, 80) }; }
    catch (e) { out[name] = { error: String(e).slice(0, 60) }; }
  };
  await tryFetch('cors_get_api', T + '/api/status', { credentials: 'include' });
  await tryFetch('cors_get_api_with_header', T + '/api/status', { credentials: 'include', headers: { 'X-Sift-Token': 'guess' } });
  await tryFetch('nocors_get_media', T + '/media/${ids.png}', { mode: 'no-cors', credentials: 'include' });
  await tryFetch('nocors_post_quit', T + '/api/quit', { method: 'POST', mode: 'no-cors', credentials: 'include', body: '{}' });
  await tryFetch('cors_post_json_quit', T + '/api/quit', { method: 'POST', credentials: 'include', headers: { 'Content-Type': 'application/json' }, body: '{}' });
  out.img = await new Promise((res) => { const i = new Image(); i.onload = () => res('LOADED ' + i.naturalWidth); i.onerror = () => res('blocked'); i.src = T + '/media/${ids.png}'; });
  out.video = await new Promise((res) => { const v = document.createElement('video'); v.onloadedmetadata = () => res('LOADED ' + v.duration); v.onerror = () => res('blocked'); v.src = T + '/media/${ids.mp4}'; setTimeout(() => res('no data after 3s'), 3000); });
  out.script = await new Promise((res) => { const s = document.createElement('script'); s.onload = () => res('LOADED'); s.onerror = () => res('blocked'); s.src = T + '/static/app.js'; document.head.append(s); });
  out.iframe = await new Promise((res) => { const f = document.createElement('iframe'); f.onload = () => { try { res('same-origin access?! ' + f.contentDocument.title) } catch (e) { res('loaded but cross-origin (opaque)') } }; f.src = T + '/'; document.body.append(f); setTimeout(() => res('no load after 3s'), 3000); });
  out.es = await new Promise((res) => { const es = new EventSource(T + '/api/events', { withCredentials: true }); es.onopen = () => res('OPENED'); es.onerror = () => { es.close(); res('blocked') }; });
  window.__evil = out;
})();
</script>`;

async function run(name, engine, nonce, launchOpts = {}) {
  const r = (results[name] = {});
  const t0 = Date.now();
  const browser = await engine.launch(launchOpts);
  r.launch_ms = Date.now() - t0;
  r.version = browser.version();
  const ctx = await browser.newContext({ viewport: { width: 980, height: 700 }, deviceScaleFactor: 2, acceptDownloads: true });
  const page = await ctx.newPage();
  const external = [];
  page.on('request', (q) => { if (!q.url().startsWith(ORIGIN) && !q.url().startsWith('data:') && !q.url().startsWith('blob:')) external.push(q.url()); });
  const consoleErrors = [];
  page.on('console', (m) => { if (m.type() === 'error') consoleErrors.push(m.text().slice(0, 120)); });

  // ---- 1. the app itself, through the one-time bootstrap URL
  const t1 = Date.now();
  await page.goto(`${ORIGIN}/?t=${nonce}`);
  await page.waitForFunction(() => window.__siftReady && window.__siftReady.files >= 7 && document.getElementById('pic').naturalWidth > 0, null, { timeout: 15000 });
  r.ready_ms = Date.now() - t1;
  r.app = await page.evaluate(() => ({
    url: location.href, status: document.getElementById('status').textContent, files: window.__siftReady.files,
    sse: window.__siftSse || 0, csp: window.__siftCsp || [], cookieVisibleToJs: document.cookie,
    picWidth: document.getElementById('pic').naturalWidth,
  }));
  const t2 = Date.now();
  await page.screenshot({ path: path.join(outDir, `${name}-app.png`) });
  r.screenshot_ms = Date.now() - t2;
  r.screenshot_bytes = fs.statSync(path.join(outDir, `${name}-app.png`)).size;

  // ---- 2. video over the cookie-authenticated Range endpoint
  r.video = await page.evaluate(async () => {
    const v = document.getElementById('player'); v.muted = true;
    try { await v.play(); } catch (e) { return { playError: String(e) }; }
    await new Promise((res) => setTimeout(res, 1200));
    const before = v.currentTime; v.currentTime = 15;
    await new Promise((res) => { v.onseeked = res; setTimeout(res, 3000); });
    await new Promise((res) => setTimeout(res, 500));
    const out = { duration: v.duration, w: v.videoWidth, playedTo: before, afterSeek: v.currentTime, err: v.error && v.error.code };
    v.pause(); return out;
  });

  // ---- 3. reload uses the cookie; the dead nonce is useless
  await page.reload();
  await page.waitForFunction(() => window.__siftReady && window.__siftReady.files >= 7);
  r.reload_ok = true;
  const p2 = await ctx.newPage();
  const again = await p2.goto(`${ORIGIN}/?t=${nonce}`);
  r.nonce_reuse_with_cookie_status = again.status();        // 200: cookie carries it
  await p2.close();
  const ctxFresh = await browser.newContext();
  const p3 = await ctxFresh.newPage();
  r.nonce_reuse_fresh_profile_status = (await p3.goto(`${ORIGIN}/?t=${nonce}`)).status();   // 403
  r.no_token_fresh_profile_status = (await p3.goto(`${ORIGIN}/`)).status();                 // 403
  await ctxFresh.close();

  // ---- 4. hostile user files opened directly in the app's origin
  const files = await page.evaluate(async () => {
    const csrf = document.querySelector('meta[name="sift-csrf"]').content;
    return (await fetch('/api/files', { headers: { 'X-Sift-Token': csrf } })).json();
  });
  const id = (n) => files.find((f) => f.name === n).id;
  const p4 = await ctx.newPage();
  await p4.goto(`${ORIGIN}/media/${id('evil.svg')}`);
  await p4.waitForTimeout(400);
  r.svg_script_ran_when_navigated = await p4.evaluate(() => document.documentElement.getAttribute('data-pwned') === '1').catch((e) => 'eval failed: ' + String(e).slice(0, 60));
  const dl = p4.waitForEvent('download', { timeout: 4000 }).then(() => 'downloaded (not rendered)').catch(() => 'no download event');
  const nav = await p4.goto(`${ORIGIN}/media/${id('evil.html')}`).then((x) => 'navigated ' + (x && x.status())).catch((e) => 'navigation aborted');
  r.evil_html = { nav, download: await dl, title: await p4.title().catch(() => '?') };
  r.evil_html_executed = (await p4.title().catch(() => '')) === 'PWNED';
  await p4.goto(`${ORIGIN}/media/${id('doc.pdf')}`).catch(() => {});
  await p4.close();

  // ---- 5. a hostile page in the SAME browser profile (it has our cookie in its jar)
  const evilSrv = http.createServer((q, s) => { s.setHeader('content-type', 'text/html'); s.end(evilPage({ png: id('picture.png'), mp4: id('clip.mp4') })); });
  await new Promise((res) => evilSrv.listen(0, '127.0.0.1', res));
  const evilPort = evilSrv.address().port;
  const before = await page.evaluate(async () => (await (await fetch('/api/status', { headers: { 'X-Sift-Token': document.querySelector('meta[name="sift-csrf"]').content } })).json()).rejects);
  const p5 = await ctx.newPage();
  await p5.goto(`http://localhost:${evilPort}/`);            // cross-site
  await p5.waitForFunction(() => window.__evil, null, { timeout: 20000 });
  r.cross_site_attack = await p5.evaluate(() => window.__evil);
  await p5.goto(`http://127.0.0.1:${evilPort}/`);            // same host, other PORT: same-site, cross-origin (cookie IS sent)
  await p5.waitForFunction(() => window.__evil, null, { timeout: 20000 });
  r.other_port_attack = await p5.evaluate(() => window.__evil);
  await p5.close();
  evilSrv.close();
  const after = await page.evaluate(async () => (await (await fetch('/api/status', { headers: { 'X-Sift-Token': document.querySelector('meta[name="sift-csrf"]').content } })).json()));
  r.server_still_alive = after.ok === true;
  r.rejects_by_reason = Object.fromEntries(Object.entries(after.rejects).map(([k, v]) => [k, v - (before[k] || 0)]).filter(([, v]) => v));

  // ---- 6. DNS rebinding (Chromium only: map a foreign name onto 127.0.0.1)
  if (launchOpts.args) {
    const p6 = await ctx.newPage();
    const resp = await p6.goto(`http://rebind.attacker.test:${port}/`).catch((e) => null);
    r.dns_rebinding_status = resp ? resp.status() : 'navigation failed';
    r.dns_rebinding_body = resp ? (await resp.text()).trim() : null;
    await p6.close();
  }
  r.requests_to_other_origins_from_app_page = external;
  r.console_errors = consoleErrors.slice(0, 5);
  await browser.close();
}

await run('chromium', chromium, nonceC, { args: ['--host-resolver-rules=MAP rebind.attacker.test 127.0.0.1'] });
await run('webkit', webkit, nonceW);
fs.writeFileSync(path.join(outDir, 'browser_check.json'), JSON.stringify(results, null, 1));
console.log(JSON.stringify(results, null, 1));
