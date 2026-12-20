// sw.js — the ONE service worker of the site (a scope can only have one, so the "coi-serviceworker"
// trick and the offline/PWA cache have to live in the same file).
// It MUST be served from the root of the sub-path (/file-organize/sw.js): GitHub Pages cannot send a
// Service-Worker-Allowed header, so a worker placed in /file-organize/vendor/ could never control
// /file-organize/index.html.
//
// Job 1 — cross-origin isolation without server headers (same idea as coi-serviceworker 0.1.7):
//   re-emit every response with COOP: same-origin + COEP: require-corp. Once a navigation is
//   answered by this worker, the page gets crossOriginIsolated === true -> SharedArrayBuffer ->
//   WASM threads. The very first visit is NOT isolated (the worker is not in control yet); the page
//   reloads itself once (see app/register-sw.js).
// Job 2 — offline: cache-first for everything same-origin. The app shell goes to SHELL; model files
//   are stored by transformers.js itself in the "transformers-cache" bucket and are found by
//   caches.match() below, so models are never stored twice.
const SHELL = 'sift-shell-v1';
const NO_STORE = /\/(models|media|vendor\/ort)\//; // big files + the ORT wasm: transformers.js already stores those in its own bucket

self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (e) => e.waitUntil(self.clients.claim()));

function isolate(response) {
  if (response.status === 0) return response; // opaque (cross-origin no-cors) — cannot be touched; we have none
  const headers = new Headers(response.headers);
  headers.set('Cross-Origin-Opener-Policy', 'same-origin');
  headers.set('Cross-Origin-Embedder-Policy', 'require-corp');
  headers.set('Cross-Origin-Resource-Policy', 'same-origin');
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET' || new URL(req.url).origin !== self.location.origin) return; // nothing cross-origin is expected at all
  if (req.cache === 'only-if-cached' && req.mode !== 'same-origin') return;
  event.respondWith((async () => {
    // Range requests (the 1-byte "does it exist" probes of transformers.js) go straight to the network / fail offline.
    if (!req.headers.has('range')) {
      const hit = await caches.match(req, { ignoreSearch: true });
      if (hit) return isolate(hit);
    }
    try {
      const res = await fetch(req);
      if (res.ok && res.status === 200 && !NO_STORE.test(req.url)) {
        const copy = res.clone();
        event.waitUntil(caches.open(SHELL).then((c) => c.put(req, copy)));
      }
      return isolate(res);
    } catch (e) {
      if (req.mode === 'navigate') { const idx = await caches.match(new URL('./', self.registration.scope).href); if (idx) return isolate(idx); }
      return new Response('offline', { status: 503, statusText: 'offline' });
    }
  })());
});
