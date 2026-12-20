// P09 test harness page (tests/web/ml): registers the app's real service worker (COOP/COEP, model rule), then runs
// the real MlClient inside a blob-bootstrapped worker (mlhost.js) - the same topology as the leader - and serves it
// the real page-side host handlers (host.js: decodeAudio for Web Audio). Copied into the test build at
// app/__p09__/ by tests/web/ml/_setup.mjs. Never part of the shipped app.
import { spawnWorker } from '../engine/web/worker-boot.js';
import { createRpc } from '../engine/rpc.js';
import { hostHandlers, decodeAudio } from '../engine/web/host.js';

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
const blobs = new Map();              // fixtures stay available when the test blocks the network
api.file = async (rel, name, type) => {
  let b = blobs.get(rel);
  if (!b) {
    const res = await fetch('./fx/' + rel.split('/').map(encodeURIComponent).join('/'));
    if (!res.ok) throw new Error(`fixture ${rel}: HTTP ${res.status}`);
    b = await res.blob();
    blobs.set(rel, b);
  }
  return new File([b], name || rel.split('/').pop(), { type: type || b.type || '' });
};
/** A long 16 kHz mono 16-bit WAV: the given fixture's speech placed at each offset (s), silence elsewhere. */
api.longWav = async (rel, offsets, totalSec) => {
  const a = await decodeAudio({ file: await api.file(rel) });
  const pcm = a.samples;
  const n = Math.round(totalSec * 16000);
  const out = new Int16Array(n);
  for (const off of offsets) {
    const at = Math.round(off * 16000);
    for (let i = 0; i < pcm.length && at + i < n; i++) out[at + i] = Math.max(-32768, Math.min(32767, Math.round(pcm[i] * 32767)));
  }
  const head = new DataView(new ArrayBuffer(44));
  const str = (o, t) => { for (let i = 0; i < t.length; i++) head.setUint8(o + i, t.charCodeAt(i)); };
  str(0, 'RIFF'); head.setUint32(4, 36 + n * 2, true); str(8, 'WAVE'); str(12, 'fmt '); head.setUint32(16, 16, true);
  head.setUint16(20, 1, true); head.setUint16(22, 1, true); head.setUint32(24, 16000, true); head.setUint32(28, 32000, true);
  head.setUint16(32, 2, true); head.setUint16(34, 16, true); str(36, 'data'); head.setUint32(40, n * 2, true);
  const f = new File([head.buffer, out.buffer], 'long.wav', { type: 'audio/wav' });
  blobs.set('long.wav', f);
  return f.size;
};
api.withFile = async (method, rel, ...args) => rpc.call(method, [await api.file(rel), ...args]);
api.ready = true;
