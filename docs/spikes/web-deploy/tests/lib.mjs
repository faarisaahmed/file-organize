// Shared helpers for the Playwright spike tests.
import path from 'node:path';
import fs from 'node:fs';
import { execFileSync } from 'node:child_process';

export const ROOT = path.dirname(path.dirname(new URL(import.meta.url).pathname));
process.env.PLAYWRIGHT_BROWSERS_PATH ||= path.resolve(ROOT, '../_playwright');
const pw = await import('playwright');
export const browsers = { chromium: pw.chromium, firefox: pw.firefox, webkit: pw.webkit };

/** Build site/ into work/<name> (fresh copy each time so tests can mutate it). */
export function buildSite(name = '_site') {
  const out = path.join(ROOT, 'work', name);
  execFileSync(process.execPath, [path.join(ROOT, 'tools/build-site.mjs'), out], { stdio: 'pipe' });
  return out;
}
export function regenPrecache(siteDir) {
  execFileSync(process.execPath, [path.join(ROOT, 'tools/gen-precache.mjs'), path.join(siteDir, 'app')], { stdio: 'pipe' });
  return /"version": "([0-9a-f]+)"/.exec(fs.readFileSync(path.join(siteDir, 'app/precache-manifest.js'), 'utf8'))[1];
}

/** Tiny assertion + result table. */
export function reporter(suite) {
  const rows = []; let failed = 0;
  return {
    ok(cond, name, detail = '') { rows.push({ ok: !!cond, name, detail }); if (!cond) failed++; console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${detail ? '  -- ' + detail : ''}`); return !!cond; },
    info(name, detail) { rows.push({ ok: null, name, detail }); console.log(`INFO  ${name}  -- ${detail}`); },
    done() {
      fs.mkdirSync(path.join(ROOT, 'work/results'), { recursive: true });
      fs.writeFileSync(path.join(ROOT, 'work/results', suite + '.json'), JSON.stringify(rows, null, 1));
      console.log(`\n${suite}: ${rows.filter((r) => r.ok).length} passed, ${failed} failed`);
      process.exitCode = failed ? 1 : 0;
      return failed;
    },
  };
}

/** Collect console errors, CSP violations, page errors and every request URL of a context. */
export function watch(context) {
  const rec = { requests: [], console: [], errors: [] };
  context.on('request', (r) => rec.requests.push({ url: r.url(), type: r.resourceType(), sw: !!r.serviceWorker?.() }));
  context.on('console', (m) => { if (m.type() === 'error' || m.type() === 'warning') rec.console.push(`[${m.type()}] ${m.text()}`); });
  context.on('weberror', (e) => rec.errors.push(String(e.error())));
  return rec;
}

export const appReady = (page, timeout = 15000) => page.waitForFunction(() => document.documentElement.dataset.ready === '1' && !!globalThis.__sift, null, { timeout });

/** Wait until the page is controlled by an active service worker, across the automatic COI reload. */
export async function settled(page, { timeout = 20000 } = {}) {
  const t0 = Date.now();
  for (;;) {
    try {
      await appReady(page, timeout);
      const s = await page.evaluate(async () => {
        const reg = await navigator.serviceWorker?.getRegistration();
        return { controlled: !!navigator.serviceWorker?.controller, active: !!reg?.active, isolated: crossOriginIsolated, flag: sessionStorage.getItem('sift-coi-reload') };
      });
      if (s.controlled && s.active) return s;
    } catch (e) { if (!/context was destroyed|navigation|Target closed/i.test(String(e))) throw e; }
    if (Date.now() - t0 > timeout) throw new Error('page never became controlled by the service worker');
    await page.waitForTimeout(100);
  }
}

export const sampleFiles = () => {
  const dir = path.join(ROOT, 'work/samples');
  fs.mkdirSync(dir, { recursive: true });
  const f = { 'train.py': 'import torch\ndef train(model, epochs):\n    pass\n', 'server.rs': 'fn main() { let listener = bind(); }\n',
    'notes.txt': 'remember to renew passport\n', 'app.js': 'export const answer = 42;\n', 'deploy.sh': '#!/bin/sh\necho deploy\n', 'readme.txt': 'sift readme\n' };
  for (const [n, c] of Object.entries(f)) fs.writeFileSync(path.join(dir, n), c);
  fs.copyFileSync(path.join(ROOT, 'site/app/icons/icon-192.png'), path.join(dir, 'photo.png'));
  return [...Object.keys(f), 'photo.png'].map((n) => path.join(dir, n));
};

/** A "third party": a second origin that records every request it receives (HTTP and WebSocket upgrade). */
export async function startCanary() {
  const http = await import('node:http');
  const hits = [];
  const server = http.createServer((req, res) => {
    if (req.url.startsWith('/framer?src=')) {      // a hostile page that embeds the given URL in an iframe
      res.writeHead(200, { 'Content-Type': 'text/html' });
      return res.end(`<iframe id="f" src="${decodeURIComponent(req.url.slice(12))}" width="600" height="300"></iframe>`);
    }
    hits.push(`${req.method} ${req.url}`);
    res.writeHead(200, { 'Access-Control-Allow-Origin': '*', 'Content-Type': 'text/plain', 'Cross-Origin-Resource-Policy': 'cross-origin' });
    res.end('canary');
  });
  server.on('upgrade', (req, socket) => { hits.push(`UPGRADE ${req.url}`); socket.destroy(); });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  // "localhost" instead of 127.0.0.1 gives a different host (and origin) that still resolves locally
  return { origin: `http://localhost:${port}`, ws: `ws://localhost:${port}`, hits, port,
    take(tag) { const n = hits.filter((h) => h.includes(tag)).length; return n; },
    close: () => new Promise((r) => { server.closeAllConnections?.(); server.close(r); }) };
}
