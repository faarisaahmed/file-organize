// ml worker: MobileCLIP-S0 photo labels (docs/SPEC.md §7.1 labels, §10.2, decision 11). Owner: P09.
// The fp16 vision encoder (the int8 export gives garbage on ORT-web, web-ocr spike) through transformers.js 4.3.2 on
// the same plain ORT wasm build as whisper, plus labels.json: L2-normalised text embeddings of the labels.json
// "mobileclip" prompts ("a photo of {prompt}"), int16-quantised by tools/gen_clip_labels.mjs. Zero-shot scores are
// softmax(100 x cosine) over all prompts, summed per canonical label (several prompts can share one id).
// RPC: load(modelId) -> {labels:n}; labels(bitmap:ImageBitmap, {top?}) -> [{label, confidence}] (best first).
import { createRpc } from '../../rpc.js';
import { ERR, SiftError } from '../../contract.js';
import { loadTransformers } from './tf.js';
import { modelFileUrl } from './paths.js';
import { decodeTable, rank } from './clip.js';

let model = null;
let loadedId = null;
let table = null;          // {labels:[canonical], dim, emb:Float32Array}
let pre = null;            // preprocessor_config.json
let T = null;

async function json(url) {
  const res = await fetch(url, { credentials: 'omit' });
  if (!res.ok) throw new SiftError(ERR.UNSUPPORTED, `model file missing (${res.status})`);
  return res.json();
}

async function load(id) {
  if (model && loadedId === id) return;
  T = await loadTransformers();
  const [p, t] = await Promise.all([json(modelFileUrl(id, 'preprocessor_config.json')), json(modelFileUrl(id, 'labels.json'))]);
  pre = p;
  table = decodeTable(t);
  if (model) { try { await model.dispose(); } catch { /* gone */ } }
  model = await T.CLIPVisionModelWithProjection.from_pretrained(id, { dtype: 'fp16', device: 'wasm' });
  loadedId = id;
}

/** CLIP preprocessing per preprocessor_config.json: shortest edge -> size, centre crop, rescale, optional normalize. */
function pixels(image) {
  const crop = (pre.crop_size && (pre.crop_size.height || pre.crop_size.shortest_edge)) || 256;
  const edge = (pre.size && (pre.size.shortest_edge || pre.size.height)) || crop;
  const s = edge / Math.min(image.width, image.height);
  const w = image.width * s;
  const h = image.height * s;
  const c = new OffscreenCanvas(crop, crop);
  const g = c.getContext('2d', { willReadFrequently: true });
  g.imageSmoothingQuality = 'high';
  g.drawImage(image, (crop - w) / 2, (crop - h) / 2, w, h);
  const px = g.getImageData(0, 0, crop, crop).data;
  const n = crop * crop;
  const x = new Float32Array(3 * n);
  const scale = pre.do_rescale === false ? 1 : (pre.rescale_factor || 1 / 255);
  const mean = pre.do_normalize ? (pre.image_mean || [0, 0, 0]) : [0, 0, 0];
  const std = pre.do_normalize ? (pre.image_std || [1, 1, 1]) : [1, 1, 1];
  for (let i = 0, j = 0; i < n; i++, j += 4) for (let ch = 0; ch < 3; ch++) x[ch * n + i] = (px[j + ch] * scale - mean[ch]) / std[ch];
  return new T.Tensor('float32', x, [1, 3, crop, crop]);
}

const handlers = {
  async load([id]) { await load(id); return { labels: table.labels.length }; },
  async labels([image, opts = {}]) {
    if (!model) throw new SiftError(ERR.UNSUPPORTED, 'photo labels model not loaded');
    if (!image || !(image.width > 0)) throw new SiftError(ERR.CORRUPT, 'empty image');
    try {
      const out = await model({ pixel_values: pixels(image) });
      const e = (out.image_embeds || Object.values(out)[0]).data;
      const { dim, emb, labels } = table;
      let nrm = 0;
      for (let i = 0; i < dim; i++) nrm += Number(e[i]) * Number(e[i]);
      nrm = Math.sqrt(nrm) || 1;
      const scores = labels.map((_, k) => { let d = 0; for (let i = 0; i < dim; i++) d += Number(e[i]) * emb[k * dim + i]; return d / nrm; });
      return rank(scores, labels, opts.top || 8);
    } finally {
      if (typeof image.close === 'function') image.close();
    }
  },
};

createRpc(self, handlers);
