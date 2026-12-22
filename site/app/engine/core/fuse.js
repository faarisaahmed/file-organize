// Reciprocal rank fusion (docs/V2-PLAN.md §7.3). Owner: W1-CORE.
// Port of mac/sift/core/fuse.py (vectors: tests/vectors/fuse.json).
//
// rrf(lists, k): every list is ranked best first (ids; a repeat inside one list counts once, at its first place).
// score(id) = sum over the lists that hold it of 1 / (k + rank), rank counted from 1, summed in list order so both
// ports produce the same float. Output: [{id, score}] by score descending, then id ascending (deterministic).

/** @param {Iterable<number>[]} lists @param {number} [k] @returns {{id:number, score:number}[]} */
export function rrf(lists, k = 60) {
  const kk = Number(k);
  const score = new Map();
  for (const lst of lists) {
    const seen = new Set();
    let rank = 0;
    for (const raw of lst) {
      const i = Math.trunc(Number(raw));
      if (seen.has(i)) continue;
      seen.add(i);
      rank += 1;
      score.set(i, (score.get(i) ?? 0.0) + 1.0 / (kk + rank));
    }
  }
  return [...score.entries()].sort((a, b) => (b[1] - a[1]) || (a[0] - b[0])).map(([id, s]) => ({ id, score: s }));
}
