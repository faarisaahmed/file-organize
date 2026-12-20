// P09 test worker: the real MlClient (site/app/engine/web/ml/client.js) and the real ML stages, driven over rpc.js by
// harness.js. Stands in for the leader: same spawnWorker, same host shape ({call(method, params, opts)}), and a
// minimal extract shim (decodeImage via createImageBitmap; renderPage returns the given image's bytes as "the page")
// so the stages run without P08's extract worker.
import { createRpc, withTransfer } from '../engine/rpc.js';
import { spawnWorker } from '../engine/web/worker-boot.js';
import { createMlClient } from '../engine/web/ml/client.js';
import { stagesByName } from '../engine/web/stages/index.js';

let rpc = null;
let ml = null;
let cfg = {};
const host = { call: (method, params, opts) => rpc.call(method, [params], opts || {}) };

function client() {
  if (!ml) {
    const { fakeQuota, pageImage, ...opts } = cfg;
    if (fakeQuota != null) opts.storage = { estimate: async () => ({ quota: fakeQuota, usage: 0 }) };
    ml = createMlClient({ spawnWorker, host, modelUrl: (id) => new URL(`../models/${id}/`, import.meta.url).href, settings: {}, ...opts });
    ml.on('models', (s) => rpc.emit('ml', { type: 'models', id: s.id, state: s.state, received: s.received ?? null, error: s.error ?? null, downloadBytes: s.downloadBytes }));
    ml.on('modelReady', (id) => rpc.emit('ml', { type: 'modelReady', id }));
  }
  return ml;
}

const extractShim = {
  async decodeImage(file, info, maxSide) {
    const probe = await createImageBitmap(file);
    const s = Math.min(1, (maxSide || 4096) / Math.max(probe.width, probe.height));
    if (s >= 1) return probe;
    const out = await createImageBitmap(probe, { resizeWidth: Math.round(probe.width * s), resizeHeight: Math.round(probe.height * s), resizeQuality: 'high' });
    probe.close();
    return out;
  },
  async renderPage(file, info, page, width) {
    if (!cfg.pageImage) return null;
    const bytes = new Uint8Array(await cfg.pageImage.arrayBuffer());
    return { mime: cfg.pageImage.type || 'image/png', bytes };
  },
  async imageSize(file) { const b = await createImageBitmap(file); const r = { width: b.width, height: b.height }; b.close(); return r; },
};

const handlers = {
  async configure([c]) {
    if (ml) { ml.close(); ml = null; }
    cfg = c || {};
    client();
    return true;
  },
  async ready() { await client().ready(); return client().listModels(); },
  listModels() { return client().listModels(); },
  isReady([id]) { return client().isReady(id); },
  async download([ids]) { await client().downloadModels(ids); return client().listModels(); },
  async startDownload([ids]) { const { done } = await client().startDownload(ids); done.catch(() => {}); return true; },
  async cancelDownload([id]) { await client().cancelDownload(id); return true; },
  async removeModel([id]) { await client().removeModel(id); return true; },
  async ocrFile([file]) { return client().ocr(await createImageBitmap(file), { lang: 'eng' }); },
  async labelsFile([file]) { return client().labels(await createImageBitmap(file)); },
  async transcribe([file, info, opts = {}]) {
    const ac = new AbortController();
    if (opts.abortAfterMs) setTimeout(() => ac.abort(), opts.abortAfterMs);
    const t0 = Date.now();
    const r = await client().transcribe(file, info || {}, { signal: ac.signal, maxSec: opts.maxSec });
    return { ...r, ms: Date.now() - t0 };
  },
  async videoText([file, info, opts = {}]) { return client().videoText(file, info || {}, opts); },
  async frameAt([file, t, width]) {
    const r = await client().frameAt(file, {}, t, width);
    if (!r) return null;
    const bmp = await createImageBitmap(new Blob([r.bytes], { type: r.mime }));
    const out = { mime: r.mime, size: r.bytes.length, width: bmp.width, height: bmp.height };
    bmp.close();
    return out;
  },
  async posterFrame([file, width]) {
    const r = await client().posterFrame(file, {}, width);
    if (!r) return null;
    const bmp = await createImageBitmap(new Blob([r.bytes], { type: r.mime }));
    // grey standard deviation of the frame (0 = one colour): what a thumbnail tile shows
    const c = new OffscreenCanvas(160, 90);
    const ctx = c.getContext('2d');
    ctx.drawImage(bmp, 0, 0, 160, 90);
    const d = ctx.getImageData(0, 0, 160, 90).data;
    let sum = 0; let sq = 0;
    for (let i = 0; i < d.length; i += 4) { const g = (d[i] * 77 + d[i + 1] * 150 + d[i + 2] * 29) >> 8; sum += g; sq += g * g; }
    const n = d.length / 4;
    const out = { mime: r.mime, t: r.t, width: bmp.width, height: bmp.height, std: Math.sqrt(Math.max(0, sq / n - (sum / n) ** 2)) };
    bmp.close();
    return out;
  },
  async runStage([name, row, file, args, settings, pageImage]) {
    const s = stagesByName[name];
    if (pageImage) cfg.pageImage = pageImage;
    const ac = new AbortController();
    const ctx = { getFile: async () => file, extract: extractShim, ml: client(), host, settings: settings || {}, signal: ac.signal, modelUrl: () => null };
    const applies = s.applies(row);
    const result = await s.run(row, ctx, args || null);
    return { applies, priority: s.priorityFor(row), timeoutMs: s.timeoutMs(row), result };
  },
  debug() { return client()._debug(); },
  async cacheTamper([url]) {
    const c = await caches.open('sift-models-v1');
    const key = new URL(url, import.meta.url).href;
    const res = await c.match(key);
    if (!res) return false;
    const b = new Uint8Array(await res.arrayBuffer());
    b[b.length >> 1] ^= 0xff;
    await c.put(key, new Response(b));
    return true;
  },
  async cachePut([url, text]) { const c = await caches.open('sift-models-v1'); await c.put(new URL(url, import.meta.url).href, new Response(text)); return true; },
  async cacheKeys() { const c = await caches.open('sift-models-v1'); return (await c.keys()).map((r) => r.url); },
  async fetchStatus([url, headers]) { try { const r = await fetch(new URL(url, import.meta.url).href, { headers: headers || {} }); await r.arrayBuffer(); return r.status; } catch (e) { return String(e); } },
  async inShellCache([url]) { return Boolean(await caches.match(new URL(url, import.meta.url).href)); },
  close() { if (ml) { ml.close(); ml = null; } return true; },
};

rpc = createRpc(self, handlers);
void withTransfer;
