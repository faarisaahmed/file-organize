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
  // engineInfo().commit comes from the version the service worker serves (<commit8>-<hash>)
  const commit = await page.evaluate(async () => (await import(new URL('./engine/web/web-engine.js', location.href).href)).WebEngine.prototype._commit.call({}));
  const head = m.version.split('-')[0];
  expect(commit).toBe(/^[0-9a-f]{7,40}$/.test(head) ? head : '');
  const nav = await page.reload();
  const csp = (await nav.allHeaders())['content-security-policy'] || '';
  expect(csp).toContain("frame-ancestors 'none'");
  expect(csp).toContain("default-src 'none'");
});

test('the COI reload guard is cleared once isolated, and a wipe in the same tab gets the one reload again', async ({ page }) => {
  await boot(page);
  // isolated: the guard has done its job and is gone (boot.js clears it once setupServiceWorker runs in the isolated
  // page, which can be a moment after crossOriginIsolated turns true)
  await expect.poll(() => page.evaluate(() => sessionStorage.getItem('sift.coiReload')), { timeout: 10000 }).toBe(null);
  // a guard left over from earlier in this tab, then the page half of wipeAll (SW registration, Sift caches, ...)
  await page.evaluate(async () => {
    sessionStorage.setItem('sift.coiReload', '1');
    const { wipePageSide } = await import(new URL('./engine/web/storage.js', location.href).href);
    await wipePageSide({ scope: new URL('./', location.href).href });
  });
  expect(await page.evaluate(() => sessionStorage.getItem('sift.coiReload'))).toBe(null);
  expect(await page.evaluate(async () => (await navigator.serviceWorker.getRegistrations()).length)).toBe(0);
  // the next load is a first install again: it reloads once into the isolated app instead of running threads=false
  await page.reload();
  await page.waitForFunction(() => Boolean(navigator.serviceWorker.controller) && globalThis.crossOriginIsolated === true, null, { timeout: 30000 });
  expect(await page.evaluate(() => sessionStorage.getItem('sift.coiReload'))).toBe(null);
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
  await context.route(/\/app\/ui\/base\.css(\?|$)/, (route) => route.fulfill({ status: 200, contentType: 'text/css', body: '/* tampered */' }));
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

test('first visit right after a deploy: an old copy at the CDN is asked for again by version, the app starts isolated', async ({ page, context }) => {
  const asked = [];
  await context.route(/\/app\/ui\/base\.css(\?|$)/, (route) => {
    const fresh = new URL(route.request().url()).searchParams.get('v') === manifest().version;
    asked.push(fresh);
    return fresh ? route.continue() : route.fulfill({ status: 200, contentType: 'text/css', body: '/* the version before */' });
  });
  await boot(page);
  expect(asked).toContain(true);
  const got = await page.evaluate(async (version) => ({ isolated: globalThis.crossOriginIsolated,
    css: await (await (await caches.open(`sift-shell-${version}`)).match(new URL('ui/base.css', location.href).href)).text() }), manifest().version);
  expect(got).toEqual({ isolated: true, css: readFileSync(path.join(dist, 'app/ui/base.css'), 'utf8') });
});

test('a planted or edited sift-shell cache of the same version is re-verified on install, never trusted (§10.9)', async ({ page }) => {
  const m = manifest();
  const lazy = m.files.find((f) => f.lazy);
  // another page on the shared origin plants a tampered cache before Sift's service worker installs
  await page.goto(srv.origin + '/');
  await page.evaluate(async ({ version, appUrl, lazyUrl }) => {
    const cache = await caches.open(`sift-shell-${version}`);
    await cache.put(new URL('ui/base.css', appUrl).href, new Response('body{display:none}/* planted */', { headers: { 'Content-Type': 'text/css' } }));
    if (lazyUrl) await cache.put(new URL(lazyUrl, appUrl).href, new Response('planted lazy', { headers: { 'Content-Type': 'text/javascript' } }));
    await cache.put(new URL('planted-extra.js', appUrl).href, new Response('alert(1)'));
  }, { version: m.version, appUrl: srv.appUrl, lazyUrl: lazy ? lazy.url : null });
  await boot(page);
  const css = readFileSync(path.join(dist, 'app/ui/base.css'), 'utf8');
  const r = await page.evaluate(async ({ version, lazyUrl }) => {
    const cache = await caches.open(`sift-shell-${version}`);
    const body = async (u) => { const x = await cache.match(new URL(u, location.href).href); return x ? x.text() : null; };
    return { css: await body('ui/base.css'), served: await (await fetch('./ui/base.css')).text(),
      lazy: lazyUrl ? await body(lazyUrl) : null, extra: await body('planted-extra.js') };
  }, { version: m.version, lazyUrl: lazy ? lazy.url : null });
  expect(r.css).toBe(css);
  expect(r.served).toBe(css);
  expect(r.lazy).toBe(null);                // a cached lazy entry that does not match is dropped (re-fetched and verified on use)
  expect(r.extra).toBe(null);               // entries outside the manifest are removed
  // the edited cache after an unregister: reinstalling the same version re-verifies everything
  await page.evaluate(async (version) => {
    const cache = await caches.open(`sift-shell-${version}`);
    await cache.put(new URL('ui/base.css', location.href).href, new Response('/* edited */', { headers: { 'Content-Type': 'text/css' } }));
    for (const reg of await navigator.serviceWorker.getRegistrations()) await reg.unregister();
  }, m.version);
  const page2 = await page.context().newPage();
  await page.close();
  await boot(page2);
  const after = await page2.evaluate(async (version) => (await (await caches.open(`sift-shell-${version}`)).match(new URL('ui/base.css', location.href).href)).text(), m.version);
  expect(after).toBe(css);
});

test('blocked sessionStorage: boot starts without the COI reload instead of throwing or looping', async ({ page }) => {
  await page.addInitScript(() => {
    Object.defineProperty(window, 'sessionStorage', { configurable: true, get() { throw new DOMException('blocked', 'SecurityError'); } });
  });
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  const navs = [];
  page.on('framenavigated', (f) => { if (f === page.mainFrame()) navs.push(f.url()); });
  await page.goto(srv.appUrl);
  await page.waitForFunction(() => Boolean(navigator.serviceWorker.controller), null, { timeout: 30000 });
  await page.waitForTimeout(1000);
  expect(navs).toHaveLength(1);                                     // no automatic reload without a guard
  expect(await page.evaluate(() => globalThis.crossOriginIsolated)).toBe(false);
  expect(errors.filter((m) => /sessionStorage|blocked/i.test(m))).toEqual([]);
  await expect(page).toHaveTitle('Sift');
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

test('an update keeps the lazy files the last version cached when their hash is unchanged, and they work offline (W1)', async ({ page, context }) => {
  await boot(page);
  const m1 = manifest();
  const lazy = m1.files.filter((f) => f.lazy);
  test.skip(lazy.length < 2, 'the build has no lazy files');
  const [kept, changed] = lazy;
  // the current version caches two lazy files on first use; one of them is then edited in the old cache (a planted
  // copy must never be carried over)
  await page.evaluate(async ({ a, b }) => {
    for (const u of [a, b]) await (await fetch(u)).arrayBuffer();
    const shell = (await caches.keys()).find((k) => k.startsWith('sift-shell-'));
    await (await caches.open(shell)).put(new URL(b, location.href).href, new Response('planted', { headers: { 'Content-Type': 'text/javascript' } }));
  }, { a: kept.url, b: changed.url });
  // a deploy: a new version, same lazy bytes
  const m = manifest();
  m.version = `${m1.version}-w1`;
  writeFileSync(path.join(dist, 'app/precache-manifest.js'), `self.SIFT_PRECACHE = ${JSON.stringify(m)};\n`);
  await page.evaluate(async () => {
    const boot = await import(new URL('./boot.js', location.href).href);
    const got = new Promise((resolve) => boot.onUpdate((u) => resolve(u)));
    const reg = await navigator.serviceWorker.getRegistration();
    await reg.update();
    await Promise.race([got, new Promise((r) => setTimeout(r, 15000))]);
  });
  await Promise.all([page.waitForEvent('load'), page.evaluate(async () => {
    (await import(new URL('./boot.js', location.href).href)).applyUpdate();
  })]);
  await page.waitForFunction(() => Boolean(navigator.serviceWorker.controller));
  const r = await page.evaluate(async ({ version, a, b }) => {
    const shells = (await caches.keys()).filter((k) => k.startsWith('sift-shell-'));
    const cache = await caches.open(`sift-shell-${version}`);
    return { shells, kept: Boolean(await cache.match(new URL(a, location.href).href)), changed: Boolean(await cache.match(new URL(b, location.href).href)) };
  }, { version: m.version, a: kept.url, b: changed.url });
  expect(r).toEqual({ shells: [`sift-shell-${m.version}`], kept: true, changed: false });
  // offline: the carried file is served from the new shell cache
  await context.setOffline(true);
  const body = await page.evaluate(async (u) => { const res = await fetch(u); return [res.status, (await res.arrayBuffer()).byteLength]; }, kept.url);
  await context.setOffline(false);
  expect(body).toEqual([200, kept.bytes]);
});
