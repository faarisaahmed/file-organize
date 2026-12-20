// transformers.js 4.3.2 configuration for the speech and ml workers (docs/SPEC.md §10.7, decision 11). Owner: P09.
// Every request stays on this origin: models come from <app>/models/<id>/… through the service worker's
// `sift-models-v1` cache (env.useBrowserCache = false: no second cache; the remote-host code path probes with
// `Range: bytes=0-0` and fetches each file once, unlike localModelPath, which 4.3.2 breaks), and the ONE ORT build
// shipped is the plain ort-wasm-simd-threaded of the onnxruntime-web version transformers.js pins.
import { APP_BASE_URL, ORT_MJS_URL, ORT_WASM_URL, TRANSFORMERS_URL } from './paths.js';

let loading = null;

/** Apply the same-origin configuration to a transformers.js module namespace. */
export function configureTransformers(T, { threads = 4, base = APP_BASE_URL } = {}) {
  const env = T.env;
  env.allowLocalModels = false;
  env.allowRemoteModels = true;
  env.remoteHost = base;                         // https://<origin>/file-organize/app/ — never huggingface.co
  env.remotePathTemplate = 'models/{model}/';
  env.useBrowserCache = false;
  env.useWasmCache = false;
  const wasm = env.backends.onnx.wasm;
  wasm.wasmPaths = { mjs: ORT_MJS_URL, wasm: ORT_WASM_URL };   // never cdn.jsdelivr.net
  wasm.numThreads = globalThis.crossOriginIsolated ? threads : 1;
  wasm.proxy = false;                            // already in a worker
  return T;
}

/** Import transformers.js once per worker and configure it. */
export function loadTransformers(opts) {
  loading = loading || import(TRANSFORMERS_URL).then((T) => configureTransformers(T, opts));
  return loading;
}
