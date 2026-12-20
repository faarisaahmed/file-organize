// Browser stage 'meta' (P08): deep detection + metadata in the extract worker (docs/SPEC.md §6.7, §7.1).
// Mirrors the Mac's sift/stages/meta.py (P03): kind/mime/lang from content (filetypes + sniff + magic), then per kind
// image EXIF (exifr), audio tags (music-metadata), video container facts and embedded text subtitles (mp4box / EBML),
// SVG title/size, font names. doc.meta has ONE writer per file: this stage for kinds outside TEXT_STAGE_KINDS, the
// text stage for the rest. Damaged media keep their detection result (findable by name/date/tags).
// ctx (P07 scheduler) = {getFile, extract, ml, host, settings, signal, modelUrl}; ctx.extract.meta() is the
// P08 addition to the ExtractClient. Offsets are code points (offsets: 'cp'). Constants below mirror
// shared/constants.json (ctx carries no constants; tests/web/formats checks they match).

export const TEXT_STAGE_KINDS = Object.freeze(['document', 'pdf', 'text', 'code', 'data', 'email', 'ebook', 'spreadsheet',
  'presentation', 'archive']);
export const K = Object.freeze({ textSec: 30, maxChars: 2000000, priorityMetaText: 1 });
const FILES = ['kind', 'mime', 'lang', 'taken_at', 'duration', 'width', 'height', 'gps', 'embedded_title', 'camera',
  'audio_tags', 'audio_track', 'subtitles', 'pages'];
const NO_RETRY = new Set(['E_ENCRYPTED', 'E_CORRUPT', 'E_UNSUPPORTED_FORMAT', 'E_TOO_LARGE', 'E_DATALESS', 'E_NOT_FOUND', 'E_CODEC']);
const clean = (s) => String(s == null ? '' : s).replace(/[\x00\x02\x03]/g, ' ');

/** cues [{start, end, text}] -> {text, segments} : texts joined by '\n', one t-segment per cue, code points (Mac cues_to_transcript) */
export function cuesToTranscript(cues, maxChars = K.maxChars) {
  const parts = [], segs = [];
  let pos = 0;
  for (const c of cues || []) {
    const text = String(c.text || '').replace(/[\x00\x02\x03]/g, '').trim();
    if (!text) continue;
    if (parts.length) pos += 1;
    const n = [...text].length;
    if (pos + n > maxChars) break;
    parts.push(text);
    segs.push({ char_start: pos, char_end: pos + n, t_start: Number(c.start), t_end: Number(c.end ?? c.start) });
    pos += n;
  }
  return { text: parts.join('\n'), segments: segs };
}

export const errorResult = (code, message) => ({ error: { code, message: String(message || code).slice(0, 300), retry: !NO_RETRY.has(code) } });

export function infoOf(file) {
  return { name: file.name || '', ext: file.ext || '', kind: file.kind || '', size: Number(file.size || 0), mime: file.mime || null };
}

/** worker meta result -> StageResult (exported for tests) */
export function metaToResult(r) {
  const files = {};
  if (r.kind) { files.kind = r.kind; files.mime = r.mime || null; files.lang = r.lang || null; }
  for (const [k, v] of Object.entries(r.fields || {})) if (FILES.includes(k) && v !== undefined) files[k] = v;
  const doc = {};
  const segments = {};
  const kind = files.kind || r.kind;
  if (!TEXT_STAGE_KINDS.includes(kind)) doc.meta = clean(r.metaText || '');
  if (r.cues && r.cues.length) {
    const t = cuesToTranscript(r.cues);
    if (t.segments.length) { doc.transcript = t.text; segments.transcript = t.segments; files.subtitles = 1; }
  }
  const out = { files, offsets: 'cp', producer: 'sift-web-meta' + (r.method ? ':' + r.method : '') };
  if (Object.keys(doc).length) out.doc = doc;
  if (Object.keys(segments).length) out.segments = segments;
  return out;
}

export const stage = {
  name: 'meta', lane: 'io', version: 1, priority: 1,
  requires: [], needsModel: null,
  applies(file) { return Number(file.sensitivity || 0) === 0 && (file.status || 'ok') === 'ok'; },
  priorityFor(file) { return this.priority; },
  cost(file) { return file.kind === 'video' ? 0.1 : 0.01; },
  timeoutMs(file) { return (file.kind === 'video' ? 2 : 1) * K.textSec * 1000; },
  async run(file, ctx, args) {
    if (Number(file.sensitivity || 0) === 1) return { skip: 'private' };
    let blob;
    try { blob = await ctx.getFile(); } catch (e) {
      const code = e && typeof e.code === 'string' && e.code.startsWith('E_') ? e.code : 'E_IO';
      return errorResult(code, (e && e.message) || "couldn't open");
    }
    let r;
    try {
      r = await ctx.extract.meta(blob, infoOf(file), { signal: ctx.signal, timeoutMs: this.timeoutMs(file) });
    } catch (e) {
      const code = e && typeof e.code === 'string' ? e.code : 'E_INTERNAL';
      return errorResult(code, e && e.message);
    }
    if (!r || (!r.kind && r.error)) return errorResult((r && r.error) || 'E_INTERNAL', 'metadata failed');
    return metaToResult(r);
  },
};
