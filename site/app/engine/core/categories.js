// Automatic categories and tag suggestions (docs/SPEC.md §11.3, §11.1). Owner: P01.
// Port of mac/sift/core/categories.py (vectors: tests/vectors/categories.json).
import { PY_W_BODY, PY_D, casefold } from './identifiers.js';

export const BITS = Object.freeze({ screenshot: 1, photo: 2, scan: 4, receipt: 8, recording: 16, music: 32, 'screen-recording': 64 });
export const CAT_ORDER = Object.freeze(['screenshot', 'photo', 'scan', 'receipt', 'recording', 'music', 'screen-recording']);

const SCREENSHOT_NAME = new RegExp(
  "^(?:(?:Screen ?Shot|Screenshot|Screenshot_|Capture d\u2019\u00e9cran|Capture d'\u00e9cran|Bildschirmfoto|" +
  `Schermafbeelding|CleanShot) |Screenshot_${PY_D})`, 'u');
const SCAN_NAME = /^(?:scan|Scan|SCAN|Scanned)/;
/** The screenshot file-name rule of computeCats (also used by the UI's grid tile fit). */
export const isScreenshotName = (name) => SCREENSHOT_NAME.test(String(name || ''));
const RECORDING_NAME = /^(?:New Recording|Recording|Voice Memo|REC)/;
const SCREEN_REC_NAME = /^(?:Screen Recording|Bildschirmaufnahme|Enregistrement de l\u2019\u00e9cran|Enregistrement de l'\u00e9cran)/;
// Python's \b is Unicode-aware: a boundary between a \w and a non-\w character.
const B = `(?:(?<=[${PY_W_BODY}])(?![${PY_W_BODY}])|(?<![${PY_W_BODY}])(?=[${PY_W_BODY}]))`;
const RECEIPT_PATTERNS = [
  `${B}total${B}`, `${B}sub-?total${B}`, `${B}(?:tax|vat|iva)${B}`, `${B}(?:cash|card|visa|mastercard)${B}`,
  `${PY_D}+[.,]${PY_D}{2}${B}`,
].map((p) => new RegExp(p, 'iu'));
const RECORDING_EXTS = new Set(['m4a', 'amr', '3gp', 'opus']);

// logical display sizes (points); screenshots are these x1, x2 or x3 in either orientation
const DISPLAYS = [
  [1280, 720], [1280, 800], [1366, 768], [1440, 900], [1536, 864], [1600, 900], [1680, 1050], [1920, 1080],
  [1920, 1200], [2560, 1080], [2560, 1440], [2560, 1600], [3440, 1440], [3840, 2160], [5120, 2880],
  [1512, 982], [1728, 1117], [1470, 956], [1710, 1112], [1496, 967], [1352, 878],
  [320, 568], [375, 667], [414, 736], [375, 812], [414, 896], [390, 844], [428, 926], [393, 852], [430, 932],
  [360, 780], [402, 874], [440, 956], [360, 640], [360, 800], [412, 915],
  [768, 1024], [810, 1080], [820, 1180], [834, 1112], [834, 1194], [744, 1133], [1024, 1366],
];
export const SCREEN_SIZES = new Set();
for (const [w, h] of DISPLAYS) for (const k of [1, 2, 3]) { SCREEN_SIZES.add(`${w * k}x${h * k}`); SCREEN_SIZES.add(`${h * k}x${w * k}`); }

const truthy = (v) => !(v === null || v === undefined || v === 0 || v === false || v === '' ||
  (Array.isArray(v) && v.length === 0) || (typeof v === 'object' && !Array.isArray(v) && Object.keys(v).length === 0));
const toInt = (v) => Math.trunc(Number(v));

function conf(labels, name) {
  let best = 0.0;
  for (const l of labels || []) {
    if (l.label === name && !truthy(l.dismissed)) best = Math.max(best, Number(l.confidence || 0.0));
  }
  return best;
}

function minSuggest(shared) {
  return Number(shared?.constants?.labels?.minSuggestConfidence ?? 0.6);
}

/** file: {kind, ext, name, mime, width, height, camera, taken_at, duration, audio_tags, audio_track};
 * labels: [{label, confidence}]; doc: {ocr_len, transcript_words, ocr_text_head, video_ocr_ratio, has_text_layer,
 * speech_done?} -> cats bitmask (§11.3). */
export function computeCats(file, labels, doc, shared) {
  const minC = minSuggest(shared);
  const kind = file.kind;
  const name = String(file.name || '');
  const ext = String(file.ext || '').toLowerCase();
  doc = doc || {};
  const ocrLen = toInt(doc.ocr_len || 0);
  const words = toInt(doc.transcript_words || 0);
  let cats = 0;
  if (kind === 'image') {
    const w = file.width, h = file.height;
    if (SCREENSHOT_NAME.test(name)) cats |= 1;
    else if (ext === 'png' && !truthy(file.camera) && truthy(w) && truthy(h) && SCREEN_SIZES.has(`${toInt(w)}x${toInt(h)}`)) cats |= 1;
    // a picture with an EXIF camera was taken by a camera: an image model's 'screenshot' label (MobileCLIP says it
    // for a photo of a router sticker: white background, black text) never makes it a screenshot
    else if (!truthy(file.camera) && conf(labels, 'screenshot') >= minC) cats |= 1;
    if (!(cats & 1) && (truthy(file.camera) || truthy(file.taken_at))) cats |= 2;
  }
  if (kind === 'pdf' && !truthy(doc.has_text_layer) && ocrLen > 0) cats |= 4;
  else if (kind === 'image' && conf(labels, 'document') >= minC && ocrLen >= 200) cats |= 4;
  else if ((kind === 'pdf' || kind === 'image') && SCAN_NAME.test(name)) cats |= 4;
  if (conf(labels, 'receipt') >= minC) cats |= 8;
  else if (cats & (4 | 2)) {
    const head = String(doc.ocr_text_head || '');
    if (RECEIPT_PATTERNS.filter((p) => p.test(head)).length >= 2) cats |= 8;
  }
  if (kind === 'audio' && file.mime === 'audio/midi') cats |= 32;                  // written music, never a recording
  else if (kind === 'audio') {
    if (words >= 20 || RECORDING_NAME.test(name) || (RECORDING_EXTS.has(ext) && !truthy(file.audio_tags))) cats |= 16;
    const dur = file.duration;
    if (truthy(file.audio_tags)) cats |= 32;
    else if (dur !== null && dur !== undefined && Number(dur) >= 60 && Number(dur) <= 900 && words < 20 && truthy(doc.speech_done)) cats |= 32;
  }
  if (kind === 'video') {
    if (SCREEN_REC_NAME.test(name) || Number(doc.video_ocr_ratio || 0.0) >= 0.5) cats |= 64;
  }
  return cats;
}

export function catNames(cats) {
  const c = toInt(cats || 0);
  return CAT_ORDER.filter((n) => c & BITS[n]);
}

const CAT_TAGS = [['receipt', 'receipts'], ['screenshot', 'screenshots'], ['scan', 'scans'], ['recording', 'recordings']];

// Python sorts str by code point; JS < by UTF-16 unit.
function cmpStr(x, y) {
  if (x === y) return 0;
  const a = Array.from(x), b = Array.from(y);
  for (let i = 0; i < Math.min(a.length, b.length); i++) {
    if (a[i] !== b[i]) return a[i].codePointAt(0) - b[i].codePointAt(0);
  }
  return a.length - b.length;
}
export { cmpStr as comparePy };

/** ≤ labels.maxSuggestions names in rule order (labels, categories, folder), skipping tagged/dismissed. */
export function suggestTags(file, labels, tags, dismissed, folderTags, shared) {
  const C = shared.constants.labels;
  const canon = shared.labels.canonical;
  const minC = Number(C.minSuggestConfidence);
  const maxN = toInt(C.maxSuggestions);
  const taken = new Set((tags || []).map((t) => casefold(String(t))));
  const gone = new Set((dismissed || []).map((d) => casefold(String(d))));
  const out = [];
  const add = (name, sourceId = null) => {
    if (!name || out.length >= maxN) return;
    const k = casefold(name);
    if (taken.has(k) || gone.has(k) || (sourceId && gone.has(casefold(sourceId)))) return;
    if (out.some((o) => casefold(o) === k)) return;
    out.push(name);
  };
  const ranked = (labels || []).filter((l) => !truthy(l.dismissed))
    .map((l, i) => [l, i])
    .sort((a, b) => (Number(b[0].confidence || 0) - Number(a[0].confidence || 0)) ||
      cmpStr(String(a[0].label), String(b[0].label)) || (a[1] - b[1]))
    .map((x) => x[0]);
  for (const l of ranked) {
    if (Number(l.confidence || 0) < minC) continue;
    const entry = Object.hasOwn(canon, l.label) ? canon[l.label] : null;
    if (entry && entry.suggestTag) add(entry.suggestTag, l.label);
  }
  const cats = toInt(file.cats || 0);
  for (const [cat, tag] of CAT_TAGS) if (cats & BITS[cat]) add(tag);
  const ft = folderTags || {};
  const count = toInt(ft.count || 0);
  const share = Number(C.folderTagShare);
  const minFiles = toInt(C.folderTagMinFiles);
  if (count > 0) {
    const items = Object.entries(ft.tags || {})
      .sort((a, b) => (toInt(b[1]) - toInt(a[1])) || cmpStr(casefold(a[0]), casefold(b[0])));
    for (const [name, n] of items) if (toInt(n) >= minFiles && toInt(n) / count >= share) add(name);
  }
  return out.slice(0, maxN);
}
