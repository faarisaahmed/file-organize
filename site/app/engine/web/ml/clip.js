// Pure MobileCLIP helpers (label table decoding, zero-shot ranking) for the ml worker. Owner: P09. Node-testable.
import { ERR, SiftError } from '../../contract.js';

export const LOGIT_SCALE = 100;

/** labels.json -> {labels, dim, emb} with rows re-normalised as Float32. */
export function decodeTable(doc) {
  if (!doc || doc.schema !== 1 || !doc.dim || !Array.isArray(doc.labels)) throw new SiftError(ERR.CORRUPT, 'bad labels table');
  const bin = atob(doc.b64);
  const u8 = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) u8[i] = bin.charCodeAt(i);
  const n = doc.labels.length;
  const dim = doc.dim;
  const emb = new Float32Array(n * dim);
  const dv = new DataView(u8.buffer);
  for (let r = 0; r < n; r++) {
    let s = 0;
    for (let i = 0; i < dim; i++) { const v = (doc.dtype === 'int16' ? dv.getInt16((r * dim + i) * 2, true) / doc.scale : dv.getFloat32((r * dim + i) * 4, true)); emb[r * dim + i] = v; s += v * v; }
    s = Math.sqrt(s) || 1;
    for (let i = 0; i < dim; i++) emb[r * dim + i] /= s;
  }
  return { labels: doc.labels, dim, emb };
}

/** cosine scores -> [{label, confidence}] summed per canonical label, best first. */
export function rank(scores, labels, top = 8) {
  let max = -Infinity;
  for (const s of scores) if (s > max) max = s;
  let sum = 0;
  const p = scores.map((s) => { const e = Math.exp(LOGIT_SCALE * (s - max)); sum += e; return e; });
  const by = new Map();
  p.forEach((v, k) => by.set(labels[k], (by.get(labels[k]) || 0) + v / sum));
  return [...by.entries()].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1)).slice(0, top)
    .map(([label, c]) => ({ label, confidence: Math.round(c * 1000) / 1000 }));
}

