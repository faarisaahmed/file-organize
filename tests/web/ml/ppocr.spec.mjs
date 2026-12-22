// "Better text in photos" (PP-OCRv5 mobile, docs/V2-PLAN.md §5.1, §5.3, §5.4). Owner: W3-OCR.
// Without a browser: the post-processing on fixed tensors, the routing and fallback of the ocr stage, and the heavy
// slot of the real MlClient over fake workers. With one: the real model reads pictures drawn here that Tesseract cannot.
import { createHash } from 'node:crypto';
import { test, expect } from 'playwright/test';
import { cpSync } from 'node:fs';
import path from 'node:path';
import { setup, openHarness, call, ensureModels, wer, ROOT, SPEECH_TEXT } from './_setup.mjs';

const APP = new URL('../../../site/app/', import.meta.url).href;
const mod = (p) => import(APP + p);
const PPOCR = 'ppocr-v5';
const SPEECH = 'whisper-tiny.en';      // the smallest speech helper: 44 MB
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ------------------------------------------------------------------ post-processing on fixed tensors
test.describe('ppocr.js', () => {
  const rectMap = (w, h, rects) => {
    const p = new Float32Array(w * h);
    for (const [x0, y0, x1, y1, v = 0.9] of rects) for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) p[y * w + x] = v;
    return p;
  };

  test('detSize: multiples of 32, a pixel budget for big and tall pictures, small ones enlarged', async () => {
    const { detSize } = await mod('engine/web/ml/ppocr.js');
    expect(detSize(1280, 800)).toEqual({ w: 1280, h: 800 });
    expect(detSize(400, 300)).toEqual({ w: 800, h: 608 });
    for (const [w, h] of [[4096, 3072], [1170, 4000], [4000, 200], [20, 20], [3000, 10]]) {
      const s = detSize(w, h);
      expect(s.w % 32 + s.h % 32).toBe(0);
      expect(Math.min(s.w, s.h)).toBeGreaterThanOrEqual(32);
      expect(s.w * s.h).toBeLessThan(1280 * 1280 * 1.05);
    }
  });

  test('boxesFromProb: regions become grown rectangles in source pixels; weak and tiny ones are dropped', async () => {
    const { boxesFromProb } = await mod('engine/web/ml/ppocr.js');
    const prob = rectMap(200, 100, [[20, 20, 120, 30], [20, 60, 80, 70, 0.45], [150, 60, 152, 62]]);
    const boxes = boxesFromProb(prob, 200, 100, 2, 3);
    expect(boxes).toHaveLength(1);
    expect(boxes[0].score).toBeCloseTo(0.9, 5);
    const d = (100 * 10 * 1.6) / (2 * 110);                          // unclip distance, in map pixels
    const want = [[20 - d, 20 - d], [120 + d, 20 - d], [120 + d, 30 + d], [20 - d, 30 + d]].map(([x, y]) => [x * 2, y * 3]);
    boxes[0].pts.forEach((p, i) => { expect(p[0]).toBeCloseTo(want[i][0], 3); expect(p[1]).toBeCloseTo(want[i][1], 3); });
  });

  test('boxesFromProb: a line drawn at 20 degrees gives a rectangle at 20 degrees', async () => {
    const { boxesFromProb, lineFrame } = await mod('engine/web/ml/ppocr.js');
    const a = (20 * Math.PI) / 180;
    const w = 300; const h = 200;
    const prob = new Float32Array(w * h);
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
      const u = (x + 0.5 - 150) * Math.cos(a) + (y + 0.5 - 100) * Math.sin(a);
      const v = (y + 0.5 - 100) * Math.cos(a) - (x + 0.5 - 150) * Math.sin(a);
      if (Math.abs(u) < 100 && Math.abs(v) < 8) prob[y * w + x] = 0.8;
    }
    const [b, ...rest] = boxesFromProb(prob, w, h);
    expect(rest).toEqual([]);
    const f = lineFrame(b.pts);
    expect(Math.abs((Math.atan2(f.uy, f.ux) * 180) / Math.PI - 20)).toBeLessThan(1);
    expect(f.tall).toBe(false);
    const d = (200 * 16 * 1.6) / (2 * 216);
    expect(Math.abs(f.len - (200 + 2 * d))).toBeLessThan(4);
    expect(Math.abs(f.thick - (16 + 2 * d))).toBeLessThan(4);
  });

  test('cropLine reads upright, tall and upside-down lines the same way up', async () => {
    const { lineFrame, cropLine, flipCrop, flipFrame, REC_HEIGHT } = await mod('engine/web/ml/ppocr.js');
    // a 96 x 48 line: red start, green end, blue lower half; then the same line running down the picture
    const colour = (u, v) => (v >= 24 ? [0, 0, 255] : u < 48 ? [255, 0, 0] : [0, 255, 0]);
    const picture = (w, h, at) => {
      const data = new Uint8ClampedArray(w * h * 4).fill(255);
      for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) data.set(at(x, y), (y * w + x) * 4);
      return { width: w, height: h, data };
    };
    const px = (c, x, y) => [...c.data.slice((y * c.w + x) * 3, (y * c.w + x) * 3 + 3)];
    const check = (c) => {
      expect([c.w, c.h]).toEqual([96, REC_HEIGHT]);
      expect(px(c, 5, 5)).toEqual([255, 0, 0]);
      expect(px(c, 90, 5)).toEqual([0, 255, 0]);
      expect(px(c, 5, 40)).toEqual([0, 0, 255]);
    };
    const quad = (w, h) => [[0, 0], [w, 0], [w, h], [0, h]];
    check(cropLine(picture(96, 48, colour), lineFrame(quad(96, 48))));
    const down = picture(48, 96, (x, y) => colour(y, 47 - x));       // read from top to bottom
    const f = lineFrame(quad(48, 96));
    expect(f.tall).toBe(true);
    check(cropLine(down, f));
    const turned = picture(96, 48, (x, y) => colour(95 - x, 47 - y));
    const g = lineFrame(quad(96, 48));
    check(flipCrop(cropLine(turned, g)));
    check(cropLine(turned, flipFrame(g)));
  });

  test('ctcDecode: blanks and repeats collapse; the score is the mean of the kept steps', async () => {
    const { ctcDecode, batches } = await mod('engine/web/ml/ppocr.js');
    const chars = ['', 'a', 'b', ' '];
    const steps = [[1, 0.9], [1, 0.8], [0, 0.9], [1, 0.7], [3, 0.6], [2, 0.8], [2, 0.9]];
    const probs = new Float32Array(4 + steps.length * 4);            // one unused step first: the offset counts
    steps.forEach(([c, p], t) => { probs[4 + t * 4 + c] = p; });
    const r = ctcDecode(probs, 4, steps.length, 4, chars);
    expect(r.text).toBe('aa b');
    expect(r.score).toBeCloseTo((0.9 + 0.7 + 0.6 + 0.8) / 4, 5);
    expect(ctcDecode(new Float32Array(8).fill(0), 0, 2, 4, chars)).toEqual({ text: '', score: 0 });
    const b = batches([4000, 100, 4800, 90, 80, 70, 60, 50, 40, 30]);
    expect(b.flat().sort((x, y) => x - y)).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
    expect(b.map((x) => x.length)).toEqual([8, 1, 1]);
  });

  test('reading order follows the text, also on a page lying on its side; split headings are joined, columns are not', async () => {
    const { readingOrder, joinWords } = await mod('engine/web/ml/ppocr.js');
    // [text, along, down, length, height] on an upright page
    const page = [['Exceeded', 230, 10, 200, 40], ['right', 500, 81, 100, 20], ['Quota', 20, 12, 200, 40], ['left', 20, 80, 90, 20], ['last', 20, 120, 90, 20]];
    for (const deg of [0, 20, 90, 180, 270]) {
      const c = Math.round(Math.cos((deg * Math.PI) / 180) * 1e9) / 1e9;
      const s = Math.round(Math.sin((deg * Math.PI) / 180) * 1e9) / 1e9;
      const items = page.map(([text, x, y, len, thick]) => ({ text, score: 0.9, box: [x, y, x + len, y + thick],
        frame: { o: [x * c - y * s, x * s + y * c], ux: c, uy: s, len, thick } }));
      expect(readingOrder(items).map((x) => x.text), `${deg}`).toEqual(['Quota', 'Exceeded', 'left', 'right', 'last']);
      const lines = joinWords(readingOrder(items));
      expect(lines.map((x) => x.text), `${deg}`).toEqual(['Quota Exceeded', 'left', 'right', 'last']);
      expect(lines[0].box).toEqual([20, 10, 430, 52]);
    }
  });

  test('readPicture: a doubtful line is read the other way up; weak text is dropped; same shape as ocr.js', async () => {
    const { readPicture } = await mod('engine/web/ml/ppocr.js');
    const w = 640; const h = 480;
    const img = { width: w, height: h, data: new Uint8ClampedArray(w * h * 4).fill(255) };
    for (let y = 60; y < 100; y++) for (let x = 40; x < 60; x++) img.data[(y * w + x) * 4] = 0;       // marks the left end
    const seen = [];
    const m = {
      chars: ['', 'o', 'k'],
      resize: (a, b) => new Uint8ClampedArray(a * b * 4),
      det: async (_, [, , dh, dw]) => {
        const sx = dw / w; const sy = dh / h;
        const r = (a) => a.map((v, i) => Math.round(v * (i % 2 ? sy : sx)));
        return { data: rectMap(dw, dh, [r([40, 60, 340, 100]), r([40, 300, 340, 340])]) };
      },
      cls: async (_, [n]) => ({ data: new Float32Array(n * 2).fill(0.5) }),
      // reads 'ok' only when the mark is at the right end, i.e. for the first line turned over
      rec: async (data, [n, , H, W]) => {
        const out = new Float32Array(n * 2 * 3);
        for (let k = 0; k < n; k++) {
          const red = k * 3 * H * W + 2 * H * W + 24 * W;
          const at = data.subarray(red, red + W).findIndex((v) => v < 0);
          seen.push(at);
          const p = at > W / 4 ? 0.95 : 0.55;
          out[k * 6 + 1] = p; out[k * 6 + 3 + 2] = p;
        }
        return { data: out, dims: [n, 2, 3] };
      },
    };
    const r = await readPicture(img, m);
    expect(seen).toHaveLength(4);                                    // both lines doubted, both read twice
    expect(r.text).toBe('ok');
    expect(r.lines).toHaveLength(1);
    expect(r.lines[0].conf).toBe(95);
    const [x, y, bw, bh] = r.lines[0].box;
    expect(x).toBeLessThan(40 / w); expect(x + bw).toBeGreaterThan(340 / w);
    expect(y).toBeLessThan(60 / h); expect(y + bh).toBeGreaterThan(100 / h);
    expect(y + bh).toBeLessThan(140 / h);
    await expect(readPicture(img, { ...m, chars: ['', 'o'] })).rejects.toThrow(/alphabet/);
  });
});

// ------------------------------------------------------------------ the ocr stage
test.describe('ocr stage with the helper', () => {
  const bmp = { width: 800, height: 600, close() {} };
  const file = { id: 1, kind: 'image', ext: 'jpg', name: 'a.jpg', width: 800, height: 600, sensitivity: 0, status: 'ok' };
  const lines = (text) => ({ text, lines: [{ text, box: [0, 0, 0.5, 0.1], conf: 91 }] });
  const ctxOf = (ml, signal = new AbortController().signal) => {
    const calls = [];
    return { calls, ctx: { getFile: async () => new Blob(['x']), signal, extract: { decodeImage: async () => bmp }, ml: {
      isReady: () => true,
      ocr: async () => { calls.push('tesseract'); return lines('from tesseract'); },
      ...ml, ...(ml.photoText ? { photoText: (...a) => { calls.push('ppocr'); return ml.photoText(...a); } } : {}) } } };
  };

  test('declares the model as optional and never waits for it', async () => {
    const { stage } = await mod('engine/web/stages/ocr.js');
    const { primaryModelOf } = await mod('engine/web/ml/models.js');
    expect(stage.models).toEqual([{ id: PPOCR, role: 'optional' }]);
    expect(stage.needsModel).toBe(null);
    expect(primaryModelOf(stage)).toBe(null);
  });

  test('installed: images go to PP-OCR; not installed, failing or an older client: Tesseract', async () => {
    const { stage } = await mod('engine/web/stages/ocr.js');
    const run = async (ml) => { const { ctx, calls } = ctxOf(ml); const r = await stage.run(file, ctx, null); return [calls, r.doc.ocr, r.producer]; };
    const v1 = 'tesseract.js-7-fast-eng';
    expect(await run({ photoText: async () => lines('from pp-ocr') })).toEqual([['ppocr'], 'from pp-ocr', 'pp-ocrv5-mobile-latin']);
    expect(await run({ photoText: async () => ({ text: '', lines: [] }) })).toEqual([['ppocr'], '', 'pp-ocrv5-mobile-latin']);
    expect(await run({ isReady: () => false, photoText: async () => lines('no') })).toEqual([['tesseract'], 'from tesseract', v1]);
    expect(await run({ photoText: async () => { throw new Error('out of memory'); } })).toEqual([['ppocr', 'tesseract'], 'from tesseract', v1]);
    expect(await run({})).toEqual([['tesseract'], 'from tesseract', v1]);
  });

  test('a cancelled task does not fall back', async () => {
    const { stage } = await mod('engine/web/stages/ocr.js');
    const ac = new AbortController();
    const { ctx, calls } = ctxOf({ photoText: (_, { signal }) => new Promise((_r, reject) => {
      signal.addEventListener('abort', () => reject(new Error('stopped')));
      setTimeout(() => ac.abort(), 5);
    }) }, ac.signal);
    await expect(stage.run(file, ctx, null)).rejects.toMatchObject({ code: 'E_CANCELLED' });
    expect(calls).toEqual(['ppocr']);
  });

  /** Run the stage with a helper that never answers and the 40 s wait cut to 5 ms. */
  async function waitInVain(starts, args) {
    const { stage } = await mod('engine/web/stages/ocr.js');
    const { ctx, calls } = ctxOf({ photoText: (_, { signal, onStart }) => new Promise((_r, reject) => {
      if (starts) onStart();
      signal.addEventListener('abort', () => reject(new Error('stopped')));
    }) });
    const real = globalThis.setTimeout;
    const waits = [];
    globalThis.setTimeout = (fn, ms, ...a) => { waits.push(ms); return real(fn, ms === 40000 ? 5 : ms, ...a); };
    try { return { r: await stage.run(file, ctx, args), calls, waits }; } finally { globalThis.setTimeout = real; }
  }

  test('no turn within 40 s: Tesseract reads the photo for now and the result says so', async () => {
    const { r, calls, waits } = await waitInVain(false, null);
    expect(waits).toContain(40000);
    expect(calls).toEqual(['ppocr', 'tesseract']);
    expect(r).toMatchObject({ doc: { ocr: 'from tesseract' }, producer: 'tesseract.js-7-fast-eng', noTurn: true });
    const b = await waitInVain(true, null);                          // it had its turn and took too long: a failure, not a wait
    expect(b.calls).toEqual(['ppocr', 'tesseract']);
    expect(b.r).not.toHaveProperty('noTurn');
  });

  test('reading a photo again: PP-OCR or nothing, never a second Tesseract reading', async () => {
    const { stage } = await mod('engine/web/stages/ocr.js');
    const args = { reread: 1 };
    const run = async (ml) => { const { ctx, calls } = ctxOf(ml); return [calls, await stage.run(file, ctx, args)]; };
    const [c1, good] = await run({ photoText: async () => lines('from pp-ocr') });
    expect([c1, good.doc.ocr, good.producer]).toEqual([['ppocr'], 'from pp-ocr', 'pp-ocrv5-mobile-latin']);
    for (const ml of [{ photoText: async () => { throw new Error('out of memory'); } }, { isReady: () => false, photoText: async () => lines('no') }]) {
      const [calls, r] = await run(ml);
      expect(calls).not.toContain('tesseract');
      expect(r.doc).toBeUndefined();
      expect(r.error).toMatchObject({ retry: false });
    }
    const wait = await waitInVain(false, args);
    expect([wait.calls, wait.r]).toEqual([['ppocr'], { noTurn: true }]);
  });

  test('scanned pages keep Tesseract', async () => {
    const { stage } = await mod('engine/web/stages/ocr.js');
    const { ctx, calls } = ctxOf({ photoText: async () => lines('no') });
    ctx.extract.renderPage = async () => ({ bytes: new Uint8Array(1) });
    const had = globalThis.createImageBitmap;
    globalThis.createImageBitmap = async () => bmp;
    try {
      const r = await stage.run({ ...file, kind: 'pdf', ext: 'pdf', pages: 1 }, ctx, { pages: [1] });
      expect(r.doc.ocr).toBe('from tesseract');
    } finally { globalThis.createImageBitmap = had; }
    expect(calls).toEqual(['tesseract']);
  });
});

// ------------------------------------------------------------------ one heavy model at a time (real client, fake workers)
test.describe('MlClient.photoText', () => {
  const BASE = 'https://x.test/app/';
  async function client(handlers, ids) {
    const { createRpc } = await mod('engine/rpc.js');
    const { createMlClient } = await mod('engine/web/ml/client.js');
    const st = { alive: new Set(), spawned: [], together: 0, fetched: [] };
    const heavy = ['speech', 'ml', 'ppocr'];
    const spawnWorker = (url, { name }) => {
      const lane = name.replace(/^sift-/, '');
      const { port1, port2 } = new MessageChannel();
      const far = createRpc(port2, { load: async () => ({}), ...handlers[lane] });
      const me = { lane };
      st.alive.add(me);
      st.spawned.push(lane);
      st.together = Math.max(st.together, [...st.alive].filter((x) => heavy.includes(x.lane)).length);
      port1.terminate = () => { st.alive.delete(me); try { far.close(); } catch { /* closed */ } port1.close(); port2.close(); };
      return port1;
    };
    const body = Buffer.from('model');
    const store = new Map();
    const cache = { async match(k) { const v = store.get(String(k)); return v && new Response(v); }, async put(k, r) { store.set(String(k), await r.arrayBuffer()); },
      async delete(k) { return store.delete(String(k)); } };
    const files = [{ name: 'model.bin', bytes: body.length, sha256: createHash('sha256').update(body).digest('hex') }];
    const ml = createMlClient({ spawnWorker, base: BASE, webkit: false, idleMs: 0, ocrWorkers: 1,
      caches: { open: async () => cache, match: async () => undefined }, storage: { estimate: async () => ({ quota: 1e12, usage: 0 }) },
      catalog: ids.map((id) => ({ id, label: id, purpose: '', licence: 'MIT', bundle: false, publish: true, host: 'this site', files, bytes: body.length, complete: true })),
      fetch: async (url) => { st.fetched.push(String(url)); return new Response(String(url).endsWith('manifest.json') ? '{"files":[]}' : String(url).endsWith('model.bin') ? body : ''); } });
    await ml.ready();
    await ml.downloadModels(ids);
    return { ml, st };
  }
  const pic = { width: 8, height: 8 };
  const speech = { transcribeFile: async () => { await sleep(30); return { text: 'hello', segments: [] }; } };

  test('photo text and speech are never loaded together; speech gets its turn while photos keep coming', async () => {
    let read = 0;
    let atSpeech = 0;
    const { ml, st } = await client({ ppocr: { read: async () => { read++; await sleep(10); return { text: 'photo', lines: [] }; } },
      speech: { transcribeFile: async (...a) => { atSpeech = read; return speech.transcribeFile(...a); } } }, [PPOCR, 'whisper-tiny.en']);
    expect(st.fetched.some((u) => u.endsWith('/vendor/transformers/ort.wasm.min.mjs'))).toBe(true);       // works offline later
    const photos = Array.from({ length: 6 }, () => ml.photoText(pic));
    const said = ml.transcribe(new Blob(['a']), { name: 'a.webm', duration: 4000 });
    expect((await Promise.all(photos)).map((r) => r.text)).toEqual(Array(6).fill('photo'));
    expect((await said).text).toBe('hello');
    expect(atSpeech).toBe(6);                                        // the queue was read in one turn: one change of model
    expect((await ml.photoText(pic)).text).toBe('photo');
    expect(st.together).toBe(1);
    expect(ml._debug().heavyPeak).toBe(1);
    expect(st.spawned).toEqual(['ppocr', 'speech', 'ppocr']);
    ml.close();
  });

  test('giving up while waiting leaves the running picture alone; cancelling the running one ends its worker', async () => {
    const { ml, st } = await client({ ppocr: { read: async () => { await sleep(40); return { text: 'photo', lines: [] }; } } }, [PPOCR]);
    const a = new AbortController();
    const b = new AbortController();
    const first = ml.photoText(pic, { signal: a.signal });
    const began = [];
    const second = ml.photoText(pic, { signal: b.signal, onStart: () => began.push('second') });
    const third = ml.photoText(pic, { onStart: () => began.push('third') });
    await sleep(15);
    b.abort();
    await expect(second).rejects.toMatchObject({ code: 'E_CANCELLED' });
    expect((await first).text).toBe('photo');
    expect((await third).text).toBe('photo');
    expect(began).toEqual(['third']);                                // the one that gave up never had a turn
    expect(st.spawned).toEqual(['ppocr']);
    const c = new AbortController();
    const fourth = ml.photoText(pic, { signal: c.signal });
    await sleep(15);
    c.abort();
    await expect(fourth).rejects.toMatchObject({ code: 'E_CANCELLED' });
    expect((await ml.photoText(pic)).text).toBe('photo');
    expect(st.spawned).toEqual(['ppocr', 'ppocr']);
    await ml.removeModel(PPOCR);
    expect(ml._debug().ppocr.alive).toBe(false);
    await expect(ml.photoText(pic)).rejects.toMatchObject({ code: 'E_UNSUPPORTED' });
    ml.close();
  });
});

// ------------------------------------------------------------------ the real model, on pictures drawn here
const LINES = ['Guest network at the lake house', 'Password: heron-4821-maple', 'Router is behind the bookshelf',
  'Call Margit before noon on Friday', 'Ferry timetable leaves at 07:45', 'Return the blue kayak to pier 9'];
const CASES = [
  { name: 'upright', size: 34 }, { name: 'rotated 90', size: 34, deg: 90, blind: true }, { name: 'rotated 180', size: 34, deg: 180, blind: true },
  { name: 'rotated 270', size: 34, deg: 270, blind: true }, { name: 'skewed 20', size: 34, deg: 20, blind: true },
  { name: 'noisy', size: 34, noise: 150, blind: true }, { name: 'small UI text', size: 11, w: 900, h: 320, bg: '#1e1e1e', fg: '#c8c8c8' },
];

/** In the page: draw LINES -> window.__drawn {file, width, height, boxes (0..1, the ink of each line)}. */
function draw([lines, c]) {
  const w = c.w || 1000;
  const h = c.h || 640;
  const flat = new OffscreenCanvas(w, h);
  const g = flat.getContext('2d');
  g.fillStyle = c.bg || '#fff';
  g.fillRect(0, 0, w, h);
  g.fillStyle = c.fg || '#111';
  g.font = `${c.size}px Arial, Helvetica, sans-serif`;
  const ink = lines.map((t, i) => {
    const y = c.size * (2.6 + i * 2.2);
    g.fillText(t, 70, y);
    const m = g.measureText(t);
    return [70 - m.actualBoundingBoxLeft, y - m.actualBoundingBoxAscent, 70 + m.actualBoundingBoxRight, y + m.actualBoundingBoxDescent];
  });
  if (c.noise) {
    const d = g.getImageData(0, 0, w, h);
    let seed = 1;
    for (let i = 0; i < d.data.length; i += 4) for (let k = 0; k < 3; k++) {
      seed = (Math.imul(seed, 1103515245) + 12345) & 0x7fffffff;
      d.data[i + k] = (d.data[i + k] * (((seed >> 8) % c.noise) + 40)) / 255;
    }
    g.putImageData(d, 0, 0);
  }
  const a = ((c.deg || 0) * Math.PI) / 180;
  const cos = Math.cos(a);
  const sin = Math.sin(a);
  const W = Math.round(w * Math.abs(cos) + h * Math.abs(sin));
  const H = Math.round(w * Math.abs(sin) + h * Math.abs(cos));
  const out = new OffscreenCanvas(W, H);
  const o = out.getContext('2d');
  o.fillStyle = c.bg || '#fff';
  o.fillRect(0, 0, W, H);
  o.translate(W / 2, H / 2);
  o.rotate(a);
  o.drawImage(flat, -w / 2, -h / 2);
  const boxes = ink.map(([x0, y0, x1, y1]) => {
    const p = [[x0, y0], [x1, y0], [x1, y1], [x0, y1]].map(([x, y]) => [(W / 2 + (x - w / 2) * cos - (y - h / 2) * sin) / W, (H / 2 + (x - w / 2) * sin + (y - h / 2) * cos) / H]);
    const xs = p.map((q) => q[0]);
    const ys = p.map((q) => q[1]);
    return [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)];
  });
  return out.convertToBlob({ type: 'image/png' }).then((b) => {
    window.__drawn = { file: new File([b], 'drawn.png', { type: 'image/png' }), width: W, height: H, boxes };
  });
}

const words = (s) => s.toLowerCase().match(/[a-z0-9]+/g) || [];
function recall(text) {
  const got = words(text);
  const want = words(LINES.join(' '));
  let hit = 0;
  for (const w of want) { const i = got.indexOf(w); if (i >= 0) { hit++; got.splice(i, 1); } }
  return hit / want.length;
}

test.describe('the real model', () => {
  test.describe.configure({ mode: 'serial' });
  let env; let context; let page; let log;
  const plain = {};
  test.beforeAll(async ({ browser }) => {
    test.setTimeout(10 * 60000);
    await ensureModels([PPOCR, SPEECH]);
    env = await setup({ models: [PPOCR, SPEECH] });
    cpSync(path.join(ROOT, 'tests/web/engine/fixtures'), path.join(env.dist, 'app/__p07__'), { recursive: true });   // the whole engine
    context = await browser.newContext();
    page = await context.newPage();
    log = await openHarness(page, env);
  });
  test.afterAll(async () => { if (context) await context.close(); if (env) await env.close(); });

  const read = async (c) => {
    await page.evaluate(draw, [LINES, c]);
    return page.evaluate(async () => {
      const p = window.__drawn;
      const row = { id: 1, kind: 'image', ext: 'png', name: 'drawn.png', width: p.width, height: p.height, sensitivity: 0, status: 'ok' };
      const t0 = performance.now();
      const { result } = await window.__p09.call('runStage', 'ocr', row, p.file, null, {});
      return { text: result.doc.ocr, segments: result.segments.ocr, producer: result.producer, boxes: p.boxes, size: [p.width, p.height], ms: Math.round(performance.now() - t0) };
    });
  };

  test('without the helper Tesseract reads the pictures (and cannot read the turned ones)', async () => {
    test.setTimeout(5 * 60000);
    await expect(call(page, 'ready')).resolves.toContainEqual(expect.objectContaining({ id: PPOCR, state: 'absent', feature: 'ocr', bundle: false }));
    for (const c of CASES) {
      const r = await read(c);
      expect(r.producer).toBe('tesseract.js-7-fast-eng');
      plain[c.name] = recall(r.text);
      console.log(`[ppocr] ${c.name}: tesseract ${plain[c.name].toFixed(2)}, ${r.ms} ms`);
      if (c.blind) expect(plain[c.name], c.name).toBeLessThan(0.5);
    }
    expect(plain.upright).toBeGreaterThanOrEqual(0.9);
    expect((await call(page, 'debug')).ppocr.spawned).toBe(0);
  });

  test('with the helper every picture is found by its text, and each box lies on its line', async () => {
    test.setTimeout(8 * 60000);
    await call(page, 'download', [PPOCR]);
    expect(await call(page, 'isReady', PPOCR)).toBe(true);
    for (const c of CASES) {
      const r = await read(c);
      const got = recall(r.text);
      console.log(`[ppocr] ${c.name}: PP-OCR ${got.toFixed(2)} (tesseract ${plain[c.name]?.toFixed(2)}), ${r.ms} ms`);
      expect(r.producer, c.name).toBe('pp-ocrv5-mobile-latin');
      expect(got, `${c.name}: ${r.text}`).toBeGreaterThanOrEqual(0.9);
      expect(got, c.name).toBeGreaterThanOrEqual(plain[c.name]);
      const cps = Array.from(r.text);
      LINES.forEach((line, i) => {                     // same segments as Tesseract's: code-point offsets and a 0..1 box
        // (the line by most of its words: tiny text drawn with another system's font may have a word misread)
        const want = words(line);
        const s = r.segments.find((x) => { const has = words(cps.slice(x.char_start, x.char_end).join('')); return want.filter((w) => has.includes(w)).length > want.length / 2; });
        expect(s, `${c.name}: ${line}`).toBeTruthy();
        const [x, y, w, h] = s.box;
        const edges = [x, y, x + w, y + h];
        edges.forEach((v, k) => {
          const off = Math.abs(v - r.boxes[i][k]) * r.size[k % 2];
          expect(off, `${c.name}: ${line}: edge ${k}`).toBeLessThanOrEqual(c.size * 0.9 + 3);
        });
      });
      const at = LINES.map((line) => Math.max(...words(line).map((w) => words(r.text).indexOf(w))));
      expect(at, `${c.name}: reading order, also when turned`).toEqual([...at].sort((a, b) => a - b));
    }
    expect(await call(page, 'debug')).toMatchObject({ heavyPeak: 1, ppocr: { alive: true, loaded: PPOCR, spawned: 1 }, speech: { alive: false }, ml: { alive: false } });
    expect(log.requests.external()).toEqual([]);
    expect(await call(page, 'inShellCache', '../vendor/transformers/ort.wasm.min.mjs')).toBe(true);
  });

  test('photos and a recording in one session: both real models run, never loaded together', async () => {
    test.setTimeout(6 * 60000);
    await call(page, 'download', [SPEECH]);
    await page.evaluate(draw, [LINES, CASES[2]]);
    const before = (await call(page, 'debug')).ppocr.spawned;
    const r = await page.evaluate(async () => {
      const p = window.__drawn;
      const row = { id: 1, kind: 'image', ext: 'png', name: 'drawn.png', width: p.width, height: p.height, sensitivity: 0, status: 'ok' };
      const read = async () => { const { result } = await window.__p09.call('runStage', 'ocr', row, p.file, null, {}); return [result.doc.ocr, result.producer]; };
      const said = window.__p09.withFile('transcribe', 'audio/voice note.webm', { duration: 4, mime: 'audio/webm' });
      const seen = [];
      const watch = setInterval(async () => { const d = await window.__p09.call('debug'); seen.push([d.ppocr.alive, d.speech.alive, d.ml.alive].filter(Boolean).length); }, 50);
      const photos = await Promise.all([read(), read(), read()]);
      const speech = await said;
      photos.push(await read());                       // and back again
      clearInterval(watch);
      return { photos, speech: speech.text, most: Math.max(...seen), looks: seen.length };
    });
    for (const [text, producer] of r.photos) {
      expect(producer).toBe('pp-ocrv5-mobile-latin');
      expect(recall(text)).toBeGreaterThanOrEqual(0.9);
    }
    expect(wer(SPEECH_TEXT, r.speech)).toBeLessThanOrEqual(0.25);
    expect(r.looks).toBeGreaterThan(3);
    expect(r.most).toBe(1);
    const d = await call(page, 'debug');
    expect(d.heavyPeak).toBe(1);
    expect(d.speech.spawned).toBeGreaterThanOrEqual(1);
    expect(d.ppocr.spawned).toBeGreaterThan(before);   // it made room for speech and came back
    expect(log.requests.external()).toEqual([]);
  });

  test('removing the helper brings Tesseract back', async () => {
    test.setTimeout(60000);
    await call(page, 'removeModel', PPOCR);
    expect((await read(CASES[0])).producer).toBe('tesseract.js-7-fast-eng');
    expect((await call(page, 'debug')).ppocr.alive).toBe(false);
  });

  test('the whole engine: photos read before the install are found by their text after it, and so are new ones', async () => {
    test.setTimeout(8 * 60000);
    await page.goto(`${env.srv.appUrl}__p07__/harness.html`);
    await page.waitForFunction(() => window.__p07ready === true);
    await page.evaluate(draw, [LINES, CASES[2]]);
    await page.evaluate(async () => {
      const p = window.__p07;
      const e = await p.start({});                     // the real stages, extractors and models
      await p.info();
      await e.addRoot({ source: 'handle', handle: await p.tree('Before', { 'turned.png': window.__drawn.file, 'plain.txt': 'just a note' }) });
    });
    const q = (sql) => page.evaluate((x) => window.__p07.q(x), sql);
    const task = async (name) => (await q(`SELECT t.state, t.producer FROM tasks t JOIN files f ON f.id = t.file_id WHERE t.stage = 'ocr' AND f.name = '${name}'`))[0] || null;
    const hits = (text) => page.evaluate(async (t) => (await window.__p07.engine.search(t, { mode: 'submit' })).hits.map((h) => h.name), text);
    await expect.poll(() => task('turned.png'), { timeout: 120000 }).toEqual({ state: 2, producer: 'tesseract.js-7-fast-eng' });
    expect(await hits('kayak bookshelf')).toEqual([]);                          // upside down: Tesseract cannot read it
    await page.evaluate((id) => window.__p07.engine.downloadModels([id]), PPOCR);
    await expect.poll(() => task('turned.png'), { timeout: 180000 }).toEqual({ state: 2, producer: 'pp-ocrv5-mobile-latin' });
    await expect.poll(() => hits('kayak bookshelf'), { timeout: 20000 }).toEqual(['turned.png']);
    await page.evaluate(draw, [['Lighthouse keeper rota', 'Marzipan delivery on Tuesday'], CASES[4]]);
    await page.evaluate(async () => {
      const p = window.__p07;
      await p.engine.addRoot({ source: 'handle', handle: await p.tree('After', { 'skewed.png': window.__drawn.file }) });
    });
    await expect.poll(() => hits('marzipan'), { timeout: 120000 }).toEqual(['skewed.png']);
    expect(await task('skewed.png')).toEqual({ state: 2, producer: 'pp-ocrv5-mobile-latin' });
    expect(log.requests.external()).toEqual([]);
  });
});
