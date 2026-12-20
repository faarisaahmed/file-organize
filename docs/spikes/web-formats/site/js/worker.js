// worker.js - the format engine's Web Worker (a MODULE worker: new Worker(url, { type: 'module' })).
// Message protocol:  -> { id, op, args }     <- { id, ok:true, result } | { id, ok:false, error } | { id, progress }
// Files/Blobs are passed by reference (structured clone of a Blob is O(1)); results are plain data, Blobs or ImageBitmaps.
// Heavy libraries are imported lazily by the format modules, so starting the worker costs ~15 KB of JS + languages.json.
import { createFormats } from './formats/extract.js';

let fx = null;
const ready = (async () => {
  const res = await fetch(new URL('../shared/languages.json', import.meta.url));      // same-origin, relative: works under /file-organize/
  fx = await createFormats(await res.json());
})();

const ops = {
  async init() { await ready; return { languages: Object.keys(fx.lang.data.languages).length, limits: fx.LIMITS }; },
  async detect(file, name) { return fx.detect(file, name); },
  async extract(file, opt = {}) { const id = this.id; return fx.extract(file, { ...opt, onProgress: opt.progress ? (n, total) => postMessage({ id, progress: [n, total] }) : undefined }); },
  async detectLanguage(name, head) { return fx.lang.detect(name, head); },
  async symbols(language, text) { return fx.lang.symbols(language, text); },
  async highlight(code, hl, opt) { const { highlight } = await import('./formats/hl.js'); return highlight(code, hl, opt); },
  async thumbnail(file, det, size, key) {
    const t = await import('./formats/thumbs.js');
    det ??= await fx.detect(file);
    return key ? t.cachedThumbnail(key, file, det, size) : { blob: await t.makeThumbnail(file, det, size), cached: false };
  },
  /** one PDF page as a PNG blob (width in px): first-page preview, or a page image for the OCR stage */
  async renderPdfPage(file, page, width) {
    const { renderPdfPage } = await import('./formats/pdfx.js');
    const canvas = await renderPdfPage(file, page, { width });
    return { blob: await canvas.convertToBlob({ type: 'image/png' }), width: canvas.width, height: canvas.height };
  },
  memory() { return typeof performance.memory === 'object' ? { usedJSHeapSize: performance.memory.usedJSHeapSize, totalJSHeapSize: performance.memory.totalJSHeapSize } : null; },
  // ---- spike-only ops (benchmarks and failure injection); not part of the engine ----
  async bench(name, ...args) { const b = await import('./bench.js'); return b[name](fx, ...args); },
  hang() { for (;;) { /* simulate a parser stuck in an infinite loop */ } },
};

self.onmessage = async ({ data: { id, op, args } }) => {
  try {
    await ready;
    if (!ops[op]) throw new Error('unknown op ' + op);
    const result = await ops[op].apply({ id }, args || []);
    self.postMessage({ id, ok: true, result });
  } catch (e) {
    self.postMessage({ id, ok: false, error: String(e && e.stack ? e.stack : e) });
  }
};
