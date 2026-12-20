// Image-label experiments in a module worker, using transformers.js 4.3.2 with EVERYTHING local.
//
// The four lines that keep transformers.js off the network (defaults are huggingface.co + cdn.jsdelivr.net):
import * as T from '../vendor/transformers/transformers.min.js';
T.env.allowRemoteModels = false;                                         // never contact huggingface.co
T.env.allowLocalModels = true;
// PITFALL (4.3.2): localModelPath must be a root-relative PATH ("/file-organize/models/"), not an absolute
// http(s) URL - with a full URL the tokenizer file probe is skipped and AutoTokenizer dies with
// "Cannot read properties of undefined (reading 'tokenizer_class')".
T.env.localModelPath = new URL('../models/', import.meta.url).pathname;  // /file-organize/models/<org>/<name>/...
T.env.backends.onnx.wasm.wasmPaths = new URL('../vendor/transformers/', import.meta.url).href;  // not jsdelivr
T.env.useBrowserCache = false;      // spike: measure real loads. (The app's service worker caches these files instead.)
T.env.backends.onnx.wasm.numThreads = self.crossOriginIsolated ? Math.min(4, navigator.hardwareConcurrency) : 1;

const norm = (data, n, dim) => { for (let i = 0; i < n; i++) { let s = 0; for (let j = 0; j < dim; j++) s += data[i * dim + j] ** 2; s = Math.sqrt(s); for (let j = 0; j < dim; j++) data[i * dim + j] /= s; } return data; };
const state = {};
const ops = {
  // ---- ImageNet-1k classifier ----
  async clsInit({ model, dtype, device }) { const t = performance.now(); state.cls = await T.pipeline('image-classification', model, { dtype, device }); return { loadMs: Math.round(performance.now() - t) }; },
  async clsRun({ blob, topk = 5 }) { const img = await T.RawImage.fromBlob(blob); const t = performance.now(); const r = await state.cls(img, { top_k: topk }); return { ms: Math.round(performance.now() - t), labels: r.map(x => [x.label, +x.score.toFixed(3)]) }; },

  // ---- CLIP-style dual encoder (separate vision_model / text_model onnx files) ----
  async clipInit({ model, vision, text, device }) {
    const t = performance.now(); state.clip = { model };
    state.clip.processor = await T.AutoProcessor.from_pretrained(model);
    if (vision) state.clip.vision = await T.CLIPVisionModelWithProjection.from_pretrained(model, { dtype: vision, device });
    if (text) { state.clip.tokenizer = await T.AutoTokenizer.from_pretrained(model); state.clip.text = await T.CLIPTextModelWithProjection.from_pretrained(model, { dtype: text, device }); }
    return { loadMs: Math.round(performance.now() - t) };
  },
  async clipText({ texts }) {          // -> L2-normalised embeddings, row-major Float32Array
    const t = performance.now(); const out = []; let dim = 0;
    for (let i = 0; i < texts.length; i += 16) {
      const inputs = state.clip.tokenizer(texts.slice(i, i + 16), { padding: 'max_length', max_length: 77, truncation: true });
      const { text_embeds } = await state.clip.text(inputs); dim = text_embeds.dims[1]; out.push(...text_embeds.data);
    }
    return { ms: Math.round(performance.now() - t), dim, data: norm(new Float32Array(out), texts.length, dim) };
  },
  async clipImage({ blob }) {
    const img = await T.RawImage.fromBlob(blob); const t0 = performance.now();
    const inputs = await state.clip.processor(img); const t1 = performance.now();
    const { image_embeds } = await state.clip.vision(inputs);
    return { preMs: Math.round(t1 - t0), ms: Math.round(performance.now() - t1), dim: image_embeds.dims[1], data: norm(new Float32Array(image_embeds.data), 1, image_embeds.dims[1]) };
  },

  // ---- TinyCLIP: one combined model.onnx (image + text in, both embeddings out) ----
  async comboInit({ model, dtype, device }) {
    const t = performance.now(); state.combo = { processor: await T.AutoProcessor.from_pretrained(model), tokenizer: await T.AutoTokenizer.from_pretrained(model), model: await T.AutoModel.from_pretrained(model, { dtype, device }) };
    return { loadMs: Math.round(performance.now() - t) };
  },
  async comboText({ texts, blob }) {   // needs any image as a dummy input
    const pix = await state.combo.processor(await T.RawImage.fromBlob(blob)); const t = performance.now(); const out = []; let dim = 0;
    for (let i = 0; i < texts.length; i += 16) {
      const tok = state.combo.tokenizer(texts.slice(i, i + 16), { padding: 'max_length', max_length: 77, truncation: true });
      const o = await state.combo.model({ ...tok, ...pix }); dim = o.text_embeds.dims[1]; out.push(...o.text_embeds.data);
    }
    return { ms: Math.round(performance.now() - t), dim, data: norm(new Float32Array(out), texts.length, dim) };
  },
  async comboImage({ blob }) {         // one dummy text keeps the text tower cost negligible
    const img = await T.RawImage.fromBlob(blob); const t0 = performance.now();
    const pix = await state.combo.processor(img); const tok = state.combo.tokenizer(['a'], { padding: 'max_length', max_length: 77, truncation: true }); const t1 = performance.now();
    const o = await state.combo.model({ ...tok, ...pix });
    return { preMs: Math.round(t1 - t0), ms: Math.round(performance.now() - t1), dim: o.image_embeds.dims[1], data: norm(new Float32Array(o.image_embeds.data), 1, o.image_embeds.dims[1]) };
  },
  async dispose() { for (const k of ['cls']) await state[k]?.dispose?.(); for (const g of [state.clip, state.combo]) if (g) for (const m of Object.values(g)) await m?.dispose?.(); state.cls = state.clip = state.combo = null; return true; },
};
self.onmessage = async ({ data: m }) => {
  try { const ok = await ops[m.op](m); self.postMessage({ id: m.id, ok }); }
  catch (e) { self.postMessage({ id: m.id, err: String(e && e.stack || e).slice(0, 600) }); }
};
