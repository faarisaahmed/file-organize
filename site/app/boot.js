// Service-worker bootstrap for the browser engine (docs/SPEC.md §10.1, §10.6; from web-deploy).
// stub->P07: created by P00 with the exact exports; ownership transfers to P07 in wave 1. The wave-0 version does not
// register a service worker: the app runs online and single-threaded.

/**
 * @param {{coi?:boolean, onPhase?:(phase:string)=>void, onUpdateReady?:(apply:()=>void)=>void}} [opts]
 * @returns {Promise<{supported:boolean, isolated:boolean, controlled:boolean, reason:string}>}
 */
export async function setupServiceWorker(opts = {}) {
  return { supported: Boolean(globalThis.navigator && navigator.serviceWorker), isolated: globalThis.crossOriginIsolated === true,
    controlled: false, reason: 'not implemented (wave 0)' };
}

/** Mac app: make sure no service worker from a previous browser session controls 127.0.0.1. */
export async function removeServiceWorkers() {
  if (!globalThis.navigator || !navigator.serviceWorker || !navigator.serviceWorker.getRegistrations) return 0;
  const regs = await navigator.serviceWorker.getRegistrations();
  await Promise.all(regs.map((r) => r.unregister()));
  return regs.length;
}
