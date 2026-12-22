// clip-text worker: the TinyCLIP text tower (docs/V2-PLAN.md §5.3, §5.4). Owner: W2-PHOTOS.
// A light model (45 MB of int8 weights) in its own worker, so it may stay loaded next to the one heavy model: it embeds
// photo-search queries (providers/visual.js) and, once per model, the prompts of the label table (client.js
// labelTable). transformers.js runs the graph split of the published model (onnx/text_model_quantized.onnx) on the
// shared ORT wasm build. The tokenizer is built from tokenizer.json alone: the model repository has no
// tokenizer_config.json worth shipping, and AutoTokenizer would ask for it.
// RPC: load(modelId) -> {dim}; embed(texts:string[]) -> {dim, vecs:Float32Array (texts x dim, L2-normalised rows)}.
import { createRpc, withTransfer } from '../../rpc.js';
import { ERR, SiftError } from '../../contract.js';
import { loadTransformers } from './tf.js';
import { modelFileUrl } from './paths.js';
import { DIM, normalizeRows } from './clip.js';

const MAX_TOKENS = 77;             // CLIP's text context, start and end tokens included
const MAX_BATCH = 32;

let loaded = null;                 // {id, model, tokenizer}
let loading = null;                // Promise of the load under way
let queue = Promise.resolve();     // one ORT run at a time in this worker

async function load(id) {
  if (loaded && loaded.id === id) return loaded;
  if (loading) { await loading.catch(() => {}); if (loaded && loaded.id === id) return loaded; }
  loading = (async () => {
    const T = await loadTransformers();
    const res = await fetch(modelFileUrl(id, 'tokenizer.json'), { credentials: 'omit' });
    if (!res.ok) throw new SiftError(ERR.UNSUPPORTED, `model file missing (${res.status})`);
    // CLIP pads with its end token; the attention mask hides the padding
    const tokenizer = new T.CLIPTokenizer(await res.json(), { model_max_length: MAX_TOKENS, pad_token: '<|endoftext|>' });
    if (loaded) { try { await loaded.model.dispose(); } catch { /* gone */ } loaded = null; }
    const model = await T.CLIPTextModelWithProjection.from_pretrained(id, { dtype: 'q8', device: 'wasm' });
    loaded = { id, model, tokenizer };
    return loaded;
  })();
  try { return await loading; } finally { loading = null; }
}

async function embed(texts) {
  if (!loaded) throw new SiftError(ERR.UNSUPPORTED, 'photo search text model not loaded');
  const { model, tokenizer } = loaded;
  const out = new Float32Array(texts.length * DIM);
  for (let i = 0; i < texts.length; i += MAX_BATCH) {
    const part = texts.slice(i, i + MAX_BATCH);
    const res = await model(tokenizer(part, { padding: true, truncation: true, max_length: MAX_TOKENS }));
    const e = res.text_embeds || Object.values(res)[0];
    if (!e || e.data.length !== part.length * DIM) throw new SiftError(ERR.CORRUPT, 'unexpected text model output');
    out.set(e.data, i * DIM);
  }
  return normalizeRows(out, DIM);
}

const handlers = {
  async load([id]) { await load(id); return { dim: DIM }; },
  async embed([texts]) {
    if (!Array.isArray(texts) || !texts.length || texts.some((t) => typeof t !== 'string')) throw new SiftError(ERR.BAD_REQUEST, 'embed needs a list of texts');
    const run = queue.then(() => embed(texts));
    queue = run.catch(() => {});
    const vecs = await run;
    return withTransfer({ dim: DIM, vecs }, [vecs.buffer]);
  },
};

createRpc(self, handlers);
