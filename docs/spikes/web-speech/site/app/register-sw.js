// register-sw.js — classic script, include FIRST in <head>:  <script src="app/register-sw.js"></script>
// Registers sw.js and, if the page is not cross-origin isolated yet, reloads ONCE so the next
// navigation is answered by the worker (which adds COOP/COEP). Guarded against reload loops:
// browsers where isolation cannot work (Firefox private windows, shift-reload, SW disabled) simply
// stay non-isolated and the app runs single-threaded.
(() => {
  const KEY = 'coi-reloaded';
  if (!('serviceWorker' in navigator) || !window.isSecureContext) return;
  const swUrl = new URL('../sw.js', document.currentScript.src);       // -> /file-organize/sw.js, scope /file-organize/
  navigator.serviceWorker.register(swUrl).then(async (reg) => {
    if (window.crossOriginIsolated) { sessionStorage.removeItem(KEY); return; }
    await navigator.serviceWorker.ready;
    if (sessionStorage.getItem(KEY)) return;                             // already tried once in this tab: give up quietly
    sessionStorage.setItem(KEY, '1');
    location.reload();
  }).catch((e) => console.warn('service worker unavailable; running single-threaded', e));
})();
