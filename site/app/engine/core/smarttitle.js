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

// A title is shown everywhere, so it never holds a secret (docs/V2-PLAN.md section 9). ASCII case folding only (no u flag).
// 'password' and 'cardnumber' count inside a longer word too (WiFiPassword, passwords, password1); 'pin' and 'iban' do not
// (spinning, Ibanez). A digit may follow any of them: it is an index (password1:) or the value itself (PIN4821).
const SECRET = new RegExp('(pass(?:w[o0]r[dt]|wd|code|phrase)s?(?!less)|cardnumbers?|(?<![a-z0-9])(?:pass[ _-](?:word|code|phrase)s?(?![a-z])'
  + '|(?:wi-?fi|wlan|user|admin|my)?(?:pass|pwds?)(?![a-z])|pin(?:codes?|s)?(?![a-z])|ibans?(?![a-z])|iban(?=[a-z]{2} ?[0-9])'
  + '|card[ _-]?(?:numbers?|nums?|nr|nos?\\.?)(?![a-z])|card ?#(?=[^a-z0-9]*(?:[0-9]{4}|$))|cv[vc]2?s?(?![a-z])))', 'gi');
const WIFI = /(?:wi-?fi|(?<![a-z0-9])(?:wi fi|wlan|wireless|network|ssid))(?:(?![a-z0-9])|(?=pass|pwd))/i;
const SECRET_VALUE = new RegExp('^(?: ?(?:codes?|numbers?)? ?(?:(?:is|are|was) |[=:#\\uff1a] ?|[-\\u2013\\u2014] )[^ ]|[ (]?[^ ]*[0-9]'
  + '|(?: ?\\([^)]*\\)| (?:for|to|of|on)(?: [^ :=\\uff1a]+){1,5})(?: (?:is|are|was) | ?[:=\\uff1a] ?)[^ ])', 'i');
const SECRET_FIRST = /(?<![a-z0-9])(?:is|are|was) [a-z' -]*$/i;      // '<value> is the wifi password'
// 'pass' alone is mostly a ticket or a result: it counts after a Wi-Fi word, before ':' or '=', or with a code as its line
const PASS_AFTER = /(?<![a-z0-9])(?:wi[ -]?fi|wlan|wireless|router|login|admin)[ _-]$/i;
const PASS_SET = /^ ?[0-9]{0,2} ?[:=\uff1a]/;
const PASS_CODE = /^ [^ ]*[0-9][^ ]*$/;
const PASS_OTHER = new RegExp('(?<![a-z0-9])(?:boarding|bus|day|season|ski|lift|gate|travel|train|rail|metro|tram|ferry|museum|city|park|parking'
  + '|press|hall|gym|festival|event|concert|weekend|weekly|monthly|annual|mountain|tests?|checks?)[ -]$', 'i');
// the same secrets by other names, looked for when no word above gives a value: a password in other languages, a Wi-Fi key,
// a security or door code (the last two only with a value or alone on their line), and a card number without any label
const WORD_ABROAD = new RegExp(String.raw`contrase(?:[\u00f1\u00d1]|n\u0303?)as?(?![a-z])|kennw(?:o|[\u00f6\u00d6])rt(?:er)?|wachtwoord(?:en)?|mots? de passe|palavras?[ -]passe|(?<![a-z0-9])senhas?(?![a-z])`
  + String.raw`|\u5bc6\u7801|\u5bc6\u78bc|\u30d1\u30b9\u30ef\u30fc\u30c9|\ube44\ubc00\ubc88\ud638`, 'i');
const VALUE_ABROAD = /^(?: (?:es|son|is|ist|sind|lautet|est|sont|[\u00e9\u00c9]) [^ ]|(?: [^ :=\uff1a]+){1,5} ?[:=\uff1a] ?[^ ])/i;
const WIFI_KEY = new RegExp(String.raw`(?<![a-z0-9])(?:wpa[23]?|wep|wi[ -]?fi|wlan|wireless|network|router)[ _-]?(?:psk |security |network )?keys?(?![a-z])`
  + String.raw`|(?<![a-z0-9])wpa[23]?[ -]?psk(?= ?[:=\uff1a])`, 'i');
const CODE = /(?<![a-z0-9])(?:security|access|entry|door|gate|alarm) ?codes?(?![a-z])/i;
// 13 to 19 digits in the groups cards are printed in, or in one piece with the length of a card that starts so
const CARD = new RegExp(String.raw`(?<![0-9+])(?:[2-6][0-9]{3}(?:[ .-][0-9]{4}){3}(?:[ .-]?[0-9]{1,3})?|3[0-9]{3}[ .-][0-9]{6}[ .-][0-9]{4,5}|4[0-9]{3}(?:[ .-][0-9]{3}){3}`
  + String.raw`|4[0-9]{12}|3[068][0-9]{12}|3[47][0-9]{13}|[2-6][0-9]{15}|[4-6][0-9]{16,18})(?![0-9])`, 'g');
const CARD_NOT = new RegExp(String.raw`(?<![a-z])(?:orders?|invoice|tracking|parcel|shipment|booking|ref|reference|serial|isbn|ean|imei|tel|telephone|phone|mobile|whatsapp|fax|call)`
  + String.raw`(?: ?(?:no|nr|number|id))?[ .:=#\uff1a]*$`, 'i');
const INDEX = /^ ?[0-9]{1,2}(?![0-9])/;
const PIN_WORD = /^[^A-Za-z]*(?:codes?|numbers?|no\.?)?[^A-Za-z]*$/i;
const BARE_REST = new RegExp(`[^${PY_WS_BODY}.,:;=#*\\-\\u2013\\u2014\\uff1a]`, 'u');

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

/** The first secret named in a line -> [label, rest of the line after the word, does the line hold its value?, is the word a
 * plural?], or null. 'pin' counts in capitals, with a value after it or alone on its line ('Pin this message' is a sentence),
 * 'card no' only the last two ways ('this card no longer works'), 'pass' as said at PASS_AFTER. */
function namedSecret(text) {
  for (const m of text.matchAll(SECRET)) {
    const w = m[1].toLowerCase().replace(/[ _-]/g, '');
    const before = text.slice(0, m.index);
    const rest = text.slice(m.index + m[0].length);
    const digit = /[0-9]/.test(rest);
    const given = SECRET_VALUE.test(rest) || SECRET_FIRST.test(before);
    const many = w.endsWith('s') && !w.endsWith('pass');
    if (((w.startsWith('pin') && !m[1].startsWith('PIN')) || w.startsWith('cardno')) && !(digit || given) && !PIN_WORD.test(before + rest)) continue;
    if (w === 'pass' && !(PASS_AFTER.test(before)
      || (PASS_SET.test(rest) && !PASS_OTHER.test(before) && !text.toLowerCase().includes('fail'))
      || (!/[A-Za-z0-9]/.test(before) && PASS_CODE.test(rest)))) continue;
    if (w.includes('passcode')) return ['Passcode', rest, given, many];
    if (w.includes('pass') || w.includes('pwd')) return [WIFI.test(text) ? 'Wi-Fi password' : 'Password', rest, given, many];
    if (w.startsWith('pin')) return ['PIN code', rest, given || digit, many];
    return [w.startsWith('iban') ? 'Bank account (IBAN)' : 'Payment card', rest, given || digit, many];
  }
  return null;
}

/** The check digit of a card number. */
function luhn(digits) {
  let total = 0;
  [...digits].reverse().forEach((c, i) => {
    const n = Number(c) * (1 + (i % 2));
    total += n > 9 ? n - 9 : n;
  });
  return total % 10 === 0;
}

/** Like namedSecret, for the names at WORD_ABROAD. A card number must have the right check digit and must not follow a word
 * like 'order' or 'tel'. Digits after its 16 can be a date or a CVV ('4111 1111 1111 1111 12/29'). */
function otherSecret(text) {
  for (const m of text.matchAll(CARD)) {
    const digits = m[0].replace(/[ .-]/g, '');
    if ((luhn(digits) || (digits !== m[0] && luhn(digits.slice(0, 16)))) && !CARD_NOT.test(text.slice(0, m.index))) {
      return ['Payment card', m[0], true, false];
    }
  }
  for (const [rx, label] of [[WORD_ABROAD, 'Password'], [WIFI_KEY, 'Wi-Fi password'], [CODE, 'Security code']]) {
    const m = rx.exec(text);
    if (!m) continue;
    const rest = text.slice(m.index + m[0].length);
    const abroad = rx === WORD_ABROAD;
    const given = SECRET_VALUE.test(rest) || (abroad && VALUE_ABROAD.test(rest));
    if (abroad || given || bareLabel(rest)) {
      const w = m[0].toLowerCase();
      return [abroad && WIFI.test(text) ? 'Wi-Fi password' : label, rest, given, w.endsWith('s') || w.startsWith('mots')];
    }
  }
  return null;
}

/** The secret a line names, one with its value first. */
function secretLabel(text) {
  text = text || '';
  const got = namedSecret(text);
  if (got && got[2]) return got;
  const other = otherSecret(text);
  return other && (other[2] || !got) ? other : got;
}

/** Nothing but an index ('Password 1') and punctuation after the word: its value is on the next line. */
const bareLabel = (rest) => !BARE_REST.test(rest.replace(INDEX, ''));

/** The label that covers the next line after a line without a title -> [label, does it stay?]. A plural on its own line
 * ('Passwords:') heads a list, so it covers every line below it. */
function hold(got, held) {
  if (got && bareLabel(got[1])) return [got[0], got[3]];
  return held && held[1] ? held : null;
}

/** The label when the text gives a secret away ('the wifi password is ...', 'PIN 4821'), else null: a title like
 * 'Password policy for employees' is no secret. */
export function spokenSecret(text) {
  const got = secretLabel(text);
  return got && got[2] ? got[0] : null;
}

/** §11.5 rule 7. Titles carry the day, not the clock time. forName=true drops the date and keeps the clock with '.', so
 * names suggested for the photos of one day differ (used by naming.suggestName). */
export function mediaTitle(file, tz = null, forName = false) {
  const kind = file.kind;
  const ts = Number(file.best_date || 0);
  const sep = forName ? ' ' : ' \u00b7 ';
  const cats = Math.trunc(Number(file.cats || 0));
  if (kind === 'image') {
    const head = cats & 1 ? 'Screenshot' : 'Photo';
    const d = localDt(ts, tz);
    const clock = `${pad(d.hour, 2)}:${pad(d.minute, 2)}`;
    const parts = [head, forName ? clock.replace(':', '.') : fmtDay(ts, tz)];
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

/** The first sentence of at least minWords words, cut to `cut`; the label alone when it gives a secret away. */
function firstSentence(text, minWords = 4, cut = 60) {
  let held = null;
  for (const sent of (text || '').split(SENT_SPLIT)) {
    let s = clean(sent);
    if (words(s) >= minWords) {
      const secret = held ? held[0] : spokenSecret(s);
      if (secret) return secret;
      const a = cps(s);
      if (a.length > cut) {
        let piece = a.slice(0, cut).join('');
        const sp = cps(piece).lastIndexOf(' ');
        if (sp > 10) piece = cps(piece).slice(0, sp).join('');
        s = clean(piece) + '\u2026';
      }
      return s;
    }
    if (s) held = hold(secretLabel(s), held);      // 'Password:' and its value in the next sentence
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
  if (et && !isJunk(et) && casefold(et) !== casefold(stemOf(name)) && ok(et)) return spokenSecret(et) || et;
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
    let held = null;                               // the label of a secret whose value is on the next line
    for (const line of String(doc.content_head || '').split('\n')) {
      const t = clean(line);
      if (t && words(t) >= 3) {
        const secret = held ? held[0] : spokenSecret(t);
        if (secret) return secret;
        if (ok(t)) return t;
        break;
      }
      if (t) held = hold(secretLabel(t), held);
    }
  }
  // 4. image: OCR line with the largest box (screenshots: the top-most line) that reads like words
  if (kind === 'image') {
    const ocr = cpView(String(doc.ocr || ''));
    const shot = Math.trunc(Number(file.cats || 0)) & 1;
    const segs = (segments.ocr || []).filter((s) => s.box !== null && s.box !== undefined)
      .map((s) => [s, clean(ocr.slice(Math.trunc(Number(s.char_start)), Math.trunc(Number(s.char_end))))]);
    // a line that names a secret is titled by its label alone, and so is the line below a label without a value
    const labelsOf = new Map();
    let held = null;
    for (const [s, t] of [...segs].sort((a, b) => a[0].char_start - b[0].char_start)) {
      const got = secretLabel(t);
      if (got) {
        labelsOf.set(s, got[0]);
        held = hold(got, held) || (got[2] ? null : [got[0], false]);
      } else if (t) {
        if (held) labelsOf.set(s, held[0]);
        held = hold(null, held);
      }
    }
    const lines = [];
    for (const [s, t] of segs) {
      const label = labelsOf.get(s);
      if (label) lines.push([s, label + (!shot && ['Wi-Fi password', 'Password', 'Passcode'].includes(label) ? ' card' : '')]);
      else if (readable(t) && ok(t)) lines.push([s, t]);
    }
    if (lines.length) {
      const idx = lines.map((x, i) => [...x, i]);
      if (shot) {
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

