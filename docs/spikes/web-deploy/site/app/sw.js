/* Sift service worker - ONE worker doing four jobs (a page can only have one controlling SW,
 * so offline caching and cross-origin isolation cannot be two separate libraries):
 *
 *   1. App shell: versioned precache, every file fetched with the HTTP cache bypassed and verified
 *      against the SHA-256 in precache-manifest.js. Install is all-or-nothing, so a deploy that is
 *      still propagating (GitHub Pages serves `Cache-Control: max-age=600`) can never produce a
 *      half-updated app: the old version simply keeps running.
 *   2. Large assets (models/): cached the first time they are fetched, kept across app versions,
 *      pruned when a file is no longer listed in the manifest.
 *   3. Cross-origin isolation: adds COOP/COEP to every response it serves, which is the whole trick
 *      of the `coi-serviceworker` package (0.1.7) folded into this worker. After the first
 *      controlled navigation `crossOriginIsolated === true` -> SharedArrayBuffer -> threaded WASM.
 *   4. Real CSP header on documents and worker scripts (meta CSP cannot express frame-ancestors and
 *      does not reach workers in every browser).
 *
 * Classic script on purpose: module service workers are not available in every browser, and
 * importScripts() participates in the browser's byte-for-byte update check.
 * Everything is resolved against registration.scope, so it works under /file-organize/app/ and /.
 *
 * Registration:  navigator.serviceWorker.register('./sw.js', { updateViaCache: 'none' })
 *                './sw.js?coi=0' turns job 3 off (used by tests and as an escape hatch).
 */
importScripts('./precache-manifest.js');

const M = self.__SIFT_PRECACHE || { version: 'dev', files: [], onDemand: [] };
const SHELL_PREFIX = 'sift-shell-';
const SHELL = SHELL_PREFIX + M.version;
const MODELS = 'sift-models-v1';
const SCOPE = self.registration.scope;
const abs = (rel) => new URL(rel, SCOPE).href;
const SHELL_FILES = new Map(M.files.map((f) => [abs(f.url), f]));
const ON_DEMAND = new Map((M.onDemand || []).map((f) => [abs(f.url), f]));
const COI = new URL(self.location.href).searchParams.get('coi') !== '0';

// Same policy as the <meta> in index.html, plus the directives that only work as a header.
const CSP = "default-src 'none'; script-src 'self' 'wasm-unsafe-eval'; style-src 'self'; " +
  "img-src 'self' blob: data:; media-src 'self' blob:; font-src 'self'; connect-src 'self'; " +
  "worker-src 'self' blob:; manifest-src 'self'; frame-src 'none'; object-src 'none'; " +
  "base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

const hex = (buf) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');

// ---------------------------------------------------------------- install: atomic, verified
self.addEventListener('install', (event) => {
  event.waitUntil((async () => {
    const existed = await caches.has(SHELL);
    const cache = await caches.open(SHELL);
    try {
      await Promise.all(M.files.map(async (f) => {
        // cache:'no-store' => never a stale copy from the browser HTTP cache
        const res = await fetch(abs(f.url), { cache: 'no-store', credentials: 'omit' });
        if (!res.ok) throw new Error(`precache ${f.url}: HTTP ${res.status}`);
        const buf = await res.arrayBuffer();
        const got = hex(await crypto.subtle.digest('SHA-256', buf));
        if (got !== f.sha256) throw new Error(`precache ${f.url}: hash mismatch (deploy still propagating?)`);
        // Stored WITHOUT ETag/Last-Modified and WITH `no-cache`: WebKit's in-memory cache sits in front
        // of the service worker and, given validators, reuses the previous version's module after an
        // update (measured: v2 index.html running v1 ui.js). `no-cache` forces every load back through
        // the SW. (Not `no-store`: that would also disable the back/forward cache in Chromium.)
        const headers = new Headers({ 'Content-Type': res.headers.get('content-type') || 'application/octet-stream', 'Cache-Control': 'no-cache' });
        await cache.put(abs(f.url), new Response(buf, { headers }));
      }));
    } catch (err) {
      if (!existed) await caches.delete(SHELL);      // leave nothing half-built behind
      throw err;                                     // install fails -> previous version stays active
    }
    // No skipWaiting() here: an update waits until the page asks (see 'message'), so old tabs keep
    // being served consistently from the old cache. A first install has nothing to wait for.
  })());
});

// ---------------------------------------------------------------- activate: drop old shells, prune models
self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    for (const name of await caches.keys()) {
      if (name.startsWith(SHELL_PREFIX) && name !== SHELL) await caches.delete(name);
    }
    if (M.version !== 'dev') {
      const models = await caches.open(MODELS);
      for (const req of await models.keys()) if (!ON_DEMAND.has(req.url)) await models.delete(req);
    }
    await self.clients.claim();    // first visit: control the page without waiting for a reload
  })());
});

self.addEventListener('message', (event) => {
  const msg = event.data || {};
  if (msg.type === 'SKIP_WAITING') self.skipWaiting();
  if (msg.type === 'GET_INFO') event.ports[0]?.postMessage({ version: M.version, coi: COI, shellFiles: M.files.length });
});

// ---------------------------------------------------------------- fetch
self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin || !url.href.startsWith(SCOPE)) return;   // not ours: untouched
  event.respondWith(respond(event, req, url));
});

async function respond(event, req, url) {
  let key = url.origin + url.pathname;                 // ignore ?query and #hash
  if (key.endsWith('/')) key += 'index.html';
  let res;
  if (SHELL_FILES.has(key)) res = await (await caches.open(SHELL)).match(key);
  if (!res && (ON_DEMAND.has(key) || key.startsWith(abs('./models/')))) res = await onDemand(event, req, key);
  if (!res) res = await fetch(req);                    // anything else: network (offline => network error)
  return decorate(res, req);
}

// Cache-first for big immutable assets. The URL must change when the content changes
// (put a version or hash in the directory name), because nothing here ever revalidates.
async function onDemand(event, req, key) {
  const cache = await caches.open(MODELS);
  let full = await cache.match(key);
  if (!full) {
    const net = await fetch(key, { credentials: 'omit' });        // always the whole file, never a Range
    if (net.status !== 200) return net;
    // Write to the cache in the background; if quota is exceeded the download still succeeds.
    event.waitUntil(cache.put(key, net.clone()).catch(() => {}));
    full = net;
  }
  const range = /^bytes=(\d+)-(\d*)$/.exec(req.headers.get('range') || '');
  if (!range) return full;
  const blob = await full.blob();                                  // serve Range requests from the cached copy
  const start = Number(range[1]), end = range[2] ? Math.min(Number(range[2]), blob.size - 1) : blob.size - 1;
  return new Response(blob.slice(start, end + 1), {
    status: 206, statusText: 'Partial Content',
    headers: { 'Content-Type': full.headers.get('content-type') || 'application/octet-stream',
               'Content-Range': `bytes ${start}-${end}/${blob.size}`, 'Accept-Ranges': 'bytes' },
  });
}

// Re-wrap the response with the headers GitHub Pages cannot send.
function decorate(res, req) {
  if (res.status === 0) return res;                                // opaque: cannot be re-wrapped
  const dest = req.destination;
  const isDocOrWorker = req.mode === 'navigate' || dest === 'document' || dest === 'iframe' || dest === 'worker' || dest === 'sharedworker';
  if (!COI && !isDocOrWorker) return res;
  const headers = new Headers(res.headers);
  if (COI) {
    headers.set('Cross-Origin-Opener-Policy', 'same-origin');
    headers.set('Cross-Origin-Embedder-Policy', 'require-corp');   // 'credentialless' is not supported by Safari
    headers.set('Cross-Origin-Resource-Policy', 'same-origin');
  }
  if (isDocOrWorker) headers.set('Content-Security-Policy', CSP);
  const nullBody = res.status === 204 || res.status === 205 || res.status === 304;
  return new Response(nullBody ? null : res.body, { status: res.status, statusText: res.statusText, headers });
}
