// Rescoring of the top rows (docs/SPEC.md §8.5). Owner: P01.
// Port of mac/sift/core/rank.py (vectors: tests/vectors/rank.json).
import { foldMarks, pyStrip, pyRound } from './identifiers.js';

const DAY = 86400.0;

/** NFKD + drop combining marks + casefold. */
export const fold = (s) => foldMarks(s || '');

/** 'report.final.pdf' -> 'report.final'; dotfiles keep their name. */
export function nameStem(name) {
  name = name || '';
  const i = name.lastIndexOf('.');
  return i > 0 ? name.slice(0, i) : name;
}

function C(shared, key, dflt) {
  let cur = shared?.constants?.search;
  for (const p of key.split('.')) {
    if (cur === null || typeof cur !== 'object' || !(p in cur)) return dflt;
    cur = cur[p];
  }
  return cur;
}

function cqTerms(cq) {
  if (cq == null) return [[], ''];
  if (cq.isCompiledQuery) return [[...(cq.plainTerms || [])], String(cq.q || '')];
  const pt = cq.plainTerms && cq.plainTerms.length ? cq.plainTerms : (cq.terms && cq.terms.length ? cq.terms : []);
  return [[...pt], String(cq.q || '')];
}

const truthy = (v) => !(v === null || v === undefined || v === 0 || v === false || v === '');

export function scoreRow(row, terms, q, now, shared) {
  let s = -Number(row.s !== null && row.s !== undefined ? row.s : (row.bm25 ?? 0.0));
  const ageDays = Math.max(0.0, (now - Number(row.best_date || 0.0)) / DAY);
  const rec = C(shared, 'recency', { boost: 0.3, halfLifeDays: 60 });
  s *= 1.0 + Number(rec.boost) * 0.5 ** (ageDays / Number(rec.halfLifeDays));
  if (truthy(row.favorite)) s *= Number(C(shared, 'favorite', 1.3));
  const op = C(shared, 'openedRecently', { factor: 1.15, days: 30 });
  const lo = row.last_opened;
  if (lo !== null && lo !== undefined && now - Number(lo) <= Number(op.days) * DAY) s *= Number(op.factor);
  const stem = fold(nameStem(String(row.name || '')));
  if (stem && (terms.some((t) => fold(t) === stem) || (q && fold(pyStrip(q)) === stem))) {
    s *= Number(C(shared, 'exactName', 1.5));
  }
  if ((row.status || 'ok') !== 'ok') s *= Number(C(shared, 'unavailable', 0.7));
  return s;
}

/** rows: [{id, s (bm25, lower better), best_date, favorite, last_opened, name, status}] -> new array sorted by
 * score DESC, best_date DESC, id DESC; each row gets `score` (rounded to 6 dp like Python's round). */
export function rescore(rows, cq, now, shared) {
  const [terms, q] = cqTerms(cq);
  const out = (rows || []).map((r) => ({ ...r, score: pyRound(scoreRow(r, terms, q, now, shared), 6) }));
  out.sort((a, b) => (b.score - a.score) || (Number(b.best_date || 0) - Number(a.best_date || 0)) || (Number(b.id) - Number(a.id)));
  return out;
}
