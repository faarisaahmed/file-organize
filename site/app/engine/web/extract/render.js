// render.js (P08) - on-demand thumbnails and PDF page renders in the extract worker (docs/SPEC.md §7.1 "Rendering is
// not a stage", decision 23). P07's engine/web/render.js caches the results in thumbs.db; nothing here is cached
// except the last opened PDF document for a few seconds (page-by-page previews and OCR page renders reuse it). That
// document is keyed by the file's index identity (info.id, else info.rootId + info.rel) plus size and lastModified:
// two different PDFs with the same name, size and mtime in different folders never share it. A caller that passes
// no identity gets a fresh document every time (never a cached one).
// Lifted from docs/spikes/web-formats/site/js/formats/thumbs.js (Cache Storage removed: thumbs.db is the cache).
//
//   const r = createRenderer(formats)
//   await r.thumb(file, info, size)          -> {mime, bytes} | null   longer side <= size; image (EXIF-rotated; HEIC/TIFF
//        via lazy decoders), PDF / Illustrator first page, audio cover art, OOXML/ODF docProps thumbnail, iWork preview,
//        EPUB cover. null for video (P07 asks ml.frameAt), SVG (workers cannot rasterise it), and anything else.
//   await r.page(file, info, page, width)    -> {mime, bytes} | null   1-based PDF page at `width` px (null if no such page)
// Output is WebP, or JPEG where OffscreenCanvas cannot encode WebP (WebKit). Images over limits.webImageMaxPixels
// are never decoded (null).
import { decodeToBitmap, encodeCanvas, bitmapToCanvas, imageHeader } from './image.js';

const PDF_KEEP_MS = 15000;

export function createRenderer(formats, { maxPixels = 100000000 } = {}) {
  let cached = null;           // {key, doc: Promise<PDFDocumentProxy>, timer}
  let anon = 0;

  function keyOf(file, info) {
    const tail = `${file.size}|${file.lastModified || 0}|${file.name || ''}`;
    if (info && info.id != null) return `id:${info.id}|${tail}`;
    if (info && info.rootId != null && info.rel != null) return `rel:${info.rootId}|${info.rel}|${tail}`;
    return `anon:${++anon}`;                     // no identity: never matches a cached document
  }
  async function pdfDoc(file, info) {
    const { openPdf } = await import('./formats/pdfx.js');
    const key = keyOf(file, info);
    if (cached && cached.key === key) {
      clearTimeout(cached.timer);
      cached.timer = setTimeout(dropPdf, PDF_KEEP_MS);
      return cached.doc;
    }
    dropPdf();
    const doc = openPdf(file);
    cached = { key, doc, timer: setTimeout(dropPdf, PDF_KEEP_MS) };
    doc.catch(() => { if (cached && cached.doc === doc) { clearTimeout(cached.timer); cached = null; } });
    return doc;
  }
  function dropPdf() {
    if (!cached) return;
    const c = cached;
    cached = null;
    clearTimeout(c.timer);
    c.doc.then((d) => d.loadingTask.destroy()).catch(() => {});
  }

  async function pdfPage(file, info, n, { width, maxSide }) {
    const doc = await pdfDoc(file, info);
    if (!(n >= 1 && n <= doc.numPages)) return null;
    const page = await doc.getPage(n);
    try {
      const base = page.getViewport({ scale: 1 });
      const scale = maxSide ? maxSide / Math.max(base.width, base.height) : width / base.width;
      const viewport = page.getViewport({ scale: Math.min(scale, 8) });
      const w = Math.max(1, Math.ceil(viewport.width)), h = Math.max(1, Math.ceil(viewport.height));
      if (w * h > maxPixels) return null;
      const canvas = new OffscreenCanvas(w, h);
      const ctx = canvas.getContext('2d');
      await page.render({ canvasContext: ctx, canvas, viewport, background: '#ffffff' }).promise;
      return canvas;
    } finally { page.cleanup(); }
  }

  async function fromBlob(blob, size) {
    const bmp = await decodeToBitmap(blob, { maxSide: size, maxPixels });
    if (!bmp) return null;
    const c = bitmapToCanvas(bmp);
    bmp.close();
    return c;
  }

  async function thumb(file, info = {}, size = 256) {
    size = Math.max(16, Math.min(2048, Number(size) || 256));
    const det = await formats.detect(file, (info && info.name) || file.name || '');
    const kind = det.kind;
    let canvas = null, embedded = null;
    if (kind === 'video') return null;                                       // frames come from the video worker (P09)
    if (kind === 'image') {
      if (det.mime === 'image/svg+xml' || det.ext === 'svg' || det.ext === 'svgz') return null;
      canvas = await fromBlob(file, size);
    } else if (kind === 'pdf' || (det.mime === 'application/pdf')) {
      canvas = await pdfPage(file, info, 1, { maxSide: size });
    } else if (kind === 'audio') {
      try {
        const { audioMeta } = await import('./formats/media.js');
        embedded = (await audioMeta(file, det.mime)).picture;
      } catch { embedded = null; }
    } else if (det.container === 'zip') {
      const ext = det.magicExt || (det.ext ? '.' + det.ext : '');
      if (['.pages', '.numbers', '.key'].includes(ext)) {
        const { iworkPreview } = await import('./formats/iwork.js');
        try { embedded = await iworkPreview(file); } catch { embedded = null; }
      } else {
        const { openZip } = await import('./formats/zip.js');
        try {
          const zip = await openZip(file);
          const name = ['docProps/thumbnail.jpeg', 'docProps/thumbnail.jpg', 'docProps/thumbnail.png', 'Thumbnails/thumbnail.png'].find((n) => zip.has(n))
            || zip.entries.map((e) => e.name).find((n) => /(^|\/)cover[^/]*\.(jpe?g|png)$/i.test(n));
          if (name) embedded = new Blob([await zip.bytes(name, 16 << 20)]);
        } catch { embedded = null; }
      }
    }
    if (embedded && !canvas) {
      const h = await imageHeader(embedded);
      if (h && h.format !== 'svg') canvas = await fromBlob(embedded, size);
    }
    return canvas ? encodeCanvas(canvas, 0.8) : null;
  }

  async function page(file, info = {}, n = 1, width = 1200) {
    width = Math.max(16, Math.min(4096, Number(width) || 1200));
    const det = await formats.detect(file, (info && info.name) || file.name || '');
    if (!(det.kind === 'pdf' || det.mime === 'application/pdf')) return null;
    const canvas = await pdfPage(file, info, Number(n), { width });
    return canvas ? encodeCanvas(canvas, 0.9) : null;
  }

  return { thumb, page, close: dropPdf };
}
