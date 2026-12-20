// CSP audit (docs/SPEC.md §14.6, §3.15, §10.1). Owner: P15. Gating in CI (ci.yml network-audit job).
//
//   node tests/audit/csp.mjs [--dist <dir>] [--url <site url>]
//
// 1. Static: every HTML page under app/ carries exactly the app CSP below (meta tag; GitHub Pages sends no headers);
//    the landing, privacy and 404 pages have no <script>, no inline style/event attributes and a default-src 'none'
//    CSP; every page sends no referrer.
// 2. Browser (Chromium): in the running app an injected inline <script>, an inline event handler and an inline
//    <style> are all blocked by the CSP; with the service worker bypassed (?sw=0), the app framed by a cross-origin
//    page refuses to start (frame-buster, §10.1).
import { mkdtempSync, readFileSync, readdirSync, existsSync, rmSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const { chromium } = await import(path.join(ROOT, 'node_modules/playwright/index.mjs'));
const { startStaticServer } = await import(path.join(ROOT, 'tools/dev-server.mjs'));

export const APP_CSP = "default-src 'none'; script-src 'self' 'wasm-unsafe-eval'; style-src 'self'; img-src 'self' blob: data:; "
  + "media-src 'self' blob:; font-src 'self'; connect-src 'self'; worker-src 'self' blob:; manifest-src 'self'; frame-src 'none'; "
  + "object-src 'none'; base-uri 'none'; form-action 'none'";
const STATIC_PAGES = ['index.html', 'privacy.html', '404.html'];

let failed = 0;
const check = (name, ok, detail) => {
  if (!ok) failed++;
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${!ok && detail !== undefined ? ' :: ' + JSON.stringify(detail).slice(0, 1500) : ''}`);
};

const args = process.argv.slice(2);
const argVal = (k) => { const i = args.indexOf(k); return i >= 0 ? args[i + 1] : null; };
let dist = argVal('--dist');
let url = argVal('--url');
let tmp = null;
if (!url && !dist) {
  tmp = mkdtempSync(path.join(os.tmpdir(), 'sift-csp-dist-'));
  execFileSync(process.execPath, [path.join(ROOT, 'tools/build-site.mjs'), '--out', tmp], { cwd: ROOT, stdio: 'pipe' });
  dist = tmp;
}

const cspOf = (html) => (html.match(/<meta\s+http-equiv="Content-Security-Policy"\s+content="([^"]*)"/i) || [])[1] || null;

// ------------------------------------------------------------------------------------------------- static
async function fetchText(base, rel) {
  if (dist) return readFileSync(path.join(dist, rel), 'utf8');
  const r = await fetch(new URL(rel, base));
  return r.text();
}
const appPages = dist ? readdirSync(path.join(dist, 'app')).filter((f) => f.endsWith('.html')).map((f) => `app/${f}`) : ['app/index.html'];
for (const rel of appPages) {
  const html = await fetchText(url, rel);
  check(`${rel}: exact app CSP`, cspOf(html) === APP_CSP, cspOf(html));
  check(`${rel}: no-referrer`, /<meta name="referrer" content="no-referrer">/.test(html));
  check(`${rel}: no unsafe-inline / unsafe-eval`, !/'unsafe-(inline|eval)'/.test(cspOf(html) || ''));
  check(`${rel}: no inline script or handlers`, !/<script(?![^>]*\bsrc=)[^>]*>/i.test(html) && !/\son[a-z]+=/i.test(html));
}
for (const rel of STATIC_PAGES) {
  if (dist && !existsSync(path.join(dist, rel))) { check(`${rel} exists`, false); continue; }
  const html = await fetchText(url, rel);
  const csp = cspOf(html) || '';
  check(`${rel}: no script`, !/<script\b/i.test(html), null);
  check(`${rel}: default-src 'none', no script-src`, /default-src 'none'/.test(csp) && !/script-src/.test(csp), csp);
  check(`${rel}: no inline style or event attributes`, !/\sstyle=/i.test(html) && !/<style\b/i.test(html) && !/\son[a-z]+=/i.test(html));
  check(`${rel}: no-referrer`, /<meta name="referrer" content="no-referrer">/.test(html));
}

// ------------------------------------------------------------------------------------------------- browser
let srv = null;
let framer = null;
let framerDir = null;
const browser = await chromium.launch();
try {
  let base;
  if (url) base = url.endsWith('/') ? url : url + '/';
  else { srv = await startStaticServer({ root: dist, prefix: '/file-organize/', port: 0 }); base = srv.url; }

  const context = await browser.newContext({ serviceWorkers: 'block' });
  const page = await context.newPage();
  const violations = [];
  page.on('console', (m) => { if (/Content Security Policy/i.test(m.text())) violations.push(m.text()); });
  await page.goto(base + 'app/?sw=0');
  await page.waitForFunction(() => globalThis.__sift && globalThis.__sift.ready === true, null, { timeout: 60000 });
  const r = await page.evaluate(async () => {
    const seen = [];
    document.addEventListener('securitypolicyviolation', (e) => seen.push(e.violatedDirective));
    const s = document.createElement('script');
    s.textContent = 'window.__cspInline = 1';
    document.body.appendChild(s);
    const d = document.createElement('div');
    d.setAttribute('onclick', 'window.__cspHandler = 1');
    document.body.appendChild(d);
    d.click();
    const st = document.createElement('style');
    st.textContent = '#csp-probe { width: 123px }';
    document.head.appendChild(st);
    const p = document.createElement('div');
    p.id = 'csp-probe';
    document.body.appendChild(p);
    await new Promise((res) => setTimeout(res, 300));
    return { inline: window.__cspInline === 1, handler: window.__cspHandler === 1, width: getComputedStyle(p).width, seen };
  });
  check('app: injected inline <script> is blocked', !r.inline, r);
  check('app: inline event handler is blocked', !r.handler, r);
  check('app: injected inline <style> is blocked', r.width !== '123px', r);
  check('app: the browser reported the violations', ['script-src-elem', 'script-src-attr', 'style-src-elem'].every((d) => r.seen.includes(d)), r);
  await context.close();

  // frame-buster: a cross-origin page frames the app with the service worker bypassed
  if (!url) {
    framerDir = mkdtempSync(path.join(os.tmpdir(), 'sift-csp-framer-'));
    writeFileSync(path.join(framerDir, 'frame.html'), `<!doctype html><iframe id="f" src="${base}app/?sw=0" width="800" height="600"></iframe>`);
    framer = await startStaticServer({ root: framerDir, prefix: '/x/', port: 0 });
    const c2 = await browser.newContext({ serviceWorkers: 'block' });
    const p2 = await c2.newPage();
    await p2.goto(framer.url + 'frame.html');
    await p2.waitForTimeout(500);
    const frame = p2.frames().find((f) => f.url().startsWith(base));
    let out = null;
    if (frame) {
      await frame.waitForFunction(() => document.getElementById('splash') && /inside another page/.test(document.getElementById('splash').textContent), null, { timeout: 15000 }).catch(() => {});
      out = await frame.evaluate(() => ({ splash: document.getElementById('splash')?.textContent, ready: Boolean(globalThis.__sift && globalThis.__sift.ready) }));
    }
    check('framed by a cross-origin page (SW bypassed): the app refuses to start', out && /can't run inside another page/.test(out.splash) && !out.ready, out);
    await c2.close();
  }

  // landing: nothing executes, nothing registers
  const c3 = await browser.newContext();
  const p3 = await c3.newPage();
  await p3.goto(base);
  const land = await p3.evaluate(async () => ({ scripts: document.scripts.length, regs: navigator.serviceWorker ? (await navigator.serviceWorker.getRegistrations()).length : 0 }));
  check('landing: no script runs, no service worker registered', land.scripts === 0 && land.regs === 0, land);
  await c3.close();
} finally {
  await browser.close();
  if (srv) await srv.close();
  if (framer) await framer.close();
  if (framerDir) rmSync(framerDir, { recursive: true, force: true });
  if (tmp) rmSync(tmp, { recursive: true, force: true });
}
console.log(failed ? `csp audit: ${failed} check(s) failed` : 'csp audit: all checks passed');
process.exitCode = failed ? 1 : 0;
