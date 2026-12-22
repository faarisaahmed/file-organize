// ppocr worker: PP-OCRv5 mobile (det, cls and latin rec) for the "Better text in photos" helper (docs/V2-PLAN.md §5.1,
// §5.3, §5.4). Owner: W3-OCR. The pipeline is ml/ppocr.js; this file adds the canvas and the ONNX sessions.
// It runs on the ORT JS API vendored next to the one ORT wasm build the app ships (no transformers.js). It is a heavy
// model: the client gives it the slot it shares with speech and photo labels, re-hashes the model files before load(),
// and ends this worker when the slot goes to another model.
// RPC: load(modelId) -> {classes, threads}; read(image:ImageBitmap) -> {text, lines:[{text, box, conf}]} (ocr.js shape).
import { createRpc } from '../../rpc.js';
import { ERR, SiftError } from '../../contract.js';
import { threadCount } from './tf.js';
import { ORT_MJS_URL, ORT_WASM_URL, modelFileUrl } from './paths.js';
import { ORT_API_URL, readPicture } from './ppocr.js';

let loadedId = null;
let models = null;           // {det, cls, rec, chars}
let threads = 1;

async function file(id, name) {
  const res = await fetch(modelFileUrl(id, name), { credentials: 'omit' });
  if (!res.ok) throw new SiftError(ERR.UNSUPPORTED, `model file missing: ${name} (${res.status})`);
  return res;
}

async function load(id) {
  if (models && loadedId === id) return;
  const ort = await import(ORT_API_URL);
  ort.env.wasm.wasmPaths = { mjs: ORT_MJS_URL, wasm: ORT_WASM_URL };   // never a CDN
  ort.env.wasm.numThreads = threads = threadCount();
  ort.env.wasm.proxy = false;                                         // already in a worker
  const session = async (name) => {
    const s = await ort.InferenceSession.create(new Uint8Array(await (await file(id, name)).arrayBuffer()), { executionProviders: ['wasm'] });
    return async (data, dims) => {
      const input = new ort.Tensor('float32', data, dims);
      const out = (await s.run({ [s.inputNames[0]]: input }))[s.outputNames[0]];
      return { data: out.data, dims: out.dims };
    };
  };
  const chars = await (await file(id, 'rec.chars.json')).json();
  models = { det: await session('det.onnx'), cls: await session('cls.onnx'), rec: await session('rec.onnx'), chars };
  loadedId = id;
}

/** The picture as RGBA at w x h; transparent parts on white. */
function pixels(image, w, h) {
  const g = new OffscreenCanvas(w, h).getContext('2d', { willReadFrequently: true });
  g.fillStyle = '#fff';
  g.fillRect(0, 0, w, h);
  g.imageSmoothingQuality = 'high';
  g.drawImage(image, 0, 0, w, h);
  return g.getImageData(0, 0, w, h).data;
}

const handlers = {
  async load([id]) { await load(id); return { classes: models.chars.length, threads }; },
  async read([image], meta) {
    if (!models) throw new SiftError(ERR.UNSUPPORTED, 'the photo text model is not loaded');
    if (!image || !(image.width > 0 && image.height > 0)) throw new SiftError(ERR.CORRUPT, 'empty image');
    const { width, height } = image;
    try {
      return await readPicture({ width, height, data: pixels(image, width, height) }, {
        ...models,
        resize: (w, h) => pixels(image, w, h),
        async pause() {                                   // let a cancel message in
          await new Promise((r) => setTimeout(r));
          if (meta.signal.aborted) throw new SiftError(ERR.CANCELLED, 'cancelled');
        },
      });
    } finally { image.close(); }
  },
};

createRpc(self, handlers);
