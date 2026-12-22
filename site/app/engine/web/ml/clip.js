// Pure TinyCLIP helpers shared by the ml worker, the clip-text worker, the MlClient, the labels stage and the photo
// search provider: preprocessing, the label table, zero-shot ranking. Owner: P09; v2: W2-PHOTOS. Node-testable.

export const CLIP_MODEL = 'tinyclip-39m';
/** Written with every image vector and label table: model id @ pinned revision (models-web.json `base`). */
export const CLIP_TAG = 'tinyclip-39m@3db5c5bb';
export const DIM = 512;
export const TABLE_PREFIX = 'clip-labels:';

/** CLIP was trained on captions: a bare word matches photos better as one. */
export const promptText = (p) => `a photo of ${p}`;

/** labels.json -> [{prompt, label}]: the zero-shot vocabulary (its `mobileclip` map: prompt -> canonical id). */
export function promptRows(doc) {
  const map = (doc && doc.mobileclip) || {};
  return Object.keys(map).filter((p) => map[p]).map((p) => ({ prompt: p, label: map[p] }));
}

/** The table's IndexedDB key: model id + revision + a hash of the prompts (a changed vocabulary makes a new table). */
export function tableKey(rows) {
  let h = 0x811c9dc5;                               // FNV-1a
  for (const ch of rows.map((r) => `${promptText(r.prompt)}>${r.label}`).join('\n')) h = Math.imul(h ^ ch.codePointAt(0), 0x01000193) >>> 0;
  return `${TABLE_PREFIX}${CLIP_TAG}:${rows.length}:${h.toString(16)}`;
}

/** Is `t` a usable table for `rows` (a kept one may be damaged)? */
export function validTable(t, rows) {
  if (!t || t.model !== CLIP_TAG || t.dim !== DIM || !Array.isArray(t.labels) || !(t.emb instanceof Float32Array)) return false;
  if (t.labels.length !== rows.length || t.emb.length !== rows.length * DIM || rows.some((r, i) => r.label !== t.labels[i])) return false;
  for (let r = 0; r < rows.length; r++) {
    let s = 0;
    for (let i = r * DIM; i < (r + 1) * DIM; i++) s += t.emb[i] * t.emb[i];
    if (!(Math.abs(s - 1) < 1e-3)) return false;
  }
  return true;
}

/** L2-normalise every `dim`-long row in place. */
export function normalizeRows(a, dim) {
  for (let o = 0; o < a.length; o += dim) {
    let s = 0;
    for (let i = o; i < o + dim; i++) s += a[i] * a[i];
    s = Math.sqrt(s) || 1;
    for (let i = o; i < o + dim; i++) a[i] /= s;
  }
  return a;
}

/** Dot product of every row of `rows` with `v`. */
export function dots(rows, v) {
  const n = rows.length / v.length;
  const out = new Float64Array(n);
  for (let r = 0, o = 0; r < n; r++) {
    let d = 0;
    for (let i = 0; i < v.length; i++) d += rows[o++] * v[i];
    out[r] = d;
  }
  return out;
}

/** preprocessor_config.json -> where a width x height picture is drawn on the crop x crop canvas. */
export function cropPlan(width, height, pre) {
  const crop = (pre.crop_size && (pre.crop_size.height || pre.crop_size.shortest_edge)) || 224;
  const edge = (pre.size && (pre.size.shortest_edge || pre.size.height)) || crop;
  const s = edge / Math.min(width, height);
  const w = width * s;
  const h = height * s;
  return { crop, w, h, x: (crop - w) / 2, y: (crop - h) / 2 };
}

/** RGBA bytes of a crop x crop picture -> CHW floats (rescale, normalize per preprocessor_config.json). */
export function toPixelValues(px, crop, pre) {
  const n = crop * crop;
  const x = new Float32Array(3 * n);
  const scale = pre.do_rescale === false ? 1 : (pre.rescale_factor || 1 / 255);
  const mean = pre.do_normalize ? (pre.image_mean || [0, 0, 0]) : [0, 0, 0];
  const std = pre.do_normalize ? (pre.image_std || [1, 1, 1]) : [1, 1, 1];
  for (let i = 0, j = 0; i < n; i++, j += 4) for (let ch = 0; ch < 3; ch++) x[ch * n + i] = (px[j + ch] * scale - mean[ch]) / std[ch];
  return x;
}

// ------------------------------------------------------------------ zero-shot labels
const LOGIT_SCALE = 100;                            // the model's own temperature
/** Below WEAK_COS a picture shows none of the prompts, at SURE_COS and above the softmax can be trusted (measured on
 * ~290 photos, receipts, forms and screenshots: right answers sit at 0.22-0.36, wrong confident ones below 0.21). */
const WEAK_COS = 0.17;
const SURE_COS = 0.22;
/** An invoice or a form is a document too: its share counts for both, as core/categories' scan rule expects. */
const ALSO = Object.freeze({ invoice: 'document' });

/**
 * Cosines of one picture with every prompt -> [{label, confidence}], best first. Softmax over all prompts, summed per
 * canonical label (several prompts share one), then held down when even the label's best prompt matches weakly, so
 * confidence >= 0.6 means "this is what the picture shows" (core/categories, tag suggestions).
 */
export function rank(scores, labels, top = 8) {
  let max = -Infinity;
  for (const s of scores) if (s > max) max = s;
  let sum = 0;
  const p = Array.from(scores, (s) => { const e = Math.exp(LOGIT_SCALE * (s - max)); sum += e; return e; });
  const by = new Map();
  const add = (label, share, cos) => {
    const x = by.get(label) || { share: 0, cos: -1 };
    x.share += share;
    x.cos = Math.max(x.cos, cos);
    by.set(label, x);
  };
  p.forEach((v, k) => {
    add(labels[k], v / sum, scores[k]);
    if (ALSO[labels[k]]) add(ALSO[labels[k]], v / sum, scores[k]);
  });
  return [...by.entries()]
    .map(([label, { share, cos }]) => ({ label, confidence: Math.round(Math.min(1, share) * Math.min(1, Math.max(0, (cos - WEAK_COS) / (SURE_COS - WEAK_COS))) * 1000) / 1000 }))
    .sort((a, b) => b.confidence - a.confidence || (a.label < b.label ? -1 : 1)).slice(0, top);
}

// ------------------------------------------------------------------ photo search
/**
 * When a picture answers a query (docs/progress/V2-W2-PHOTOS.md has the numbers): the cosine must reach `minCos`, and
 * come within `margin` of the best vocabulary prompt for that same picture. The second rule is what keeps "quarterly
 * budget" from returning every receipt: they score 0.26, but "a receipt" explains them far better.
 */
export const SEARCH = Object.freeze({ minCos: 0.25, margin: 0.02, topK: 50 });

/** The texts whose vectors are averaged for a query: as typed, and as a caption. */
export const queryTexts = (q) => [q, promptText(q)];

/** Is there anything to look for? File names, numbers and one-letter words describe no picture. */
export function describes(text) {
  return String(text || '').split(/\s+/).some((w) => !/[\d_]/.test(w) && (/\p{L}{3,}/u.test(w) || /[\p{sc=Han}\p{sc=Hiragana}\p{sc=Katakana}\p{sc=Hangul}]/u.test(w)));
}

/**
 * The image vectors of the library: int8 rows (per-row scale, 0.5 KB per photo) keyed by file id.
 * set(id, Float32Array) | delete(id) | search(q: unit vector, table) -> [{id, score}] best first.
 */
export function createVectorIndex() {
  let cap = 0;
  let n = 0;
  let q8 = new Int8Array(0);
  let scale = new Float32Array(0);
  let best = new Float32Array(0);                   // best vocabulary cosine of the row; NaN until asked for
  let ids = [];
  const at = new Map();                             // file id -> row
  const grow = () => {
    cap = Math.max(256, cap * 2);
    const next = [new Int8Array(cap * DIM), new Float32Array(cap), new Float32Array(cap)];
    next[0].set(q8); next[1].set(scale); next[2].set(best);
    [q8, scale, best] = next;
  };
  const row = (r) => Float32Array.from(q8.subarray(r * DIM, (r + 1) * DIM), (v) => v * scale[r]);
  return {
    get size() { return n; },
    has: (id) => at.has(id),
    clear() { n = 0; ids = []; at.clear(); },
    set(id, v) {
      if (!v || v.length !== DIM) return false;
      let max = 0;
      for (let i = 0; i < DIM; i++) max = Math.max(max, Math.abs(v[i]));
      if (!(max > 0) || !Number.isFinite(max)) return false;
      let r = at.get(id);
      if (r === undefined) {
        if (n === cap) grow();
        r = n++;
        at.set(id, r);
        ids[r] = id;
      }
      scale[r] = max / 127;
      best[r] = NaN;
      for (let i = 0, o = r * DIM; i < DIM; i++) q8[o + i] = Math.round(v[i] / scale[r]);
      return true;
    },
    delete(id) {
      const r = at.get(id);
      if (r === undefined) return false;
      const last = --n;
      if (r !== last) {
        q8.copyWithin(r * DIM, last * DIM, (last + 1) * DIM);
        scale[r] = scale[last]; best[r] = best[last]; ids[r] = ids[last];
        at.set(ids[r], r);
      }
      ids.length = n;
      at.delete(id);
      return true;
    },
    search(q, table, { minCos = SEARCH.minCos, margin = SEARCH.margin, topK = SEARCH.topK } = {}) {
      const hits = [];
      for (let r = 0, o = 0; r < n; r++) {
        let d = 0;
        for (let i = 0; i < DIM; i++) d += q8[o++] * q[i];
        d *= scale[r];
        if (!(d >= minCos)) continue;
        if (table) {
          if (Number.isNaN(best[r])) best[r] = dots(table.emb, row(r)).reduce((a, b) => Math.max(a, b), -1);
          if (d < best[r] - margin) continue;
        }
        hits.push({ id: ids[r], score: Math.round(d * 1e4) / 1e4 });
      }
      return hits.sort((a, b) => b.score - a.score || a.id - b.id).slice(0, topK);
    },
  };
}
