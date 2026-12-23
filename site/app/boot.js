// Service-worker bootstrap for the browser engine (docs/SPEC.md §10.1, §10.6). Owner: P07.
// Lifted from docs/spikes/web-deploy/site/app/boot.js ("install-first boot"):
//   * first visit: register ./sw.js, wait (<= 10 s) until it has precached and verified the shell and claimed the
//     page, then reload once into the cross-origin-isolated app (sessionStorage guard: at most one automatic reload);
//   * repeat visit: already controlled -> start at once; an old SW without COI headers -> one reload;
//   * Shift-reload (page bypasses the SW) -> start without waiting;
//   * failures (no SW API, storage blocked, hanging registration) -> the app starts online-only, single-threaded.
// Updates: a new SW installs in the background and waits. updateState() / onUpdate(cb) tell the page (WebEngine
// emits the `update` event); applyUpdate() posts 'skipWaiting' to the waiting worker, after which every tab
// reloads on `controllerchange`. WebEngine also applies a waiting update on pagehide (a reload = the user's "Reload"
// click), see docs/progress/P07.md SPEC-GAP "update apply".

// The splash (index.html #splash) says what the first visit is waiting for: boot.js writes its text line itself, so
// the app mark and the progress bar stay (app.js replaces the whole splash only with an error).

const COI_FLAG = 'sift.coiReload';
/** Shown while the first visit downloads and verifies the app, and through the reload that follows. */
export const FIRST_INSTALL_TEXT = 'Getting Sift ready for offline use. This happens once.';
function splashText(text) {
  const el = globalThis.document && document.getElementById('splash-text');
  if (el && el.textContent !== text) el.textContent = text;
}
// The guard must be written before the reload; when sessionStorage is blocked it cannot be, so no automatic reload
// happens at all (the app starts without isolation instead of risking a reload loop).
function markReload() {
  try {
    if (globalThis.sessionStorage.getItem(COI_FLAG)) return false;
    globalThis.sessionStorage.setItem(COI_FLAG, '1');
    return globalThis.sessionStorage.getItem(COI_FLAG) === '1';
  } catch { return false; }
}
// Once the page is cross-origin isolated the guard has done its job: forget it, so a later first install in this tab
// (after wipeAll, which also removes it) gets its one reload again. A page that never becomes isolated keeps it, so
// there is still at most one automatic reload per tab.
function clearReloadGuard() {
  try { globalThis.sessionStorage.removeItem(COI_FLAG); } catch { /* storage blocked */ }
}
/** One-time mark in history.state, set by the page half of the wipe (engine/web/storage.js). A reload keeps it. */
export const FRESH_KEY = 'siftFresh';
// Chrome and Edge 159 run the isolated page and the page before it in two processes, each with its own copy of the tab's
// sessionStorage: the guard that the isolated page (or the wipe in it) removed is still there in the first page after the
// wipe, which then went without its reload and the app without isolation. The mark is used once, so there is no loop.
function forgetGuardAfterWipe() {
  try {
    const { [FRESH_KEY]: fresh, ...rest } = globalThis.history.state || {};
    if (!fresh) return;
    globalThis.history.replaceState(Object.keys(rest).length ? rest : null, '');
    clearReloadGuard();
  } catch { /* no history: as before */ }
}
const never = () => new Promise(() => {});
const state = { waiting: null, version: null };
const listeners = new Set();

function offer(worker) {
  state.waiting = worker;
  askInfo(worker).then((info) => {
    state.version = (info && info.version) || null;
    for (const fn of [...listeners]) { try { fn({ version: state.version }); } catch { /* listener */ } }
  });
}

/** The verified update waiting to take over, or null. */
export function updateState() { return state.waiting ? { version: state.version } : null; }

/** Subscribe to "a new version is ready" (called at once when one is already waiting). */
export function onUpdate(fn) {
  listeners.add(fn);
  if (state.waiting) { try { fn({ version: state.version }); } catch { /* listener */ } }
  return () => listeners.delete(fn);
}

/** Switch to the waiting version (all tabs reload on controllerchange). */
export function applyUpdate() {
  const w = state.waiting;
  if (!w) return false;
  w.postMessage('skipWaiting');
  return true;
}

/**
 * @param {{coi?:boolean, onUpdateReady?:(apply:()=>void)=>void, firstInstallTimeoutMs?:number}} [opts]
 * @returns {Promise<{supported:boolean, isolated:boolean, controlled:boolean, reason:string, version?:string}>}
 *          never resolves when it reloads the page
 */
export async function setupServiceWorker(opts = {}) {
  const { coi = true, onUpdateReady, firstInstallTimeoutMs = 10000 } = opts;
  const isolated = () => globalThis.crossOriginIsolated === true;
  forgetGuardAfterWipe();
  if (isolated()) clearReloadGuard();
  if (!globalThis.navigator || !('serviceWorker' in navigator)) {
    return { supported: false, isolated: isolated(), controlled: false, reason: 'no serviceWorker API' };
  }
  const result = (extra = {}) => ({ supported: true, isolated: isolated(), controlled: Boolean(navigator.serviceWorker.controller), reason: '', ...extra });
  const swUrl = new URL(coi ? './sw.js' : './sw.js?coi=0', import.meta.url);
  const hadController = Boolean(navigator.serviceWorker.controller);
  let started = false;
  let reloading = false;
  const reloadOnce = () => { if (!reloading) { reloading = true; location.reload(); } };

  navigator.serviceWorker.addEventListener('controllerchange', () => {
    // a new version took control of a page running the old code: reload so no tab mixes two versions
    if (hadController) reloadOnce();
  });

  let reg;
  try {
    reg = await Promise.race([
      navigator.serviceWorker.register(swUrl, { updateViaCache: 'none' }),
      new Promise((_, reject) => setTimeout(() => reject(new Error('service worker registration timed out')), firstInstallTimeoutMs)),
    ]);
    if (!reg || !reg.addEventListener) throw new Error('service worker registration blocked');
  } catch (err) {
    return { supported: false, isolated: isolated(), controlled: false, reason: String((err && err.message) || err) };
  }

  // update flow
  const watch = (worker) => worker && worker.addEventListener('statechange', () => {
    if (worker.state === 'installed' && navigator.serviceWorker.controller) {
      offer(worker);
      if (onUpdateReady) onUpdateReady(() => applyUpdate());
    }
  });
  if (reg.waiting && navigator.serviceWorker.controller) {
    offer(reg.waiting);
    if (onUpdateReady) onUpdateReady(() => applyUpdate());
  }
  watch(reg.installing);
  reg.addEventListener('updatefound', () => watch(reg.installing));
  const check = () => reg.update().catch(() => {});
  setInterval(check, 60 * 60 * 1000);
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') check(); });

  // repeat visit
  if (hadController) {
    if (coi && !isolated() && markReload()) {
      reloadOnce();
      return never();
    }
    started = true;
    const info = await swInfo();
    return result({ version: info && info.version });
  }
  // force-reload: an active SW exists but this load bypassed it
  if (reg.active && !reg.installing) { started = true; return result({ reason: 'force-reload: page bypassed the service worker' }); }

  // first visit: wait for install + claim, then reload once into the isolated app
  splashText(FIRST_INSTALL_TEXT);
  const installing = reg.installing || reg.waiting;
  const outcome = await Promise.race([
    new Promise((resolve) => navigator.serviceWorker.addEventListener('controllerchange', () => resolve('claimed'), { once: true })),
    new Promise((resolve) => installing && installing.addEventListener('statechange', () => { if (installing.state === 'redundant') resolve('install-failed'); })),
    new Promise((resolve) => setTimeout(() => resolve('timeout'), firstInstallTimeoutMs)),
  ]);
  if (outcome === 'claimed' && coi && !isolated() && !started && markReload()) {
    reloadOnce();
    return never();
  }
  started = true;
  const info = await swInfo();
  return result({ version: info && info.version, reason: outcome === 'claimed' ? '' : outcome });
}

function askInfo(worker) {
  if (!worker) return Promise.resolve(null);
  return new Promise((resolve) => {
    const ch = new MessageChannel();
    const t = setTimeout(() => resolve(null), 1000);
    ch.port1.onmessage = (e) => { clearTimeout(t); resolve(e.data); };
    try { worker.postMessage({ type: 'GET_INFO' }, [ch.port2]); } catch { clearTimeout(t); resolve(null); }
  });
}

/** Ask the controlling service worker which app version it serves. */
export function swInfo() {
  return askInfo(globalThis.navigator && navigator.serviceWorker && navigator.serviceWorker.controller);
}

/**
 * Unregister Sift's own service worker only: the registration whose scope is exactly this app's folder (the folder
 * boot.js is served from). Other registrations on a shared origin (§10.9, §5.5) are never touched.
 */
export async function removeServiceWorkers() {
  if (!globalThis.navigator || !navigator.serviceWorker || !navigator.serviceWorker.getRegistrations) return 0;
  const scope = new URL('./', import.meta.url).href;
  const regs = (await navigator.serviceWorker.getRegistrations()).filter((r) => String(r.scope) === scope);
  await Promise.all(regs.map((r) => r.unregister()));
  return regs.length;
}
