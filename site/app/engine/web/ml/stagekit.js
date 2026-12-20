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
