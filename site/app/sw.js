/* Sift service worker (docs/SPEC.md §10.6). Owner: P07. Lifted from docs/spikes/web-deploy/site/app/sw.js.
 * One classic worker, scope = its directory (/file-organize/app/), four jobs:
 *   1. App shell: EVERY install fetches every NON-lazy entry of precache-manifest.js with the HTTP cache bypassed,
 *      checks its SHA-256 and stores it in `sift-shell-<version>` (all-or-nothing: any mismatch fails the install and
 *      the old version keeps running; an existing cache of the same version is re-verified, never trusted). Lazy entries (pdf.js, tesseract, ORT wasm, mediabunny, libheif, hljs grammars) are
 *      fetched, verified and cached on first use, and carried over to the next version while their hash is unchanged.
 *      Stored without validators and with `Cache-Control: no-cache`.
 *   2. Models (./models/...): a hit in `sift-models-v1` is served whatever the request headers; a miss goes to the
 *      network ONLY when the request carries `X-Sift-Model-Download: 1` (the P09 fetcher, which verifies and caches
 *      the file itself); anything else gets 403.
 *   3. Headers GitHub Pages cannot send: COOP same-origin + COEP require-corp + CORP (unless registered with
 *      ?coi=0) and the CSP (+ frame-ancestors 'none') on documents and worker scripts.
 *   4. Cross-origin requests that reach it get Response.error().
 * Updates wait: the page posts 'skipWaiting' (or {type:'SKIP_WAITING'}). {type:'GET_INFO'} answers on a port.
 */
try { importScripts('./precache-manifest.js'); } catch (e) { /* dev server: no manifest, network only */ }

const M = self.SIFT_PRECACHE || { version: 'dev', base: '', files: [] };
const SHELL_PREFIX = 'sift-shell-';
const SHELL = SHELL_PREFIX + M.version;
const MODELS = 'sift-models-v1';
const SCOPE = self.registration.scope;
const abs = (rel) => new URL(rel, SCOPE).href;
const FILES = new Map((M.files || []).map((f) => [abs(f.url), f]));
const MODELS_PREFIX = abs('./models/');
const COI = new URL(self.location.href).searchParams.get('coi') !== '0';

const CSP = "default-src 'none'; script-src 'self' 'wasm-unsafe-eval'; style-src 'self'; " +
  "img-src 'self' blob: data:; media-src 'self' blob:; font-src 'self'; connect-src 'self'; " +
  "worker-src 'self' blob:; manifest-src 'self'; frame-src 'none'; object-src 'none'; " +
  "base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

const hex = (buf) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');

async function fetchExact(url, f) {
  const res = await fetch(url, { cache: 'no-store', credentials: 'omit' });
  if (!res.ok) throw new Error(`precache ${f.url}: HTTP ${res.status}`);
  const buf = await res.arrayBuffer();
  const got = hex(await crypto.subtle.digest('SHA-256', buf));
  if (got !== f.sha256) throw new Error(`precache ${f.url}: hash mismatch`);
  return { res, buf };
}

// GitHub Pages' CDN keeps serving files of the previous version for up to 10 minutes after a deploy, which 'no-store'
// cannot avoid. A file that is missing or does not match is asked for once more under an address of this version, which
// no cache holds yet. The hash decides both times, and the file is stored under its plain address.
async function fetchVerified(f) {
  let got;
  try { got = await fetchExact(abs(f.url), f); } catch {
    const fresh = new URL(abs(f.url));
    fresh.searchParams.set('v', M.version);
    got = await fetchExact(fresh.href, f);
  }
  const { res, buf } = got;
  const headers = new Headers({ 'Content-Type': res.headers.get('content-type') || 'application/octet-stream', 'Cache-Control': 'no-cache' });
  return new Response(buf, { headers });
}

// ------------------------------------------------------------------ install: atomic, verified
// §10.9: shell files are re-verified on EVERY install, also when a `sift-shell-<version>` cache already exists (another
// page on the shared origin could have planted or edited it). Every non-lazy entry is fetched from the network and
// checked before anything is written; only when all of them verify are they put in the cache, so a failed install
// leaves the cache as it was. Lazy entries already in the cache are re-hashed and dropped when they do not match
// (they are fetched and verified again on first use), and entries that are not in the manifest are removed. Lazy
// entries of an older shell cache that still match are copied in (carryLazy) before activate deletes that cache.
async function verifyCached(cache, f) {
  const key = abs(f.url);
  const hit = await cache.match(key);
  if (!hit) return;
  let ok = false;
  try { ok = hex(await crypto.subtle.digest('SHA-256', await hit.arrayBuffer())) === f.sha256; } catch { ok = false; }
  if (!ok) await cache.delete(key);
}

// Every deploy has a new version (git hash), so without this each update would drop every lazy file the user had
// cached. Each one found in an older `sift-shell-*` cache is re-hashed (never trusted) and copied only on a match.
async function carryLazy(cache, lazy) {
  const olds = (await caches.keys()).filter((n) => n.startsWith(SHELL_PREFIX) && n !== SHELL);
  if (!olds.length || !lazy.length) return;
  const opened = await Promise.all(olds.map((n) => caches.open(n)));
  for (const f of lazy) {
    const key = abs(f.url);
    if (await cache.match(key)) continue;
    for (const old of opened) {
      let hit;
      try { hit = await old.match(key); } catch { hit = null; }
      if (!hit) continue;
      try {
        const buf = await hit.arrayBuffer();
        if (hex(await crypto.subtle.digest('SHA-256', buf)) !== f.sha256) continue;
        const headers = new Headers({ 'Content-Type': hit.headers.get('content-type') || 'application/octet-stream', 'Cache-Control': 'no-cache' });
        await cache.put(key, new Response(buf, { headers }));
        break;
      } catch { /* unreadable: fetched again on first use */ }
    }
  }
}

self.addEventListener('install', (event) => {
  event.waitUntil((async () => {
    const shell = (M.files || []).filter((f) => !f.lazy);
    const fresh = await Promise.all(shell.map(async (f) => [abs(f.url), await fetchVerified(f)]));   // throws on any mismatch
    const cache = await caches.open(SHELL);
    for (const req of await cache.keys()) {
      if (!FILES.has(req.url)) await cache.delete(req);
    }
    const lazy = (M.files || []).filter((f) => f.lazy);
    await Promise.all(lazy.map((f) => verifyCached(cache, f)));
    await Promise.all(fresh.map(([key, res]) => cache.put(key, res)));
    // lazy entries the previous version cached (pdf.js, tesseract, ORT/transformers, ...) carry over when their bytes
    // still match this manifest: activate deletes the old shell, and an offline session must not lose the runtime
    await carryLazy(cache, lazy).catch(() => {});
    // no skipWaiting(): an update waits until the page asks; a first install has nothing to wait for
  })());
});

// ------------------------------------------------------------------ activate: drop old shells
self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    for (const name of await caches.keys()) {
      if (name.startsWith(SHELL_PREFIX) && name !== SHELL) await caches.delete(name);
    }
    await self.clients.claim();
  })());
});

self.addEventListener('message', (event) => {
  const msg = event.data;
  if (msg === 'skipWaiting' || (msg && msg.type === 'SKIP_WAITING')) { self.skipWaiting(); return; }
  if (msg && msg.type === 'GET_INFO' && event.ports && event.ports[0]) {
    event.ports[0].postMessage({ version: M.version, coi: COI, shellFiles: (M.files || []).length });
  }
});

// ------------------------------------------------------------------ fetch
self.addEventListener('fetch', (event) => {
  const req = event.request;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) { event.respondWith(Response.error()); return; }
  if (req.method !== 'GET') return;
  if (!url.href.startsWith(SCOPE)) return;
  event.respondWith(respond(req, url));
});

async function respond(req, url) {
  let key = url.origin + url.pathname;
  if (key.endsWith('/')) key += 'index.html';
  let res = null;
  try {
    if (key.startsWith(MODELS_PREFIX)) {
      res = await model(req, key);
    } else if (FILES.has(key)) {
      const cache = await caches.open(SHELL);
      res = await cache.match(key);
      if (!res) {
        const f = FILES.get(key);
        const fresh = await fetchVerified(f).catch(() => null);   // lazy entry (or evicted): verify, then cache
        if (!fresh) return Response.error();
        await cache.put(key, fresh.clone()).catch(() => {});
        res = fresh;
      }
      res = await withRange(req, res);
    } else {
      res = await fetch(req);
    }
  } catch (e) {
    return Response.error();
  }
  return decorate(res, req);
}

async function model(req, key) {
  const cache = await caches.open(MODELS);
  const hit = await cache.match(key);
  if (hit) return withRange(req, hit);                      // served whatever the request headers (transformers.js)
  if (req.headers.get('X-Sift-Model-Download') !== '1') {
    return new Response('Models are downloaded only from Settings → Helpers.', { status: 403, headers: { 'Content-Type': 'text/plain; charset=utf-8' } });
  }
  return fetch(key, { cache: 'no-store', credentials: 'omit' });
}

async function withRange(req, full) {
  const m = /^bytes=(\d+)-(\d*)$/.exec(req.headers.get('range') || '');
  if (!m) return full;
  const blob = await full.blob();
  const start = Number(m[1]);
  const end = m[2] ? Math.min(Number(m[2]), blob.size - 1) : blob.size - 1;
  if (start >= blob.size || start > end) {
    return new Response(null, { status: 416, headers: { 'Content-Range': `bytes */${blob.size}` } });
  }
  return new Response(blob.slice(start, end + 1), {
    status: 206, statusText: 'Partial Content',
    headers: { 'Content-Type': full.headers.get('content-type') || 'application/octet-stream',
      'Content-Range': `bytes ${start}-${end}/${blob.size}`, 'Accept-Ranges': 'bytes', 'Cache-Control': 'no-cache' },
  });
}

function decorate(res, req) {
  if (!res || res.type === 'opaque' || res.type === 'error' || res.status === 0) return res;
  const dest = req.destination;
  const isDocOrWorker = req.mode === 'navigate' || dest === 'document' || dest === 'iframe' || dest === 'worker' || dest === 'sharedworker';
  if (!COI && !isDocOrWorker) return res;
  const headers = new Headers(res.headers);
  if (COI) {
    headers.set('Cross-Origin-Opener-Policy', 'same-origin');
    headers.set('Cross-Origin-Embedder-Policy', 'require-corp');
    headers.set('Cross-Origin-Resource-Policy', 'same-origin');
  }
  if (isDocOrWorker) headers.set('Content-Security-Policy', CSP);
  const nullBody = res.status === 101 || res.status === 204 || res.status === 205 || res.status === 304;
  return new Response(nullBody ? null : res.body, { status: res.status, statusText: res.statusText, headers });
}
