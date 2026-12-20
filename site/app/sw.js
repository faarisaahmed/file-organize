// Service worker (docs/SPEC.md §10.6; from web-deploy): precache, models cache, COOP/COEP, CSP headers.
// stub->P07: created by P00; ownership transfers to P07 in wave 1. Never registered by the wave-0 boot.js; this
// placeholder only takes control without intercepting anything.
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (event) => event.waitUntil(self.clients.claim()));
