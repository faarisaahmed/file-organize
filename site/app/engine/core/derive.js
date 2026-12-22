// The pure part of repo.set_flags (docs/SPEC.md §6.6, §6.8): every DERIVED value of a file from its inputs.
// Owner: P01. Port of mac/sift/core/derive.py (vectors: tests/vectors/derive.json). It never reads its own
// previous output; the browser writer (P07) calls it the way the Mac repo.set_flags calls derive.py.
//
// derive(file, doc, segments, labels, shared, tz) -> {best_date, has_text, has_ocr, has_speech, cats, junk_name,
//                                                     smart_title, doc_title, doc_labels}
//   file: the files row (snake_case); doc: {content, ocr, transcript} (missing = '');
//   segments: {col: [segment rows]}; labels: [{label, confidence, source, dismissed}];
//   optional file/doc key `speech_done` (the speech task is done; SPEC-GAP in categories.py).
import { computeCats, catNames, comparePy } from './categories.js';
import { clean, isJunk, smartTitle, spokenSecret } from './smarttitle.js';
import { pyStrip } from './identifiers.js';
import { cpLength, cpSlice } from './cp.js';

export const HEAD = 4000;
const WORDS = /[\p{L}\p{N}]+/gu;
const truthy = (v) => !(v === null || v === undefined || v === 0 || v === false || v === '');

/** COALESCE(taken_at, MIN(COALESCE(ctime, mtime), mtime)). */
export function bestDate(file) {
  if (file.taken_at !== null && file.taken_at !== undefined) return Number(file.taken_at);
  const mtime = Number(file.mtime || 0.0);
  const ctime = file.ctime;
  return Math.min(ctime !== null && ctime !== undefined ? Number(ctime) : mtime, mtime);
}

/** Share of the video's sampled time covered by on-screen text (§11.3 screen-recording input; port of derive.py).
 * Union of the OCR segments' [t_start, t_end] intervals (t_end missing -> t_start + 1 s) divided by
 * min(duration, limits.videoMaxSamples seconds), or by the union's span when the duration is unknown; clamped to
 * [0, 1]. `shared` is optional (default videoMaxSamples 1800). */
export function videoOcrRatio(file, segments, shared = null) {
  if (file.kind !== 'video') return 0.0;
  const spans = [];
  for (const s of (segments || {}).ocr || []) {
    if (s.t_start === null || s.t_start === undefined) continue;
    const a = Number(s.t_start);
    const b = s.t_end !== null && s.t_end !== undefined ? Number(s.t_end) : a + 1.0;
    spans.push([a, Math.max(a, b)]);
  }
  if (!spans.length) return 0.0;
  spans.sort((x, y) => (x[0] - y[0]) || (x[1] - y[1]));
  let covered = 0.0;
  let [curA, curB] = spans[0];
  for (const [a, b] of spans.slice(1)) {
    if (a <= curB) curB = Math.max(curB, b);
    else { covered += curB - curA; curA = a; curB = b; }
  }
  covered += curB - curA;
  const dur = Number(file.duration || 0.0);
  const maxSamples = Number(shared?.constants?.limits?.videoMaxSamples ?? 1800);
  const denom = dur > 0 ? Math.min(dur, maxSamples) : Math.max(...spans.map((x) => x[1])) - spans[0][0];
  if (!(denom > 0)) return 0.0;
  return Math.max(0.0, Math.min(1.0, covered / denom));
}

export function derive(file, doc, segments, labels, shared, tz = null) {
  doc = doc || {};
  segments = segments || {};
  labels = (labels || []).filter((l) => l.source !== 'rule' || Number(l.confidence || 0) > 0);
  const content = String(doc.content || '');
  const ocr = String(doc.ocr || '');
  const transcript = String(doc.transcript || '');
  const bd = bestDate(file);
  const hasText = pyStrip(content) ? 1 : 0;
  const hasOcr = pyStrip(ocr) ? 1 : 0;
  const hasSpeech = pyStrip(transcript) ? 1 : 0;
  const catDoc = {
    ocr_len: cpLength(ocr),
    transcript_words: (transcript.match(WORDS) || []).length,
    ocr_text_head: cpSlice(ocr, 0, HEAD),
    video_ocr_ratio: videoOcrRatio(file, segments, shared),
    has_text_layer: Boolean(hasText) && file.kind === 'pdf',
    speech_done: Boolean(truthy(file.speech_done) || truthy(doc.speech_done)),
  };
  const catFile = {};
  for (const k of ['kind', 'ext', 'name', 'mime', 'width', 'height', 'camera', 'taken_at', 'duration', 'audio_tags', 'audio_track']) {
    catFile[k] = file[k] ?? null;
  }
  const active = labels.filter((l) => !truthy(l.dismissed));
  const cats = computeCats(catFile, active, catDoc, shared);
  const junk = isJunk(String(file.name || '')) ? 1 : 0;
  const stFile = { ...file, best_date: bd, cats };
  const stDoc = { content_head: cpSlice(content, 0, HEAD), ocr, transcript_head: cpSlice(transcript, 0, HEAD) };
  const title = smartTitle(stFile, stDoc, segments, active, tz, shared);
  // the title index and its highlight never hold a secret: an embedded title that gives one away is left out
  const embedded = String(file.embedded_title || '');
  const docTitle = pyStrip((spokenSecret(clean(embedded)) ? '' : embedded) + ' ' + String(title || ''));
  // shared is optional here (P01: only query.parse/build require it); without it, label words are the raw ids
  const minIdx = Number(shared?.constants?.labels?.minIndexConfidence ?? 0.3);
  const canon = shared?.labels?.canonical || {};
  const words = [];
  const sorted = active.map((l, i) => [l, i])
    .sort((a, b) => (Number(b[0].confidence || 0) - Number(a[0].confidence || 0)) ||
      comparePy(String(a[0].label), String(b[0].label)) || (a[1] - b[1]))
    .map((x) => x[0]);
  for (const l of sorted) {
    if (Number(l.confidence || 0) >= minIdx) {
      const entry = Object.hasOwn(canon, l.label) ? canon[l.label] : null;
      const w = entry ? entry.words : String(l.label || '').replace(/_/g, ' ');
      if (w && !words.includes(w)) words.push(w);
    }
  }
  words.push(...catNames(cats));
  return {
    best_date: bd, has_text: hasText, has_ocr: hasOcr, has_speech: hasSpeech, cats, junk_name: junk,
    smart_title: title, doc_title: docTitle, doc_labels: words.join(' '),
  };
}
