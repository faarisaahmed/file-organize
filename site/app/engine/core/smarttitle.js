// Junk-name detection and smart titles (docs/SPEC.md §11.5). Owner: P01.
// Port of mac/sift/core/smarttitle.py (vectors: tests/vectors/smarttitle.json). Dates use English month
// abbreviations in the given IANA time zone.
import { PY_WS, PY_WS_BODY, PY_D, pyStrip, casefold, cps, cpView, pyRoundInt } from './identifiers.js';
import { displayName } from './lang.js';
import { comparePy } from './categories.js';

const D = PY_D;
export const JUNK_PATTERNS = [
  `^(?:IMG|DSC|DSCN|DSCF|PXL|MVIMG|VID|MOV|GOPR|DJI|P${D}{3,})[_-]?${D}{3,}`,
  `^(?:Screen ?Shot|Screenshot|Screen Recording) ${D}{4}-${D}{2}-${D}{2}`,
  `^Screenshot_${D}{8}[-_]${D}{6}`,
  `^CleanShot ${D}{4}-${D}{2}-${D}{2}`,
  `^WhatsApp (?:Image|Video|Audio) ${D}{4}-${D}{2}-${D}{2} at `,
  `^(?:PHOTO|VIDEO|AUDIO)-${D}{4}-${D}{2}-${D}{2}-`,
  `^GMT${D}{8}-${D}{6}_Recording`,
  `^(?:Untitled|untitled|Document|Unbenannt|Sans titre)(?: ?${D}+)?$`,
  `^(?:New Recording|Recording)(?: ${D}+)?$`,
  `^(?:scan|Scan)[_ -]?${D}*$`,
  '^[0-9a-f]{8}-[0-9a-f]{4}-',
  `^${D}{6,}$`,
  `^(?:download|file|image|photo|video|audio|doc|document)${D}*(?: ?\\(${D}+\\))?$`,
  '^(?:final|draft|copy|new)(?:[ _-]?(?:v?\\d+|final|copy))*$'.replace('\\d', D),
].map((p) => new RegExp(p, 'iu'));
export const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
export const DOC_KINDS = ['document', 'pdf', 'text', 'ebook', 'email', 'spreadsheet', 'presentation'];
// Python's `$` (no MULTILINE) also matches just before a final '\n'.
const TRAIL = new RegExp(`[${PY_WS_BODY}.,;:!?\\-\\u2013\\u2014_·•|/\\\\]+(?=\\n?$)`, 'u');
const LEAD = new RegExp(`^[${PY_WS_BODY}\\-\\u2013\\u2014_·•|#*>]+`, 'u');
const WORDS = new RegExp(`[\\p{L}\\p{N}]+(?:['\\u2019][\\p{L}\\p{N}]+)*`, 'gu');

const truthy = (v) => !(v === null || v === undefined || v === 0 || v === false || v === '');

export function stemOf(name) {
  name = name || '';
  const i = name.lastIndexOf('.');
  return i > 0 ? name.slice(0, i) : name;
}

// Python's $ also matches before a trailing newline: emulate for the anchored-at-end junk patterns.
function pySearch(rx, s) {
  if (rx.test(s)) return true;
  return s.endsWith('\n') && rx.source.endsWith('$') && rx.test(s.slice(0, -1));
}

export function isJunk(name) {
  const stem = pyStrip(stemOf(name || ''));
  return JUNK_PATTERNS.some((p) => pySearch(p, stem));
}

const fmtCache = new Map();
function formatter(tz) {
  let f = fmtCache.get(tz);
  if (f === undefined) {
    try {
      f = new Intl.DateTimeFormat('en-US', {
        timeZone: tz, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric',
        hour: 'numeric', minute: 'numeric', second: 'numeric', era: 'short',
      });
    } catch {
      f = null;
    }
    fmtCache.set(tz, f);
  }
  return f;
}

/** Wall-clock fields of unix time `ts` in IANA zone `tz` (process-local time when tz is empty or unknown). */
export function localDt(ts, tz = null) {
  // Python's fromtimestamp rounds to the microsecond (half even); Date keeps milliseconds.
  const ms = Math.round(Number(ts) * 1e6) / 1e3;
  const date = new Date(Math.floor(ms));
  if (tz) {
    const f = formatter(tz);
    if (f) {
      const p = {};
      for (const part of f.formatToParts(date)) p[part.type] = part.value;
      let year = Number(p.year);
      if (p.era === 'BC' || p.era === 'B') year = 1 - year;
      return { year, month: Number(p.month), day: Number(p.day), hour: Number(p.hour) % 24, minute: Number(p.minute), second: Number(p.second) };
    }
  }
  return { year: date.getFullYear(), month: date.getMonth() + 1, day: date.getDate(), hour: date.getHours(), minute: date.getMinutes(), second: date.getSeconds() };
}

const pad = (n, w) => String(n).padStart(w, '0');

export function fmtYmd(ts, tz = null) {
  const d = localDt(ts, tz);
  return `${pad(d.year, 4)}-${pad(d.month, 2)}-${pad(d.day, 2)}`;
}

export function fmtDay(ts, tz = null) {
  const d = localDt(ts, tz);
  return `${d.day} ${MONTHS[d.month - 1]} ${d.year}`;
}

const divmod = (a, b) => { const q = Math.floor(a / b); return [q, a - q * b]; };

export function fmtClock(sec) {
  let s = pyRoundInt(sec);
  const [h, rem] = divmod(s, 3600);
  let m;
  [m, s] = divmod(rem, 60);
  return h ? `${h}:${pad(m, 2)}:${pad(s, 2)}` : `${m}:${pad(s, 2)}`;
}

export function fmtMinutes(sec) {
  if (sec < 60) return `${pyRoundInt(sec)} s`;
  return `${Math.max(1, pyRoundInt(sec / 60))} min`;
}

export function clean(s) {
  if (!s) return '';
  s = pyStrip(s.replace(/[\x02\x03]/g, '').replace(new RegExp(`${PY_WS}+`, 'g'), ' '));
  s = s.replace(LEAD, '');
  s = s.replace(TRAIL, '');
  return pyStrip(s);
}

const ok = (s) => { const n = cps(s).length; return n >= 3 && n <= 80; };
const words = (s) => ((s || '').match(WORDS) || []).length;

const OTHER_SCRIPT = /[\u{370}-\u{10FFFF}]/u;
const NUMBER = /^[0-9]{2,}$/;
/** Does an OCR line read like words? Stray shapes in a photo come out as "np cg y | , 4" or "IR ee ee ae": such a line
 * never names the file. At least two words, and half of all, must have 3 letters (not one letter repeated), be a number
 * of 2 digits or hold a letter of another script; one of them must have 4 characters. */
function readable(s) {
  const toks = (s || '').match(WORDS) || [];
  const good = toks.filter((t) => OTHER_SCRIPT.test(t) || NUMBER.test(t) || (cps(t).length >= 3 && new Set(cps(casefold(t))).size >= 2));
  return good.length >= 2 && 2 * good.length >= toks.length && good.some((t) => cps(t).length >= 4 || OTHER_SCRIPT.test(t));
}

/** §11.5 rule 7. forName=true drops the date and uses '.' in clock times (used by naming.suggestName). */
export function mediaTitle(file, tz = null, forName = false) {
  const kind = file.kind;
  const ts = Number(file.best_date || 0);
  const sep = forName ? ' ' : ' \u00b7 ';
  const cats = Math.trunc(Number(file.cats || 0));
  if (kind === 'image') {
    const head = cats & 1 ? 'Screenshot' : 'Photo';
    const d = localDt(ts, tz);
    const clock = `${pad(d.hour, 2)}:${pad(d.minute, 2)}`;
    const parts = [head, forName ? clock.replace(':', '.') : `${fmtDay(ts, tz)}, ${clock}`];
    if (truthy(file.camera)) parts.push(String(file.camera));
    return parts.join(sep);
  }
  if (kind === 'audio') {
    const parts = [cats & 16 ? 'Recording' : 'Audio'];
    if (truthy(file.duration)) parts.push(fmtMinutes(Number(file.duration)));
    if (!forName) parts.push(fmtDay(ts, tz));
    return parts.join(sep);
  }
  if (kind === 'video') {
    const parts = ['Video'];
    if (truthy(file.duration)) {
      const c = fmtClock(Number(file.duration));
      parts.push(forName ? c.replace(/:/g, '.') : c);
    }
    if (!forName) parts.push(fmtDay(ts, tz));
    return parts.join(sep);
  }
  return null;
}

const SENT_SPLIT = new RegExp(`(?<=[.!?])${PY_WS}+|\\n+`, 'u');

function firstSentence(text, minWords = 4, cut = 60) {
  for (const sent of (text || '').split(SENT_SPLIT)) {
    let s = clean(sent);
    if (words(s) >= minWords) {
      const a = cps(s);
      if (a.length > cut) {
        let piece = a.slice(0, cut).join('');
        const sp = cps(piece).lastIndexOf(' ');
        if (sp > 10) piece = cps(piece).slice(0, sp).join('');
        s = clean(piece) + '\u2026';
      }
      return s;
    }
  }
  return null;
}

function parseBox(b) {
  if (typeof b === 'string') {
    try {
      return { v: JSON.parse(b) };
    } catch {
      return null;
    }
  }
  return { v: b };
}

function boxArea(b) {
  const p = parseBox(b);
  if (p === null) return 0.0;
  b = p.v;
  if (!Array.isArray(b) || b.length < 4) return 0.0;
  return Number(b[2]) * Number(b[3]);
}

function boxTop(b) {
  const p = parseBox(b);
  if (p === null) return Infinity;
  b = p.v;
  if (!Array.isArray(b) || b.length < 4) return Infinity;
  return Number(b[1]);
}

const num0 = (v) => (v === null || v === undefined || v === 0 ? 0 : v);

/** First rule of §11.5 that yields 3–80 characters, or null. */
export function smartTitle(file, doc, segments, labels, tz = null, shared = null) {
  doc = doc || {};
  segments = segments || {};
  const kind = file.kind;
  const name = String(file.name || '');
  // 1. embedded title
  const et = clean(file.embedded_title);
  if (et && !isJunk(et) && casefold(et) !== casefold(stemOf(name)) && ok(et)) return et;
  // 2. code: first symbol in line order
  if (kind === 'code') {
    const syms = (segments.symbol || []).filter((s) => truthy(s.symbol))
      .map((s, i) => [s, i])
      .sort((a, b) => (num0(a[0].line) - num0(b[0].line)) || (num0(a[0].char_start) - num0(b[0].char_start)) || (a[1] - b[1]))
      .map((x) => x[0]);
    if (syms.length) {
      const sym = String(syms[0].symbol);
      let langName = null;
      // without shared (P01: only query.parse/build require it) the language suffix is omitted
      if (truthy(file.lang) && shared?.languages) langName = displayName(shared.languages, String(file.lang));
      const t = clean(langName ? `${sym} (${langName})` : sym);
      if (ok(t)) return t;
    }
  }
  // 3. document: first non-empty line with ≥ 3 words
  if (DOC_KINDS.includes(kind)) {
    for (const line of String(doc.content_head || '').split('\n')) {
      const t = clean(line);
      if (t && words(t) >= 3) {
        if (ok(t)) return t;
        break;
      }
    }
  }
  // 4. image: OCR line with the largest box (screenshots: the top-most line) that reads like words
  if (kind === 'image') {
    const ocr = cpView(String(doc.ocr || ''));
    const lines = [];
    for (const s of segments.ocr || []) {
      if (s.box === null || s.box === undefined) continue;
      const t = clean(ocr.slice(Math.trunc(Number(s.char_start)), Math.trunc(Number(s.char_end))));
      if (readable(t) && ok(t)) lines.push([s, t]);
    }
    if (lines.length) {
      const idx = lines.map((x, i) => [...x, i]);
      if (Math.trunc(Number(file.cats || 0)) & 1) {
        idx.sort((a, b) => cmpNum(boxTop(a[0].box), boxTop(b[0].box)) || (a[0].char_start - b[0].char_start) || (a[2] - b[2]));
      } else {
        idx.sort((a, b) => cmpNum(-boxArea(a[0].box), -boxArea(b[0].box)) || (a[0].char_start - b[0].char_start) || (a[2] - b[2]));
      }
      return idx[0][1];
    }
  }
  // 5. audio/video: first transcript sentence with ≥ 4 words
  if (kind === 'audio' || kind === 'video') {
    const t = firstSentence(String(doc.transcript_head || ''));
    if (t && ok(t)) return t;
  }
  // 6. labels
  const minC = Number(shared?.constants?.labels?.minShowConfidence ?? 0.6);
  const top = (labels || []).filter((l) => Number(l.confidence || 0) >= minC && !truthy(l.dismissed))
    .map((l, i) => [l, i])
    .sort((a, b) => (Number(b[0].confidence) - Number(a[0].confidence)) || comparePy(String(a[0].label), String(b[0].label)) || (a[1] - b[1]))
    .map((x) => x[0]).slice(0, 2);
  if (top.length) {
    const t = clean(top.map((l) => String(l.label).replace(/_/g, ' ')).join(', '));
    if (ok(t)) return t;
  }
  // 7. media metadata
  return mediaTitle(file, tz);
}

function cmpNum(a, b) {
  if (a === b) return 0;
  return a < b ? -1 : 1;
}

