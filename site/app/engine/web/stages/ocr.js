// Browser stage 'ocr': text in images and scanned PDF pages with tesseract.js 7 fast eng (docs/SPEC.md §6.7, §7.1,
// §7.4). Owner: P09.
// Applies to images with width x height >= limits.ocrMinPixels (unknown size counts as large enough), except SVG and
// names-only files. Scanned PDF pages are never picked by applies(): the text stage enqueues 'ocr' as an override
// with tasks.args {pages:[…]} (1-based; at most limits.ocrMaxPagesPerPdf are read), rendered by extract.renderPage.
// A page whose render fails (timeout, worker crash/OOM, pdf.js missing) makes the task an E_INTERNAL error that is
// retried; the last attempt (ctx.lastAttempt) keeps the pages that rendered, and no rendered page at all stays an error.
// Images are decoded by extract.decodeImage (EXIF-rotated; refused over limits.webImageMaxPixels -> E_TOO_LARGE; a
// damaged image -> E_CORRUPT, see stagekit.undecodedResult).
// Output (same layout as the Mac): doc.ocr, one line per OCR line ('\n', a blank line between pages) +
// segments.ocr {char_start, char_end, box:[x, y, w, h] normalised top-left[, page]}; offsets in code points.
// Priority: 2 for screenshots (cats bit 1), PNGs and PDF pages; 4 for camera photos and other images.
import { ERR } from '../../contract.js';
import { K } from '../ml/limits.js';
import { linesToDoc } from '../ml/docs.js';
import { eligible, isOcrImage, extOf, infoOf, checkAbort, keepLine, undecodedResult } from '../ml/stagekit.js';

const PRODUCER = 'tesseract.js-7-fast-eng';
const PAGE_WIDTH = 2000;            // rendered page width for OCR (the Mac renders ~2200 px on the long side)
const IMAGE_MAX_SIDE = 4096;

export function pageList(pages, nPages) {
  const cap = K.limits.ocrMaxPagesPerPdf;
  const n = Number(nPages) > 0 ? Number(nPages) : Infinity;
  let out;
  if (Array.isArray(pages) && pages.length) {
    out = [...new Set(pages.map(Number).filter((p) => Number.isInteger(p) && p >= 1 && p <= n))].sort((a, b) => a - b);
  } else if (Number.isFinite(n)) {
    out = Array.from({ length: Math.min(n, cap) }, (_, i) => i + 1);
  } else out = [1];
  return out.slice(0, cap);
}

export const stage = {
  name: 'ocr', lane: 'ocr', version: K.stageVersions.ocr, priority: K.priorities.ocrPhotos,
  requires: ['meta'], needsModel: null,
  applies(file) {
    if (!eligible(file) || !isOcrImage(file)) return false;
    if (file.width && file.height) return Number(file.width) * Number(file.height) >= K.limits.ocrMinPixels;
    return true;
  },
  priorityFor(file) {
    if (file.kind !== 'image') return K.priorities.ocrScreens;          // scanned PDF pages (override path)
    if (file.camera) return K.priorities.ocrPhotos;
    if ((Number(file.cats || 0) & 1) || extOf(file) === 'png') return K.priorities.ocrScreens;
    return K.priorities.ocrPhotos;
  },
  cost(file) { return file.kind === 'image' ? 1 : Math.max(1, Math.min(Number(file.pages) || 1, K.limits.ocrMaxPagesPerPdf)); },
  timeoutMs(file) {
    const per = K.timeouts.ocrSecWeb * 1000;
    if (file.kind === 'image') return per;
    const n = Math.min(Number(file.pages) || 1, K.limits.ocrMaxPagesPerPdf);
    return per * Math.max(1, n) + per;
  },
  async run(file, ctx, args) {
    const pages = args && Array.isArray(args.pages) ? args.pages : null;
    const info = infoOf(file);
    const blob = await ctx.getFile();
    const groups = [];
    if (file.kind !== 'image') {
      const list = pageList(pages, file.pages);
      const failed = [];
      for (const p of list) {
        checkAbort(ctx.signal);
        const r = await ctx.extract.renderPage(blob, info, p, PAGE_WIDTH);
        // null: the render timed out, the extract worker crashed or ran out of memory, or pdf.js did not load
        if (!r || !r.bytes) { failed.push(p); continue; }
        const bmp = await createImageBitmap(new Blob([r.bytes], { type: r.mime || 'image/png' }));
        try {
          const res = await ctx.ml.ocr(bmp, { lang: 'eng', signal: ctx.signal });
          groups.push({ page: p, lines: (res.lines || []).filter((l) => keepLine(l)) });
        } finally { bmp.close(); }
      }
      // pages that could not be rendered are never silently dropped: the task is retried (with backoff), and only
      // the last attempt keeps the pages that did render (ctx.lastAttempt); no page at all is always an error
      if (failed.length && (failed.length === list.length || !ctx.lastAttempt)) {
        return { error: { code: ERR.INTERNAL, message: `${failed.length} of ${list.length} pages could not be rendered for OCR`, retry: true },
          producer: PRODUCER };
      }
    } else {
      if (file.width && file.height && Number(file.width) * Number(file.height) > K.limits.webImageMaxPixels) {
        return { skip: 'E_TOO_LARGE', producer: PRODUCER };
      }
      const bmp = await ctx.extract.decodeImage(blob, info, IMAGE_MAX_SIDE);
      if (!bmp) return undecodedResult(ctx, blob, file, K.limits.webImageMaxPixels, PRODUCER);
      try {
        if (bmp.width * bmp.height < 64) return { doc: { ocr: '' }, segments: { ocr: [] }, offsets: 'cp', producer: PRODUCER };
        checkAbort(ctx.signal);
        const res = await ctx.ml.ocr(bmp, { lang: 'eng', signal: ctx.signal });
        groups.push({ page: null, lines: (res.lines || []).filter((l) => keepLine(l)) });
      } finally { if (typeof bmp.close === 'function') bmp.close(); }
    }
    const { text, rows } = linesToDoc(groups);
    return { doc: { ocr: text }, segments: { ocr: rows }, offsets: 'cp', producer: PRODUCER };
  },
};
