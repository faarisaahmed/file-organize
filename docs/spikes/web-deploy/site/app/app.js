// Bootstrap: the only module index.html loads. It decides which engine this page runs under,
// (browser engine only) makes sure the service worker is in control, and only then imports the UI.
// Keep this file tiny and dependency-free: on a first visit it runs before anything is cached.
import { detectEngine } from './engine/index.js';

const t0 = performance.now();
const $ = (id) => document.getElementById(id);

// Frame-buster: `frame-ancestors` cannot be set from <meta>, and GitHub Pages sends no headers,
// so refuse to run when embedded by another page (clickjacking defence that needs no header).
if (window.top !== window.self) {
  $('splash').textContent = 'Sift does not run inside another page. Open it in its own tab.';
  throw new Error('framed');
}
const cfg = await detectEngine();

// ?coi=0 keeps the app single-threaded; ?sw=0 skips the service worker entirely (debugging).
const qs = new URLSearchParams(location.search);
let sw = { supported: false, isolated: globalThis.crossOriginIsolated === true, controlled: false, reason: 'not used' };
let offerUpdate = null;
if (cfg.engine === 'browser' && qs.get('sw') !== '0') {
  try {
    const { setupServiceWorker } = await import('./boot.js');
    sw = await setupServiceWorker({        // on a first visit this reloads the page and never returns
      coi: qs.get('coi') !== '0',
      onPhase: (phase) => { $('splash').textContent = phase === 'installing' ? 'Setting up Sift for offline use...' : 'Starting Sift...'; },
      onUpdateReady: (apply) => { offerUpdate = apply; globalThis.__siftShowUpdate?.(apply); },
    });
  } catch (err) {                          // whatever goes wrong here, the app must still start (online, single-threaded)
    sw = { ...sw, reason: 'service worker setup failed: ' + (err?.message || err) };
  }
} else if (cfg.engine === 'http') {
  const { removeServiceWorkers } = await import('./boot.js');
  await removeServiceWorkers();
}

const { startUi } = await import('./ui.js');
await startUi({ cfg, sw, t0, offerUpdate });
