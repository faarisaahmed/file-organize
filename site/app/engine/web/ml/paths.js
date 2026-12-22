// Same-origin URLs of the browser ML runtimes and models (docs/SPEC.md §10.7). Owner: P09.
// APP_BASE_URL comes from import.meta.url of this module, never self.location (a blob: URL in bootstrapped workers).
export const APP_BASE_URL = new URL('../../../', import.meta.url).href;      // …/file-organize/app/
export const VENDOR_URL = APP_BASE_URL + 'vendor/';
export const TESSERACT_URL = VENDOR_URL + 'tesseract/';
export const TRANSFORMERS_URL = VENDOR_URL + 'transformers/transformers.min.js';
export const ORT_MJS_URL = VENDOR_URL + 'transformers/ort-wasm-simd-threaded.mjs';
export const ORT_WASM_URL = VENDOR_URL + 'transformers/ort-wasm-simd-threaded.wasm';
export const MEDIABUNNY_URL = VENDOR_URL + 'mediabunny.min.mjs';
export const CATALOG_URL = APP_BASE_URL + 'shared/models-web.json';
/** The label vocabulary (canonical ids and the zero-shot prompts of the photo labels). */
export const LABELS_URL = APP_BASE_URL + 'shared/labels.json';
export const VENDOR_MANIFEST_URL = VENDOR_URL + 'manifest.json';
/** The Cache Storage bucket the service worker serves models from (§10.6). */
export const MODELS_CACHE = 'sift-models-v1';
/** The only header that lets a model request past the service worker to the network (§10.6). */
export const DOWNLOAD_HEADER = 'X-Sift-Model-Download';

/** …/app/models/<id>/ (what transformers.js builds from remoteHost + 'models/{model}/'). */
export function modelBaseUrl(id, base = APP_BASE_URL) {
  return new URL(`models/${encodeURIComponent(id)}/`, base).href;
}
/** …/app/models/<id>/<name> (name may contain '/', e.g. onnx/encoder_model_quantized.onnx). */
export function modelFileUrl(id, name, base = APP_BASE_URL) {
  return modelBaseUrl(id, base) + String(name).split('/').map(encodeURIComponent).join('/');
}
