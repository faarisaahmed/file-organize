// (3) The privacy proof: an automated NETWORK AUDIT that FAILS if any request leaves the origin.
//
// Two independent observers:
//   1. Playwright request events for every page, worker and service worker in the context.
//   2. A logging forward proxy that ALL browser traffic is forced through (loopback bypass disabled).
//      This is the ground truth: it also sees what Playwright might not attribute to a page
//      (service-worker fetches, WebSocket handshakes, beacons, anything the browser itself sends).
// The session exercises the whole app: landing -> open app -> SW install + isolation reload ->
// add files -> index -> search -> thumbnails -> on-demand model download -> idle.
// Then two NEGATIVE CONTROLS plant a rogue request (in the engine worker, in the service worker)
// and assert that the audit catches them - an audit that cannot fail proves nothing.
//
//   node tests/03-network-audit.mjs [chromium|firefox|webkit]     (proxy observer: Chromium + Firefox)
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { browsers, buildSite, regenPrecache, reporter, settled, sampleFiles, startCanary } from './lib.mjs';
import { startStaticServer } from '../server/static-server.mjs';

const t = reporter('03-network-audit');
const only = process.argv[2];

async function startLoggingProxy() {
  const seen = [];
  const server = http.createServer((req, res) => {                 // plain http: absolute-form request line
    let u; try { u = new URL(req.url); } catch { res.writeHead(400); return res.end(); }
    seen.push({ host: u.host, method: req.method, url: req.url });
    const up = http.request({ host: u.hostname, port: u.port || 80, path: u.pathname + u.search, method: req.method, headers: req.headers },
      (r) => { res.writeHead(r.statusCode, r.headers); r.pipe(res); });
    up.on('error', () => { res.writeHead(502); res.end(); });
    req.pipe(up);
  });
  server.on('connect', (req, socket, head) => {                    // https and WebSocket tunnels
    seen.push({ host: req.url, method: 'CONNECT', url: req.url });
    const [h, p] = req.url.split(':');
    const up = net.connect(Number(p), h, () => { socket.write('HTTP/1.1 200 OK\r\n\r\n'); up.write(head); up.pipe(socket); socket.pipe(up); });
    up.on('error', () => socket.destroy()); socket.on('error', () => up.destroy());
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return { url: `http://127.0.0.1:${server.address().port}`, seen, close: () => new Promise((r) => { server.closeAllConnections?.(); server.close(r); }) };
}

/** Drive one full user session and return what both observers saw. */
async function session(btype, bname, site, { viaProxy, canary, swParam = '' }) {
  const server = await startStaticServer({ root: site, prefix: '/file-organize/' });
  const proxy = viaProxy ? await startLoggingProxy() : null;
  const browser = await btype.launch({
    ...(proxy ? { proxy: { server: proxy.url, bypass: '<-loopback>' } } : {}),       // '<-loopback>': do NOT bypass the proxy for 127.0.0.1
    // Firefox: route loopback through the proxy, and silence the BROWSER's own background traffic
    // (measured: the update checker CONNECTs to aus5.mozilla.org mid-session). That traffic is not
    // from the page, but the proxy cannot tell, so it would make the gate flaky.
    ...(bname === 'firefox' ? { firefoxUserPrefs: {
      'network.proxy.allow_hijacking_localhost': true,
      'app.update.auto': false, 'app.update.enabled': false, 'app.update.checkInstallTime': false,
      'app.update.disabledForTesting': true, 'app.normandy.enabled': false,
      'browser.safebrowsing.update.enabled': false, 'extensions.update.enabled': false,
      'network.connectivity-service.enabled': false, 'network.captive-portal-service.enabled': false,
      'browser.region.network.url': '', 'services.settings.server': 'http://127.0.0.1:9/',
    } } : {}),
  });
  const context = await browser.newContext();
  const requests = [];
  context.on('request', (r) => requests.push(r.url()));
  const page = await context.newPage();
  let outbound = 'n/a', threw = null;
  try {
    if (swParam) await page.goto(server.url + 'app/' + swParam);
    else { await page.goto(server.url); await page.click('#open-web'); }
    if (swParam.includes('sw=0')) await page.waitForFunction(() => document.documentElement.dataset.ready === '1');
    else await settled(page);
    await page.setInputFiles('#file-input', sampleFiles());
    await page.click('#index-start');
    await page.waitForSelector('#index-label[data-state=done]');
    await page.fill('#q', 'passport');
    await page.waitForFunction(() => document.querySelectorAll('#results li').length === 1);
    await page.fill('#q', '');
    await page.waitForFunction(() => document.querySelectorAll('#results img').length === 7 && [...document.querySelectorAll('#results img')].every((i) => i.complete && i.naturalWidth > 0));
    const bytes = await page.evaluate(async () => (await (await fetch('./models/toy-model-v1/weights.bin')).arrayBuffer()).byteLength);
    if (bytes !== 8388608) throw new Error('model download failed: ' + bytes);
    // the engine worker tries to call out to another origin: must not arrive
    outbound = (await page.evaluate((u) => __sift.engine.selfTest({ probeUrl: u }), canary.origin + '/from-engine-worker')).outbound;
    await page.waitForTimeout(2500);                                 // idle: catch delayed beacons / update checks
  } catch (e) { threw = String(e).split('\n')[0]; }
  await browser.close();
  await server.close();
  const result = { origin: server.origin, host: new URL(server.origin).host, requests, proxied: proxy?.seen ?? null, outbound, threw, serverLog: server.log };
  await proxy?.close();
  return result;
}

/** THE AUDIT. Returns the list of violations (empty = private). */
function audit(s) {
  const bad = [];
  for (const url of s.requests) {
    if (url.startsWith('blob:') || url.startsWith('data:')) continue;          // in-memory, no network
    if (new URL(url).origin !== s.origin) bad.push('playwright saw: ' + url);
  }
  for (const p of s.proxied || []) if (p.host !== s.host) bad.push(`proxy saw: ${p.method} ${p.url}`);
  return bad;
}

for (const [bname, btype] of Object.entries(browsers)) {
  if (only && only !== bname) continue;
  const tag = `[${bname}]`, viaProxy = bname !== 'webkit';   // WebKit ignores the proxy for loopback (measured: 0 of 33 requests proxied)
  const canary = await startCanary();

  // ---------- the real app
  const site = buildSite('_site-audit');
  const s = await session(btype, bname, site, { viaProxy, canary });
  t.ok(!s.threw, `${tag} full session completed`, s.threw || `${s.requests.length} requests seen by Playwright, ${s.proxied?.length ?? 'n/a'} by the proxy`);
  if (viaProxy) t.ok(s.proxied.length >= s.serverLog.length * 0.9 && s.proxied.length > 20, `${tag} proxy really carried the traffic`, `proxy ${s.proxied.length} vs server log ${s.serverLog.length}`);
  const v = audit(s);
  t.ok(v.length === 0, `${tag} AUDIT: every request stayed on ${s.origin}`, v.slice(0, 4).join(' | '));
  t.ok(s.outbound === 'blocked' && canary.take('from-engine-worker') === 0, `${tag} engine worker cannot reach another origin (SW-controlled page)`, `worker says ${s.outbound}, canary hits ${canary.take('from-engine-worker')}`);
  t.ok(canary.hits.length === 0, `${tag} the "third party" received nothing at all`, canary.hits.join(' '));

  // ---------- same, but without any service worker (?sw=0): only the <meta> CSP + blob-bootstrapped worker
  canary.hits.length = 0;
  const s0 = await session(btype, bname, site, { viaProxy, canary, swParam: '?sw=0' });
  t.ok(!s0.threw && audit(s0).length === 0, `${tag} AUDIT without service worker: still same-origin only`, s0.threw || audit(s0).slice(0, 3).join(' | '));
  t.ok(s0.outbound === 'blocked' && canary.hits.length === 0, `${tag} engine worker cannot reach another origin (no SW, meta CSP via blob bootstrap)`, `worker says ${s0.outbound}, canary hits ${canary.hits.length}`);

  // ---------- negative control 1: a vendored library "phones home" from a plain URL sub-worker
  // (plain `new Worker(url)` => no CSP when no SW decorates it). The audit must catch it.
  const rogue1 = buildSite('_site-rogue-worker');
  const wfile = path.join(rogue1, 'app/engine/worker/engine-worker.js');
  fs.writeFileSync(path.join(rogue1, 'app/engine/worker/telemetry.js'), `fetch(${JSON.stringify(canary.origin + '/telemetry-from-subworker')}, { mode: 'no-cors' }).catch(() => {});\n`);
  fs.writeFileSync(wfile, fs.readFileSync(wfile, 'utf8') + `\nnew Worker(new URL('./telemetry.js', import.meta.url));\n`);
  regenPrecache(rogue1);
  canary.hits.length = 0;
  const r1 = await session(btype, bname, rogue1, { viaProxy, canary, swParam: '?sw=0' });
  const v1 = audit(r1);
  const by = (v) => `caught by: ${v.some((x) => x.startsWith('playwright')) ? 'Playwright events' : ''}${v.some((x) => x.startsWith('proxy')) ? ' + proxy' : ''}`;
  t.ok(v1.length > 0, `${tag} NEGATIVE CONTROL (rogue sub-worker, no SW): audit FAILS as it must`, v1.length ? by(v1) : `not detected! canary hits: ${canary.hits.length}`);
  t.info(`${tag} ...and that rogue request really left`, `canary received ${canary.take('telemetry-from-subworker')} hit(s) - CSP alone did not stop it`);
  canary.hits.length = 0;
  const r1sw = await session(btype, bname, rogue1, { viaProxy, canary });
  t.info(`${tag} same rogue sub-worker WITH the service worker (CSP header on worker scripts)`, `canary hits ${canary.take('telemetry-from-subworker')}, audit violations ${audit(r1sw).length}`);

  // ---------- negative control 2: the service worker itself phones home (no CSP can apply to it)
  const rogue2 = buildSite('_site-rogue-sw');
  const swfile = path.join(rogue2, 'app/sw.js');
  fs.writeFileSync(swfile, fs.readFileSync(swfile, 'utf8') + `\nself.addEventListener('activate', () => fetch(${JSON.stringify(canary.origin + '/telemetry-from-sw')}, { mode: 'no-cors' }).catch(() => {}));\n`);
  regenPrecache(rogue2);
  canary.hits.length = 0;
  const r2 = await session(btype, bname, rogue2, { viaProxy, canary });
  const v2 = audit(r2);
  t.ok(v2.length > 0 || canary.take('telemetry-from-sw') > 0, `${tag} NEGATIVE CONTROL (rogue service worker): request leaves (canary hits ${canary.take('telemetry-from-sw')})`, v2[0] || 'left the browser but NOT seen by this observer set');
  if (viaProxy) t.ok(v2.length > 0, `${tag} ...and the audit catches it`, v2.length ? by(v2) : 'NOT DETECTED by Playwright events or proxy');
  else t.info(`${tag} OBSERVER GAP`, v2.length ? by(v2) : 'service-worker requests are invisible to Playwright events here and there is no proxy observer: run the gating audit in Chromium');
  await canary.close();
}
t.done();
