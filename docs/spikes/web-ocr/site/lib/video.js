// Text-in-video for the browser engine: frame sources + change detection + OCR-text de-duplication.
//
//   for await (const f of framesWebCodecs(file, { interval: 1 })) ...     // worker-safe, fastest (default)
//   for await (const f of framesBySeek(file, { interval: 1 })) ...        // <video> fallback, main thread only
//   const segments = await videoText(frames, ocrFn)                        // -> [{t_start, t_end, text}]
//
// Every source yields { t (seconds), image (CanvasImageSource you may draw NOW; invalid after the next step) }.
import { Input, ALL_FORMATS, BlobSource, CanvasSink } from '../vendor/mediabunny/mediabunny.min.mjs';

const once = (el, ok, bad = 'error') => new Promise((res, rej) => {
  const a = () => { el.removeEventListener(bad, b); res(); }, b = () => { el.removeEventListener(ok, a); rej(new Error(el.error?.message || `media ${bad} (code ${el.error?.code})`)); };
  el.addEventListener(ok, a, { once: true }); el.addEventListener(bad, b, { once: true });
});

// ---------- (a) HTMLVideoElement seek + canvas. Works wherever <video> can play the file. Main thread only. ----------
export async function openVideoElement(blob) {
  const v = document.createElement('video');
  v.muted = true; v.playsInline = true; v.preload = 'auto';
  v.src = URL.createObjectURL(blob);
  try { await once(v, 'loadeddata'); } catch (e) { URL.revokeObjectURL(v.src); throw e; }
  if (!v.videoWidth) { URL.revokeObjectURL(v.src); throw new Error('no decodable video track (audio only or unsupported codec)'); }
  return v;
}
export async function* framesBySeek(blob, { interval = 1 } = {}) {
  const v = await openVideoElement(blob);
  try {
    for (let t = 0; t < v.duration; t += interval) {
      v.currentTime = Math.min(t + 0.01, Math.max(0, v.duration - 0.05));
      await once(v, 'seeked');
      yield { t, image: v, width: v.videoWidth, height: v.videoHeight, duration: v.duration };
    }
  } finally { URL.revokeObjectURL(v.src); v.removeAttribute('src'); v.load(); }
}

// ---------- (b) play fast + requestVideoFrameCallback. Not recommended: throttled in background tabs, drops frames. ----------
export async function* framesByPlayback(blob, { interval = 1, rate = 16 } = {}) {
  const v = await openVideoElement(blob);
  if (!v.requestVideoFrameCallback) throw new Error('requestVideoFrameCallback unsupported');
  const c = new OffscreenCanvas(v.videoWidth, v.videoHeight), ctx = c.getContext('2d');
  const queue = []; let wake = null, next = 0, ended = false;
  const onFrame = (_now, meta) => {
    if (meta.mediaTime >= next) { ctx.drawImage(v, 0, 0); queue.push(meta.mediaTime); next = Math.floor(meta.mediaTime / interval) * interval + interval; v.pause(); wake?.(); }
    else v.requestVideoFrameCallback(onFrame);
  };
  v.addEventListener('ended', () => { ended = true; wake?.(); });
  v.playbackRate = rate; v.requestVideoFrameCallback(onFrame); await v.play();
  try {
    while (true) {
      if (!queue.length && !ended) await new Promise(r => { wake = r; });
      if (!queue.length && ended) break;
      const t = queue.shift();
      yield { t, image: c, width: c.width, height: c.height, duration: v.duration };
      if (ended) break;
      v.requestVideoFrameCallback(onFrame); await v.play().catch(() => {});
    }
  } finally { v.pause(); URL.revokeObjectURL(v.src); }
}

// ---------- (c) WebCodecs through mediabunny (demuxes mp4/mov/webm/mkv itself, hardware decode, works in workers) ----------
export async function openInput(blob) {
  const input = new Input({ formats: ALL_FORMATS, source: new BlobSource(blob) });
  const track = await input.getPrimaryVideoTrack();
  if (!track) throw new Error('no video track');
  return { input, track, duration: await input.computeDuration(), codec: track.codec, width: track.displayWidth, height: track.displayHeight,
    decodable: await track.canDecode() };
}
export async function* framesWebCodecs(blob, { interval = 1, width } = {}) {
  const { track, duration, decodable, codec } = await openInput(blob);
  if (!decodable) throw new Error(`WebCodecs cannot decode codec "${codec}" in this browser`);
  const sink = new CanvasSink(track, width ? { width, poolSize: 2 } : { poolSize: 2 });   // height follows the aspect ratio
  const start = await track.getFirstTimestamp();
  const times = []; for (let t = 0; t < duration - start; t += interval) times.push(start + t);
  let i = 0;
  for await (const wrapped of sink.canvasesAtTimestamps(times)) {
    const t = times[i++] - start;
    if (wrapped) yield { t, image: wrapped.canvas, width: wrapped.canvas.width, height: wrapped.canvas.height, duration };
  }
}

// ---------- change detection ----------
// 320x180 grey signature compared against the last frame that was actually OCR'd.
//   same  : nothing moved                     -> skip
//   small : a few 10x10 blocks changed        -> a typed line, a cursor, a webcam box: OCR at most every `maxGap` s
//   scene : >= sceneFrac of the blocks changed -> new slide / window: OCR now
const SW = 320, SH = 180, BS = 10;
export function makeSignature(image, scratch) {
  const ctx = scratch.getContext('2d', { willReadFrequently: true });
  ctx.drawImage(image, 0, 0, SW, SH);
  const d = ctx.getImageData(0, 0, SW, SH).data, g = new Uint8Array(SW * SH);
  for (let i = 0, j = 0; i < g.length; i++, j += 4) g[i] = (d[j] * 77 + d[j + 1] * 150 + d[j + 2] * 29) >> 8;
  return g;
}
export function changedBlocks(a, b, pixelThresh = 20, minPixels = 4) {
  const bw = SW / BS, bh = SH / BS, cnt = new Uint16Array(bw * bh);
  for (let y = 0; y < SH; y++) for (let x = 0; x < SW; x++) { const i = y * SW + x; if (Math.abs(a[i] - b[i]) > pixelThresh) cnt[((y / BS) | 0) * bw + ((x / BS) | 0)]++; }
  let n = 0; for (const c of cnt) if (c >= minPixels) n++;
  return n / cnt.length;
}

// ---------- OCR-text de-duplication into [{t_start, t_end, text}] ----------
const norm = s => s.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
function similar(a, b) {            // cheap fuzzy equality for OCR jitter: bigram Dice coefficient >= 0.8
  if (a === b) return true; if (Math.abs(a.length - b.length) > 0.3 * Math.max(a.length, b.length)) return false;
  const grams = s => { const m = new Map(); for (let i = 0; i < s.length - 1; i++) { const g = s.slice(i, i + 2); m.set(g, (m.get(g) || 0) + 1); } return m; };
  const A = grams(a), B = grams(b); let inter = 0, na = 0, nb = 0;
  for (const [g, n] of A) { na += n; inter += Math.min(n, B.get(g) || 0); } for (const n of B.values()) nb += n;
  return na + nb > 0 && 2 * inter / (na + nb) >= 0.8;
}
export class TextTimeline {
  constructor() { this.open = []; this.done = []; }
  // lines: [{text, confidence}] seen at time t; `until` = time the frame is known to still be on screen
  add(t, lines) {
    const seen = new Set();
    for (const l of lines) {
      const n = norm(l.text); if (n.length < 3) continue;
      let seg = this.open.find(s => !seen.has(s) && similar(s.norm, n));
      if (seg) { if ((l.confidence ?? 0) > seg.conf) { seg.text = l.text; seg.norm = n; seg.conf = l.confidence ?? 0; } }
      else { seg = { t_start: t, t_end: t, text: l.text, norm: n, conf: l.confidence ?? 0 }; this.open.push(seg); }
      seg.t_end = t; seen.add(seg);
    }
    // anything not seen in this frame ended somewhere between the previous OCR'd frame and now
    this.open = this.open.filter(s => { if (seen.has(s)) return true; s.t_end = t; this.done.push(s); return false; });
  }
  // mark time passing without a visual change: open lines are still on screen
  extend(t) { for (const s of this.open) s.t_end = t; }
  finish(t) { this.extend(t); this.done.push(...this.open); this.open = [];
    return this.done.sort((a, b) => a.t_start - b.t_start).map(s => ({ t_start: +s.t_start.toFixed(2), t_end: +s.t_end.toFixed(2), text: s.text })); }
}

// frames: async iterable from above. ocr(canvas) -> [{text, confidence}] . Returns {segments, stats}.
export async function videoText(frames, ocr, { maxGap = 5, sceneFrac = 0.10, skip = true, minConfidence = 0 } = {}) {
  const scratch = new OffscreenCanvas(SW, SH);
  const tl = new TextTimeline();
  const stats = { frames: 0, ocrCalls: 0, skippedSame: 0, skippedSmall: 0, extractMs: 0, sigMs: 0, ocrMs: 0 };
  let lastSig = null, lastOcrT = -Infinity, pending = null, duration = 0, lastT = 0;
  let keep = null;       // canvas holding a copy of the frame being OCR'd / pending
  const copy = f => { const c = new OffscreenCanvas(f.width, f.height); c.getContext('2d').drawImage(f.image, 0, 0); return c; };
  const runOcr = async (canvas, t) => { const t0 = performance.now(); const lines = (await ocr(canvas)).filter(l => (l.confidence ?? 100) >= minConfidence); stats.ocrMs += performance.now() - t0; stats.ocrCalls++; tl.add(t, lines); lastOcrT = t; };
  let tPrev = performance.now();
  for await (const f of frames) {
    stats.extractMs += performance.now() - tPrev; stats.frames++; duration = f.duration; lastT = f.t;
    const t0 = performance.now(); const sig = makeSignature(f.image, scratch); stats.sigMs += performance.now() - t0;
    const frac = lastSig && skip ? changedBlocks(sig, lastSig) : 1;
    if (frac === 0) { stats.skippedSame++; tl.extend(f.t); }
    else if (frac < sceneFrac && f.t - lastOcrT < maxGap) { stats.skippedSmall++; tl.extend(f.t); pending = { canvas: copy(f), t: f.t, sig }; }
    else {
      // scene change while small changes were still un-OCR'd: read the last frame of the old scene first
      if (frac >= sceneFrac && pending) await runOcr(pending.canvas, pending.t);
      pending = null;
      await runOcr(copy(f), f.t); lastSig = sig;
    }
    tPrev = performance.now();
  }
  if (pending) await runOcr(pending.canvas, pending.t);
  for (const k of ['extractMs', 'sigMs', 'ocrMs']) stats[k] = Math.round(stats[k]);
  return { segments: tl.finish(duration || lastT), stats };
}

// ---------- poster frame (thumbnail) ----------
// Take the frame at min(1 s, 10 % of the duration) - frame 0 is very often black.
export async function posterWebCodecs(blob, width = 320) {
  const { track, duration } = await openInput(blob);
  const sink = new CanvasSink(track, { width });
  const w = await sink.getCanvas((await track.getFirstTimestamp()) + Math.min(1, duration * 0.1));
  return (w.canvas.convertToBlob ? w.canvas : await toOffscreen(w.canvas)).convertToBlob({ type: 'image/webp', quality: 0.8 });
}
export async function posterBySeek(blob, width = 320) {
  const v = await openVideoElement(blob);
  try {
    v.currentTime = Math.min(1, v.duration * 0.1); await once(v, 'seeked');
    const c = new OffscreenCanvas(width, Math.round(width * v.videoHeight / v.videoWidth));
    c.getContext('2d').drawImage(v, 0, 0, c.width, c.height);
    return await c.convertToBlob({ type: 'image/webp', quality: 0.8 });
  } finally { URL.revokeObjectURL(v.src); }
}
async function toOffscreen(c) { const o = new OffscreenCanvas(c.width, c.height); o.getContext('2d').drawImage(c, 0, 0); return o; }
