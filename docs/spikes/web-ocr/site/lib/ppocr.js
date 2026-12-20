// PP-OCR (PaddleOCR) detection + recognition pipeline on onnxruntime-web - no OpenCV, no other dependency.
// Works on the main thread or (preferably) inside a module Web Worker: it only needs OffscreenCanvas.
//
//   const ocr = await createPPOCR();                    // loads det + rec (+ optional cls) models, same-origin
//   const { lines, text, timing } = await ocr.recognize(imageBitmap);
//   lines: [{ text, confidence (0..1), bbox:{x0,y0,x1,y1}, quad:[[x,y]*4] }]   in source-image pixels
//
// Pipeline (matches PaddleOCR's python reference):
//   det  DBNet: resize so the long side <= detMaxSide (multiple of 32) -> probability map -> threshold 0.3 ->
//        connected components -> min-area rotated rectangle -> "unclip" (grow by area*1.5/perimeter)
//   crop each rotated rectangle upright with a canvas transform; tall crops (h/w >= 1.5) are turned 90 deg
//   cls  (optional, 0.6 MB) 0/180 degree classifier per text line -> flip upside-down crops
//   rec  SVTR/CRNN at height 48, dynamic width, batches of similar width -> CTC greedy decode
import * as ort from '../vendor/ort/ort.wasm.min.mjs';

const ORT_DIR = new URL('../vendor/ort/', import.meta.url).href;
const MODEL_DIR = new URL('../models/ppocr/', import.meta.url).href;

// IMPORTANT self-hosting switches:
//  wasmPaths  -> where ort-wasm-simd-threaded.{mjs,wasm} live. Without this ORT resolves next to its own module,
//                which is fine here too, but being explicit keeps it off any CDN default.
//  numThreads -> threads need SharedArrayBuffer == cross-origin isolation (COOP/COEP). GitHub Pages cannot send
//                those headers, so unless a service worker injects them (see sw-coi.js) we are single-threaded.
ort.env.wasm.wasmPaths = ORT_DIR;
ort.env.wasm.proxy = false;
export function threadsAvailable() { return globalThis.crossOriginIsolated ? Math.min(4, navigator.hardwareConcurrency || 1) : 1; }

export const PRESETS = {
  // <rec>.chars.json is the CTC alphabet extracted from the ONNX file's own metadata (tools/onnx_meta.py).
  // Do NOT pair these models with the dict files in the PaddleOCR repo: latin differs (502 vs 836 chars) -> garbage.
  en:    { det: 'PP-OCRv5_mobile_det.onnx', rec: 'en_PP-OCRv5_mobile_rec' },     // English, digits, symbols (436 chars) - no accents
  latin: { det: 'PP-OCRv5_mobile_det.onnx', rec: 'latin_PP-OCRv5_mobile_rec' },  // Latin-script languages incl. accents (502 chars)
  cjk:   { det: 'PP-OCRv5_mobile_det.onnx', rec: 'PP-OCRv5_mobile_rec' },        // Chinese + Japanese + English (18k chars)
  en_v4: { det: 'PP-OCRv5_mobile_det.onnx', rec: 'en_PP-OCRv4_mobile_rec' },     // previous generation English (95 chars)
};

export async function createPPOCR({ preset = 'en', cls = true, numThreads = threadsAvailable(), detMaxSide = 1280 } = {}) {
  ort.env.wasm.numThreads = numThreads;
  const p = PRESETS[preset];
  const so = { executionProviders: ['wasm'], graphOptimizationLevel: 'all' };
  const t0 = performance.now();
  const [det, rec, clsS, chars] = await Promise.all([
    ort.InferenceSession.create(MODEL_DIR + p.det, so),
    ort.InferenceSession.create(MODEL_DIR + p.rec + '.onnx', so),
    cls ? ort.InferenceSession.create(MODEL_DIR + 'ch_ppocr_mobile_v2.0_cls.onnx', so) : null,
    fetch(MODEL_DIR + p.rec + '.chars.json').then(r => r.json()),
  ]);
  const loadMs = Math.round(performance.now() - t0);

  async function recognize(source, opts = {}) {
    const maxSide = opts.detMaxSide || detMaxSide;
    const timing = {}; let t = performance.now();
    const W = source.width, H = source.height;

    // ---------- detection ----------
    const scale = Math.min(1, maxSide / Math.max(W, H));
    const dw = Math.max(32, Math.round(W * scale / 32) * 32), dh = Math.max(32, Math.round(H * scale / 32) * 32);
    const dc = new OffscreenCanvas(dw, dh), dctx = dc.getContext('2d', { willReadFrequently: true });
    dctx.imageSmoothingQuality = 'high';
    dctx.drawImage(source, 0, 0, dw, dh);
    const px = dctx.getImageData(0, 0, dw, dh).data, n = dw * dh;
    const inp = new Float32Array(3 * n);
    // PaddleOCR feeds BGR and applies the ImageNet mean/std in that (BGR) order.
    const mean = [0.485, 0.456, 0.406], std = [0.229, 0.224, 0.225];
    for (let i = 0, j = 0; i < n; i++, j += 4) {
      inp[i] = (px[j + 2] / 255 - mean[0]) / std[0];
      inp[n + i] = (px[j + 1] / 255 - mean[1]) / std[1];
      inp[2 * n + i] = (px[j] / 255 - mean[2]) / std[2];
    }
    const dOut = await det.run({ [det.inputNames[0]]: new ort.Tensor('float32', inp, [1, 3, dh, dw]) });
    const prob = dOut[det.outputNames[0]].data;
    timing.det = performance.now() - t; t = performance.now();

    const quads = boxesFromProb(prob, dw, dh, W / dw, H / dh, opts);
    timing.post = performance.now() - t; t = performance.now();

    // ---------- crop (upright, height 48) ----------
    const RH = 48;
    const crops = quads.map(q => cropQuad(source, q, RH));
    timing.crop = performance.now() - t; t = performance.now();

    // ---------- 0/180 classification ----------
    if (clsS && crops.length) {
      const CW = 192, B = 16;
      for (let s = 0; s < crops.length; s += B) {
        const batch = crops.slice(s, s + B);
        const data = new Float32Array(batch.length * 3 * RH * CW);
        batch.forEach((c, k) => fillTensor(data, k, c, RH, CW));
        const out = await clsS.run({ [clsS.inputNames[0]]: new ort.Tensor('float32', data, [batch.length, 3, RH, CW]) });
        const o = out[clsS.outputNames[0]].data;
        batch.forEach((c, k) => { if (o[k * 2 + 1] > 0.9) { c.flip = true; flip180(c); } });
      }
      timing.cls = performance.now() - t; t = performance.now();
    }

    // ---------- recognition: sort by width, batch, pad to widest in batch ----------
    const order = crops.map((c, i) => i).sort((a, b) => crops[a].w - crops[b].w);
    const results = new Array(crops.length);
    const B = opts.recBatch || 8;
    for (let s = 0; s < order.length; s += B) {
      const idx = order.slice(s, s + B);
      const bw = Math.max(...idx.map(i => crops[i].w));
      const data = new Float32Array(idx.length * 3 * RH * bw);
      idx.forEach((i, k) => fillTensor(data, k, crops[i], RH, bw));
      const out = await rec.run({ [rec.inputNames[0]]: new ort.Tensor('float32', data, [idx.length, 3, RH, bw]) });
      const o = out[rec.outputNames[0]]; const [, T, C] = o.dims;
      if (C !== chars.length) throw new Error(`alphabet has ${chars.length} classes but the model outputs ${C}`);
      idx.forEach((i, k) => { results[i] = ctcDecode(o.data, k * T * C, T, C, chars); });
    }
    timing.rec = performance.now() - t;

    const lines = [];
    quads.forEach((q, i) => {
      const r = results[i];
      if (!r.text.trim() || r.confidence < (opts.dropScore ?? 0.5)) return;
      const xs = q.pts.map(p => p[0]), ys = q.pts.map(p => p[1]);
      lines.push({ text: r.text.trim(), confidence: +r.confidence.toFixed(3),
        bbox: { x0: Math.round(Math.min(...xs)), y0: Math.round(Math.min(...ys)), x1: Math.round(Math.max(...xs)), y1: Math.round(Math.max(...ys)) },
        quad: q.pts.map(p => [Math.round(p[0]), Math.round(p[1])]), flipped: !!crops[i].flip, vertical: !!crops[i].rot90 });
    });
    for (const k in timing) timing[k] = Math.round(timing[k]);
    return { lines, text: lines.map(l => l.text).join('\n'), boxes: quads.length, detSize: [dw, dh], timing };
  }
  return { recognize, loadMs, numThreads, preset, release: async () => { await det.release(); await rec.release(); if (clsS) await clsS.release(); } };
}

// ---- DB post-processing: probability map -> rotated rectangles in source pixels ----
function boxesFromProb(prob, w, h, sx, sy, { thresh = 0.3, boxThresh = 0.6, unclip = 1.6, minSize = 3 } = {}) {
  const lab = new Int32Array(w * h); const stack = new Int32Array(w * h);
  const out = [];
  let cur = 0;
  for (let start = 0; start < w * h; start++) {
    if (lab[start] || prob[start] <= thresh) continue;
    cur++;
    // flood fill (8-connected); remember per-row min/max x -> enough to build the convex hull
    let sp = 0; stack[sp++] = start; lab[start] = cur;
    let sum = 0, cnt = 0, y0 = h, y1 = -1;
    const rowMin = new Map(), rowMax = new Map();
    while (sp) {
      const p = stack[--sp]; const x = p % w, y = (p - x) / w;
      sum += prob[p]; cnt++;
      if (y < y0) y0 = y; if (y > y1) y1 = y;
      if (!rowMin.has(y) || x < rowMin.get(y)) rowMin.set(y, x);
      if (!rowMax.has(y) || x > rowMax.get(y)) rowMax.set(y, x);
      for (let dy = -1; dy <= 1; dy++) { const yy = y + dy; if (yy < 0 || yy >= h) continue;
        for (let dx = -1; dx <= 1; dx++) { const xx = x + dx; if (xx < 0 || xx >= w) continue;
          const q = yy * w + xx; if (!lab[q] && prob[q] > thresh) { lab[q] = cur; stack[sp++] = q; } } }
    }
    if (cnt < 6 || sum / cnt < boxThresh) continue;
    const pts = [];
    for (let y = y0; y <= y1; y++) if (rowMin.has(y)) { pts.push([rowMin.get(y), y], [rowMax.get(y) + 1, y], [rowMin.get(y), y + 1], [rowMax.get(y) + 1, y + 1]); }
    const r = minAreaRect(convexHull(pts));
    if (Math.min(r.w, r.h) < minSize) continue;
    // unclip: DB shrinks text regions during training; grow the rectangle back
    const d = r.w * r.h * unclip / (2 * (r.w + r.h));
    const rw = r.w + 2 * d, rh = r.h + 2 * d;
    if (Math.min(rw, rh) < minSize + 2) continue;
    const corners = [[-rw / 2, -rh / 2], [rw / 2, -rh / 2], [rw / 2, rh / 2], [-rw / 2, rh / 2]]
      .map(([a, b]) => [(r.cx + a * r.ux - b * r.uy) * sx, (r.cy + a * r.uy + b * r.ux) * sy]);
    out.push({ pts: orderQuad(corners), score: sum / cnt });
  }
  // reading order: top-to-bottom, then left-to-right within ~a line height
  out.sort((a, b) => a.pts[0][1] - b.pts[0][1] || a.pts[0][0] - b.pts[0][0]);
  for (let i = 0; i < out.length - 1; i++) for (let j = i; j >= 0; j--) {
    if (Math.abs(out[j + 1].pts[0][1] - out[j].pts[0][1]) < 10 && out[j + 1].pts[0][0] < out[j].pts[0][0]) { const t = out[j]; out[j] = out[j + 1]; out[j + 1] = t; } else break;
  }
  return out;
}
function convexHull(points) {                      // Andrew monotone chain
  const p = points.slice().sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const cross = (o, a, b) => (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]);
  const lo = []; for (const q of p) { while (lo.length >= 2 && cross(lo[lo.length - 2], lo[lo.length - 1], q) <= 0) lo.pop(); lo.push(q); }
  const up = []; for (let i = p.length - 1; i >= 0; i--) { const q = p[i]; while (up.length >= 2 && cross(up[up.length - 2], up[up.length - 1], q) <= 0) up.pop(); up.push(q); }
  lo.pop(); up.pop(); return lo.concat(up);
}
function minAreaRect(hull) {                       // try every hull edge direction
  let best = null;
  for (let i = 0; i < hull.length; i++) {
    const a = hull[i], b = hull[(i + 1) % hull.length];
    const len = Math.hypot(b[0] - a[0], b[1] - a[1]); if (!len) continue;
    const ux = (b[0] - a[0]) / len, uy = (b[1] - a[1]) / len;
    let u0 = Infinity, u1 = -Infinity, v0 = Infinity, v1 = -Infinity;
    for (const q of hull) { const u = q[0] * ux + q[1] * uy, v = -q[0] * uy + q[1] * ux; if (u < u0) u0 = u; if (u > u1) u1 = u; if (v < v0) v0 = v; if (v > v1) v1 = v; }
    const area = (u1 - u0) * (v1 - v0);
    if (!best || area < best.area) { const cu = (u0 + u1) / 2, cv = (v0 + v1) / 2;
      best = { area, w: u1 - u0, h: v1 - v0, ux, uy, cx: cu * ux - cv * uy, cy: cu * uy + cv * ux }; }
  }
  return best;
}
// PaddleOCR get_mini_boxes ordering: [top-left, top-right, bottom-right, bottom-left] by image position
function orderQuad(c) {
  const s = c.slice().sort((a, b) => a[0] - b[0]);
  const [l0, l1] = s[0][1] <= s[1][1] ? [s[0], s[1]] : [s[1], s[0]];
  const [r0, r1] = s[2][1] <= s[3][1] ? [s[2], s[3]] : [s[3], s[2]];
  return [l0, r0, r1, l1];
}
// Draw the rotated rectangle upright into a canvas of height RH. Returns {data(RGBA), w, h}
function cropQuad(source, q, RH) {
  const [tl, tr, br, bl] = q.pts;
  const cw = Math.max(Math.hypot(tr[0] - tl[0], tr[1] - tl[1]), Math.hypot(br[0] - bl[0], br[1] - bl[1]));
  const ch = Math.max(Math.hypot(bl[0] - tl[0], bl[1] - tl[1]), Math.hypot(br[0] - tr[0], br[1] - tr[1]));
  const rot90 = ch / cw >= 1.5;                    // vertical text line -> turn it (counter-clockwise, like np.rot90)
  const lw = rot90 ? ch : cw, lh = rot90 ? cw : ch; // line length / line height in source pixels
  const s = RH / lh;
  const w = Math.max(8, Math.min(Math.round(lw * s), 2400));
  const c = new OffscreenCanvas(w, RH), ctx = c.getContext('2d', { willReadFrequently: true });
  ctx.imageSmoothingQuality = 'high';
  const ang = Math.atan2(tr[1] - tl[1], tr[0] - tl[0]);
  if (rot90) {   // dest origin = tr, dest x axis runs along source tr->br, dest y axis along tr->tl
    ctx.translate(0, 0); ctx.scale(w / ch, RH / cw);
    ctx.rotate(-ang - Math.PI / 2); ctx.translate(-tr[0], -tr[1]);
  } else {
    ctx.scale(w / cw, RH / ch); ctx.rotate(-ang); ctx.translate(-tl[0], -tl[1]);
  }
  ctx.drawImage(source, 0, 0);
  return { data: ctx.getImageData(0, 0, w, RH).data, w, h: RH, rot90 };
}
function flip180(c) { const d = c.data, n = c.w * c.h; for (let i = 0, j = n - 1; i < j; i++, j--) for (let k = 0; k < 4; k++) { const t = d[i * 4 + k]; d[i * 4 + k] = d[j * 4 + k]; d[j * 4 + k] = t; } }
// write crop k into an NCHW batch tensor, normalised to [-1,1], BGR, zero padded to padW.
// If the crop is wider than padW (only the 0/180 classifier, which has a fixed 192 px input) take the CENTRE
// window instead of squashing the line - squashed long lines made the classifier miss upside-down text.
function fillTensor(data, k, crop, H, padW) {
  const plane = H * padW, base = k * 3 * plane, d = crop.data, cw = crop.w;
  const useW = Math.min(cw, padW), x0 = (cw - useW) >> 1;
  for (let y = 0; y < H; y++) for (let x = 0; x < useW; x++) {
    const j = (y * cw + x0 + x) * 4, o = y * padW + x;
    data[base + o] = d[j + 2] / 127.5 - 1; data[base + plane + o] = d[j + 1] / 127.5 - 1; data[base + 2 * plane + o] = d[j] / 127.5 - 1;
  }
}
function ctcDecode(o, off, T, C, chars) {
  let text = '', last = 0, sum = 0, cnt = 0;
  for (let t = 0; t < T; t++) {
    let m = 0, mv = -Infinity; const b = off + t * C;
    for (let c = 0; c < C; c++) { const v = o[b + c]; if (v > mv) { mv = v; m = c; } }
    if (m !== 0 && m !== last) { text += chars[m] ?? ''; sum += mv; cnt++; }
    last = m;
  }
  return { text, confidence: cnt ? sum / cnt : 0 };
}
