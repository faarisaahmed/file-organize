// Identifier and name splitting for the search document (docs/SPEC.md §5.1, §6.8). Owner: P01.
// Port of mac/sift/core/identifiers.py (vectors: tests/vectors/identifiers.json).
//
// This leaf module also exports the small Python-compatibility helpers every other P01 core port uses
// (SPEC-GAP: §4 gives P01 no helper module of its own, so they live here). Python `str` indexes are code points
// and its `re`/`str` predicates are Unicode-aware; these helpers reproduce exactly what the Python source of truth
// does, so the JS ports can be line-by-line translations:
//   - PY_WS / PY_W / PY_D: regex source for Python's `\s`, `\w` and `\d` on str patterns;
//   - pyIsSpace, pyStrip, pyLStrip, pyRStrip, pySplit: str.isspace / strip / split() semantics;
//   - casefold: str.casefold(); foldMarks: NFKD minus combining characters (+ casefold);
//   - pyRound / pyRoundInt: Python's correctly rounded round(x, nd) / round(x);
//   - pyIntDigits: int() of a run of Unicode decimal digits; cps: code-point array of a string.

/** Python `\s` (str.isspace) as a regex class body. */
export const PY_WS_BODY = '\\t-\\r\\x1c-\\x20\\x85\\xa0\\u1680\\u2000-\\u200a\\u2028\\u2029\\u202f\\u205f\\u3000';
export const PY_WS = `[${PY_WS_BODY}]`;
/** Python `\w` on str patterns (letters, all numerics, underscore); use with the `u` flag. */
export const PY_W_BODY = '\\p{L}\\p{N}_';
export const PY_W = `[${PY_W_BODY}]`;
/** Python `\d` on str patterns (Unicode decimal digits); use with the `u` flag. */
export const PY_D = '\\p{Nd}';

const WS_RX = new RegExp(`^${PY_WS}$`);
const LEAD_WS = new RegExp(`^${PY_WS}+`);
const TRAIL_WS = new RegExp(`${PY_WS}+$`);
const SPLIT_WS = new RegExp(`${PY_WS}+`);

/** Code points of s (Python indexing). */
export const cps = (s) => Array.from(s ?? '');

const SURROGATE = /[\ud800-\udfff]/;
/** A code-point view of s for Python-style slicing without copying when s has no surrogates (the common case):
 * {length, slice(a, b)} with Python semantics (negative indexes count from the end, out of range clamps). */
export function cpView(s) {
  s = s ?? '';
  let length, sub;
  if (!SURROGATE.test(s)) {
    length = s.length;
    sub = (a, b) => s.slice(a, b);
  } else {
    const arr = Array.from(s);
    length = arr.length;
    sub = (a, b) => arr.slice(a, b).join('');
  }
  const norm = (i, d) => (i === undefined || i === null ? d : i < 0 ? Math.max(0, length + i) : Math.min(i, length));
  return { length, slice: (a, b) => sub(norm(a, 0), norm(b, length)) };
}

/** str.isspace() for a single character (or a whole string: every character is space and it is non-empty). */
export function pyIsSpace(c) {
  if (!c) return false;
  for (const ch of c) if (!WS_RX.test(ch)) return false;
  return true;
}

function charsRx(chars) {
  return `[${[...chars].map((c) => c.replace(/[\\\]\-^]/g, '\\$&')).join('')}]`;
}

/** str.strip([chars]). */
export function pyStrip(s, chars) {
  return pyRStrip(pyLStrip(s, chars), chars);
}

/** str.lstrip([chars]). */
export function pyLStrip(s, chars) {
  s = s ?? '';
  if (chars === undefined || chars === null) return s.replace(LEAD_WS, '');
  return s.replace(new RegExp(`^${charsRx(chars)}+`, 'u'), '');
}

/** str.rstrip([chars]). */
export function pyRStrip(s, chars) {
  s = s ?? '';
  if (chars === undefined || chars === null) return s.replace(TRAIL_WS, '');
  return s.replace(new RegExp(`${charsRx(chars)}+$`, 'u'), '');
}

/** str.split() with no separator: runs of whitespace, no empty strings. */
export function pySplit(s) {
  const t = pyStrip(s ?? '');
  return t ? t.split(SPLIT_WS) : [];
}

/** re.sub(r"\s+", " ", s).strip() */
export function collapseWs(s) {
  return pyStrip((s ?? '').replace(new RegExp(`${PY_WS}+`, 'g'), ' '));
}

const foldCache = new Map();
function foldChar(ch) {
  let v = foldCache.get(ch);
  if (v === undefined) {
    // Full case folding: lower -> upper -> lower per character (ß/ẞ -> ss, ς -> σ, ſ -> s, ﬁ -> fi); the dotless
    // ı has no folding in CaseFolding.txt (C+F), so it is kept.
    v = ch === '\u0131' ? ch : ch.toLowerCase().toUpperCase().toLowerCase();
    if (v.includes('\u03c2')) v = v.replace(/\u03c2/g, '\u03c3');
    if (foldCache.size < 4096) foldCache.set(ch, v);
  }
  return v;
}

/** str.casefold() */
export function casefold(s) {
  s = s ?? '';
  if (/^[\x00-\x7f]*$/.test(s)) return s.toLowerCase();
  let out = '';
  for (const ch of s) out += ch.charCodeAt(0) < 0x80 ? ch.toLowerCase() : foldChar(ch);
  return out;
}

const cccCache = new Map();
/** unicodedata.combining(ch) != 0 (canonical combining class), detected through canonical reordering. */
export function isCombining(ch) {
  const cp = ch.codePointAt(0);
  if (cp < 0x300) return false;
  let v = cccCache.get(ch);
  if (v === undefined) {
    // A non-starter is reordered by NFD against U+0301 (ccc 230) when its ccc is lower, and against U+0334 (ccc 1)
    // when its ccc is higher; a starter (ccc 0) never moves.
    v = ('\u0301' + ch).normalize('NFD') !== '\u0301' + ch || (ch + '\u0334').normalize('NFD') !== ch + '\u0334';
    if (cccCache.size < 4096) cccCache.set(ch, v);
  }
  return v;
}

/** NFKD, drop combining characters, casefold (query_parser.fold / rank.fold). */
export function foldMarks(s) {
  const d = (s ?? '').normalize('NFKD');
  let out = '';
  for (const ch of d) if (!isCombining(ch)) out += ch;
  return casefold(out);
}

/** Python round(x, nd) for floats: correctly rounded, ties to even on the exact binary value. */
export function pyRound(x, nd = 0) {
  x = Number(x);
  if (!Number.isFinite(x) || x === 0) return x;
  const neg = x < 0;
  const a = Math.abs(x);
  // exact decomposition a = m * 2^e
  const buf = new DataView(new ArrayBuffer(8));
  buf.setFloat64(0, a);
  const hi = buf.getUint32(0), lo = buf.getUint32(4);
  const bexp = (hi >>> 20) & 0x7ff;
  let m = (BigInt(hi & 0xfffff) << 32n) | BigInt(lo);
  let e;
  if (bexp === 0) e = -1074; else { m |= 1n << 52n; e = bexp - 1075; }
  if (e >= 0) return x;                                // an integer already
  const num = m * 10n ** BigInt(nd);
  const den = 1n << BigInt(-e);
  let q = num / den;
  const r = num - q * den;
  if (r * 2n > den || (r * 2n === den && (q & 1n) === 1n)) q += 1n;
  const v = Number(`${q}e-${nd}`);
  return neg ? -v : v;
}

/** int(round(x)) in Python (ties to even). */
export function pyRoundInt(x) {
  return pyRound(x, 0);
}

/** int() of a string of Unicode decimal digits (Python accepts any Nd digit). */
export function pyIntDigits(s) {
  return Number(asciiDigits(s));
}

/** Replace every Unicode decimal digit by its ASCII digit (int()/float() accept them in Python). */
export function asciiDigits(s) {
  return (s ?? '').replace(/\p{Nd}/gu, (d) => {
    const cp = d.codePointAt(0);
    if (cp < 0x80) return d;
    let k = cp;
    while (k > 0 && /\p{Nd}/u.test(String.fromCodePoint(k - 1))) k--;
    return String((cp - k) % 10);
  });
}

// ------------------------------------------------------------------------------------------------ identifiers
const PARTS = /[A-Z]+(?=[A-Z][a-z])|[A-Z]?[a-z]+|[A-Z]+|[0-9]+/g;
const SEP = /[^0-9A-Za-z\u00C0-\uFFFF]+/;
const NAME_SPLIT = new RegExp(`(?:${PY_WS}|[_.\\-()\\[\\]{},;:+&#@!~'"])+`, 'u');

const findParts = (s) => s.match(PARTS) || [];

/** 'getUserName' -> ['get', 'user', 'name']; 'HTTPServer2' -> ['http', 'server', '2']. */
export function splitIdentifier(s) {
  const out = [];
  // Python's character class [^0-9A-Za-z\u00C0-\uFFFF] works on code points: astral characters (> U+FFFF) are
  // separators. Split on code points, not UTF-16 units.
  for (const chunk of splitCp(s ?? '')) {
    if (!chunk) continue;
    const parts = findParts(chunk);
    if (!parts.length) out.push(chunk.toLowerCase());
    else for (const p of parts) out.push(p.toLowerCase());
  }
  return out;
}

function splitCp(s) {
  const out = [];
  let cur = '';
  let sep = false;
  for (const ch of s) {
    const isSep = ch.length > 1 || SEP.test(ch);
    if (isSep) {
      if (!sep) { out.push(cur); cur = ''; }
      sep = true;
    } else {
      cur += ch;
      sep = false;
    }
  }
  out.push(cur);
  return out;
}

/** 'getUserName' -> 'getUserName get user name' for every distinct name (doc_text.symbols). */
export function symbolsText(names) {
  const out = [];
  const seen = new Set();
  for (const n of names || []) {
    if (!n || seen.has(n)) continue;
    seen.add(n);
    const parts = splitIdentifier(n);
    out.push(n);
    if (parts.length > 1) out.push(...parts);
  }
  return out.join(' ');
}

/** 'IMG_4821.jpg' -> 'IMG_4821.jpg IMG 4821 jpg' (doc_text.name). */
export function nameText(filename) {
  const name = filename || '';
  const pieces = name.split(NAME_SPLIT).filter((p) => p);
  const out = [name];
  if (!(pieces.length === 1 && pieces[0] === name)) out.push(...pieces);
  const camel = [];
  for (const p of pieces) {
    const parts = findParts(p);
    if (parts.length > 1 && parts.join('') === p) for (const x of parts) camel.push(x.toLowerCase());
  }
  out.push(...camel);
  return out.join(' ');
}

/** 'Taxes/2023' -> 'Taxes 2023' (doc_text.path). */
export function pathText(relFolder) {
  return (relFolder || '').split('/').filter((p) => p).join(' ');
}
