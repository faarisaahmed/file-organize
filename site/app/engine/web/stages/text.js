// Browser stage 'text' (P08): text extraction in the extract worker, ExtractedJS -> StageResult (docs/SPEC.md §6.7,
// §7.1). Mirrors the Mac's sift/stages/text.py to_result (P03):
//   text -> doc.content          symbols -> doc.symbols        metaText -> doc.meta      embeddedTitle -> files.embedded_title
//   symbolDefs -> segments.symbol {char_start, char_end, line, symbol}      pages -> segments.content {page}
//   cues -> doc.transcript + segments.transcript {t_start, t_end} + files.subtitles = 1 (.srt/.vtt and the like)
//   ocrPages -> enqueue {ocr: priorities.ocrScreens} + enqueue_args {ocr: {pages}}  (scanned PDF pages, <= 200)
//   fields -> files (pages, width, height, duration, taken_at, ...)
// Offsets from the worker are code points: the result says offsets: 'cp' (P07 writer). A private key block in the
// text is handled by the writer (§7.7). E_UNSUPPORTED_FORMAT -> skip; E_ENCRYPTED / E_CORRUPT fail without retry;
// E_TIMEOUT / E_IO retry. Constants mirror shared/constants.json (tests/web/formats checks they match).
import { isIncluded, sniffGenerated } from '../../core/exclusions.js';
import { TEXT_STAGE_KINDS, cuesToTranscript, errorResult, infoOf } from './meta.js';

export const K = Object.freeze({ textSec: 30, maxChars: 2000000, ocrMaxPagesPerPdf: 200, priorityOcrScreens: 2 });
const FIELDS = ['pages', 'width', 'height', 'duration', 'taken_at', 'gps', 'camera', 'audio_tags', 'subtitles'];
const RETRY = new Set(['E_TIMEOUT', 'E_IO', 'E_INTERNAL', 'E_CANCELLED']);
const clean = (s) => String(s == null ? '' : s).replace(/[\x00\x02\x03]/g, ' ');

/** ExtractedJS -> StageResult (exported for tests) */
export function toResult(ex, ext = '') {
  const text = clean(ex.text);
  const n = [...text].length;
  const doc = { content: text, symbols: clean(ex.symbols), meta: clean(ex.metaText) };
  const files = { embedded_title: clean(ex.embeddedTitle).trim() || null };
  for (const [k, v] of Object.entries(ex.fields || {})) if (FIELDS.includes(k) && v != null) files[k] = v;
  const segments = { content: [], symbol: [] };
  for (const p of ex.pages || []) {
    if (p.charStart >= 0 && p.charStart < p.charEnd && p.charEnd <= n) {
      segments.content.push({ char_start: p.charStart, char_end: p.charEnd, page: Math.trunc(p.page) });
    }
  }
  const seen = new Set();
  for (const s of ex.symbolDefs || []) {
    if (s.charStart >= 0 && s.charStart < s.charEnd && s.charEnd <= n && !seen.has(s.charStart)) {
      seen.add(s.charStart);
      segments.symbol.push({ char_start: s.charStart, char_end: s.charEnd, line: Math.trunc(s.line), symbol: String(s.name) });
    }
  }
  if (ex.cues && ex.cues.length) {
    const t = cuesToTranscript(ex.cues, K.maxChars);
    doc.transcript = t.text;
    segments.transcript = t.segments;
    files.subtitles = 1;
  } else if (ext === 'srt' || ext === 'vtt') {
    doc.transcript = '';
    segments.transcript = [];
  }
  const out = { doc, files, segments, offsets: 'cp', producer: 'sift-web-text' + (ex.method ? ':' + ex.method : '') };
  const pages = [...new Set((ex.ocrPages || []).map((p) => Math.trunc(Number(p))).filter((p) => p >= 1))].sort((a, b) => a - b)
    .slice(0, K.ocrMaxPagesPerPdf);
  if (pages.length) {
    out.enqueue = { ocr: K.priorityOcrScreens };
    out.enqueue_args = { ocr: { pages } };
  }
  return out;
}

export const stage = {
  name: 'text', lane: 'extract', version: 1, priority: 1,
  requires: ['meta'], needsModel: null,
  applies(file) {
    return Number(file.sensitivity || 0) === 0 && (file.status || 'ok') === 'ok' && TEXT_STAGE_KINDS.includes(file.kind);
  },
  priorityFor(file) { return this.priority; },
  cost(file) { return Math.max(0.01, Number(file.size || 0) / 50e6); },
  timeoutMs(file) { return K.textSec * 1000; },
  async run(file, ctx, args) {
    if (Number(file.sensitivity || 0) === 1) return { skip: 'private' };
    let blob;
    try { blob = await ctx.getFile(); } catch (e) {
      const code = e && typeof e.code === 'string' && e.code.startsWith('E_') ? e.code : 'E_IO';
      return errorResult(code, (e && e.message) || "couldn't open");
    }
    let ex;
    try {
      ex = await ctx.extract.extract(blob, infoOf(file), { signal: ctx.signal, timeoutMs: this.timeoutMs(file) });
    } catch (e) {
      const code = e && typeof e.code === 'string' ? e.code : 'E_INTERNAL';
      return { error: { code, message: String((e && e.message) || code).slice(0, 300), retry: RETRY.has(code) } };
    }
    if (!ex) return { error: { code: 'E_INTERNAL', message: 'no result', retry: true } };
    if (ex.error === 'E_UNSUPPORTED_FORMAT') return { skip: 'E_UNSUPPORTED_FORMAT', producer: 'sift-web-text' };
    if (ex.error) {
      return { error: { code: ex.error, message: `${ex.method || 'extractor'} failed${ex.message ? ': ' + ex.message : ''}`.slice(0, 300), retry: RETRY.has(ex.error) } };
    }
    // generated and minified code is found by name only, like a lockfile, unless the folder's `include` names the file
    const gen = sniffGenerated(String(file.name || ''), String(ex.text || '').slice(0, 65536));
    if (gen && !isIncluded(file.rel_path, ctx.rootSettings ? ctx.rootSettings() : null)) {
      return { skip: gen, doc: { content: '', symbols: '', meta: '' }, segments: { content: [], symbol: [] }, offsets: 'cp', producer: 'sift-web-text' };
    }
    return toResult(ex, String(file.ext || '').toLowerCase().replace(/^\./, ''));
  },
};
