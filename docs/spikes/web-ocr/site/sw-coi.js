// Cross-origin isolation WITHOUT server headers (GitHub Pages cannot send COOP/COEP).
// A service worker re-serves every same-origin response with the two headers; after the first controlled
// navigation `crossOriginIsolated === true`, which unlocks SharedArrayBuffer -> multi-threaded WASM
// (onnxruntime-web numThreads > 1, ffmpeg core-mt). Costs one automatic reload on the very first visit.
// In the real app merge this into the offline-cache service worker (same fetch handler).
// Everything the app loads is same-origin, so `require-corp` blocks nothing.
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', e => e.waitUntil(self.clients.claim()));
self.addEventListener('fetch', e => {
  const req = e.request;
  if (req.cache === 'only-if-cached' && req.mode !== 'same-origin') return;
  e.respondWith(fetch(req).then(res => {
    if (res.status === 0) return res;                       // opaque response: cannot touch
    const h = new Headers(res.headers);
    h.set('Cross-Origin-Opener-Policy', 'same-origin');
    h.set('Cross-Origin-Embedder-Policy', 'require-corp');
    h.set('Cross-Origin-Resource-Policy', 'same-origin');
    return new Response(res.body, { status: res.status, statusText: res.statusText, headers: h });
  }));
});
