// Bootstrap (docs/SPEC.md §10.1): the only module index.html loads. Owner: P00.
// Frame-buster first (a <meta> CSP cannot set frame-ancestors and GitHub Pages sends no headers), then
// detectEngine(); web: boot.js sets up the service worker; Mac: stale service workers are removed; then the UI.
import { detectEngine } from './engine/index.js';
import { watch as watchInstall } from './ui/install.js';

const splash = document.getElementById('splash');
if (window.top !== window.self) {
  if (splash) splash.textContent = "Sift can't run inside another page.";
  throw new Error('framed');
}

watchInstall();                    // before any await: the browser says once, and early, that Sift can be installed
const cfg = await detectEngine();
const qs = new URLSearchParams(location.search);
let sw = { supported: false, isolated: globalThis.crossOriginIsolated === true, controlled: false, reason: 'not used' };
try {
  if (cfg.engine === 'web' && qs.get('sw') !== '0') {
    const boot = await import('./boot.js');
    sw = await boot.setupServiceWorker({
      coi: qs.get('coi') !== '0',
      onPhase: (phase) => { if (splash) splash.textContent = phase === 'installing' ? 'Setting up Sift for offline use…' : 'Starting Sift…'; },
    });
  } else if (cfg.engine === 'mac' && navigator.serviceWorker && navigator.serviceWorker.getRegistrations) {
    // the Mac server never serves boot.js/sw.js (§9.1): drop any worker a browser session left on this origin
    for (const r of await navigator.serviceWorker.getRegistrations()) await r.unregister();
  }
} catch (err) {
  sw = { ...sw, reason: 'service worker setup failed: ' + ((err && err.message) || err) };
}

try {
  const { start } = await import('./ui/app.js');
  await start({ cfg, sw });
} catch (err) {
  if (splash) { splash.hidden = false; splash.textContent = 'Sift could not start: ' + ((err && err.message) || err); }
  throw err;
}
