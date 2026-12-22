// PP-OCRv5 mobile: the pure part of the "Better text in photos" helper (docs/V2-PLAN.md §5.1 ppocr-v5, §5.3; from
// docs/spikes/web-ocr). Owner: W3-OCR. No DOM, no ORT, no OpenCV: pixels and tensors in, lines out, so Node tests run
// all of it; ppocr-worker.js adds the canvas and the three ONNX sessions.
//
//   det  DBNet: probability map of the picture -> connected regions -> smallest rotated rectangle -> grown back
//        ("unclip"; training shrinks the regions)
//   crop every rectangle is read out upright at 48 px height; a tall one (h/w >= 1.5) is a line that runs up or down
//   cls  is the line upside down? -> turned by 180 degrees
//   rec  text by CTC, in batches of similar width; a line the model doubts is read again the other way up
// The result has the shape of ocr.js linesOf(): {text, box:[x, y, w, h] (0..1, top-left, upright), conf 0..100}, in the
// order a person reads the page, also when the page lies on its side.

import { VENDOR_URL } from './paths.js';

export const PHOTO_MODEL = 'ppocr-v5';
/** The ORT JS API (no transformers.js), next to the ORT wasm it loads. */
export const ORT_API_URL = VENDOR_URL + 'transformers/ort.wasm.min.mjs';
export const REC_HEIGHT = 48;
const CLS_WIDTH = 192;
const DET_PIXELS = 1280 * 1280;      // detection work per picture; keeps small text in tall screenshots readable
const DET_LONG = 2560;
const DET_MIN_LONG = 960;            // a smaller picture is enlarged (up to 2x): tiny text
const REC_MIN_WIDTH = 320;           // the width the recogniser was trained on; shorter lines are padded
const REC_MAX_WIDTH = 4800;
const REC_BATCH_WIDTH = 6400;        // summed line widths of one batch (memory)
const REC_BATCH = 8;
const FLIP_SCORE = 0.9;              // PaddleOCR cls_thresh
const DOUBT = 0.8;                   // below this a line is also read the other way up
const DROP = 0.6;                    // weaker readings are texture, not text (PaddleOCR drops below 0.5)

const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
const r6 = (v) => Math.round(v * 1e6) / 1e6;

/** Detector input size: at most DET_PIXELS and DET_LONG, both sides a multiple of 32. */
export function detSize(width, height) {
  const long = Math.max(width, height);
  let s = Math.min(1, DET_LONG / long, Math.sqrt(DET_PIXELS / (width * height)));
  if (long < DET_MIN_LONG) s = Math.min(2, DET_MIN_LONG / long);
  const side = (v) => Math.max(32, Math.round((v * s) / 32) * 32);
  return { w: side(width), h: side(height) };
}

/** RGBA -> NCHW, BGR with the ImageNet mean and deviation applied in that order (as PaddleOCR feeds it). */
export function detInput(rgba, w, h) {
  const n = w * h;
  const out = new Float32Array(3 * n);
  for (let i = 0, j = 0; i < n; i++, j += 4) {
    out[i] = (rgba[j + 2] / 255 - 0.485) / 0.229;
    out[n + i] = (rgba[j + 1] / 255 - 0.456) / 0.224;
    out[2 * n + i] = (rgba[j] / 255 - 0.406) / 0.225;
  }
  return out;
}

/** Convex hull (Andrew's monotone chain). */
export function convexHull(points) {
  const p = points.slice().sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const cross = (o, a, b) => (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]);
  const half = (list) => {
    const s = [];
    for (const q of list) {
      while (s.length >= 2 && cross(s[s.length - 2], s[s.length - 1], q) <= 0) s.pop();
      s.push(q);
    }
    s.pop();
    return s;
  };
  return half(p).concat(half(p.reverse()));
}

/** Smallest rectangle around a convex hull: one of its sides lies on a side of the hull. */
export function minAreaRect(hull) {
  let best = null;
  for (let i = 0; i < hull.length; i++) {
    const a = hull[i];
    const b = hull[(i + 1) % hull.length];
    const len = Math.hypot(b[0] - a[0], b[1] - a[1]);
    if (!len) continue;
    const ux = (b[0] - a[0]) / len;
    const uy = (b[1] - a[1]) / len;
    let u0 = Infinity; let u1 = -Infinity; let v0 = Infinity; let v1 = -Infinity;
    for (const q of hull) {
      const u = q[0] * ux + q[1] * uy;
      const v = q[1] * ux - q[0] * uy;
      u0 = Math.min(u0, u); u1 = Math.max(u1, u); v0 = Math.min(v0, v); v1 = Math.max(v1, v);
    }
    const w = u1 - u0;
    const h = v1 - v0;
    if (best && w * h >= best.w * best.h) continue;
    const cu = (u0 + u1) / 2;
    const cv = (v0 + v1) / 2;
    best = { w, h, ux, uy, cx: cu * ux - cv * uy, cy: cu * uy + cv * ux };
  }
  return best;
}

/** Corners as [top-left, top-right, bottom-right, bottom-left] of the picture (PaddleOCR get_mini_boxes). */
export function orderQuad(corners) {
  const s = corners.slice().sort((a, b) => a[0] - b[0]);
  const [tl, bl] = s[0][1] <= s[1][1] ? [s[0], s[1]] : [s[1], s[0]];
  const [tr, br] = s[2][1] <= s[3][1] ? [s[2], s[3]] : [s[3], s[2]];
  return [tl, tr, br, bl];
}

/**
 * DB post-processing: probability map (w x h) -> [{pts: 4 corners in source pixels (orderQuad), score}].
 * sx, sy: source pixels per map pixel.
 */
export function boxesFromProb(prob, w, h, sx = 1, sy = 1, { thresh = 0.3, boxThresh = 0.6, unclip = 1.6, minSize = 3 } = {}) {
  const n = w * h;
  const seen = new Uint8Array(n);
  const stack = new Int32Array(n);
  const rowMin = new Int32Array(h).fill(w);
  const rowMax = new Int32Array(h).fill(-1);
  const out = [];
  for (let start = 0; start < n; start++) {
    if (seen[start] || !(prob[start] > thresh)) continue;
    let sp = 0;
    let sum = 0;
    let count = 0;
    let y0 = h;
    let y1 = -1;
    stack[sp++] = start;
    seen[start] = 1;
    while (sp) {
      const p = stack[--sp];
      const x = p % w;
      const y = (p - x) / w;
      sum += prob[p];
      count++;
      if (y < y0) y0 = y;
      if (y > y1) y1 = y;
      if (x < rowMin[y]) rowMin[y] = x;
      if (x > rowMax[y]) rowMax[y] = x;
      for (let yy = Math.max(0, y - 1); yy <= Math.min(h - 1, y + 1); yy++) {
        for (let xx = Math.max(0, x - 1); xx <= Math.min(w - 1, x + 1); xx++) {
          const q = yy * w + xx;
          if (!seen[q] && prob[q] > thresh) { seen[q] = 1; stack[sp++] = q; }
        }
      }
    }
    const pts = [];
    for (let y = y0; y <= y1; y++) {
      pts.push([rowMin[y], y], [rowMax[y] + 1, y], [rowMin[y], y + 1], [rowMax[y] + 1, y + 1]);
      rowMin[y] = w;
      rowMax[y] = -1;
    }
    if (count < 6 || sum / count < boxThresh) continue;
    const r = minAreaRect(convexHull(pts));
    if (!r || Math.min(r.w, r.h) < minSize) continue;
    const d = (r.w * r.h * unclip) / (2 * (r.w + r.h));
    const a = r.w / 2 + d;
    const b = r.h / 2 + d;
    const corner = (u, v) => [(r.cx + u * r.ux - v * r.uy) * sx, (r.cy + u * r.uy + v * r.ux) * sy];
    out.push({ pts: orderQuad([corner(-a, -b), corner(a, -b), corner(a, b), corner(-a, b)]), score: sum / count });
  }
  return out;
}

/**
 * How a line lies in the picture: {o: its top-left corner, ux, uy: unit vector it is read along, len, thick}. A tall
 * rectangle is taken to read from top to bottom; the classifier and flipFrame() correct what is upside down.
 */
export function lineFrame(pts) {
  const [tl, tr, br, bl] = pts;
  const dist = (a, b) => Math.hypot(b[0] - a[0], b[1] - a[1]);
  const across = Math.max(dist(tl, tr), dist(bl, br));
  const down = Math.max(dist(tl, bl), dist(tr, br));
  const tall = down / Math.max(across, 1e-6) >= 1.5;
  const [from, to] = tall ? [tr, br] : [tl, tr];
  const l = dist(from, to) || 1;
  return { o: from, ux: (to[0] - from[0]) / l, uy: (to[1] - from[1]) / l, len: tall ? down : across, thick: tall ? across : down, tall };
}

/** The same rectangle read the other way (180 degrees). */
export function flipFrame(f) {
  return { ...f, ux: -f.ux, uy: -f.uy, o: [f.o[0] + f.len * f.ux - f.thick * f.uy, f.o[1] + f.len * f.uy + f.thick * f.ux] };
}

/** Read a line out of the picture upright: {data: RGB bytes, w, h: REC_HEIGHT}. Bilinear; averaged when it shrinks. */
export function cropLine(img, f) {
  const H = REC_HEIGHT;
  const w = clamp(Math.round((f.len * H) / Math.max(f.thick, 1e-6)), 8, REC_MAX_WIDTH);
  const stepU = f.len / w;
  const stepV = f.thick / H;
  const nu = clamp(Math.round(stepU), 1, 6);
  const nv = clamp(Math.round(stepV), 1, 6);
  const { data, width: W, height: HH } = img;
  const out = new Uint8ClampedArray(w * H * 3);
  const k = 1 / (nu * nv);
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < w; x++) {
      let r = 0; let g = 0; let b = 0;
      for (let j = 0; j < nv; j++) {
        const v = (y + (j + 0.5) / nv) * stepV;
        for (let i = 0; i < nu; i++) {
          const u = (x + (i + 0.5) / nu) * stepU;
          const px = clamp(f.o[0] + u * f.ux - v * f.uy - 0.5, 0, W - 1);
          const py = clamp(f.o[1] + u * f.uy + v * f.ux - 0.5, 0, HH - 1);
          const x0 = Math.floor(px);
          const y0 = Math.floor(py);
          const fx = px - x0;
          const fy = py - y0;
          const a = (y0 * W + x0) * 4;
          const right = x0 + 1 < W ? 4 : 0;
          const c = y0 + 1 < HH ? a + W * 4 : a;
          const wa = (1 - fx) * (1 - fy);
          const wb = fx * (1 - fy);
          const wc = (1 - fx) * fy;
          const wd = fx * fy;
          r += data[a] * wa + data[a + right] * wb + data[c] * wc + data[c + right] * wd;
          g += data[a + 1] * wa + data[a + right + 1] * wb + data[c + 1] * wc + data[c + right + 1] * wd;
          b += data[a + 2] * wa + data[a + right + 2] * wb + data[c + 2] * wc + data[c + right + 2] * wd;
        }
      }
      const q = (y * w + x) * 3;
      out[q] = r * k;
      out[q + 1] = g * k;
      out[q + 2] = b * k;
    }
  }
  return { data: out, w, h: H };
}

/** A crop turned by 180 degrees. */
export function flipCrop(c) {
  const n = c.w * c.h;
  const data = new Uint8ClampedArray(n * 3);
  for (let i = 0, j = (n - 1) * 3; i < n * 3; i += 3, j -= 3) {
    data[j] = c.data[i];
    data[j + 1] = c.data[i + 1];
    data[j + 2] = c.data[i + 2];
  }
  return { ...c, data };
}

/**
 * Crops -> one NCHW batch, BGR in -1..1, padded with 0 on the right. A crop wider than `width` (only the classifier's
 * fixed 192 px) gives its middle: squeezing a long line made the classifier miss upside-down text.
 */
export function batchInput(crops, width) {
  const H = REC_HEIGHT;
  const plane = H * width;
  const out = new Float32Array(crops.length * 3 * plane);
  crops.forEach((c, k) => {
    const base = k * 3 * plane;
    const use = Math.min(c.w, width);
    const x0 = (c.w - use) >> 1;
    for (let y = 0; y < H; y++) {
      for (let x = 0; x < use; x++) {
        const i = (y * c.w + x0 + x) * 3;
        const o = base + y * width + x;
        out[o] = c.data[i + 2] / 127.5 - 1;
        out[o + plane] = c.data[i + 1] / 127.5 - 1;
        out[o + 2 * plane] = c.data[i] / 127.5 - 1;
      }
    }
  });
  return out;
}

/** Greedy CTC: best class per step, repeats merged, class 0 is the blank. score: mean probability of the kept steps. */
export function ctcDecode(probs, offset, steps, classes, chars) {
  let text = '';
  let last = 0;
  let sum = 0;
  let n = 0;
  for (let t = 0; t < steps; t++) {
    const b = offset + t * classes;
    let m = 0;
    for (let c = 1; c < classes; c++) if (probs[b + c] > probs[b + m]) m = c;
    if (m !== 0 && m !== last) {
      text += chars[m] ?? '';
      sum += probs[b + m];
      n++;
    }
    last = m;
  }
  return { text, score: n ? sum / n : 0 };
}

/** Lines of similar width together: [[index]], each batch at most REC_BATCH lines and REC_BATCH_WIDTH wide in all. */
export function batches(widths) {
  const order = widths.map((_, i) => i).sort((a, b) => widths[a] - widths[b]);
  const out = [];
  let cur = [];
  for (const i of order) {
    if (cur.length && (cur.length >= REC_BATCH || (cur.length + 1) * Math.max(widths[i], REC_MIN_WIDTH) > REC_BATCH_WIDTH)) {
      out.push(cur);
      cur = [];
    }
    cur.push(i);
  }
  if (cur.length) out.push(cur);
  return out;
}

/**
 * Reading order. The direction most of the text runs in (a page may lie on its side) says what "down" is; lines at
 * the same height make a row, read along that direction. items: [{frame, …}].
 */
export function readingOrder(items) {
  if (items.length < 2) return items.slice();
  const bins = new Map();
  for (const it of items) {
    const f = it.frame;
    const q = ((Math.round(Math.atan2(f.uy, f.ux) / (Math.PI / 2)) % 4) + 4) % 4;
    const b = bins.get(q) || { len: 0, x: 0, y: 0 };
    b.len += f.len;
    b.x += f.ux * f.len;
    b.y += f.uy * f.len;
    bins.set(q, b);
  }
  const main = [...bins.values()].sort((a, b) => b.len - a.len)[0];
  const l = Math.hypot(main.x, main.y) || 1;
  const dx = main.x / l;
  const dy = main.y / l;
  const at = items.map((it) => {
    const f = it.frame;
    const cx = f.o[0] + (f.len * f.ux - f.thick * f.uy) / 2;
    const cy = f.o[1] + (f.len * f.uy + f.thick * f.ux) / 2;
    return { it, along: cx * dx + cy * dy, down: cy * dx - cx * dy, thick: f.thick };
  }).sort((a, b) => a.down - b.down);
  const rows = [];
  for (const a of at) {
    const row = rows[rows.length - 1];
    if (row && a.down - row[0].down < 0.5 * Math.min(a.thick, row[0].thick)) row.push(a); else rows.push([a]);
  }
  return rows.flatMap((r) => r.sort((a, b) => a.along - b.along).map((a) => a.it));
}

/**
 * The detector splits large type at its word spaces ("Quota", "exceeded"): neighbours in reading order that run in the
 * same direction, on one row, in the same size and at most one letter height apart become one line. Columns stay apart.
 * items: [{frame, text, score, box:[x0, y0, x1, y1]}] in reading order.
 */
export function joinWords(items) {
  const out = [];
  let end = null;                    // the last part of the line being built
  for (const it of items) {
    const f = it.frame;
    const p = end && end.frame;
    if (p && p.ux * f.ux + p.uy * f.uy > 0.99) {
      const small = Math.min(p.thick, f.thick);
      const x = f.o[0] - (p.o[0] + p.len * p.ux);
      const y = f.o[1] - (p.o[1] + p.len * p.uy);
      const gap = x * p.ux + y * p.uy;
      const drop = Math.abs(y * p.ux - x * p.uy);
      if (Math.max(p.thick, f.thick) < 1.4 * small && drop < 0.4 * small && gap > -0.5 * small && gap < small) {
        const line = out[out.length - 1];
        const n = line.text.length + it.text.length;
        line.score = (line.score * line.text.length + it.score * it.text.length) / n;
        line.text = `${line.text.trim()} ${it.text.trim()}`;
        line.box = [Math.min(line.box[0], it.box[0]), Math.min(line.box[1], it.box[1]), Math.max(line.box[2], it.box[2]), Math.max(line.box[3], it.box[3])];
        end = it;
        continue;
      }
    }
    out.push({ ...it });
    end = it;
  }
  return out;
}

/** The upright box around a quad, in 0..1 of the picture: [x0, y0, x1, y1]. */
export function boxOf(pts, width, height) {
  const xs = pts.map((p) => clamp(p[0] / width, 0, 1));
  const ys = pts.map((p) => clamp(p[1] / height, 0, 1));
  return [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)];
}

/**
 * Read one picture.
 * @param {{width:number, height:number, data:Uint8ClampedArray}} img RGBA, transparent parts already on white
 * @param {{det:Function, cls:Function, rec:Function, chars:string[], resize:(w:number, h:number) => Uint8ClampedArray,
 *   pause?:() => Promise<void>}} m
 *   det/cls/rec: async (Float32Array, dims) -> {data, dims}; resize: the picture as RGBA at that size; pause: awaited
 *   between model runs (a cancelled picture throws there)
 * @returns {Promise<{text:string, lines:{text:string, box:number[], conf:number}[]}>}
 */
export async function readPicture(img, m) {
  const pause = m.pause || (async () => {});
  const { w, h } = detSize(img.width, img.height);
  const map = await m.det(detInput(m.resize(w, h), w, h), [1, 3, h, w]);
  await pause();
  const items = boxesFromProb(map.data, w, h, img.width / w, img.height / h).map((b) => {
    const frame = lineFrame(b.pts);
    return { pts: b.pts, frame, crop: cropLine(img, frame), text: '', score: 0 };
  });

  for (let i = 0; i < items.length; i += REC_BATCH) {
    const part = items.slice(i, i + REC_BATCH);
    const { data } = await m.cls(batchInput(part.map((x) => x.crop), CLS_WIDTH), [part.length, 3, REC_HEIGHT, CLS_WIDTH]);
    part.forEach((x, k) => { if (data[k * 2 + 1] > FLIP_SCORE) { x.crop = flipCrop(x.crop); x.frame = flipFrame(x.frame); } });
    await pause();
  }

  async function recognise(crops) {
    const out = new Array(crops.length);
    for (const idx of batches(crops.map((c) => c.w))) {
      const width = Math.max(REC_MIN_WIDTH, ...idx.map((i) => crops[i].w));
      const { data, dims } = await m.rec(batchInput(idx.map((i) => crops[i]), width), [idx.length, 3, REC_HEIGHT, width]);
      const [, steps, classes] = dims;
      if (classes !== m.chars.length) throw new Error(`the alphabet has ${m.chars.length} classes, the model ${classes}`);
      idx.forEach((i, k) => { out[i] = ctcDecode(data, k * steps * classes, steps, classes, m.chars); });
      await pause();
    }
    return out;
  }

  (await recognise(items.map((x) => x.crop))).forEach((r, i) => Object.assign(items[i], r));
  const doubtful = items.filter((x) => x.score < DOUBT);
  if (doubtful.length) {
    (await recognise(doubtful.map((x) => flipCrop(x.crop)))).forEach((r, i) => {
      const x = doubtful[i];
      if (r.score > x.score && r.text.trim()) Object.assign(x, r, { frame: flipFrame(x.frame) });
    });
  }

  const kept = items.filter((x) => x.score >= DROP && x.text.trim())
    .map((x) => ({ frame: x.frame, text: x.text, score: x.score, box: boxOf(x.pts, img.width, img.height) }));
  const lines = joinWords(readingOrder(kept)).map(({ text, score, box: [x0, y0, x1, y1] }) => ({
    text: text.replace(/\s+/g, ' ').trim(), box: [r6(x0), r6(y0), r6(x1 - x0), r6(y1 - y0)], conf: Math.round(score * 100) }));
  return { text: lines.map((l) => l.text).join('\n'), lines };
}
