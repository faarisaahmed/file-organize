// Browser stage 'labels': what a photo shows, with the TinyCLIP-39M vision tower, once the "Photo search" helper is
// installed (docs/SPEC.md §6.7, §6.10.4, §7.1; docs/V2-PLAN.md §5.3). Owner: P09; v2: W2-PHOTOS.
// Blocked as 'needs_model:tinyclip-39m' until the model is ready (§7.2). One run gives both results:
//   labels      zero-shot scores over the labels.json prompts, as canonical ids; those with confidence >=
//               labels.minIndexConfidence are kept (at most labels.maxPerFile). repo.setFlags then writes
//               doc_text.labels and the categories.
//   embeddings  the 512-d image vector (float16) that providers/visual.js searches.
import { toF16 } from '../../core/embed.js';
import { K } from '../ml/limits.js';
import { CLIP_MODEL, CLIP_TAG } from '../ml/clip.js';
import { eligible, isOcrImage, infoOf, checkAbort, undecodedResult } from '../ml/stagekit.js';

const DECODE_SIDE = 768;            // the model sees a 224 px centre crop; long screenshots keep >= 224 px across
const MIN_SIDE = 16;                // icons this small carry no meaningful label
/** The stored name of "labels made by a CLIP model" (writer.js LABEL_SOURCES, schema.sql); it names no model. */
export const LABEL_SOURCE = 'mobileclip';

const CAMERA_NAME = /^(?:IMG|DSC[NF]?|PXL|MVIMG)[_-]?\d.*\.(?:jpe?g|heic|heif)$/i;
/**
 * Was this picture taken by a camera (EXIF camera, or the name and format cameras give)? A model says 'screenshot' for
 * photos of print on a plain ground; phones save screenshots as PNG or under a name of their own. core/categories has
 * the same rule for EXIF; here the label itself is dropped, so the inspector does not show it either.
 */
export const cameraPhoto = (file) => Boolean(file && (file.camera || CAMERA_NAME.test(String(file.name || ''))));

export function keepLabels(raw, { minConf = K.labels.minIndexConfidence, maxN = K.labels.maxPerFile } = {}) {
  const best = new Map();
  for (const l of raw || []) {
    const c = Number(l && l.confidence) || 0;
    if (!l || typeof l.label !== 'string' || c < minConf) continue;
    best.set(l.label, Math.max(best.get(l.label) || 0, Math.round(c * 1000) / 1000));
  }
  return [...best.entries()].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1)).slice(0, maxN)
    .map(([label, confidence]) => ({ label, confidence, source: LABEL_SOURCE }));
}

export const stage = {
  name: 'labels', lane: 'ml', version: K.stageVersions.labels, priority: K.priorities.hashLabels,
  requires: ['meta'], needsModel: CLIP_MODEL,
  models: Object.freeze([Object.freeze({ id: CLIP_MODEL, role: 'primary' })]),
  applies(file) { return eligible(file) && isOcrImage(file); },
  priorityFor(file) { return this.priority; },
  cost(file) { return 0.2; },
  timeoutMs(file) { return 2 * K.timeouts.labelsSec * 1000; },      // the first photo also waits for the label table
  async run(file, ctx, args) {
    const producer = CLIP_TAG;
    if (file.width && file.height && Number(file.width) * Number(file.height) > K.limits.webImageMaxPixels) {
      return { skip: 'E_TOO_LARGE', producer };
    }
    const blob = await ctx.getFile();
    const bmp = await ctx.extract.decodeImage(blob, infoOf(file), DECODE_SIDE);
    if (!bmp) return undecodedResult(ctx, blob, file, K.limits.webImageMaxPixels, producer);
    if (Math.min(bmp.width, bmp.height) < MIN_SIDE) { bmp.close(); return { labels: [], embeddings: [], embeddingModel: CLIP_TAG, producer }; }
    checkAbort(ctx.signal);
    let r;
    try {
      r = await ctx.ml.labels(bmp, { signal: ctx.signal });        // the bitmap is transferred to the ml worker
    } catch (e) {
      try { bmp.close(); } catch { /* transferred */ }
      if (e && e.code === 'E_UNSUPPORTED') return { blocked: `needs_model:${this.needsModel}` };
      throw e;
    }
    return {
      labels: keepLabels(cameraPhoto(file) ? (r.labels || []).filter((l) => l.label !== 'screenshot') : r.labels),
      embeddings: r.embedding ? [{ col: 'image', charStart: 0, charEnd: 0, model: r.model || CLIP_TAG, vec: toF16(r.embedding) }] : [],
      embeddingModel: CLIP_TAG, producer,
    };
  },
};
