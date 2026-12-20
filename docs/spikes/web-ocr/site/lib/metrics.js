// Accuracy metrics used by every demo. Search cares about "can I find this word", so the headline
// number is WORD RECALL: share of ground-truth tokens (>=2 alphanumerics, lower-cased) present in the OCR output.
export const tokens = s => (s.toLowerCase().match(/[a-z0-9]{2,}/g) || []);
export function wordScores(truth, got) {
  const g = new Map(); for (const t of tokens(got)) g.set(t, (g.get(t) || 0) + 1);
  const T = tokens(truth); let hit = 0; const missed = [];
  for (const t of T) { const n = g.get(t) || 0; if (n > 0) { hit++; g.set(t, n - 1); } else missed.push(t); }
  const G = tokens(got).length;
  return { recall: +(hit / T.length).toFixed(3), precision: +(G ? hit / G : 0).toFixed(3), truthWords: T.length, missed };
}
// Character error rate (edit distance / truth length) after whitespace normalisation. Only meaningful
// for single-column text read in order.
export function cer(truth, got) {
  const a = truth.replace(/\s+/g, ' ').trim(), b = got.replace(/\s+/g, ' ').trim();
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    for (let j = 1; j <= b.length; j++) cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    prev = cur;
  }
  return +(prev[b.length] / a.length).toFixed(4);
}
