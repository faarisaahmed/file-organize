// Module worker wrapping lib/ppocr.js.  Messages: {id, op:'init', opts} | {id, op:'recognize', bitmap, opts}
import { createPPOCR } from './ppocr.js';
let ocr = null;
self.onmessage = async ({ data: m }) => {
  try {
    if (m.op === 'init') { ocr = await createPPOCR(m.opts); self.postMessage({ id: m.id, ok: { loadMs: ocr.loadMs, numThreads: ocr.numThreads } }); }
    else if (m.op === 'recognize') { const r = await ocr.recognize(m.bitmap, m.opts || {}); m.bitmap.close?.(); self.postMessage({ id: m.id, ok: r }); }
    else if (m.op === 'release') { await ocr.release(); ocr = null; self.postMessage({ id: m.id, ok: true }); }
  } catch (e) { self.postMessage({ id: m.id, err: String(e && e.stack || e) }); }
};
