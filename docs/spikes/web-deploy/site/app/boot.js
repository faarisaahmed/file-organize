// Page-side half of the service worker: registration, install-first boot, cross-origin isolation
// reload, update flow. Used only by the browser engine; the Mac app never registers a service worker.
//
// "Install-first boot": on the very first visit the bootstrap (app.js) loads NOTHING but this
// file, waits here until the service worker has precached and verified the app shell, and then
// reloads once. The UI modules are imported only after that, from the SW cache. Consequences:
//   * the app never renders and then reloads (no first-load flash, no interrupted clicks);
//   * the shell is downloaded once (by the SW), not twice (page + SW);
//   * the first document the user interacts with is already offline-capable and cross-origin isolated.
// If the service worker is unavailable or slow, the app starts anyway: online-only and single-threaded.

const COI_FLAG = 'sift-coi-reload';   // sessionStorage guard: at most one automatic reload per tab
const never = () => new Promise(() => {});

/**
 * @param {object} o
 * @param {(apply: () => void) => void} o.onUpdateReady  a new version is fully downloaded and
 *        verified; call apply() from a click to switch every open tab to it.
 * @param {boolean} [o.coi=true]            add COOP/COEP (threads). false registers './sw.js?coi=0'
 * @param {number}  [o.firstInstallTimeoutMs=10000]  how long the first visit waits for the precache
 * @param {(phase: string) => void} [o.onPhase]      'installing' | 'reloading' for the splash text
 * @returns {Promise<{supported: boolean, controlled: boolean, isolated: boolean, version?: string, reason?: string}>}
 *          Does not resolve when it reloads the page.
 */
export async function setupServiceWorker({ onUpdateReady, coi = true, firstInstallTimeoutMs = 10000, onPhase = () => {} } = {}) {
  const isolated = () => globalThis.crossOriginIsolated === true;
  const result = (extra) => ({ supported: true, controlled: !!navigator.serviceWorker.controller, isolated: isolated(), ...extra });
  if (!('serviceWorker' in navigator)) return { supported: false, controlled: false, isolated: isolated(), reason: 'no serviceWorker API' };

  // Sibling of this module => right at any mount point. Default scope = the directory of sw.js.
  const swUrl = new URL(coi ? './sw.js' : './sw.js?coi=0', import.meta.url);
  const hadController = !!navigator.serviceWorker.controller;
  let started = false;          // true once setup has returned and the UI is running
  let reloading = false;
  const reloadOnce = () => { if (!reloading) { reloading = true; onPhase('reloading'); location.reload(); } };

  navigator.serviceWorker.addEventListener('controllerchange', () => {
    // A NEW version took control of a page that was running the OLD JavaScript (some tab pressed
    // "update"): reload now, in every tab, so no tab ever mixes two versions.
    if (hadController) reloadOnce();
    // (first install: handled below by awaiting the claim; after a timeout we deliberately do not
    //  reload a running UI - isolation then simply starts with the next visit)
  });

  let reg;
  try {
    // updateViaCache:'none' => sw.js AND precache-manifest.js skip the HTTP cache on update checks.
    // Raced against a timer: a registration that hangs must never leave the user on the splash screen.
    reg = await Promise.race([
      navigator.serviceWorker.register(swUrl, { updateViaCache: 'none' }),
      new Promise((_, reject) => setTimeout(() => reject(new Error('service worker registration timed out')), firstInstallTimeoutMs)),
    ]);
    if (!reg?.addEventListener) throw new Error('service worker registration blocked');
  } catch (err) {
    return { supported: false, controlled: false, isolated: isolated(), reason: String(err.message || err) };   // e.g. storage blocked
  }

  // ---- update flow (also covers "an update finished downloading during an earlier visit")
  const offer = (worker) => onUpdateReady?.(() => worker.postMessage({ type: 'SKIP_WAITING' }));
  const watch = (worker) => worker?.addEventListener('statechange', () => {
    if (worker.state === 'installed' && navigator.serviceWorker.controller) offer(worker);
  });
  if (reg.waiting && navigator.serviceWorker.controller) offer(reg.waiting);
  watch(reg.installing);
  reg.addEventListener('updatefound', () => watch(reg.installing));
  const check = () => reg.update().catch(() => {});
  setInterval(check, 60 * 60 * 1000);                           // long-lived tabs: look for a deploy hourly
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') check(); });

  // ---- case 1: normal repeat visit - already controlled
  if (hadController) {
    if (coi && !isolated() && !sessionStorage.getItem(COI_FLAG)) {     // SW from an older build without COI
      sessionStorage.setItem(COI_FLAG, '1'); reloadOnce(); return never();
    }
    started = true;
    return result({ version: (await swInfo())?.version });
  }

  // ---- case 2: an active SW exists but this page is not controlled => the user force-reloaded
  // (Shift+Reload bypasses service workers for that page load). Nothing to wait for.
  if (reg.active && !reg.installing) { started = true; return result({ reason: 'force-reload: page bypassed the service worker' }); }

  // ---- case 3: first visit - wait for install + claim, then reload once into the isolated app
  onPhase('installing');
  const installing = reg.installing || reg.waiting;
  const outcome = await Promise.race([
    new Promise((resolve) => navigator.serviceWorker.addEventListener('controllerchange', () => resolve('claimed'), { once: true })),
    new Promise((resolve) => installing?.addEventListener('statechange', () => { if (installing.state === 'redundant') resolve('install-failed'); })),
    new Promise((resolve) => setTimeout(() => resolve('timeout'), firstInstallTimeoutMs)),
  ]);
  if (outcome === 'claimed' && coi && !isolated() && !sessionStorage.getItem(COI_FLAG) && !started) {
    sessionStorage.setItem(COI_FLAG, '1'); reloadOnce(); return never();
  }
  started = true;
  return result({ version: (await swInfo())?.version, reason: outcome === 'claimed' ? undefined : outcome });
}

/** Ask the controlling service worker which app version it serves. */
export function swInfo() {
  const sw = navigator.serviceWorker?.controller;
  if (!sw) return Promise.resolve(null);
  return new Promise((resolve) => {
    const ch = new MessageChannel();
    ch.port1.onmessage = (e) => resolve(e.data);
    sw.postMessage({ type: 'GET_INFO' }, [ch.port2]);
    setTimeout(() => resolve(null), 1000);
  });
}

/** The Mac app must not leave a service worker behind on its loopback origin. */
export async function removeServiceWorkers() {
  if (!('serviceWorker' in navigator)) return;
  for (const reg of await navigator.serviceWorker.getRegistrations()) await reg.unregister();
}
