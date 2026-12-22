// ml worker: photo labels and photo-search vectors with the TinyCLIP-39M vision tower (docs/SPEC.md §7.1 labels,
// §10.2; docs/V2-PLAN.md §5.3). Owner: P09; v2: W2-PHOTOS.
// The int8 vision tower (onnx/vision_model_quantized.onnx, a graph split of the published model) runs through
// transformers.js on the same plain ORT wasm build as whisper. It is a heavy model: client.js never keeps this worker
// alive together with the speech worker. The label table (L2-normalised text embeddings of the labels.json prompts)
// comes with load(): client.js makes it once with the text tower and keeps it in IndexedDB.
// RPC: load(modelId, {labels, dim, emb}) -> {labels:n};
//      labels(bitmap:ImageBitmap, {top?}) -> {labels:[{label, confidence}] (best first), embedding:Float32Array (unit)}.
import { createRpc, withTransfer } from '../../rpc.js';
import { ERR, SiftError } from '../../contract.js';
import { loadTransformers } from './tf.js';
import { modelFileUrl } from './paths.js';
import { DIM, cropPlan, dots, normalizeRows, rank, toPixelValues } from './clip.js';

let model = null;
let loadedId = null;
let table = null;          // {labels:[canonical id per row], dim, emb:Float32Array}
let pre = null;            // preprocessor_config.json
let T = null;

async function load(id, t) {
  if (!t || t.dim !== DIM || !Array.isArray(t.labels) || !t.emb || t.emb.length !== t.labels.length * DIM) throw new SiftError(ERR.INTERNAL, 'photo labels need the label table');
  table = t;
  if (model && loadedId === id) return;
  T = await loadTransformers();
  const res = await fetch(modelFileUrl(id, 'preprocessor_config.json'), { credentials: 'omit' });
  if (!res.ok) throw new SiftError(ERR.UNSUPPORTED, `model file missing (${res.status})`);
  pre = await res.json();
  if (model) { try { await model.dispose(); } catch { /* gone */ } model = null; }
  model = await T.CLIPVisionModelWithProjection.from_pretrained(id, { dtype: 'q8', device: 'wasm' });
  loadedId = id;
}

/** CLIP preprocessing per preprocessor_config.json: shortest edge -> size, centre crop, rescale, normalize. */
function pixels(image) {
  const { crop, x, y, w, h } = cropPlan(image.width, image.height, pre);
  const g = new OffscreenCanvas(crop, crop).getContext('2d', { willReadFrequently: true });
  g.fillStyle = '#fff';                          // transparent pictures (logos, screenshots) are seen on white
  g.fillRect(0, 0, crop, crop);
  g.imageSmoothingQuality = 'high';
  g.drawImage(image, x, y, w, h);
  return new T.Tensor('float32', toPixelValues(g.getImageData(0, 0, crop, crop).data, crop, pre), [1, 3, crop, crop]);
}

const handlers = {
  async load([id, t]) { await load(id, t); return { labels: table.labels.length }; },
  async labels([image, opts = {}]) {
    if (!model) throw new SiftError(ERR.UNSUPPORTED, 'photo search model not loaded');
    if (!image || !(image.width > 0)) throw new SiftError(ERR.CORRUPT, 'empty image');
    try {
      const out = await model({ pixel_values: pixels(image) });
      const e = out.image_embeds || Object.values(out)[0];
      if (!e || e.data.length !== DIM) throw new SiftError(ERR.CORRUPT, 'unexpected vision model output');
      const embedding = normalizeRows(Float32Array.from(e.data), DIM);
      return withTransfer({ labels: rank(dots(table.emb, embedding), table.labels, opts.top || 8), embedding }, [embedding.buffer]);
    } finally {
      if (typeof image.close === 'function') image.close();
    }
  },
};

createRpc(self, handlers);
