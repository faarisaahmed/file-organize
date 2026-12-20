// Proves the WebCodecs path runs entirely inside a Web Worker (no DOM): decode frames + compute signatures there.
import { framesWebCodecs, makeSignature, posterWebCodecs } from './video.js';
self.onmessage = async ({ data: m }) => {
  try {
    if (m.op === 'scan') {
      const scratch = new OffscreenCanvas(320, 180); let n = 0; const t0 = performance.now();
      for await (const f of framesWebCodecs(m.blob, { interval: m.interval })) { makeSignature(f.image, scratch); n++; }
      self.postMessage({ id: m.id, ok: { frames: n, ms: Math.round(performance.now() - t0) } });
    } else if (m.op === 'poster') {
      const t0 = performance.now(); const b = await posterWebCodecs(m.blob, 320);
      self.postMessage({ id: m.id, ok: { bytes: b.size, type: b.type, ms: Math.round(performance.now() - t0) } });
    }
  } catch (e) { self.postMessage({ id: m.id, err: String(e && e.stack || e) }); }
};
