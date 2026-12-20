// Grid tile fit (docs/SPEC.md §3.5 grid tiles). Owner: P11.
//
// Grid tiles are 160 x 150 px and photos fill them (object-fit: cover). Text-heavy pictures (screenshots, photos or
// scans of documents and cards) lose the text at the left and right edges that way, so they are fitted inside the
// tile instead (contain, on the tile background). Pure functions; results.js / preview/_common.js apply them.
//
//   tileFit(hit) -> 'contain' | 'cover' | 'auto'
//     contain: documents (pdf, presentation, ...), pictures whose match is text in the picture (OCR reasons),
//              screenshots by name, videos whose match is text on screen
//     cover:   anything else that is not a picture or a video
//     auto:    other pictures and videos: decided from the loaded thumbnail (the video's poster) with plainEdges(),
//              so a screen recording's poster (text on a plain window) is not cut at the edges either
//   plainEdges(rgba, w, h) -> boolean
//     true when the picture's outer ring is one plain, unsaturated colour (paper, a window or page background,
//     a card on a plain table): a document-like picture. Photos have varied or coloured edges.
import { isScreenshotName } from '../engine/core/categories.js';

const TEXT_REASONS = new Set(['photo_text', 'screenshot_text', 'scan_page', 'video_text']);
const DOC_KINDS = new Set(['pdf', 'presentation', 'document', 'spreadsheet', 'ebook']);
export const EDGE_RING = 2;                 // px of a 32 x 32 sample
export const EDGE_MAX_STD = 14;             // grey levels (0-255)
export const EDGE_MAX_CHROMA = 28;          // mean max(r,g,b) - min(r,g,b) (0-255)
export const SAMPLE = 32;

/** @param {{kind:string, name?:string, reason?:{kind:string}|null}} hit */
export function tileFit(hit) {
  if (!hit) return 'cover';
  if (DOC_KINDS.has(hit.kind)) return 'contain';
  if (hit.kind !== 'image' && hit.kind !== 'video') return 'cover';
  if (hit.reason && TEXT_REASONS.has(hit.reason.kind)) return 'contain';
  if (hit.kind === 'video') return 'auto';
  if (isScreenshotName(hit.name)) return 'contain';
  return 'auto';
}

/** @param {Uint8ClampedArray|Uint8Array} rgba @param {number} w @param {number} h */
export function plainEdges(rgba, w, h) {
  const ring = Math.max(1, Math.min(EDGE_RING, Math.floor(Math.min(w, h) / 4)));
  let n = 0; let sum = 0; let sq = 0; let chroma = 0; let clear = 0;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      if (x >= ring && x < w - ring && y >= ring && y < h - ring) continue;
      const i = (y * w + x) * 4;
      if (rgba[i + 3] < 16) { clear++; continue; }          // transparent edge (a logo, a cut-out): plain
      const r = rgba[i]; const g = rgba[i + 1]; const b = rgba[i + 2];
      const grey = (r * 77 + g * 150 + b * 29) >> 8;
      sum += grey; sq += grey * grey; n++;
      chroma += Math.max(r, g, b) - Math.min(r, g, b);
    }
  }
  if (!n) return clear > 0;
  const mean = sum / n;
  const std = Math.sqrt(Math.max(0, sq / n - mean * mean));
  return std <= EDGE_MAX_STD && chroma / n <= EDGE_MAX_CHROMA;
}

/** Sample a loaded <img> (32 x 32) and decide; false when it cannot be read (cover stays). */
export function imageHasPlainEdges(img) {
  try {
    const c = document.createElement('canvas');
    c.width = SAMPLE; c.height = SAMPLE;
    const ctx = c.getContext('2d', { willReadFrequently: true });
    ctx.drawImage(img, 0, 0, SAMPLE, SAMPLE);
    return plainEdges(ctx.getImageData(0, 0, SAMPLE, SAMPLE).data, SAMPLE, SAMPLE);
  } catch { return false; }
}
