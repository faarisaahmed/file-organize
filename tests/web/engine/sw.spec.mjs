// P07 service worker + boot (docs/SPEC.md §10.1, §10.6) against a real build (tools/build-site.mjs) on the
// Pages-like server: install-first boot with one COI reload, verified precache, headers, offline, lazy files,
// the model rule (cache hit served without the header; a miss without it -> 403), a tampered file fails the install,
// and the update flow (waiting worker -> update state -> skipWaiting -> new version).
import { test, expect } from 'playwright/test';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { createHash } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { startServer } from '../lib.mjs';
import { ROOT } from './_node.mjs';

let srv; let dist;
test.beforeAll(async () => {
  dist = mkdtempSync(path.join(os.tmpdir(), 'sift-p07-dist-'));
  execFileSync(process.execPath, [path.join(ROOT, 'tools/build-site.mjs'), '--out', dist], { cwd: ROOT, stdio: 'pipe' });
  srv = await startServer({ root: dist });
});
test.afterAll(async () => { if (srv) await srv.close(); if (dist) rmSync(dist, { recursive: true, force: true }); });

function manifest() {
  const src = readFileSync(path.join(dist, 'app/precache-manifest.js'), 'utf8');
  return JSON.parse(src.slice(src.indexOf('=') + 1).trim().replace(/;$/, ''));
}

async function boot(page) {
  await page.goto(srv.appUrl);
  await page.waitForFunction(() => Boolean(navigator.serviceWorker.controller) && globalThis.crossOriginIsolated === true, null, { timeout: 30000 });
}

test('install-first boot: verified precache, controlled + cross-origin isolated after one reload, headers', async ({ page }) => {
  const m = manifest();
  const navs = [];
  page.on('framenavigated', (f) => { if (f === page.mainFrame()) navs.push(f.url()); });
  await boot(page);
  const r = await page.evaluate(async () => {
    const keys = await caches.keys();
    const shell = keys.find((k) => k.startsWith('sift-shell-'));
    const n = (await (await caches.open(shell)).keys()).length;
    const res = await fetch('./ui/base.css');
    const info = await new Promise((resolve) => {
      const ch = new MessageChannel();
      ch.port1.onmessage = (e) => resolve(e.data);
      navigator.serviceWorker.controller.postMessage({ type: 'GET_INFO' }, [ch.port2]);
    });
    return { shell, n, coep: res.headers.get('cross-origin-embedder-policy'), coop: res.headers.get('cross-origin-opener-policy'),
      corp: res.headers.get('cross-origin-resource-policy'), cc: res.headers.get('cache-control'), etag: res.headers.get('etag'), info };
  });
  expect(r.shell).toBe(`sift-shell-${m.version}`);
  expect(r.n).toBe(m.files.filter((f) => !f.lazy).length);
  expect(r).toMatchObject({ coep: 'require-corp', coop: 'same-origin', corp: 'same-origin', cc: 'no-cache', etag: null });
  expect(r.info).toMatchObject({ version: m.version, coi: true });
  expect(navs.length).toBeLessThanOrEqual(3);                       // first load + at most one automatic reload
  const nav = await page.reload();
  const csp = (await nav.allHeaders())['content-security-policy'] || '';
  expect(csp).toContain("frame-ancestors 'none'");
  expect(csp).toContain("default-src 'none'");
});

test('offline after install; lazy files cached on first use; the model rule', async ({ page, context }) => {
  const m = manifest();
  await boot(page);
  const lazy = m.files.find((f) => f.lazy);
  const r = await page.evaluate(async (lazyUrl) => {
    const shell = (await caches.keys()).find((k) => k.startsWith('sift-shell-'));
    const cache = await caches.open(shell);
    const before = Boolean(lazyUrl && (await cache.match(new URL(lazyUrl, location.href).href)));
    if (lazyUrl) await (await fetch(lazyUrl)).arrayBuffer();
    const after = Boolean(lazyUrl && (await cache.match(new URL(lazyUrl, location.href).href)));
    const models = await caches.open('sift-models-v1');
    await models.put(new URL('./models/test-model/a.bin', location.href).href, new Response('cached model bytes'));
    const hit = await fetch('./models/test-model/a.bin');
    const hitRange = await fetch('./models/test-model/a.bin', { headers: { Range: 'bytes=7-11' } });
    const miss = await fetch('./models/test-model/missing.bin');
    const allowed = await fetch('./models/test-model/missing.bin', { headers: { 'X-Sift-Model-Download': '1' } });
    return { before, after, hit: [hit.status, await hit.text()], range: [hitRange.status, await hitRange.text()],
      miss: miss.status, allowed: allowed.status };
  }, lazy ? lazy.url : null);
  if (lazy) expect([r.before, r.after]).toEqual([false, true]);
  expect(r.hit).toEqual([200, 'cached model bytes']);
  expect(r.range).toEqual([206, 'model']);
  expect(r.miss).toBe(403);
  expect(r.allowed).toBe(404);                                       // went to the network (nothing published there)
  await context.setOffline(true);
  await page.reload();
  await expect(page).toHaveTitle('Sift');
  expect(await page.evaluate(() => Boolean(navigator.serviceWorker.controller))).toBe(true);
  await context.setOffline(false);
});

test('a precache file that does not match its SHA-256 fails the install (nothing half-built is kept)', async ({ page, context }) => {
  await context.route(/\/app\/ui\/base\.css$/, (route) => route.fulfill({ status: 200, contentType: 'text/css', body: '/* tampered */' }));
  await page.goto(srv.appUrl);
  await page.waitForFunction(async () => {
    const reg = await navigator.serviceWorker.getRegistration();
    return !reg || (!reg.installing && !reg.waiting && !reg.active);
  }, null, { timeout: 20000, polling: 200 }).catch(() => {});
  await page.waitForTimeout(1500);
  const r = await page.evaluate(async () => ({ controlled: Boolean(navigator.serviceWorker.controller),
    shells: (await caches.keys()).filter((k) => k.startsWith('sift-shell-')) }));
  expect(r).toEqual({ controlled: false, shells: [] });
});

test('update: a new verified version waits, the page is told, skipWaiting switches every tab to it', async ({ page }) => {
  await boot(page);
  const v1 = manifest().version;
  // publish v2: change one shell file and its manifest entry (as a deploy would)
  const file = path.join(dist, 'app/ui/base.css');
  const body = readFileSync(file, 'utf8') + '\n/* v2 */\n';
  writeFileSync(file, body);
  const mpath = path.join(dist, 'app/precache-manifest.js');
  const m = manifest();
  const entry = m.files.find((f) => f.url === './ui/base.css');
  entry.sha256 = createHash('sha256').update(body).digest('hex');
  entry.bytes = Buffer.byteLength(body);
  m.version = v1 + '-v2';
  writeFileSync(mpath, `self.SIFT_PRECACHE = ${JSON.stringify(m)};\n`);
  const st = await page.evaluate(async () => {
    const boot = await import(new URL('./boot.js', location.href).href);
    const got = new Promise((resolve) => boot.onUpdate((u) => resolve(u)));
    const reg = await navigator.serviceWorker.getRegistration();
    await reg.update();
    return Promise.race([got, new Promise((r) => setTimeout(() => r(null), 15000))]);
  });
  expect(st).toEqual({ version: v1 + '-v2' });
  await Promise.all([page.waitForEvent('load'), page.evaluate(async () => {
    const boot = await import(new URL('./boot.js', location.href).href);
    boot.applyUpdate();
  })]);
  await page.waitForFunction(() => Boolean(navigator.serviceWorker.controller));
  const info = await page.evaluate(() => new Promise((resolve) => {
    const ch = new MessageChannel();
    ch.port1.onmessage = (e) => resolve(e.data);
    navigator.serviceWorker.controller.postMessage({ type: 'GET_INFO' }, [ch.port2]);
  }));
  expect(info.version).toBe(v1 + '-v2');
  const shells = await page.evaluate(async () => (await caches.keys()).filter((k) => k.startsWith('sift-shell-')));
  expect(shells).toEqual([`sift-shell-${v1}-v2`]);
});
