// RECOMMENDED production path for photo labels: NO transformers.js at runtime.
// One vision encoder (MobileCLIP-S0 vision_model_fp16.onnx, 22.9 MB - NOT the 11.8 MB int8 'quantized' file, which
// returns garbage: top-5 accuracy 0.04-0.11 vs 1.0 for fp16/fp32) on the onnxruntime-web build the OCR already ships, plus a
// table of text embeddings for a fixed label vocabulary that was computed at build time (tools/run-labels.mjs
// writes models/labels/<name>.json). Worker-safe (OffscreenCanvas only).
import * as ort from '../vendor/ort/ort.wasm.min.mjs';
ort.env.wasm.wasmPaths = new URL('../vendor/ort/', import.meta.url).href;

export async function createLabeler({ visionUrl, tableUrl, size = 256, mean = [0, 0, 0], std = [1, 1, 1], numThreads = self.crossOriginIsolated ? 4 : 1 }) {
  ort.env.wasm.numThreads = numThreads;
  const t0 = performance.now();
  const [session, table] = await Promise.all([ort.InferenceSession.create(visionUrl, { executionProviders: ['wasm'] }), fetch(tableUrl).then(r => r.json())]);
  const emb = new Float32Array(Uint8Array.from(atob(table.b64), c => c.charCodeAt(0)).buffer);   // labels x dim, L2-normalised
  const { labels, dim } = table; const canvas = new OffscreenCanvas(size, size); const ctx = canvas.getContext('2d', { willReadFrequently: true });
  return {
    loadMs: Math.round(performance.now() - t0), labels,
    // source: ImageBitmap / canvas. Returns {embedding (Float32Array, for "similar photos"), top:[{label, score}]}
    async label(source, topk = 5) {
      // CLIP preprocessing: resize shortest edge to `size`, centre crop, scale to 0..1 (MobileCLIP does not normalise)
      const s = size / Math.min(source.width, source.height), w = source.width * s, h = source.height * s;
      ctx.imageSmoothingQuality = 'high'; ctx.drawImage(source, (size - w) / 2, (size - h) / 2, w, h);
      const px = ctx.getImageData(0, 0, size, size).data, n = size * size, x = new Float32Array(3 * n);
      for (let i = 0, j = 0; i < n; i++, j += 4) for (let c = 0; c < 3; c++) x[c * n + i] = (px[j + c] / 255 - mean[c]) / std[c];
      const out = await session.run({ [session.inputNames[0]]: new ort.Tensor('float32', x, [1, 3, size, size]) });
      const e = out[session.outputNames.find(nm => /embed/.test(nm)) || session.outputNames[0]].data;
      let nrm = 0; for (let i = 0; i < dim; i++) nrm += e[i] * e[i]; nrm = Math.sqrt(nrm);
      const scores = labels.map((label, k) => { let d = 0; for (let i = 0; i < dim; i++) d += e[i] * emb[k * dim + i]; return { label, score: d / nrm }; });
      scores.sort((a, b) => b.score - a.score);
      return { embedding: Float32Array.from(e, v => v / nrm), top: scores.slice(0, topk).map(s => ({ label: s.label, score: +s.score.toFixed(3) })) };
    },
  };
}
