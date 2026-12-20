// Meaning search core: BERT WordPiece tokenizer, static int8 embedding table, chunker, float16 (docs/V2-PLAN.md §7.4).
// Owner: W1-ENGINE. Port of mac/sift/core/embed.py (the source of truth; vectors: tests/vectors/embed.json from
// tools/gen_vectors_embed.py). Read embed.py's docstring for the model2vec details and the determinism rules: every sum
// runs in double precision in a fixed order (tokens, then dimensions) and the result is rounded to float32 once.
//
// Int8 table file (embeddings.int8.bin, little-endian): bytes 0-7 "SIFTE8\0\0"; u32 version 1; u32 rows; u32 dims;
// u32 reserved 0; then f32 scale[rows]; then i8 q[rows*dims]. The browser only reads it (the build derives it).

export const MAGIC = 'SIFTE8\0\0';
export const VERSION = 1;
export const HEADER_BYTES = 24;
export const DIMS = 256;
export const MAX_TOKENS = 512;
export const MAX_WORD_CHARS = 100;
export const UNK = '[UNK]';
const CONT = '##';
// the tokenizer's added tokens: matched in the raw text before normalisation (HF tokenizers), when in the vocab
export const SPECIALS = Object.freeze(['[PAD]', '[UNK]', '[CLS]', '[SEP]', '[MASK]']);
export const COLUMNS = Object.freeze(['title', 'content', 'ocr', 'transcript']);
export const DEFAULT_CHUNK_CHARS = 1000;
export const DEFAULT_MAX_CHUNKS = 64;
const MIN_WORDS = 3;

// ----------------------------------------------------------------------------------------------- characters
// Rust char::is_whitespace (White_Space): the HF BERT normalizer and pre-tokenizer set.
const RUST_WS = new Set(Array.from('\t\n\x0b\x0c\r \x85\xa0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009' +
  '\u200a\u2028\u2029\u202f\u205f\u3000'));
// chunker whitespace: a fixed list (Python str.isspace and JS \s disagree on a few code points)
const CHUNK_WS = new Set(Array.from('\t\n\x0b\x0c\r \xa0\u2028\u2029\u3000'));
const SENTENCE_END = new Set(['.', '!', '?', '\u2026']);
const CJK_SENTENCE_END = new Set(['\u3002', '\uff01', '\uff1f']);
const RE_CONTROL = /^\p{C}$/u;
const RE_MN = /^\p{Mn}$/u;
const RE_PUNCT = /^\p{P}$/u;
const RE_WORD = /^[\p{L}\p{N}\p{M}]$/u;

const isControl = (c) => c !== '\t' && c !== '\n' && c !== '\r' && RE_CONTROL.test(c);

function isCjk(cp) {
  return (cp >= 0x4E00 && cp <= 0x9FFF) || (cp >= 0x3400 && cp <= 0x4DBF) || (cp >= 0x20000 && cp <= 0x2A6DF)
    || (cp >= 0x2A700 && cp <= 0x2B73F) || (cp >= 0x2B740 && cp <= 0x2B81F) || (cp >= 0x2B920 && cp <= 0x2CEAF)
    || (cp >= 0xF900 && cp <= 0xFAFF) || (cp >= 0x2F800 && cp <= 0x2FA1F);
}

function isPunct(c) {
  const o = c.codePointAt(0);
  if ((o >= 33 && o <= 47) || (o >= 58 && o <= 64) || (o >= 91 && o <= 96) || (o >= 123 && o <= 126)) return true;
  return RE_PUNCT.test(c);
}

// ----------------------------------------------------------------------------------------------- tokenizer
/** vocab.txt: one token per line; the id of a token is its line number. */
export class Vocab {
  constructor(tokens) {
    this.tokens = Array.from(tokens);
    this.index = new Map();
    this.tokens.forEach((t, i) => { if (!this.index.has(t)) this.index.set(t, i); });
    this.unkId = this.index.has(UNK) ? this.index.get(UNK) : null;
    this.specials = SPECIALS.filter((t) => this.index.has(t));
  }
  get size() { return this.tokens.length; }
}

/** @param {string|Uint8Array|ArrayBuffer} text */
export function loadVocab(text) {
  const s = typeof text === 'string' ? text : new TextDecoder('utf-8').decode(text);
  const lines = s.split('\n');
  if (lines.length && lines[lines.length - 1] === '') lines.pop();
  return new Vocab(lines.map((l) => (l.endsWith('\r') ? l.slice(0, -1) : l)));
}

/** HF BertNormalizer(clean_text, handle_chinese_chars, strip_accents = lowercase, lowercase). */
export function normalize(text) {
  let out = '';
  for (const c of String(text || '')) {
    const o = c.codePointAt(0);
    if (o === 0 || o === 0xFFFD || isControl(c)) continue;
    if (RUST_WS.has(c)) out += ' ';
    else if (isCjk(o)) out += ' ' + c + ' ';
    else out += c;
  }
  let s = '';
  for (const c of out.normalize('NFD')) if (!RE_MN.test(c)) s += c;
  return s.toLowerCase();
}

/** Normalise, then split on whitespace and around every punctuation character (HF BertPreTokenizer). */
export function basicTokenize(text) {
  const words = [];
  let cur = '';
  for (const c of normalize(text)) {
    if (RUST_WS.has(c)) {
      if (cur) { words.push(cur); cur = ''; }
    } else if (isPunct(c)) {
      if (cur) { words.push(cur); cur = ''; }
      words.push(c);
    } else cur += c;
  }
  if (cur) words.push(cur);
  return words;
}

/** Greedy longest-match-first WordPiece with '##' continuations; null when the word is [UNK]. */
export function wordpiece(word, vocab) {
  const chars = Array.from(word);
  const n = chars.length;
  if (n > MAX_WORD_CHARS) return null;
  const out = [];
  let start = 0;
  while (start < n) {
    let end = n;
    let cur = null;
    while (start < end) {
      let sub = chars.slice(start, end).join('');
      if (start > 0) sub = CONT + sub;
      const i = vocab.index.get(sub);
      if (i !== undefined) { cur = i; break; }
      end--;
    }
    if (cur === null) return null;
    out.push(cur);
    start = end;
  }
  return out;
}

/**
 * [[isSpecial, piece]]: the vocab's special tokens ([CLS], [SEP], ...) found literally in the raw text are pieces of
 * their own (leftmost, then longest), as the HF tokenizer's added tokens are.
 */
export function splitSpecials(text, vocab) {
  const t = String(text || '');
  const specials = vocab.specials || [];
  if (!specials.length || !t.includes('[')) return [[false, t]];
  const out = [];
  let pos = 0;
  for (;;) {
    let best = null;
    for (const sp of specials) {
      const i = t.indexOf(sp, pos);
      if (i >= 0 && (best === null || i < best[0] || (i === best[0] && sp.length > best[1].length))) best = [i, sp];
    }
    if (best === null) { out.push([false, t.slice(pos)]); return out; }
    if (best[0] > pos) out.push([false, t.slice(pos, best[0])]);
    out.push([true, best[1]]);
    pos = best[0] + best[1].length;
  }
}

/** Token ids of `text` (no [CLS]/[SEP] added): [UNK] dropped (model2vec), then the first `maxTokens`. */
export function tokenize(text, vocab, maxTokens = MAX_TOKENS) {
  const ids = [];
  for (const [special, piece] of splitSpecials(text, vocab)) {
    const pieces = special ? [[vocab.index.get(piece)]] : basicTokenize(piece).map((w) => wordpiece(w, vocab));
    for (const p of pieces) {
      if (p === null) continue;
      for (const i of p) {
        if (i === vocab.unkId) continue;
        ids.push(i);
        if (ids.length >= maxTokens) return ids;
      }
    }
  }
  return ids;
}

// ----------------------------------------------------------------------------------------------- table
/**
 * Parse embeddings.int8.bin. Returns {rows, dims, scale: Float32Array, q: Int8Array} (views into a copy when the
 * input is not 4-byte aligned).
 * @param {ArrayBuffer|Uint8Array} buf
 */
export function readTable(buf) {
  let u8 = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
  if (u8.byteLength < HEADER_BYTES) throw new Error('embedding table: bad magic');
  for (let i = 0; i < 8; i++) if (u8[i] !== MAGIC.charCodeAt(i)) throw new Error('embedding table: bad magic');
  const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
  const version = dv.getUint32(8, true);
  const rows = dv.getUint32(12, true);
  const dims = dv.getUint32(16, true);
  const reserved = dv.getUint32(20, true);
  if (version !== VERSION) throw new Error(`embedding table: unsupported version ${version}`);
  if (reserved !== 0 || rows <= 0 || dims <= 0) throw new Error('embedding table: bad header');
  const want = HEADER_BYTES + rows * 4 + rows * dims;
  if (u8.byteLength !== want) throw new Error(`embedding table: ${u8.byteLength} bytes, expected ${want}`);
  if (u8.byteOffset % 4 !== 0) u8 = u8.slice();
  const scale = new Float32Array(rows);
  const sv = new DataView(u8.buffer, u8.byteOffset + HEADER_BYTES, rows * 4);
  for (let i = 0; i < rows; i++) scale[i] = sv.getFloat32(i * 4, true);
  const q = new Int8Array(u8.buffer, u8.byteOffset + HEADER_BYTES + rows * 4, rows * dims);
  return { rows, dims, scale, q };
}

/** The table file bytes (tests and tools; the browser never writes one). */
export function writeTable({ rows, dims, scale, q }) {
  const out = new Uint8Array(HEADER_BYTES + rows * 4 + rows * dims);
  for (let i = 0; i < 8; i++) out[i] = MAGIC.charCodeAt(i);
  const dv = new DataView(out.buffer);
  dv.setUint32(8, VERSION, true);
  dv.setUint32(12, rows, true);
  dv.setUint32(16, dims, true);
  dv.setUint32(20, 0, true);
  for (let i = 0; i < rows; i++) dv.setFloat32(HEADER_BYTES + i * 4, scale[i], true);
  out.set(new Uint8Array(q.buffer, q.byteOffset, rows * dims), HEADER_BYTES + rows * 4);
  return out;
}

// ----------------------------------------------------------------------------------------------- embed
/** Mean of the dequantised rows of `ids`, L2-normalised (Float32Array(dims)); null when empty or zero. */
export function embedIds(ids, table) {
  const { rows, dims, scale, q } = table;
  const use = [];
  for (const x of ids || []) { const i = Number(x); if (Number.isInteger(i) && i >= 0 && i < rows) use.push(i); }
  if (!use.length) return null;
  const sums = new Float64Array(dims);
  for (const i of use) {
    const s = scale[i];
    const base = i * dims;
    for (let d = 0; d < dims; d++) sums[d] += q[base + d] * s;
  }
  const n = use.length;
  let ss = 0;
  for (let d = 0; d < dims; d++) { sums[d] = sums[d] / n; ss += sums[d] * sums[d]; }
  const norm = Math.sqrt(ss);
  if (norm === 0) return null;
  const out = new Float32Array(dims);
  for (let d = 0; d < dims; d++) out[d] = sums[d] / norm;
  return out;
}

export function embed(text, vocab, table) {
  return embedIds(tokenize(text, vocab), table);
}

// ----------------------------------------------------------------------------------------------- chunker
/** Runs of letters, digits and marks; every CJK ideograph or kana counts as a word of its own. */
export function countWords(chars) {
  let n = 0;
  let inside = false;
  for (const c of chars) {
    const o = c.codePointAt(0);
    if (isCjk(o) || (o >= 0x3040 && o <= 0x30FF)) { n++; inside = false; continue; }
    const w = RE_WORD.test(c);
    if (w && !inside) n++;
    inside = w;
  }
  return n;
}

// The end of the chunk that starts at `pos`: the last paragraph break, else line break, else sentence end, else
// space in the second half of the window [pos, limit]; else a hard cut at `limit` (embed.py _break_at).
function breakAt(a, pos, limit, n, chunkChars) {
  const lo = pos + Math.max(1, Math.floor(chunkChars / 2));
  const top = Math.min(limit, n - 1);
  for (let i = top; i >= lo; i--) {
    if (a[i] !== '\n') continue;
    let j = i + 1;
    while (j < n && (a[j] === ' ' || a[j] === '\t' || a[j] === '\r')) j++;
    if (j < n && a[j] === '\n') return i;
  }
  for (let i = top; i >= lo; i--) if (a[i] === '\n') return i;
  for (let b = limit; b >= lo; b--) {
    const i = b - 1;
    if (i < pos) break;
    const c = a[i];
    if (CJK_SENTENCE_END.has(c) || (SENTENCE_END.has(c) && (b === n || CHUNK_WS.has(a[b])))) return b;
  }
  for (let i = top; i >= lo; i--) if (CHUNK_WS.has(a[i])) return i;
  return limit;
}

/** Code-point spans [start, end) of the pieces of `text` (each <= chunkChars, trimmed of whitespace). */
export function splitText(text, chunkChars) {
  const a = Array.from(String(text || ''));
  const n = a.length;
  const out = [];
  const cc = Math.max(1, Math.trunc(Number(chunkChars)) || 1);
  let pos = 0;
  while (pos < n) {
    while (pos < n && CHUNK_WS.has(a[pos])) pos++;
    if (pos >= n) break;
    const limit = pos + cc;
    let cut = limit >= n ? n : breakAt(a, pos, limit, n, cc);
    if (cut <= pos) cut = Math.min(n, limit);
    let end = cut;
    while (end > pos && CHUNK_WS.has(a[end - 1])) end--;
    if (end > pos) out.push([pos, end]);
    pos = cut;
  }
  return out;
}

/**
 * [{col, charStart, charEnd, text}] over doc.title (one chunk), content, ocr and transcript. Pieces with fewer than
 * 3 words are dropped; at most maxChunks per file; offsets in code points.
 * @param {{title?:string, content?:string, ocr?:string, transcript?:string}} doc
 * @param {{chunkChars?:number, maxChunks?:number, shared?:object}} [opts]
 */
export function chunks(doc, opts = {}) {
  const E = (opts.shared && opts.shared.constants && opts.shared.constants.embed) || {};
  const chunkChars = Number(opts.chunkChars ?? E.chunkChars ?? DEFAULT_CHUNK_CHARS);
  const maxChunks = Number(opts.maxChunks ?? E.maxChunks ?? DEFAULT_MAX_CHUNKS);
  const out = [];
  for (const col of COLUMNS) {
    const text = doc ? doc[col] : null;
    if (typeof text !== 'string' || !text) continue;
    const a = Array.from(text);
    for (const [s, e] of splitText(text, chunkChars)) {
      if (out.length >= maxChunks) return out;
      const piece = a.slice(s, e);
      if (countWords(piece) < MIN_WORDS) continue;
      out.push({ col, charStart: s, charEnd: e, text: piece.join('') });
      if (col === 'title') break;
    }
  }
  return out;
}

// ----------------------------------------------------------------------------------------------- float16
function roundEven(v) {
  const f = Math.floor(v);
  const d = v - f;
  if (d > 0.5) return f + 1;
  if (d < 0.5) return f;
  return f % 2 === 0 ? f : f + 1;
}

/** IEEE half bits of x, round to nearest even (overflow -> infinity). */
export function f16Bits(x) {
  if (Number.isNaN(x)) return 0x7E00;
  const sign = x < 0 || Object.is(x, -0) ? 0x8000 : 0;
  const a = Math.abs(x);
  if (a === Infinity) return sign | 0x7C00;
  if (a < 2 ** -14) return sign | roundEven(a * 2 ** 24);
  let e = Math.floor(Math.log2(a));
  if (2 ** e > a) e--;
  else if (2 ** (e + 1) <= a) e++;
  let r = roundEven((a / 2 ** e - 1) * 1024);
  if (r === 1024) { r = 0; e++; }
  if (e > 15) return sign | 0x7C00;
  return sign | ((e + 15) << 10) | r;
}

export function f16Value(h) {
  const sign = h & 0x8000 ? -1 : 1;
  const e = (h >> 10) & 0x1F;
  const m = h & 0x3FF;
  if (e === 0) return sign * m * 2 ** -24;
  if (e === 31) return m === 0 ? sign * Infinity : NaN;
  return sign * (1 + m / 1024) * 2 ** (e - 15);
}

/** float16 little-endian bytes (Uint8Array) of a vector. */
export function toF16(vec) {
  const n = vec.length;
  const out = new Uint8Array(n * 2);
  const dv = new DataView(out.buffer);
  for (let i = 0; i < n; i++) dv.setUint16(i * 2, f16Bits(Number(vec[i])), true);
  return out;
}

/** Float32Array of float16 little-endian bytes. */
export function fromF16(bytes) {
  const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  if (u8.byteLength % 2) throw new Error('float16 bytes must have an even length');
  const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
  const out = new Float32Array(u8.byteLength / 2);
  for (let i = 0; i < out.length; i++) out[i] = f16Value(dv.getUint16(i * 2, true));
  return out;
}

/** Cosine similarity in double precision (sums in order); 0 when a vector is zero or the lengths differ. */
export function cosine(a, b) {
  if (!a || !b || a.length !== b.length || !a.length) return 0;
  let dot = 0, na = 0, nb = 0;
  for (let i = 0; i < a.length; i++) {
    const x = Number(a[i]);
    const y = Number(b[i]);
    dot += x * y;
    na += x * x;
    nb += y * y;
  }
  if (na === 0 || nb === 0) return 0;
  return dot / (Math.sqrt(na) * Math.sqrt(nb));
}
