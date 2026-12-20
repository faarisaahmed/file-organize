// pdfx.js (P08; lifted from docs/spikes/web-formats) - PDF text + page rendering with pdf.js, running ENTIRELY INSIDE OUR OWN WORKER.
//
// How (this is the part that is easy to get wrong):
//  * We import pdf.min.mjs in the worker AND import pdf.worker.min.mjs into the same global scope
//    (globalThis.pdfjsWorker = ...).  pdf.js then uses its "fake worker" path: parser and API share our worker thread.
//    No nested Worker, no workerSrc, nothing to configure per browser, and the UI thread is never involved.
//  * Every asset URL is same-origin and relative to this module (works under the /file-organize/ sub-path):
//    cMapUrl (CJK encodings), standardFontDataUrl (the 14 base fonts), wasmUrl (JPEG2000/JBIG2/colour), iccUrl.
//    If you leave these out pdf.js does NOT fall back to a CDN - CJK text is silently garbled / pages render without glyphs.
//  * There is no `document` in a worker: pass useWorkerFetch (pdf.js' default expression dereferences document.baseURI),
//    an OffscreenCanvas-based CanvasFactory, a no-op FilterFactory, and disableFontFace:true (glyphs are drawn as paths).
//  * The PDF is read through a PDFDataRangeTransport backed by Blob.slice(): a 500 MB PDF is never loaded whole.
const V = new URL('../../../../vendor/pdfjs/', import.meta.url).href;
let lib = null;
async function pdfjs() {
  if (!lib) {
    globalThis.pdfjsWorker = await import('../../../../vendor/pdfjs/pdf.worker.min.mjs');
    lib = await import('../../../../vendor/pdfjs/pdf.min.mjs');
  }
  return lib;
}

class OffscreenCanvasFactory {
  constructor() {}
  create(width, height) { const canvas = new OffscreenCanvas(Math.max(1, width), Math.max(1, height)); return { canvas, context: canvas.getContext('2d', { willReadFrequently: false }) }; }
  reset(cc, width, height) { cc.canvas.width = width; cc.canvas.height = height; }
  destroy(cc) { if (cc.canvas) { cc.canvas.width = 0; cc.canvas.height = 0; } cc.canvas = null; cc.context = null; }
  getNoAlphaContext(canvas) { return canvas.getContext('2d', { alpha: false }); }     // pdf.js 6 calls this on the factory
}
class NoFilterFactory {
  constructor() {}
  addFilter() { return 'none'; } addHCMFilter() { return 'none'; } addAlphaFilter() { return 'none'; } addLuminosityFilter() { return 'none'; }
  addKnockoutFilter() { return 'none'; } addHighlightHCMFilter() { return 'none'; } addSelectionHCMFilter() { return 'none'; } addSelectionFilter() { return 'none'; }
  createSelectionStyle() { return null; } destroy() {}
}

export class PdfError extends Error { constructor(msg, code) { super(msg); this.code = code; } }

/** open a PDF from a Blob.  Returns the pdf.js document proxy; call doc.loadingTask.destroy() when done (pdf.js 6 API). */
export async function openPdf(blob, { password } = {}) {
  const pdf = await pdfjs();
  const INITIAL = Math.min(blob.size, 256 << 10);
  const initial = new Uint8Array(await blob.slice(0, INITIAL).arrayBuffer());
  class BlobRange extends pdf.PDFDataRangeTransport {
    requestDataRange(begin, end) { blob.slice(begin, end).arrayBuffer().then((b) => this.onDataRange(begin, new Uint8Array(b))); }
    abort() {}
  }
  const whole = blob.size <= (8 << 20);                       // small files: just hand over the bytes (fewer round trips)
  const task = pdf.getDocument({
    ...(whole ? { data: new Uint8Array(await blob.arrayBuffer()) } : { range: new BlobRange(blob.size, initial), disableAutoFetch: true, disableStream: true }),
    password,
    cMapUrl: V + 'cmaps/', cMapPacked: true,
    standardFontDataUrl: V + 'standard_fonts/',
    wasmUrl: V + 'wasm/',
    iccUrl: V + 'iccs/',
    useWorkerFetch: true,              // fetch cMaps/fonts with fetch() from this worker (same-origin); MUST be explicit off the main thread
    useSystemFonts: false,
    disableFontFace: true,             // no document.fonts in a worker: render glyphs from the font program instead
    isOffscreenCanvasSupported: true,
    CanvasFactory: OffscreenCanvasFactory,
    FilterFactory: NoFilterFactory,
    enableXfa: false,
    isEvalSupported: false,          // the CSP has no unsafe-eval; never probe it
    stopAtErrors: false,
    verbosity: 0,
  });
  try { return await task.promise; } catch (e) {
    if (e && e.name === 'PasswordException') throw new PdfError('PDF is password-protected', 'encrypted');
    throw new PdfError(`cannot open PDF: ${e && e.message ? e.message : e}`, 'corrupt');
  }
}

/** join pdf.js text items into lines (items carry hasEOL; a big horizontal gap on one line means a column break) */
function itemsToText(items) {
  let s = '', lastEnd = null, lastY = null;
  for (const it of items) {
    if (it.str === undefined) continue;
    const x = it.transform[4], y = it.transform[5];
    if (s && lastY !== null && Math.abs(y - lastY) < 1 && lastEnd !== null && x - lastEnd > Math.max(2, (it.height || 10) * 0.25) && !s.endsWith(' ') && !it.str.startsWith(' ')) s += ' ';
    s += it.str;
    if (it.hasEOL) s += '\n';
    lastEnd = x + it.width; lastY = y;
  }
  return s.replace(/[ \t]+\n/g, '\n').trim();
}

/**
 * Text of every page.  A page with (almost) no text layer is reported in `ocrPages` so the OCR stage can rasterise it.
 * @param {Blob} blob
 * @param {{maxPages?:number, maxChars?:number, deadline?:number, onPage?:(n:number,total:number)=>void}} opt
 */
export async function extractPdf(blob, { maxPages = 5000, maxChars = 16 << 20, deadline = Infinity, onPage, password } = {}) {
  const doc = await openPdf(blob, { password });
  try {
    const total = doc.numPages, pages = [], ocrPages = [];
    let chars = 0, truncated = false;
    for (let n = 1; n <= total; n++) {
      if (n > maxPages || chars > maxChars || performance.now() > deadline) { truncated = true; break; }
      const page = await doc.getPage(n);
      const tc = await page.getTextContent({ includeMarkedContent: false, disableNormalization: false });
      const text = itemsToText(tc.items);
      pages.push(text); chars += text.length;
      if (text.replace(/\s+/g, '').length < 16) ocrPages.push(n);          // scanned page (or genuinely blank - OCR will find nothing)
      page.cleanup();
      if (onPage) onPage(n, total);
    }
    let info = {};
    try { const md = await doc.getMetadata(); info = md.info || {}; } catch { /* optional */ }
    const meta = { pages: total };
    for (const [k, v] of [['title', info.Title], ['author', info.Author], ['subject', info.Subject], ['keywords', info.Keywords], ['creator', info.Creator], ['producer', info.Producer]]) if (v && String(v).trim()) meta[k] = String(v).trim();
    return { text: pages.join('\n\f\n'), pages, title: meta.title || null, meta, ocrPages, needsOcr: ocrPages.length > 0, truncated };
  } finally { await doc.loadingTask.destroy(); }
}

/** render one page to an OffscreenCanvas.  `width` = target pixel width (thumbnail: 256, OCR: ~1500-2000 for A4). */
export async function renderPdfPage(blob, pageNumber = 1, { width = 256, background = '#fff', doc: given } = {}) {
  const doc = given || await openPdf(blob);
  try {
    const page = await doc.getPage(pageNumber);
    const base = page.getViewport({ scale: 1 });
    const viewport = page.getViewport({ scale: width / base.width });
    const canvas = new OffscreenCanvas(Math.ceil(viewport.width), Math.ceil(viewport.height));
    const ctx = canvas.getContext('2d');
    await page.render({ canvasContext: ctx, canvas, viewport, background }).promise;
    page.cleanup();
    return canvas;
  } finally { if (!given) await doc.loadingTask.destroy(); }
}
