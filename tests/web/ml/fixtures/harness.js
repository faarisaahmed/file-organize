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
/** Synthetic test pictures (no real photos can be committed): 'chart' (bar chart), 'barcode', 'sunset'. */
api.picture = async (kind) => {
  const c = new OffscreenCanvas(640, 480);
  const g = c.getContext('2d');
  if (kind === 'chart') {
    g.fillStyle = '#fff'; g.fillRect(0, 0, 640, 480);
    g.strokeStyle = '#000'; g.lineWidth = 3; g.beginPath(); g.moveTo(60, 20); g.lineTo(60, 420); g.lineTo(620, 420); g.stroke();
    const vals = [120, 260, 180, 340, 220, 300];
    const cols = ['#4472c4', '#ed7d31', '#a5a5a5', '#ffc000', '#5b9bd5', '#70ad47'];
    vals.forEach((v, i) => { g.fillStyle = cols[i]; g.fillRect(90 + i * 88, 420 - v, 60, v); });
    g.fillStyle = '#000'; g.font = '20px sans-serif';
    ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun'].forEach((m, i) => g.fillText(m, 100 + i * 88, 450));
    g.font = 'bold 24px sans-serif'; g.fillText('Monthly sales', 240, 40);
  } else if (kind === 'barcode') {
    g.fillStyle = '#fff'; g.fillRect(0, 0, 640, 480);
    let x = 60; let seed = 7;
    while (x < 580) { seed = (seed * 1103515245 + 12345) & 0x7fffffff; const w = 2 + (seed % 4) * 2; if ((seed >> 4) & 1) { g.fillStyle = '#000'; g.fillRect(x, 120, w, 220); } x += w; }
    g.fillStyle = '#000'; g.font = '28px monospace'; g.fillText('5 901234 123457', 170, 380);
  } else {
    const sky = g.createLinearGradient(0, 0, 0, 480);
    sky.addColorStop(0, '#2b1055'); sky.addColorStop(0.45, '#d4418e'); sky.addColorStop(0.7, '#ff8c42'); sky.addColorStop(1, '#ffd166');
    g.fillStyle = sky; g.fillRect(0, 0, 640, 480);
    g.fillStyle = '#fff3b0'; g.beginPath(); g.arc(320, 330, 70, 0, Math.PI * 2); g.fill();
    g.fillStyle = '#1b1b3a'; g.fillRect(0, 350, 640, 130);
    g.fillStyle = 'rgba(255,200,120,0.5)'; for (let i = 0; i < 8; i++) g.fillRect(250 + i * 3, 360 + i * 14, 140 - i * 6, 4);
  }
  const b = await c.convertToBlob({ type: 'image/png' });
  const f = new File([b], `${kind}.png`, { type: 'image/png' });
  blobs.set(`${kind}.png`, f);
  return f.size;
};
api.ready = true;
