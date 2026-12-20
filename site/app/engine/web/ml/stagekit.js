// Helpers shared by the browser ML stages (ocr, labels, video, speech; docs/SPEC.md §6.7, §7). Owner: P09.
import { ERR, SiftError } from '../../contract.js';

export const IMAGE_EXCLUDED_EXTS = new Set(['svg', 'svgz']);   // rasterised for previews only, never OCR'd/labelled

export const extOf = (f) => String((f && f.ext) || '').toLowerCase().replace(/^\./, '');

/** Not names-only, present (the scheduler never runs missing rows, but stay safe). */
export function eligible(f) {
  return Boolean(f) && Number(f.sensitivity || 0) === 0 && (f.status == null || f.status === 'ok');
}

export function isOcrImage(f) {
  return f.kind === 'image' && !IMAGE_EXCLUDED_EXTS.has(extOf(f));
}

/** prioritize(ids, {include:[stage]}) enqueues with args {force:true} (browser) / {forced:true} (Mac naming). */
export function forced(args) {
  return Boolean(args && typeof args === 'object' && (args.force || args.forced));
}

/** The file info the extract/ml clients expect (id/rootId/rel: the index identity, e.g. for the PDF render cache). */
export function infoOf(f) {
  const out = { name: f.name, ext: extOf(f), kind: f.kind, size: Number(f.size) || 0, mime: f.mime || null,
    duration: f.duration == null ? null : Number(f.duration) };
  if (f.id != null) out.id = f.id;
  if (f.root_id != null) out.rootId = f.root_id;
  if (f.rel_path != null) out.rel = f.rel_path;
  return out;
}

export function checkAbort(signal) {
  if (signal && signal.aborted) throw new SiftError(ERR.CANCELLED, 'cancelled');
}

/** OCR lines worth indexing: confident enough and containing a real word or number. */
export function keepLine(l, minConf = 30) {
  if (!l || !l.text) return false;
  if ((l.conf ?? 100) < minConf) return false;
  return /[\p{L}\p{N}]{2,}/u.test(l.text);
}

// raster formats the browser engine decodes (natively, or with the vendored libheif / UTIF fallbacks)
export const RASTER_EXTS = new Set(['jpg', 'jpeg', 'jpe', 'jfif', 'png', 'apng', 'gif', 'webp', 'bmp', 'ico', 'heic', 'heif',
  'avif', 'tif', 'tiff']);

/**
 * extract.decodeImage() answered null: say why, as the Mac's ocr/labels stages do (Vision load_image errors).
 *   - over limits.webImageMaxPixels (by header)   -> skip E_TOO_LARGE
 *   - a raster format without a readable header    -> E_CORRUPT, no retry (a JPEG header followed by noise)
 *   - a readable header that failed to decode      -> E_CORRUPT, retried (a fallback decoder could have failed to load)
 *   - anything else                                -> skip E_UNSUPPORTED_FORMAT
 * Before this, every null was "E_TOO_LARGE", a skip: a damaged photo was never reported as unreadable (P13 e2e).
 */
export async function undecodedResult(ctx, blob, f, maxPixels, producer) {
  let size = null;
  try { size = await ctx.extract.imageSize(blob, infoOf(f)); } catch { size = null; }
  if (size && size.width * size.height > maxPixels) return { skip: 'E_TOO_LARGE', producer };
  if (!RASTER_EXTS.has(extOf(f))) return { skip: 'E_UNSUPPORTED_FORMAT', producer };
  return { error: { code: ERR.CORRUPT, message: size ? 'image could not be decoded' : 'damaged image (no readable header)', retry: Boolean(size) }, producer };
}
