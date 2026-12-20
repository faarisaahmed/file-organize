// sniff.js (P08; lifted from docs/spikes/web-formats) - is this text or binary, and in which encoding?  No dependencies: BOMs, a NUL/control-byte test, a strict
// UTF-8 test (TextDecoder fatal mode) and a small scoring detector for legacy encodings built on the browser's own
// TextDecoder tables (so it costs ~3 KB instead of jschardet's 1.1 MB).  Works in a Worker and in Node.
//
//   sniffText(bytes, truncated) -> { isText, encoding, bom, confidence }      encoding is a WHATWG label usable with TextDecoder
//   decodeText(bytes, encoding) -> string

const dec = (label, fatal) => new TextDecoder(label, { fatal });

/** UTF-16 without a BOM: ASCII-heavy text has a NUL in every other byte */
function utf16NoBom(b) {
  const n = Math.min(b.length & ~1, 4096);
  if (n < 8) return null;
  let even = 0, odd = 0;
  for (let i = 0; i < n; i += 2) { if (b[i] === 0) even++; if (b[i + 1] === 0) odd++; }
  const half = n / 2;
  if (odd > half * 0.4 && even < half * 0.05) return 'utf-16le';
  if (even > half * 0.4 && odd < half * 0.05) return 'utf-16be';
  return null;
}

const isLatinLetter = (c) => (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || (c >= 0xc0 && c <= 0x24f && c !== 0xd7 && c !== 0xf7);
const isCyr = (c) => c >= 0x400 && c <= 0x4ff;
const isUpper = (ch) => ch !== ch.toLowerCase();
const isLower = (ch) => ch !== ch.toUpperCase();

/** plausibility of `text` as natural-language text decoded from a SINGLE-BYTE code page; higher is better, about -3..1 */
function scoreSingleByte(text) {
  let good = 0, bad = 0, high = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (c < 0x80) continue;
    high++;
    const ch = text[i], prev = i > 0 ? text.charCodeAt(i - 1) : 32, next = i + 1 < text.length ? text.charCodeAt(i + 1) : 32;
    if (c < 0xa0 || c === 0xfffd) { bad += 3; continue; }                          // C1 control = wrong code page
    const letter = isLatinLetter(c) || isCyr(c) || (c >= 0x370 && c <= 0x3ff);
    if (letter) {
      const pl = isLatinLetter(prev) || isCyr(prev), nl = isLatinLetter(next) || isCyr(next);
      // a word that mixes Latin and Cyrillic, or has an upper-case letter after a lower-case one ("cafÈ", "пРИВЕТ"), is a mis-decode
      if ((isCyr(c) && ((pl && !isCyr(prev)) || (nl && !isCyr(next)))) || (!isCyr(c) && (isCyr(prev) || isCyr(next)))) bad += 2;
      else if (isUpper(ch) && pl && isLower(text[i - 1])) bad += 2;
      else good += 1;
    } else if (c === 0x2019 || c === 0x2018 || c === 0x201c || c === 0x201d || c === 0x2013 || c === 0x2014 || c === 0x2026 || c === 0x20ac || c === 0xab || c === 0xbb || c === 0xa0 || c === 0xb0 || c === 0xa9 || c === 0xa3 || c === 0xa7 || c === 0x201e || c === 0xbf || c === 0xa1) {
      // typographic punctuation is fine at word edges; "¿" and "¡" only at the start of a word
      good += (c === 0xbf || c === 0xa1) && isLatinLetter(prev) ? -2 : 0.5;
    } else {
      bad += (isLatinLetter(prev) || isCyr(prev)) && (isLatinLetter(next) || isCyr(next)) ? 2 : 1;   // symbol in the middle of a word
    }
  }
  return high === 0 ? 0 : (good - bad) / high;
}

// the most frequent characters of each script: real text is full of them, a mis-decode almost never hits them
const TOP = {
  zhS: new Set('的一是不了人我在有他这为之大来以个中上们到说国和地也子时道出而要于就下得可你年生自会那后能对着事其里所去行过家十用发天如然作方成者多日都三小军二无同么经法当起与好看学进种将还分此心前面又定见只主没公从'),
  zhT: new Set('的一是不了人我在有他這為之大來以個中上們到說國和地也子時道出而要於就下得可你年生自會那後能對著事其裡所去行過家十用發天如然作方成者多日都三小軍二無同麼經法當起與好看學進種將還分此心前面又定見只主沒公從'),
};

/** plausibility of `text` decoded from a MULTI-BYTE CJK encoding, 0..1 */
function scoreCJK(text, label) {
  let high = 0, kana = 0, hangul = 0, top = 0, bad = 0, han = 0;
  const set = label === 'big5' ? TOP.zhT : TOP.zhS;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (c < 0x80) continue;
    high++;
    if (c >= 0x3040 && c <= 0x30ff) kana++;
    else if (c >= 0xac00 && c <= 0xd7a3) hangul++;
    else if (c >= 0x4e00 && c <= 0x9fff) { han++; if (set.has(text[i])) top++; } else if ((c >= 0x3000 && c <= 0x303f) || (c >= 0xff01 && c <= 0xff5e)) { /* CJK punctuation / full-width forms: neutral */ } else bad++;   // half-width katakana, PUA, box drawing, rare blocks...
  }
  if (high < 2) return 0;
  const badRatio = bad / high;
  if (label === 'shift_jis' || label === 'euc-jp') return kana / high - badRatio * 2;                 // Japanese prose is 40-60% kana
  if (label === 'euc-kr') return hangul / high * 0.9 - badRatio * 2 - (han / high) * 2;              // Korean prose is ~all Hangul
  return (top / Math.max(1, han)) * 1.5 - badRatio * 2 - (hangul + kana) / high;                      // Chinese: share of very common characters
}

const MULTI = ['shift_jis', 'euc-jp', 'euc-kr', 'big5', 'gb18030'];
const SINGLE = ['windows-1252', 'windows-1251', 'koi8-r', 'windows-1250', 'macintosh', 'iso-8859-5', 'ibm866'];

/** pick a legacy encoding for bytes that are text but not valid UTF-8.  `preferred` wins ties (make it a user setting). */
export function detectLegacy(bytes, preferred = 'windows-1252') {
  const sample = bytes.length > 16384 ? bytes.subarray(0, 16384) : bytes;
  let best = null;
  for (const label of MULTI) {
    let text;
    try { text = dec(label, true).decode(sample.length < bytes.length ? sample.subarray(0, sample.length - 1) : sample); } catch { continue; }
    const s = scoreCJK(text, label);
    if (s > 0.2 && (!best || s > best.score)) best = { encoding: label, score: s };
  }
  if (best) return { encoding: best.encoding, confidence: Math.min(1, best.score + 0.3) };
  const order = [preferred, ...SINGLE.filter((l) => l !== preferred)];
  for (const label of order) {
    const s = scoreSingleByte(dec(label, false).decode(sample));
    if (!best || s > best.score + 0.05) best = { encoding: label, score: s };        // must beat an earlier candidate clearly
  }
  return { encoding: best.encoding, confidence: Math.max(0.1, Math.min(0.9, (best.score + 1) / 2)) };
}

/**
 * @param {Uint8Array} bytes  the first bytes of the file (16-64 KiB is plenty)
 * @param {boolean} truncated true when `bytes` is not the whole file (a multi-byte character may be cut at the end)
 */
export function sniffText(bytes, truncated = false, preferred = 'windows-1252') {
  const n = bytes.length;
  if (n === 0) return { isText: true, encoding: 'utf-8', bom: false, confidence: 1 };
  if (n >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) return { isText: true, encoding: 'utf-8', bom: true, confidence: 1 };
  if (n >= 4 && bytes[0] === 0xff && bytes[1] === 0xfe && bytes[2] === 0 && bytes[3] === 0) return { isText: true, encoding: 'utf-32le', bom: true, confidence: 1 };   // no TextDecoder for UTF-32: decodeText handles it
  if (n >= 4 && bytes[0] === 0 && bytes[1] === 0 && bytes[2] === 0xfe && bytes[3] === 0xff) return { isText: true, encoding: 'utf-32be', bom: true, confidence: 1 };
  if (n >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe) return { isText: true, encoding: 'utf-16le', bom: true, confidence: 1 };
  if (n >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) return { isText: true, encoding: 'utf-16be', bom: true, confidence: 1 };
  const u16 = utf16NoBom(bytes);
  if (u16) return { isText: true, encoding: u16, bom: false, confidence: 0.8 };

  // binary test: any NUL, or more than 1% other control bytes that never occur in text
  let ctrl = 0, high = 0;
  const lim = Math.min(n, 65536);
  for (let i = 0; i < lim; i++) {
    const c = bytes[i];
    if (c === 0) return { isText: false, encoding: null, bom: false, confidence: 1 };
    if (c < 32 && c !== 9 && c !== 10 && c !== 13 && c !== 12 && c !== 27 && c !== 8) ctrl++;
    else if (c >= 0x80) high++;
  }
  if (ctrl > lim * 0.01) return { isText: false, encoding: null, bom: false, confidence: 0.9 };
  if (high === 0) return { isText: true, encoding: 'utf-8', bom: false, confidence: 1 };          // pure ASCII

  // strict UTF-8.  If the sample was cut, drop a possibly incomplete final character first.
  let end = lim;
  if (truncated || lim < n) { let k = 0; while (k < 4 && end > 0 && (bytes[end - 1] & 0xc0) === 0x80) { end--; k++; } if (end > 0 && bytes[end - 1] >= 0xc0) end--; }
  try { dec('utf-8', true).decode(bytes.subarray(0, end)); return { isText: true, encoding: 'utf-8', bom: false, confidence: 1 }; } catch { /* not UTF-8 */ }
  const legacy = detectLegacy(bytes.subarray(0, lim), preferred);
  return { isText: true, encoding: legacy.encoding, bom: false, confidence: legacy.confidence };
}

/** bytes -> string in the sniffed encoding (never throws; undecodable bytes become U+FFFD) */
export function decodeText(bytes, encoding = 'utf-8') {
  if (encoding === 'utf-32le' || encoding === 'utf-32be') {
    const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength & ~3); let s = '';
    for (let i = 4; i < dv.byteLength; i += 4) { const cp = dv.getUint32(i, encoding === 'utf-32le'); s += cp <= 0x10ffff ? String.fromCodePoint(cp) : '\ufffd'; }
    return s;
  }
  let dec; try { dec = new TextDecoder(encoding); } catch { dec = new TextDecoder('utf-8'); }   // unknown label (from a file's own claim): fall back
  return dec.decode(bytes);
}
