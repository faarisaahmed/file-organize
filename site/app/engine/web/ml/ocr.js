// Tesseract OCR pool for the leader (docs/SPEC.md §7.1 ocr, §7.3 ocr lane, §10.7). Owner: P09.
// tesseract.js 7 (fast eng, LSTM-only core) fully self-hosted: workerPath, corePath (a directory: the worker picks
// relaxedsimd > simd > plain) and langPath all under ./vendor/tesseract/, workerBlobURL:false (tesseract's own
// classic worker is created from its URL, so the service worker's CSP header covers it), cacheMethod:'none' (the
// service worker caches the traineddata), never the jsDelivr defaults. Lifted from docs/spikes/web-ocr/site/lib/tess.js.
// Each tesseract worker is ~263 MB: 1 worker, or 2 when hardwareConcurrency >= 8; idle workers end after idleMs.
import { ERR, SiftError } from '../../contract.js';
import { TESSERACT_URL } from './paths.js';

let libPromise = null;
function lib() {
  libPromise = libPromise || import(TESSERACT_URL + 'tesseract.esm.min.js').then((m) => m.default || m);
  return libPromise;
}

export function tesseractOptions() {
  return {
    workerPath: TESSERACT_URL + 'worker.min.js', corePath: TESSERACT_URL + 'core', langPath: TESSERACT_URL + 'lang',
    gzip: true, workerBlobURL: false, cacheMethod: 'none',
    // never pass logger: undefined (tesseract.js 'm is not a function')
  };
}

const clamp01 = (v) => Math.max(0, Math.min(1, v));
const r6 = (v) => Math.round(v * 1e6) / 1e6;

/** tesseract blocks -> [{text, box:[x, y, w, h] normalised to 0..1 (top-left origin), conf 0..100}] */
export function linesOf(data, width, height) {
  const out = [];
  const W = width || 1;
  const H = height || 1;
  for (const b of (data && data.blocks) || []) {
    for (const p of b.paragraphs || []) {
      for (const l of p.lines || []) {
        const text = String(l.text || '').replace(/\s+/g, ' ').trim();
        if (!text) continue;
        const bb = l.bbox || { x0: 0, y0: 0, x1: 0, y1: 0 };
        const x = clamp01(bb.x0 / W);
        const y = clamp01(bb.y0 / H);
        out.push({ text, box: [r6(x), r6(y), r6(clamp01(bb.x1 / W) - x), r6(clamp01(bb.y1 / H) - y)], conf: Math.round(Number(l.confidence) || 0) });
      }
    }
  }
  return out;
}

/** Scale factor for OCR: small images are upscaled (up to 2x) so their long side reaches minLong (tiny text). */
export function ocrScale(width, height, { minLong = 1600, maxPixels = 16e6 } = {}) {
  const long = Math.max(width, height);
  let s = long > 0 && long < minLong ? Math.min(2, minLong / long) : 1;
  if (width * height * s * s > maxPixels) s = Math.max(Math.sqrt(maxPixels / (width * height)), Math.min(1, s));
  return s;
}

/** ImageBitmap / canvas -> PNG Blob at the OCR scale (tesseract decodes encoded images itself). */
export async function toOcrImage(image) {
  const w = image.width;
  const h = image.height;
  if (!(w > 0 && h > 0)) throw new SiftError(ERR.CORRUPT, 'empty image');
  const s = ocrScale(w, h);
  const cw = Math.max(1, Math.round(w * s));
  const ch = Math.max(1, Math.round(h * s));
  const c = new OffscreenCanvas(cw, ch);
  const g = c.getContext('2d');
  g.fillStyle = '#fff';
  g.fillRect(0, 0, cw, ch);
  g.imageSmoothingQuality = 'high';
  g.drawImage(image, 0, 0, cw, ch);
  return { blob: await c.convertToBlob({ type: 'image/png' }), width: cw, height: ch };
}

/**
 * Errors: a picture that cannot be drawn/encoded for OCR is the file's fault (E_CORRUPT, never retried). Anything that
 * goes wrong inside tesseract (worker died, WASM out of memory, runtime error) is not: E_INTERNAL, retried later.
 * @param {{size?:number, idleMs?:number, lang?:string, createWorker?:Function, prepare?:Function}} o
 *   prepare: image -> {blob, width, height} (default toOcrImage; tests inject a fake)
 */
export function createOcrPool(o = {}) {
  const size = Math.max(1, o.size || 1);
  const idleMs = o.idleMs ?? 300000;
  const lang = o.lang || 'eng';
  const all = new Set();
  const idle = [];
  const waiters = [];
  let spawning = 0;
  let closed = false;
  let peak = 0;

  async function spawn() {
    if (o.createWorker) return o.createWorker(lang);
    const T = await lib();
    return T.createWorker(lang, T.OEM.LSTM_ONLY, tesseractOptions());
  }

  function kill(w) {
    all.delete(w);
    const i = idle.indexOf(w);
    if (i >= 0) idle.splice(i, 1);
    if (w._idle) clearTimeout(w._idle);
    try { w.terminate(); } catch { /* gone */ }
  }

  async function acquire() {
    if (closed) throw new SiftError(ERR.CANCELLED, 'closed');
    const w = idle.pop();
    if (w) { clearTimeout(w._idle); return w; }
    if (all.size + spawning < size) {
      spawning++;
      try {
        const nw = await spawn();
        if (closed) { try { nw.terminate(); } catch { /* gone */ } throw new SiftError(ERR.CANCELLED, 'closed'); }
        all.add(nw);
        peak = Math.max(peak, all.size);
        return nw;
      } finally { spawning--; }
    }
    return new Promise((resolve, reject) => waiters.push({ resolve, reject }));
  }

  function release(w) {
    if (!all.has(w)) {                     // killed: let a waiter spawn a fresh one
      const next = waiters.shift();
      if (next) acquire().then(next.resolve, next.reject);
      return;
    }
    const next = waiters.shift();
    if (next) { next.resolve(w); return; }
    idle.push(w);
    if (idleMs > 0) w._idle = setTimeout(() => kill(w), idleMs);
  }

  return {
    /** @returns {Promise<{text:string, lines:{text:string, box:number[], conf:number}[]}>} */
    async recognize(image, { signal } = {}) {
      if (signal && signal.aborted) throw new SiftError(ERR.CANCELLED, 'cancelled');
      let prepared;
      try { prepared = await (o.prepare || toOcrImage)(image); } catch (e) {
        if (e instanceof SiftError) throw e;
        throw new SiftError(ERR.CORRUPT, `the picture could not be read for OCR: ${String((e && e.message) || e).slice(0, 200)}`);
      }
      const w = await acquire();
      let onAbort = null;
      try {
        const job = w.recognize(prepared.blob, {}, { text: true, blocks: true });
        const aborted = new Promise((_, reject) => {
          if (!signal) return;
          onAbort = () => { kill(w); reject(new SiftError(ERR.CANCELLED, 'cancelled')); };
          signal.addEventListener('abort', onAbort, { once: true });
        });
        const { data } = await Promise.race([job, aborted]);
        const lines = linesOf(data, prepared.width, prepared.height);
        return { text: lines.map((l) => l.text).join('\n'), lines };
      } catch (e) {
        if (e instanceof SiftError) throw e;
        kill(w);                                       // a worker that threw is not reused
        // the input is a PNG this pool encoded itself: a failure here is tesseract's (worker/WASM), not the file's
        throw new SiftError(ERR.INTERNAL, `OCR failed: ${String((e && e.message) || e).slice(0, 200)}`);
      } finally {
        if (signal && onAbort) signal.removeEventListener('abort', onAbort);
        release(w);
      }
    },
    stats() { return { workers: all.size, idle: idle.length, peak }; },
    close() {
      closed = true;
      for (const w of [...all]) kill(w);
      for (const q of waiters.splice(0)) q.reject(new SiftError(ERR.CANCELLED, 'closed'));
    },
  };
}
