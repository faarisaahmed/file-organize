// (3) What a <meta http-equiv> Content-Security-Policy really enforces, per browser, with NO
// response headers - measured against a "canary" second origin that logs every hit.
//   A. document context: fetch / WebSocket / sendBeacon / <img> / WASM / eval / blob workers / import maps
//   B. worker contexts: does the page's meta CSP reach a module worker loaded from a URL? a blob worker? a service worker?
//   C. frame-ancestors: ignored in meta; what a frame-buster and the SW-injected header achieve
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { browsers, buildSite, reporter, settled, startCanary } from './lib.mjs';
import { startStaticServer } from '../server/static-server.mjs';

const t = reporter('02-csp');
const site = buildSite('_site-csp');
const only = process.argv[2];
const probeDir = path.join(site, '_probe');            // sibling of app/: outside the service worker scope
fs.mkdirSync(probeDir, { recursive: true });

const APP_CSP = /http-equiv="Content-Security-Policy" content="([^"]+)"/.exec(fs.readFileSync(path.join(site, 'app/index.html'), 'utf8'))[1];
const importMap = '{"imports":{"tinylib":"../app/vendor/tinylib/index.js"}}';
const mapHash = "'sha256-" + crypto.createHash('sha256').update(importMap).digest('base64') + "'";

// One probe script, many pages that differ only in their meta CSP.
fs.writeFileSync(path.join(probeDir, 'probe.js'), `
const tryIt = async (fn) => { try { return await fn(); } catch (e) { return 'blocked: ' + (e?.message || e); } };
const WASM = Uint8Array.from(atob('AGFzbQEAAAABBwFgAn9/AX8DAgEABwcBA2FkZAAACgkBBwAgACABags='), (c) => c.charCodeAt(0));
const ask = (w, msg) => new Promise((res) => { w.onmessage = (e) => res(e.data); w.onerror = (e) => res('blocked: worker error ' + (e.message || '')); w.postMessage(msg); setTimeout(() => res('blocked: no answer'), 4000); });
const WORKER_SRC = 'onmessage = async (e) => { try { await fetch(e.data, { mode: "no-cors" }); postMessage("sent"); } catch (err) { postMessage("blocked: " + err.message); } }';
window.__probe = {
  fetch: (u) => tryIt(async () => { await fetch(u, { mode: 'no-cors' }); return 'sent'; }),
  beacon: (u) => tryIt(async () => navigator.sendBeacon(u, 'x') ? 'sent' : 'blocked: sendBeacon returned false'),
  ws: (u) => new Promise((res) => { try { const s = new WebSocket(u); s.onerror = () => res('error-event'); s.onopen = () => res('sent'); setTimeout(() => res('pending'), 1500); } catch (e) { res('blocked: ' + e.message); } }),
  img: (u) => new Promise((res) => { const i = new Image(); i.onload = () => res('sent'); i.onerror = () => res('error-event'); i.src = u; setTimeout(() => res('pending'), 1500); }),
  eventSource: (u) => new Promise((res) => { try { const s = new EventSource(u); s.onerror = () => { s.close(); res('error-event'); }; setTimeout(() => { s.close(); res('pending'); }, 1500); } catch (e) { res('blocked: ' + e.message); } }),
  wasm: () => tryIt(async () => 'ok add=' + (await WebAssembly.instantiate(WASM)).instance.exports.add(2, 3)),
  eval: () => tryIt(async () => 'ok ' + (0, eval)('1+1')),
  blobWorker: (u) => tryIt(() => ask(new Worker(URL.createObjectURL(new Blob([WORKER_SRC], { type: 'text/javascript' }))), u)),
  urlWorker: (u, type) => tryIt(() => ask(new Worker(new URL('./probe-worker.js', import.meta.url), { type }), u)),
  // a blob: module worker whose only line imports the real worker module by absolute URL
  blobBootWorker: (u) => tryIt(() => ask(new Worker(URL.createObjectURL(new Blob(['import ' + JSON.stringify(new URL('./probe-worker.js', import.meta.url).href) + ';'], { type: 'text/javascript' })), { type: 'module' }), u)),
  bareImport: () => tryIt(async () => 'ok ' + (await import('tinylib')).tinylibVersion),
  violations: [],
};
// eval is probed at load time, from the page's own script: Playwright's page.evaluate runs with
// CDP allowUnsafeEvalBlockedByCSP=true, which would make eval look allowed.
window.__probe.evalAtLoad = await tryIt(async () => 'ok ' + (0, eval)('1+1'));
window.__probe.fnAtLoad = await tryIt(async () => 'ok ' + new Function('return 1+1')());
document.addEventListener('securitypolicyviolation', (e) => window.__probe.violations.push(e.effectiveDirective + ' ' + e.blockedURI));
document.documentElement.dataset.ready = '1';
`);
fs.writeFileSync(path.join(probeDir, 'probe-worker.js'), `
onmessage = async (e) => {
  if (e.data === 'bare') { try { const m = await import('tinylib'); postMessage('ok ' + m.tinylibVersion); } catch (err) { postMessage('blocked: ' + err.message); } return; }
  try { await fetch(e.data, { mode: 'no-cors' }); postMessage('sent'); } catch (err) { postMessage('blocked: ' + err.message); }
};
`);
const page = (name, csp, extraHead = '') => fs.writeFileSync(path.join(probeDir, name),
  `<!doctype html><meta charset="utf-8">${csp ? `<meta http-equiv="Content-Security-Policy" content="${csp}">` : ''}${extraHead}<script type="module" src="./probe.js"></script><body>probe`);
const strict = "default-src 'none'; script-src 'self' 'wasm-unsafe-eval'; connect-src 'self'; img-src 'self' blob:; worker-src 'self' blob:";
page('none.html', '');
page('app.html', APP_CSP);
page('no-wasm.html', "default-src 'none'; script-src 'self'; connect-src 'self'; worker-src 'self'");
page('map-nohash.html', strict, `<script type="importmap">${importMap}</script>`);
page('map-hash.html', strict.replace("script-src 'self'", `script-src 'self' ${mapHash}`), `<script type="importmap">${importMap}</script>`);
page('meta-only-directives.html', strict + "; frame-ancestors 'none'; report-uri /csp-report; sandbox allow-scripts");
// a probe SW with its own scope, to see whether anything restricts fetch() inside a service worker
fs.mkdirSync(path.join(probeDir, 'swscope'), { recursive: true });
fs.writeFileSync(path.join(probeDir, 'swscope/sw.js'), `
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (e) => e.waitUntil(self.clients.claim()));
self.addEventListener('message', async (e) => { try { await fetch(e.data, { mode: 'no-cors' }); e.ports[0].postMessage('sent'); } catch (err) { e.ports[0].postMessage('blocked: ' + err.message); } });
`);
fs.writeFileSync(path.join(probeDir, 'swscope/index.html'), `<!doctype html><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${APP_CSP}"><script type="module" src="./page.js"></script>`);
fs.writeFileSync(path.join(probeDir, 'swscope/page.js'), `
await navigator.serviceWorker.register('./sw.js');
await navigator.serviceWorker.ready;
window.__swFetch = (u) => new Promise((res) => { const ch = new MessageChannel(); ch.port1.onmessage = (e) => res(e.data); navigator.serviceWorker.ready.then((r) => r.active.postMessage(u, [ch.port2])); setTimeout(() => res('no answer'), 4000); });
document.documentElement.dataset.ready = '1';
`);
// worker probe inside the app scope (so the app's service worker serves it with a CSP header)
fs.copyFileSync(path.join(probeDir, 'probe-worker.js'), path.join(site, 'app/zz-probe-worker.js'));

for (const [bname, btype] of Object.entries(browsers)) {
  if (only && only !== bname) continue;
  const server = await startStaticServer({ root: site, prefix: '/file-organize/' });
  const canary = await startCanary();
  const browser = await btype.launch();
  const context = await browser.newContext();
  const consoleMsgs = [];
  context.on('console', (m) => consoleMsgs.push(m.text()));
  const open = async (name) => { const p = await context.newPage(); await p.goto(server.url + '_probe/' + name); await p.waitForFunction(() => document.documentElement.dataset.ready === '1'); return p; };
  const tag = `[${bname}]`;
  // leak(tagName, fn) -> runs a probe and reports whether the canary saw the request
  const leak = async (p, kind, ...args) => {
    const id = crypto.randomBytes(4).toString('hex');
    const url = (kind === 'ws' ? canary.ws : canary.origin) + `/${kind}-${id}`;
    const result = await p.evaluate(([k, u, a]) => window.__probe[k](u, ...a), [kind, url, args]);
    await p.waitForTimeout(300);
    return { result: String(result).slice(0, 70), leaked: canary.take(id) > 0 };
  };

  try {
    // ---- sanity: with no CSP everything reaches the canary (proves the probes can detect a leak)
    let p = await open('none.html');
    for (const k of ['fetch', 'beacon', 'ws', 'img', 'eventSource', 'blobWorker', 'urlWorker']) {
      const r = await leak(p, k, ...(k === 'urlWorker' ? ['module'] : []));
      t.ok(r.leaked, `${tag} control (no CSP): ${k} reaches the canary`, r.result);
    }
    await p.close();

    // ---- A. document context under the app's meta CSP
    p = await open('app.html');
    for (const k of ['fetch', 'beacon', 'ws', 'img', 'eventSource']) {
      const r = await leak(p, k);
      t.ok(!r.leaked, `${tag} meta CSP blocks document ${k} to another origin`, r.result);
    }
    const wasmOk = await p.evaluate(() => __probe.wasm()), evalRes = await p.evaluate(() => __probe.evalAtLoad + ' / ' + __probe.fnAtLoad);
    t.ok(wasmOk === 'ok add=5', `${tag} 'wasm-unsafe-eval' allows WebAssembly`, wasmOk);
    t.ok(!evalRes.includes('ok '), `${tag} ...while JS eval / new Function stay blocked`, evalRes.slice(0, 90));
    // ---- B. workers created by a page whose only CSP is the meta tag
    let r = await leak(p, 'blobWorker');
    t.info(`${tag} blob: worker inherits meta CSP (fetch to other origin blocked?)`, `${r.leaked ? 'NO - LEAKS' : 'yes, blocked'} (${r.result})`);
    const blobInherits = !r.leaked;
    r = await leak(p, 'urlWorker', 'module');
    t.info(`${tag} URL module worker restricted by the page's meta CSP?`, `${r.leaked ? 'NO - worker can fetch any origin' : 'yes, blocked'} (${r.result})`);
    const urlModuleInherits = !r.leaked;
    r = await leak(p, 'urlWorker', 'classic');
    t.info(`${tag} URL classic worker restricted by the page's meta CSP?`, `${r.leaked ? 'NO - worker can fetch any origin' : 'yes, blocked'} (${r.result})`);
    r = await leak(p, 'blobBootWorker');
    t.ok(!r.leaked && !/worker error|no answer/.test(r.result), `${tag} blob-bootstrapped module worker (blob imports the real URL) runs AND inherits the meta CSP`, r.result);
    await p.close();

    p = await open('no-wasm.html');
    const wasmBlocked = await p.evaluate(() => __probe.wasm());
    t.info(`${tag} without 'wasm-unsafe-eval' WebAssembly is blocked?`, wasmBlocked.startsWith('blocked') ? 'yes: ' + wasmBlocked.slice(0, 60) : 'NO - this browser compiles WASM regardless (' + wasmBlocked + ')');
    const blobBlocked = await p.evaluate((u) => __probe.blobWorker(u), canary.origin + '/x');
    t.ok(String(blobBlocked).startsWith('blocked'), `${tag} worker-src 'self' (no blob:) blocks blob workers`, String(blobBlocked).slice(0, 70));
    await p.close();

    // ---- import maps
    p = await open('map-nohash.html');
    const noHash = await p.evaluate(() => __probe.bareImport());
    t.ok(noHash.startsWith('blocked'), `${tag} inline import map is blocked by script-src 'self'`, noHash.slice(0, 70));
    await p.close();
    p = await open('map-hash.html');
    const withHash = await p.evaluate(() => __probe.bareImport());
    t.ok(withHash === 'ok 1.0.0', `${tag} inline import map allowed with its sha256 in script-src`, withHash);
    const inWorker = await p.evaluate(() => new Promise((res) => { const w = new Worker(new URL('./probe-worker.js', document.baseURI), { type: 'module' }); w.onmessage = (e) => res(e.data); w.onerror = () => res('blocked: worker error'); w.postMessage('bare'); setTimeout(() => res('no answer'), 3000); }));
    t.ok(String(inWorker).startsWith('blocked'), `${tag} import maps do NOT apply inside module workers`, String(inWorker).slice(0, 70));
    await p.close();

    // ---- directives that are ignored in <meta>
    consoleMsgs.length = 0;
    p = await open('meta-only-directives.html');
    const ignored = consoleMsgs.filter((m) => /ignored|not supported|delivered via/i.test(m)).map((m) => (/'([a-z-]+)'/.exec(m) || [])[1]).filter(Boolean);
    t.info(`${tag} directives reported as ignored in <meta>`, ignored.join(', ') || '(no console warning in this browser)');
    const sandboxed = await p.evaluate(() => { try { localStorage.x = 1; return 'not sandboxed (sandbox ignored)'; } catch { return 'sandboxed'; } });
    t.ok(sandboxed.startsWith('not'), `${tag} sandbox directive is ignored in <meta>`, sandboxed);
    await p.close();

    // ---- service worker context: no header => no CSP at all
    p = await context.newPage();
    await p.goto(server.url + '_probe/swscope/'); await p.waitForFunction(() => document.documentElement.dataset.ready === '1');
    const sid = crypto.randomBytes(4).toString('hex');
    const swRes = await p.evaluate((u) => __swFetch(u), canary.origin + '/sw-' + sid);
    await p.waitForTimeout(300);
    t.info(`${tag} fetch() inside a service worker restricted by any CSP on GitHub Pages?`, canary.take(sid) ? `NO - service worker can fetch any origin (${swRes})` : `yes (${swRes})`);
    await p.close();

    // ---- the app's own SW re-serves worker scripts WITH a CSP header: does that close the worker gap?
    p = await context.newPage();
    await p.goto(server.url + 'app/'); await settled(p);
    const wid = crypto.randomBytes(4).toString('hex');
    const viaSw = await p.evaluate((u) => new Promise((res) => { const w = new Worker(new URL('./zz-probe-worker.js', document.baseURI), { type: 'module' }); w.onmessage = (e) => res(e.data); w.onerror = (e) => res('blocked: worker error'); w.postMessage(u); setTimeout(() => res('no answer'), 4000); }), canary.origin + '/appworker-' + wid);
    await p.waitForTimeout(300);
    t.ok(canary.take(wid) === 0, `${tag} module worker served through sw.js (CSP response header) cannot fetch another origin`, String(viaSw).slice(0, 70));
    t.info(`${tag} worker CSP summary`, `blob worker inherits meta CSP: ${blobInherits}; URL worker restricted by meta CSP alone: ${urlModuleInherits}; restricted once sw.js adds the header: ${canary.take(wid) === 0}`);

    await p.close();
    // ---- C. framing: a page on the canary origin embeds the app.
    //   case 1: a browser that has never opened Sift (no service worker anywhere) -> only the meta CSP + frame-buster
    //   case 2: same browser profile that already uses Sift first-party (SW installed, sends frame-ancestors 'none')
    const frameCase = async (ctx, label) => {
      const framer = await ctx.newPage();
      const msgs = []; framer.on('console', (m) => msgs.push(m.text()));
      await framer.goto(canary.origin + '/framer?src=' + encodeURIComponent(server.url + 'app/'));
      await framer.waitForTimeout(3000);
      const frame = framer.frames().find((f) => f !== framer.mainFrame());
      const st = frame ? await frame.evaluate(() => ({ url: location.href, text: document.body?.innerText.trim().slice(0, 70), uiVisible: !!document.getElementById('app') && !document.getElementById('app').hidden, ctl: !!navigator.serviceWorker?.controller }))
        .catch((e) => ({ url: frame.url(), text: 'not scriptable: ' + String(e).split('\n')[0].slice(0, 60), uiVisible: false })) : { text: 'no frame', uiVisible: false };
      const refused = msgs.find((m) => /frame-ancestors|Refused to (frame|display)/i.test(m));
      t.ok(!st.uiVisible, `${tag} ${label}: UI not usable inside a cross-origin frame`, JSON.stringify(st) + (refused ? ' | browser: ' + refused.slice(0, 80) : ''));
      await framer.close();
    };
    const fresh = await browser.newContext();
    await frameCase(fresh, 'framing, first contact (meta CSP only)');
    await fresh.close();
    await frameCase(context, 'framing, Sift already installed (SW header)');
  } catch (e) { t.ok(false, `${tag} completed`, String(e).split('\n').slice(0, 2).join(' ')); }
  await browser.close(); await server.close(); await canary.close();
}
t.done();
