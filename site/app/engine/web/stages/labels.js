// Browser stage 'labels': MobileCLIP-S0 photo labels, when the optional model is installed (docs/SPEC.md §6.7,
// §6.10.4, §7.1). Owner: P09.
// Blocked as 'needs_model:mobileclip-s0' until the model is ready (§7.2). Zero-shot scores over the labels.json
// "mobileclip" prompts are mapped to canonical label ids by the label table itself; labels with confidence >=
// labels.minIndexConfidence are kept (at most labels.maxPerFile), source 'mobileclip'. repo.setFlags then writes
// doc_text.labels and the categories.
import { K } from '../ml/limits.js';
import { eligible, isOcrImage, infoOf, checkAbort, undecodedResult } from '../ml/stagekit.js';

const PRODUCER = 'mobileclip-s0-fp16';
const DECODE_SIDE = 512;            // the encoder sees a 256 px centre crop
const MIN_SIDE = 16;                // icons this small carry no meaningful label

export function keepLabels(raw, { minConf = K.labels.minIndexConfidence, maxN = K.labels.maxPerFile } = {}) {
  const best = new Map();
  for (const l of raw || []) {
    const c = Number(l && l.confidence) || 0;
    if (!l || typeof l.label !== 'string' || c < minConf) continue;
    best.set(l.label, Math.max(best.get(l.label) || 0, Math.round(c * 1000) / 1000));
  }
  return [...best.entries()].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1)).slice(0, maxN)
    .map(([label, confidence]) => ({ label, confidence, source: 'mobileclip' }));
}

export const stage = {
  name: 'labels', lane: 'ml', version: K.stageVersions.labels, priority: K.priorities.hashLabels,
  requires: ['meta'], needsModel: 'mobileclip-s0',
  applies(file) { return eligible(file) && isOcrImage(file); },
  priorityFor(file) { return this.priority; },
  cost(file) { return 0.2; },
  timeoutMs(file) { return K.timeouts.labelsSec * 1000; },
  async run(file, ctx, args) {
    if (file.width && file.height && Number(file.width) * Number(file.height) > K.limits.webImageMaxPixels) {
      return { skip: 'E_TOO_LARGE', producer: PRODUCER };
    }
    const blob = await ctx.getFile();
    const bmp = await ctx.extract.decodeImage(blob, infoOf(file), DECODE_SIDE);
    if (!bmp) return undecodedResult(ctx, blob, file, K.limits.webImageMaxPixels, PRODUCER);
    if (Math.min(bmp.width, bmp.height) < MIN_SIDE) { bmp.close(); return { labels: [], producer: PRODUCER }; }
    checkAbort(ctx.signal);
    let raw;
    try {
      raw = await ctx.ml.labels(bmp, { signal: ctx.signal });      // the bitmap is transferred to the ml worker
    } catch (e) {
      if (e && e.code === 'E_UNSUPPORTED') return { blocked: `needs_model:${this.needsModel}` };
      throw e;
    }
    return { labels: keepLabels(raw), producer: PRODUCER };
  },
};
