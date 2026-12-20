// tesseract.js 7.0.0, fully self-hosted.  Every path below is same-origin; nothing is fetched from jsdelivr.
//   workerPath  - the worker script (classic worker; loaded directly, NOT through a blob URL -> CSP friendly)
//   corePath    - DIRECTORY holding tesseract-core-{relaxedsimd-lstm,simd-lstm,lstm}.wasm.js; the worker picks one
//   langPath    - directory holding <lang>.traineddata.gz
//   cacheMethod - 'none': do not copy the traineddata into IndexedDB (the service worker cache already has it)
import Tesseract from '../vendor/tesseract/tesseract.esm.min.js';
const { createWorker, createScheduler, OEM, PSM } = Tesseract;
export { OEM, PSM };
const V = new URL('../vendor/tesseract/', import.meta.url).href;

export async function makeWorker({ data = 'fast', lang = 'eng', legacy = false, logger } = {}) {
  return createWorker(lang, legacy ? OEM.DEFAULT : OEM.LSTM_ONLY, {
    workerPath: V + 'worker.min.js',
    corePath: V + 'core',
    langPath: V + 'lang/' + data,
    gzip: true,
    workerBlobURL: false,
    cacheMethod: 'none',
    legacyCore: legacy, legacyLang: legacy,
    ...(logger ? { logger } : {}),      // passing logger: undefined breaks tesseract.js ('m is not a function')
  });
}

// Flatten tesseract's block tree into [{text, confidence, bbox:{x0,y0,x1,y1}, words:[...]}]
export function linesOf(data) {
  const out = [];
  for (const b of data.blocks || []) for (const p of b.paragraphs) for (const l of p.lines)
    out.push({ text: l.text.trim(), confidence: +l.confidence.toFixed(1), bbox: l.bbox,
      words: l.words.map(w => ({ text: w.text, confidence: +w.confidence.toFixed(1), bbox: w.bbox })) });
  return out;
}

// image: Blob | File | ImageBitmap-drawn canvas | OffscreenCanvas | URL string
export async function recognize(worker, image, { rotateAuto = false, psm } = {}) {
  if (psm != null) await worker.setParameters({ tessedit_pageseg_mode: psm });
  const { data } = await worker.recognize(image, { rotateAuto }, { text: true, blocks: true });
  return { text: data.text, confidence: data.confidence, lines: linesOf(data), rotateRadians: data.rotateRadians };
}

// N independent workers (each a single-threaded WASM instance -> no SharedArrayBuffer needed).
export async function makePool(n, opts) {
  const scheduler = createScheduler();
  const workers = await Promise.all(Array.from({ length: n }, () => makeWorker(opts)));
  workers.forEach(w => scheduler.addWorker(w));
  return { scheduler, recognize: (img, o = {}) => scheduler.addJob('recognize', img, o, { text: true, blocks: true }), terminate: () => scheduler.terminate() };
}
