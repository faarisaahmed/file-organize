// Foreign service worker for the P07 wipe spec: must survive wipeAll (another scope on the same origin).
self.addEventListener('install', () => self.skipWaiting());
