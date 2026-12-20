// Did-you-mean / typo correction helpers (docs/SPEC.md §8.3, §6.8). Owner: P01.
// Port of mac/sift/core/fuzzy.py (vectors: tests/vectors/fuzzy.json).

export const STEM_TOKENIZER = 'porter unicode61 remove_diacritics 2';

const q = (s) => '"' + s.replace(/"/g, '""') + '"';

/** Statements that stem `terms` with the fts_docs tokenizer; the LAST returns rows {doc, term}
 * (doc = index into `terms`; a term may yield several rows: use the first per doc). */
export function stemSql(terms) {
  const stmts = [
    [`CREATE VIRTUAL TABLE IF NOT EXISTS temp.sift_stem USING fts5(t, tokenize='${STEM_TOKENIZER}')`, []],
    ["CREATE VIRTUAL TABLE IF NOT EXISTS temp.sift_stem_v USING fts5vocab(temp, sift_stem, 'instance')", []],
    ['DELETE FROM temp.sift_stem', []],
  ];
  (terms || []).forEach((t, i) => stmts.push(['INSERT INTO temp.sift_stem(rowid, t) VALUES (?, ?)', [i, t]]));
  stmts.push(['SELECT doc, term FROM temp.sift_stem_v ORDER BY doc, offset', []]);
  return stmts;
}

export function knownSql(term) {
  return ['SELECT 1 FROM fts_docs WHERE fts_docs MATCH ? LIMIT 1', [q(term)]];
}

/** The term's own document count for §8.3 step 7, from fts5vocab (see fuzzy.py doc_count_sql). */
export function docCountSql(stem) {
  return ['SELECT doc AS docs FROM fts_docs_vocab WHERE term = ? LIMIT 1', [stem]];
}

/** Distinct trigrams of the lower-cased string, in order (code points). */
export function trigrams(s) {
  const a = Array.from(s.toLowerCase());
  const seen = [];
  for (let i = 0; i < a.length - 2; i++) {
    const g = a[i] + a[i + 1] + a[i + 2];
    if (!seen.includes(g)) seen.push(g);
  }
  return seen;
}

export function candidatesSql(stem, limit = 200) {
  const grams = trigrams(stem);
  if (!grams.length) return null;
  return ['SELECT v.term, v.docs FROM vocab_tri t JOIN vocab v ON v.id = t.rowid WHERE vocab_tri MATCH ? LIMIT ?',
    [grams.map(q).join(' OR '), Math.trunc(Number(limit))]];
}

/** Optimal string alignment distance (code points), capped at cap+1. */
export function damerau(a, b, cap = 3) {
  a = Array.from(a);
  b = Array.from(b);
  const n = a.length, m = b.length;
  if (Math.abs(n - m) > cap) return cap + 1;
  let prev2 = [];
  let prev = Array.from({ length: m + 1 }, (_, j) => j);
  for (let i = 1; i <= n; i++) {
    const cur = new Array(m + 1).fill(0);
    cur[0] = i;
    for (let j = 1; j <= m; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + cost);
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) cur[j] = Math.min(cur[j], prev2[j - 2] + 1);
    }
    if (Math.min(...cur) > cap) return cap + 1;
    prev2 = prev;
    prev = cur;
  }
  return Math.min(prev[m], cap + 1);
}

export function maxDistance(stem) {
  return Array.from(stem).length <= 5 ? 1 : 2;
}

// Python compares str keys by code point; JS < compares UTF-16 units (differs only for astral vs U+E000–U+FFFF).
function cmpCp(x, y) {
  if (x === y) return 0;
  const a = Array.from(x), b = Array.from(y);
  for (let i = 0; i < Math.min(a.length, b.length); i++) {
    if (a[i] !== b[i]) return a[i].codePointAt(0) - b[i].codePointAt(0);
  }
  return a.length - b.length;
}

/** Closest vocab term to `stem` (≤ 1 edit for ≤ 5 letters, ≤ 2 otherwise), excluding the stem itself;
 * ties -> higher docs, then alphabetical. rows: [{term, docs}] or [[term, docs]]. */
export function pick(stem, rows) {
  const s = (stem || '').toLowerCase();
  const cap = maxDistance(s);
  let best = null;
  for (const r of rows || []) {
    const [term, docs] = Array.isArray(r) ? [r[0], r[1]] : [r.term, r.docs];
    if (!term || term === s) continue;
    const d = damerau(s, term, cap);
    if (d > cap) continue;
    const key = [d, -Math.trunc(Number(docs || 0)), term];
    if (best === null || key[0] < best[0] || (key[0] === best[0] && (key[1] < best[1] || (key[1] === best[1] && cmpCp(key[2], best[2]) < 0)))) {
      best = key;
    }
  }
  return best ? best[2] : null;
}

/** Vocab stems that are proper prefixes of the (lower-cased) word, at least minLen letters (v2: a typo after the stem,
 * 'timetabel' -> stem 'timet' of 'timetable', is out of reach of the stem distance). null if there are none. */
export function prefixStemsSql(word, minLen = 4) {
  const w = Array.from((word || '').toLowerCase());
  const pre = [];
  for (let n = Math.max(1, Math.trunc(Number(minLen))); n < w.length; n++) pre.push(w.slice(0, n).join(''));
  if (!pre.length) return null;
  return [`SELECT term, docs FROM vocab WHERE term IN (${pre.map(() => '?').join(', ')})`, pre];
}

/** Prefix-stem candidates to try, longest first, then more documents, then alphabetical. */
export function prefixOrder(rows) {
  const out = [];
  for (const r of rows || []) {
    const [term, docs] = Array.isArray(r) ? [r[0], r[1]] : [r.term, r.docs];
    if (term) out.push([-Array.from(term).length, -Math.trunc(Number(docs || 0)), term]);
  }
  out.sort((a, b) => (a[0] - b[0]) || (a[1] - b[1]) || cmpCp(a[2], b[2]));
  return out.map((x) => x[2]);
}

/** A surface word found through a prefix stem is a correction only within the usual edit distance of the word. */
export function surfaceClose(word, surface) {
  const w = (word || '').toLowerCase();
  if (!surface || surface === w) return false;
  const cap = maxDistance(w);
  return damerau(w, surface, cap) <= cap;
}

export function surfaceSql(stem) {
  return ["SELECT snippet(fts_docs, -1, char(2), char(3), '', 1) AS s FROM fts_docs WHERE fts_docs MATCH ? LIMIT 1",
    [q(stem)]];
}

/** The lower-cased text between the first \x02 and the next \x03, or null. */
export function surfaceOf(snippetText) {
  if (!snippetText) return null;
  const i = snippetText.indexOf('\x02');
  if (i < 0) return null;
  const j = snippetText.indexOf('\x03', i + 1);
  const w = snippetText.slice(i + 1, j >= 0 ? j : snippetText.length).toLowerCase();
  return w || null;
}
