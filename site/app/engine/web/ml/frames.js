// Frame change detection for video text (docs/SPEC.md §7.1 video: 1 fps, frame-difference gate). Owner: P09.
// Lifted from docs/spikes/web-ocr/site/lib/video.js: a 320x180 grey signature of each sampled frame is compared
// with the last OCR'd frame: nothing changed -> skip; a few 10x10 blocks changed (a typed line, a cursor) -> OCR at
// most every maxGap s; a scene change (>= sceneFrac of the blocks) -> OCR now (and the pending last frame of the
// previous scene first).
export const SW = 320;
export const SH = 180;
const BS = 10;

export function makeSignature(image, scratch) {
  const ctx = scratch.getContext('2d', { willReadFrequently: true });
  ctx.drawImage(image, 0, 0, SW, SH);
  const d = ctx.getImageData(0, 0, SW, SH).data;
  const g = new Uint8Array(SW * SH);
  for (let i = 0, j = 0; i < g.length; i++, j += 4) g[i] = (d[j] * 77 + d[j + 1] * 150 + d[j + 2] * 29) >> 8;
  return g;
}

/** Share of 10x10 blocks with >= minPixels pixels that moved by > pixelThresh grey levels. */
export function changedBlocks(a, b, pixelThresh = 20, minPixels = 4) {
  const bw = SW / BS;
  const bh = SH / BS;
  const cnt = new Uint16Array(bw * bh);
  for (let y = 0; y < SH; y++) {
    for (let x = 0; x < SW; x++) {
      const i = y * SW + x;
      if (Math.abs(a[i] - b[i]) > pixelThresh) cnt[((y / BS) | 0) * bw + ((x / BS) | 0)]++;
    }
  }
  let n = 0;
  for (const c of cnt) if (c >= minPixels) n++;
  return n / cnt.length;
}

/**
 * Sample times (seconds from the first timestamp): every `interval` s, stretched so there are at most maxSamples.
 */
export function sampleTimes(duration, { interval = 1, maxSamples = 1800 } = {}) {
  const d = Math.max(0, Number(duration) || 0);
  const step = Math.max(interval, d / Math.max(1, maxSamples));
  const out = [];
  for (let t = 0; t < d && out.length < maxSamples; t += step) out.push(Math.round(t * 1000) / 1000);
  if (!out.length) out.push(0);
  return out;
}

/**
 * The gate as a small state machine. decide(sig, t) -> 'skip' | 'pending' | 'ocr' | 'scene' ('scene': OCR the
 * pending frame first, then this one). commit(sig, t) after an OCR of this frame.
 */
export function createGate({ maxGap = 5, sceneFrac = 0.10 } = {}) {
  let lastSig = null;
  let lastOcrT = -Infinity;
  return {
    decide(sig, t) {
      if (!lastSig) return 'ocr';
      const frac = changedBlocks(sig, lastSig);
      if (frac === 0) return 'skip';
      if (frac < sceneFrac && t - lastOcrT < maxGap) return 'pending';
      return frac >= sceneFrac ? 'scene' : 'ocr';
    },
    commit(sig, t) { lastSig = sig; lastOcrT = t; },
    ocrAt(t) { lastOcrT = t; },
  };
}

// ------------------------------------------------------------------ poster frame (video thumbnails)
// Many recordings start on a plain black or white screen (a lead-in, a fade): a thumbnail taken there is a blank
// tile that looks broken. The thumbnail is the first of these times whose frame is not blank (same rule as the Mac,
// mac/sift/formats/render.py video_poster), else the first frame there is.
export const POSTER_FLAT_STD = 4;

/** Candidate poster times (s from the first timestamp): 1 s in, then 10 %, 25 %, 50 %, 75 % of the duration. */
export function posterTimes(duration) {
  const d = Math.max(0, Number(duration) || 0);
  if (!d) return [0];                        // unknown duration: the first frame
  const out = [];
  for (const t of [Math.min(1, d / 10), d * 0.1, d * 0.25, d * 0.5, d * 0.75]) {
    const r = Math.round(t * 1000) / 1000;
    if (!out.includes(r)) out.push(r);
  }
  return out;
}

/** True when a grey signature (makeSignature) is (almost) one colour: standard deviation < POSTER_FLAT_STD. */
export function isBlankSignature(sig) {
  const n = sig.length;
  if (!n) return true;
  let sum = 0; let sq = 0;
  for (let i = 0; i < n; i++) { sum += sig[i]; sq += sig[i] * sig[i]; }
  const mean = sum / n;
  return Math.sqrt(Math.max(0, sq / n - mean * mean)) < POSTER_FLAT_STD;
}
