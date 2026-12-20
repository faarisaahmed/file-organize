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
import { isJunk, smartTitle } from './smarttitle.js';
import { pyStrip, cps, pyRound } from './identifiers.js';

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

/** Share of the sampled seconds (1 frame/s, ≤ limits.videoMaxSamples) whose frame had text (SPEC-GAP in derive.py). */
export function videoOcrRatio(file, segments) {
  if (file.kind !== 'video') return 0.0;
  const dur = Number(file.duration || 0.0);
  const frames = new Set();
  for (const s of (segments || {}).ocr || []) {
    if (s.t_start !== null && s.t_start !== undefined) frames.add(pyRound(Number(s.t_start), 3));
  }
  if (!frames.size) return 0.0;
  const samples = dur > 0 ? Math.max(1, Math.min(1800, Math.ceil(dur))) : frames.size;
  return Math.min(1.0, frames.size / samples);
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
  const ocrCps = cps(ocr);
  const catDoc = {
    ocr_len: ocrCps.length,
    transcript_words: (transcript.match(WORDS) || []).length,
    ocr_text_head: ocrCps.slice(0, HEAD).join(''),
    video_ocr_ratio: videoOcrRatio(file, segments),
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
  const stDoc = { content_head: cps(content).slice(0, HEAD).join(''), ocr, transcript_head: cps(transcript).slice(0, HEAD).join('') };
  const title = smartTitle(stFile, stDoc, segments, active, tz, shared);
  const docTitle = pyStrip(String(file.embedded_title || '') + ' ' + String(title || ''));
  const minIdx = Number(shared.constants.labels.minIndexConfidence);
  const canon = shared.labels.canonical;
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
