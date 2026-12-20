// Opt-in helper: `await ensureIsolated()` registers sw-coi.js and reloads once so the page becomes
// crossOriginIsolated. Returns true when isolated, false when the browser cannot (no SW, private mode, ...).
export async function ensureIsolated() {
  if (globalThis.crossOriginIsolated) return true;
  if (!('serviceWorker' in navigator)) return false;
  const reg = await navigator.serviceWorker.register(new URL('../sw-coi.js', import.meta.url), { scope: new URL('../', import.meta.url).pathname });
  await navigator.serviceWorker.ready;
  if (!sessionStorage.getItem('coi-reloaded')) { sessionStorage.setItem('coi-reloaded', '1'); location.reload(); await new Promise(() => {}); }
  return false;   // reloaded once already and still not isolated -> give up, run single-threaded
}
