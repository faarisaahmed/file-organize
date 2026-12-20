// P09 test harness page (tests/web/ml): registers the app's real service worker (COOP/COEP, model rule), then runs
// the real MlClient inside a blob-bootstrapped worker (mlhost.js) - the same topology as the leader - and serves it
// the real page-side host handlers (host.js: decodeAudio for Web Audio). Copied into the test build at
// app/__p09__/ by tests/web/ml/_setup.mjs. Never part of the shipped app.
import { spawnWorker } from '../engine/web/worker-boot.js';
import { createRpc } from '../engine/rpc.js';
import { hostHandlers } from '../engine/web/host.js';

const params = new URLSearchParams(location.search);
const api = { ready: false, events: [], decodeAudioCalls: 0, violations: 0, sw: false, coi: false };
window.__p09 = api;
document.addEventListener('securitypolicyviolation', () => { api.violations++; });

async function ensureServiceWorker() {
  if (params.get('sw') === '0' || !('serviceWorker' in navigator)) return false;
  await navigator.serviceWorker.register(new URL('../sw.js', location.href).href, { scope: new URL('../', location.href).pathname });
  await navigator.serviceWorker.ready;
  if (!navigator.serviceWorker.controller || (params.get('coi') !== '0' && !globalThis.crossOriginIsolated)) {
    const n = Number(sessionStorage.getItem('p09.reloads') || 0);
    if (n < 3) { sessionStorage.setItem('p09.reloads', String(n + 1)); location.reload(); await new Promise(() => {}); }
  }
  return Boolean(navigator.serviceWorker.controller);
}

api.sw = await ensureServiceWorker();
api.coi = Boolean(globalThis.crossOriginIsolated);
const host = hostHandlers();
const worker = spawnWorker(new URL('./mlhost.js', import.meta.url).href, { name: 'p09-mlhost' });
const rpc = createRpc(worker, {
  ...host,
  decodeAudio: async (p, meta) => { api.decodeAudioCalls++; return host.decodeAudio(p, meta); },
});
rpc.on('ml', (e) => api.events.push(e));
api.call = (method, ...args) => rpc.call(method, args);
api.file = async (rel, name, type) => {
  const res = await fetch('./fx/' + rel.split('/').map(encodeURIComponent).join('/'));
  if (!res.ok) throw new Error(`fixture ${rel}: HTTP ${res.status}`);
  const b = await res.blob();
  return new File([b], name || rel.split('/').pop(), { type: type || b.type || '' });
};
api.withFile = async (method, rel, ...args) => rpc.call(method, [await api.file(rel), ...args]);
api.ready = true;
