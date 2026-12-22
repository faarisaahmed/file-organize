// P09 unit tests (node --test tests/web/ml/): pure parts of the browser ML package (docs/SPEC.md §6.7, §7.1,
// §10.7): constants mirror, doc/segment builders, the Whisper window loop, the
// video gate, stage applies/priority/timeouts/results against fakes, handlers/models.js, and the model store
// (hashing, refusal, re-verification, cancel, quota, probe) against an in-memory fetch + Cache Storage.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const APP = path.join(ROOT, 'site/app');
const mod = (rel) => import(pathToFileURL(path.join(APP, rel)).href);
const json = (rel) => JSON.parse(readFileSync(path.join(APP, rel), 'utf8'));

// ------------------------------------------------------------------ constants
test('limits.js mirrors site/app/shared/constants.json', async () => {
  const { K, mediaTimeoutMs } = await mod('engine/web/ml/limits.js');
  const C = json('shared/constants.json');
  for (const [group, vals] of Object.entries(K)) {
    for (const [k, v] of Object.entries(vals)) assert.equal(v, C[group][k], `${group}.${k}`);
  }
  assert.equal(mediaTimeoutMs(20), (120 + 80) * 1000);
  assert.equal(mediaTimeoutMs(null), 120000);
});

// ------------------------------------------------------------------ docs
test('linesToDoc: Mac layout, code-point offsets, pages, boxes', async () => {
  const { linesToDoc } = await mod('engine/web/ml/docs.js');
  const { text, rows } = linesToDoc([
    { page: 1, lines: [{ text: 'Total  VAT', box: [0.1, 0.2, 0.3, 0.04] }, { text: 'caf\u00e9 \u{1F600} ok', box: [0, 0, 1, 1] }] },
    { page: 2, lines: [{ text: '  ' }, { text: 'next page' }] },
  ]);
  assert.equal(text, 'Total VAT\ncaf\u00e9 \u{1F600} ok\n\nnext page');
  const cps = Array.from(text);
  for (const r of rows) assert.ok(cps.slice(r.char_start, r.char_end).join('').length > 0);
  assert.equal(cps.slice(rows[2].char_start, rows[2].char_end).join(''), 'next page');
  assert.deepEqual(rows.map((r) => r.page), [1, 1, 2]);
  assert.deepEqual(rows[0].box, [0.1, 0.2, 0.3, 0.04]);
  assert.equal(rows[1].char_end - rows[1].char_start, 9);            // the emoji is one code point
  const img = linesToDoc([{ page: null, lines: [{ text: 'a b' }, { text: 'c d' }] }]);
  assert.equal(img.text, 'a b\nc d');
  assert.equal(img.rows[0].page, undefined);
});

test('speechToDoc: one segment per line, markers dropped, rounded times', async () => {
  const { speechToDoc } = await mod('engine/web/ml/docs.js');
  const { text, rows } = speechToDoc([
    { start: 0, end: 2.344, text: ' The passport ' }, { start: 2.4, end: 3, text: '[BLANK_AUDIO]' },
    { start: 3.1, end: 5.0, text: 'is in the drawer.' }, { start: 6, end: 7, text: '(music)' },
  ]);
  assert.equal(text, 'The passport\nis in the drawer.');
  assert.deepEqual(rows, [{ char_start: 0, char_end: 12, t_start: 0, t_end: 2.34 }, { char_start: 13, char_end: 30, t_start: 3.1, t_end: 5 }]);
  assert.deepEqual(speechToDoc([]), { text: '', rows: [] });
});

test('videoToDoc: lines merged into on-screen intervals, OCR jitter absorbed, low confidence dropped', async () => {
  const { videoToDoc } = await mod('engine/web/ml/docs.js');
  const L = (text, conf = 90) => ({ text, conf, box: [0.1, 0.1, 0.5, 0.1] });
  const { text, rows } = videoToDoc({ duration: 20, lastT: 19, frames: [
    { t: 0, lines: [] },
    { t: 10, lines: [L('Error: disk quota exceeded'), L('zz', 95), L('garbage', 10)] },
    { t: 14, lines: [L('Error: disk quota exceeded!')] },
  ] });
  assert.equal(text, 'Error: disk quota exceeded');
  assert.equal(rows.length, 1);
  assert.deepEqual([rows[0].t_start, rows[0].t_end], [10, 20]);
  assert.deepEqual(rows[0].box, [0.1, 0.1, 0.5, 0.1]);
});

// ------------------------------------------------------------------ whisper windows
test('settleWindow: drops the segment cut by the window edge and advances to its start', async () => {
  const { settleWindow } = await mod('engine/web/ml/whisper.js');
  const r = settleWindow([{ timestamp: [0, 4], text: ' a ' }, { timestamp: [27, null], text: 'cut' }], { offset: 30, winS: 30, isLast: false });
  assert.deepEqual(r, { segments: [{ start: 30, end: 34, text: 'a' }], advance: 27 });
  const last = settleWindow([{ timestamp: [0, 4], text: 'a' }, { timestamp: [27, null], text: 'tail' }], { offset: 0, winS: 29, isLast: true });
  assert.equal(last.segments.length, 2);
  assert.equal(last.segments[1].end, 29);
  // a single segment that runs to the edge: never stall
  assert.equal(settleWindow([{ timestamp: [0.2, null], text: 'x' }], { offset: 0, winS: 30, isLast: false }).advance, 30);
});

test('createTranscriber: streams pieces through 30 s windows, skips silence, honours maxSec and abort', async () => {
  const { createTranscriber, pieces, SR } = await mod('engine/web/ml/whisper.js');
  const total = 75 * SR;
  const pcm = new Float32Array(total);
  const speak = (at, dur) => { for (let i = at * SR; i < (at + dur) * SR; i++) pcm[i] = 0.3 * Math.sin(i / 7); };
  speak(5, 3); speak(28, 4); speak(60, 2);                    // 28-32 s straddles the first window edge
  const calls = [];
  // fake ASR: report speech runs found in the window as segments (null end when cut by the window edge)
  const asr = async (win) => {
    calls.push(win.length / SR);
    const chunks = [];
    let start = null;
    for (let i = 0; i < win.length; i += SR / 10) {
      const on = Math.abs(win[i + 3] || 0) > 0.01 || Math.abs(win[i + 5] || 0) > 0.01;
      if (on && start == null) start = i / SR;
      if (!on && start != null) { chunks.push({ timestamp: [start, i / SR], text: `speech@${start.toFixed(1)}` }); start = null; }
    }
    if (start != null) chunks.push({ timestamp: [start, null], text: 'cut' });
    return { chunks };
  };
  const tr = createTranscriber(asr, {});
  for (const p of pieces(pcm, 12345)) await tr.push(p);
  const r = await tr.end();
  assert.equal(r.cancelled, false);
  assert.equal(r.seconds, 75);
  const starts = r.segments.map((s) => Math.round(s.start));
  assert.deepEqual(starts, [5, 28, 60]);
  assert.ok(!r.segments.some((s) => s.text === 'cut'));
  assert.ok(Math.abs(r.segments[1].end - 32) < 0.3);
  // silence-only windows never reach the model
  const silent = createTranscriber(async () => { throw new Error('must not run'); }, {});
  await silent.push(new Float32Array(65 * SR));
  assert.deepEqual((await silent.end()).segments, []);
  // maxSec stops consuming
  const capped = createTranscriber(asr, { maxSec: 10 });
  for (const p of pieces(pcm)) await capped.push(p);
  assert.equal((await capped.end()).seconds, 10);
  // abort
  const ac = new AbortController();
  const ab = createTranscriber(async (w) => { ac.abort(); return asr(w); }, { signal: ac.signal });
  for (const p of pieces(pcm)) await ab.push(p);
  assert.equal((await ab.end()).cancelled, true);
});

test('createTranscriber: a window never starts with a long quiet stretch (Whisper stamps its first words at 0 s)', async () => {
  // P13 e2e: "deploy the staging server" said at 5 s in the screen recording came back at 0 s, and the lecture's
  // second sentence at 54.8 s (after 52 s of a pink-noise floor) came back at 30 s, the start of its window.
  const { createTranscriber, pieces, leadingQuiet, SR } = await mod('engine/web/ml/whisper.js');
  // fake Whisper: one chunk per window, always stamped from 0 s, whatever silence precedes the speech
  const whisperLike = async (win) => {
    let on = -1; let off = -1;
    for (let i = 0; i < win.length; i++) if (Math.abs(win[i]) > 0.1) { if (on < 0) on = i; off = i; }
    return { chunks: on < 0 ? [] : [{ timestamp: [0, off / SR], text: `words@${(on / SR).toFixed(1)}` }] };
  };
  const speak = (pcm, at, dur) => { for (let i = Math.round(at * SR); i < (at + dur) * SR; i++) pcm[i] = 0.3 * Math.sin(i / 7); };
  // digital silence before the speech
  const video = new Float32Array(20 * SR);
  speak(video, 5, 2);
  assert.ok(Math.abs(leadingQuiet(video) - 5) < 0.03);
  let tr = createTranscriber(whisperLike, {});
  for (const p of pieces(video, 4000)) await tr.push(p);
  let r = await tr.end();
  assert.equal(r.segments.length, 1);
  assert.ok(Math.abs(r.segments[0].start - 5) <= 0.5, JSON.stringify(r.segments));
  // a noise floor (peak above the silence gate) and speech after the first window edge
  const lecture = new Float32Array(62 * SR);
  let seed = 7;
  for (let i = 0; i < lecture.length; i++) { seed = (seed * 1103515245 + 12345) & 0x7fffffff; lecture[i] = ((seed / 0x7fffffff) - 0.5) * 0.012; }
  speak(lecture, 0, 3); speak(lecture, 54.8, 3);
  tr = createTranscriber(whisperLike, {});
  for (const p of pieces(lecture, 12345)) await tr.push(p);
  r = await tr.end();
  const starts = r.segments.map((x) => x.start);
  assert.ok(starts.some((t) => Math.abs(t) < 0.5), JSON.stringify(r.segments));
  assert.ok(starts.some((t) => Math.abs(t - 54.8) <= 0.5), JSON.stringify(r.segments));
  // speech from the first sample: nothing is trimmed
  assert.equal(leadingQuiet(lecture.subarray(0, SR)), 0);
});

// ------------------------------------------------------------------ video gate
test('frames.js: poster times skip a blank lead-in (1 s, 10 %, 25 %, 50 %, 75 %); blank = one colour', async () => {
  const { posterTimes, isBlankSignature, SW, SH } = await mod('engine/web/ml/frames.js');
  assert.deepEqual(posterTimes(20), [1, 2, 5, 10, 15]);
  assert.deepEqual(posterTimes(4), [0.4, 1, 2, 3]);
  assert.deepEqual(posterTimes(0), [0]);
  assert.deepEqual(posterTimes(undefined), [0]);
  const flat = new Uint8Array(SW * SH).fill(250);
  assert.equal(isBlankSignature(flat), true);
  const noisy = flat.map((v, i) => v - (i % 7));                     // compression noise, still blank
  assert.equal(isBlankSignature(noisy), true);
  const texty = flat.slice();
  for (let y = 60; y < 80; y++) for (let x = 30; x < 220; x++) texty[y * SW + x] = 20;   // a line of "text"
  assert.equal(isBlankSignature(texty), false);
});

test('frames.js: sample times at 1 fps capped at maxSamples; change gate decisions', async () => {
  const { sampleTimes, createGate, changedBlocks, SW, SH } = await mod('engine/web/ml/frames.js');
  assert.equal(sampleTimes(20).length, 20);
  assert.equal(sampleTimes(7200, { maxSamples: 1800 }).length, 1800);
  assert.deepEqual(sampleTimes(0), [0]);
  const a = new Uint8Array(SW * SH).fill(250);
  const small = a.slice(); for (let i = 0; i < 20; i++) small[50 * SW + 100 + i] = 0;
  const big = a.slice().fill(10, 0, SW * SH / 2);
  assert.equal(changedBlocks(a, a), 0);
  assert.ok(changedBlocks(a, big) >= 0.1);
  const g = createGate();
  assert.equal(g.decide(a, 0), 'ocr'); g.commit(a, 0);
  assert.equal(g.decide(a, 1), 'skip');
  assert.equal(g.decide(small, 2), 'pending');
  assert.equal(g.decide(small, 6), 'ocr');
  assert.equal(g.decide(big, 3), 'scene');
});

// ------------------------------------------------------------------ stages
const row = (o) => ({ id: 1, sensitivity: 0, status: 'ok', ...o });

test('ocr stage: applies/priority/timeouts as on the Mac', async () => {
  const { stage, pageList } = await mod('engine/web/stages/ocr.js');
  assert.equal(stage.lane, 'ocr');
  assert.equal(stage.applies(row({ kind: 'image', ext: 'png', width: 200, height: 200 })), true);
  assert.equal(stage.applies(row({ kind: 'image', ext: 'png', width: 100, height: 100 })), false);   // < 40000 px
  assert.equal(stage.applies(row({ kind: 'image', ext: 'jpg' })), true);                             // unknown size
  assert.equal(stage.applies(row({ kind: 'image', ext: 'svg', width: 999, height: 999 })), false);
  assert.equal(stage.applies(row({ kind: 'image', ext: 'png', sensitivity: 1 })), false);
  assert.equal(stage.applies(row({ kind: 'pdf', ext: 'pdf' })), false);                              // override only
  assert.equal(stage.priorityFor(row({ kind: 'image', ext: 'jpg', camera: 'Apple iPhone' })), 4);
  assert.equal(stage.priorityFor(row({ kind: 'image', ext: 'jpg', cats: 1 })), 2);
  assert.equal(stage.priorityFor(row({ kind: 'image', ext: 'png' })), 2);
  assert.equal(stage.priorityFor(row({ kind: 'image', ext: 'jpg' })), 4);
  assert.equal(stage.priorityFor(row({ kind: 'pdf' })), 2);
  assert.equal(stage.timeoutMs(row({ kind: 'image' })), 60000);
  assert.equal(stage.timeoutMs(row({ kind: 'pdf', pages: 3 })), 4 * 60000);
  assert.deepEqual(pageList([3, 1, 3, 0, 99], 5), [1, 3]);
  assert.equal(pageList(null, 500).length, 200);
});

test('ocr stage run: filters weak lines, offsets cp, E_TOO_LARGE for huge images (fakes)', async () => {
  const { stage } = await mod('engine/web/stages/ocr.js');
  const bmp = { width: 800, height: 600, close() { this.closed = true; } };
  const ctx = {
    getFile: async () => ({}), signal: new AbortController().signal,
    extract: { decodeImage: async () => bmp },
    ml: { ocr: async () => ({ text: '', lines: [{ text: 'Quota exceeded', box: [0, 0, 0.5, 0.1], conf: 91 }, { text: '~', conf: 90 }, { text: 'noise words', conf: 12 }] }) },
  };
  const r = await stage.run(row({ kind: 'image', ext: 'png', width: 800, height: 600 }), ctx, null);
  assert.deepEqual(r.doc, { ocr: 'Quota exceeded' });
  assert.equal(r.offsets, 'cp');
  assert.deepEqual(r.segments.ocr, [{ char_start: 0, char_end: 14, box: [0, 0, 0.5, 0.1] }]);
  assert.equal(bmp.closed, true);
  const big = await stage.run(row({ kind: 'image', ext: 'png', width: 20000, height: 20000 }), ctx, null);
  assert.equal(big.skip, 'E_TOO_LARGE');
});

test('ocr/labels stages: an image that cannot be decoded is E_CORRUPT (damaged), E_TOO_LARGE (by header) or unsupported', async () => {
  // P13 e2e: photos/IMG_7731.jpg (a JPEG header followed by noise) was skipped as "E_TOO_LARGE" and never reported
  // unreadable; the Mac's ocr/labels stages call it E_CORRUPT
  const ocr = (await mod('engine/web/stages/ocr.js')).stage;
  const labels = (await mod('engine/web/stages/labels.js')).stage;
  const ctxWith = (size) => ({ getFile: async () => ({}), signal: new AbortController().signal,
    extract: { decodeImage: async () => null, imageSize: async () => size }, ml: {} });
  for (const st of [ocr, labels]) {
    const noHeader = await st.run(row({ kind: 'image', ext: 'jpg' }), ctxWith(null), null);
    assert.equal(noHeader.error.code, 'E_CORRUPT');
    assert.equal(noHeader.error.retry, false);
    const badData = await st.run(row({ kind: 'image', ext: 'heic' }), ctxWith({ width: 100, height: 100 }), null);
    assert.equal(badData.error.code, 'E_CORRUPT');
    assert.equal(badData.error.retry, true);
    assert.equal((await st.run(row({ kind: 'image', ext: 'jpg' }), ctxWith({ width: 20000, height: 20000 }), null)).skip, 'E_TOO_LARGE');
    assert.equal((await st.run(row({ kind: 'image', ext: 'xcf' }), ctxWith(null), null)).skip, 'E_UNSUPPORTED_FORMAT');
  }
});

test('labels stage: a picture a camera took is not called a screenshot; other pictures keep the label', async () => {
  const { stage } = await mod('engine/web/stages/labels.js');
  const run = async (file) => (await stage.run({ id: 1, kind: 'image', width: 1200, height: 900, ...file }, {
    getFile: async () => new Blob(['x']), signal: null,
    extract: { decodeImage: async () => ({ width: 768, height: 576, close() {} }) },
    ml: { labels: async () => ({ labels: [{ label: 'screenshot', confidence: 0.95 }, { label: 'document', confidence: 0.4 }], embedding: null }) },
  })).labels.map((l) => l.label);
  for (const f of [{ name: 'IMG_5520.heic' }, { name: 'IMG_4821.jpg' }, { name: 'DSC01234.JPG' }, { name: 'PXL_20240101_101010.jpg' }, { name: 'router.jpg', camera: 'Apple iPhone 15' }]) {
    assert.deepEqual(await run(f), ['document'], f.name);
  }
  for (const f of [{ name: 'IMG_0042.PNG' }, { name: 'Screenshot 2024-05-01 at 10.00.00.png' }, { name: 'img_guide.jpg' }, { name: 'page.jpg' }]) {
    assert.deepEqual(await run(f), ['screenshot', 'document'], f.name);
  }
});

test('labels stage: needs tinyclip-39m, keeps canonical labels >= 0.3, max 8', async () => {
  const { stage, keepLabels } = await mod('engine/web/stages/labels.js');
  assert.equal(stage.needsModel, 'tinyclip-39m');
  assert.deepEqual(stage.models, [{ id: 'tinyclip-39m', role: 'primary' }]);
  assert.equal(stage.lane, 'ml');
  assert.equal(stage.priorityFor(row({ kind: 'image' })), 3);
  assert.equal(stage.applies(row({ kind: 'image', ext: 'heic' })), true);
  assert.equal(stage.applies(row({ kind: 'video' })), false);
  const raw = [{ label: 'dog', confidence: 0.61 }, { label: 'cat', confidence: 0.2 }, { label: 'dog', confidence: 0.5 }, ...Array.from({ length: 10 }, (_, i) => ({ label: `l${i}`, confidence: 0.31 + i / 1000 }))];
  const k = keepLabels(raw);
  assert.equal(k.length, 8);
  assert.deepEqual(k[0], { label: 'dog', confidence: 0.61, source: 'mobileclip' });
  assert.ok(k.every((l) => l.confidence >= 0.3));
  const ctx = { getFile: async () => ({}), extract: { decodeImage: async () => ({ width: 300, height: 300, close() {} }) },
    ml: { labels: async () => { const e = new Error('x'); e.code = 'E_UNSUPPORTED'; throw e; } } };
  assert.deepEqual(await stage.run(row({ kind: 'image' }), ctx), { blocked: 'needs_model:tinyclip-39m' });
});

test('speech stage: applies to audio and video with audio and no subtitles, <= 2 h unless forced', async () => {
  const { stage } = await mod('engine/web/stages/speech.js');
  assert.equal(stage.needsModel, 'moonshine-base');
  assert.deepEqual(stage.models, [{ id: 'moonshine-base', role: 'primary' }, { id: 'silero-vad', role: 'primary' },
    { id: 'whisper-base', role: 'optional' }, { id: 'whisper-tiny.en', role: 'legacy' }]);
  assert.equal(stage.applies(row({ kind: 'audio', duration: 60 })), true);
  assert.equal(stage.applies(row({ kind: 'audio' })), true);
  assert.equal(stage.applies(row({ kind: 'audio', duration: 7201 })), false);
  assert.equal(stage.applies(row({ kind: 'video', audio_track: 1, subtitles: 0 })), true);
  assert.equal(stage.applies(row({ kind: 'video', audio_track: null })), true);
  assert.equal(stage.applies(row({ kind: 'video', audio_track: 0 })), false);
  assert.equal(stage.applies(row({ kind: 'video', audio_track: 1, subtitles: 1 })), false);
  assert.equal(stage.applies(row({ kind: 'image' })), false);
  assert.equal(stage.timeoutMs(row({ duration: 100 })), (120 + 400) * 1000);
  let seen = null;
  const ctx = { getFile: async () => ({}), signal: null, ml: { transcribe: async (f, info, o) => { seen = o; return { segments: [{ start: 0, end: 1, text: 'hi there' }] }; } } };
  const r = await stage.run(row({ kind: 'audio', duration: 9000, name: 'x.m4a', ext: 'm4a' }), ctx, { force: true });
  assert.equal(seen.maxSec, 0);
  assert.deepEqual(r.doc, { transcript: 'hi there' });
  assert.deepEqual(r.segments.transcript, [{ char_start: 0, char_end: 8, t_start: 0, t_end: 1 }]);
  assert.equal((await stage.run(row({ kind: 'audio', duration: 9000 }), ctx, null)).skip, 'E_TOO_LARGE');
  assert.equal((await stage.run(row({ kind: 'audio', duration: 9000 }), ctx, { forced: true })).doc.transcript, 'hi there');
  const blocked = { ...ctx, ml: { transcribe: async () => { const e = new Error('x'); e.code = 'E_UNSUPPORTED'; e.details = { model: 'silero-vad' }; throw e; } } };
  assert.deepEqual(await stage.run(row({ kind: 'audio', duration: 5 }), blocked, null), { blocked: 'needs_model:silero-vad' });
});

test('video stage: automatic <= 20 min, setting off -> skipped unless forced', async () => {
  const { stage } = await mod('engine/web/stages/video.js');
  assert.equal(stage.applies(row({ kind: 'video', duration: 1200 })), true);
  assert.equal(stage.applies(row({ kind: 'video', duration: 1201 })), false);
  assert.equal(stage.applies(row({ kind: 'video' })), true);
  assert.equal(stage.priorityFor(row({ kind: 'video' })), 6);
  const ctx = { getFile: async () => ({}), settings: { 'reading.videoTextAuto': false }, ml: {} };
  assert.equal((await stage.run(row({ kind: 'video', duration: 10 }), ctx, null)).skip, 'disabled');
});

// ------------------------------------------------------------------ handlers
test('handlers/models.js: thin wrappers; downloadModels validates then returns at once', async () => {
  const { handlers } = await mod('engine/web/handlers/models.js');
  const calls = [];
  let release;
  const ml = {
    listModels: () => [{ id: 'whisper-tiny.en', state: 'absent' }],
    startDownload: async (ids) => { calls.push(['start', ids]); return { done: new Promise((r) => { release = r; }) }; },
    cancelDownload: async (id) => { calls.push(['cancel', id]); },
    removeModel: async (id) => { calls.push(['remove', id]); },
  };
  const ctx = { ml };
  assert.deepEqual(await handlers.listModels(ctx), [{ id: 'whisper-tiny.en', state: 'absent' }]);
  assert.equal(await handlers.downloadModels(ctx, ['bundle']), null);     // returned before `done` settled
  release();
  await assert.rejects(handlers.downloadModels(ctx, []), (e) => e.code === 'E_BAD_REQUEST');
  await assert.rejects(handlers.downloadModels(ctx, 'bundle'), (e) => e.code === 'E_BAD_REQUEST');
  await handlers.cancelDownload(ctx, 'whisper-tiny.en');
  await handlers.removeModel(ctx, 'whisper-tiny.en');
  await assert.rejects(handlers.removeModel(ctx, 5), (e) => e.code === 'E_BAD_REQUEST');
  assert.deepEqual(calls, [['start', ['bundle']], ['cancel', 'whisper-tiny.en'], ['remove', 'whisper-tiny.en']]);
  await assert.rejects(handlers.listModels({}), (e) => e.code === 'E_INTERNAL');
});

// ------------------------------------------------------------------ model store
const BASE = 'https://example.test/file-organize/app/';
function memCaches() {
  const stores = new Map();
  const open = async (name) => {
    if (!stores.has(name)) {
      const m = new Map();
      stores.set(name, {
        m,
        match: async (u) => { const r = m.get(String(u)); return r ? r.clone() : undefined; },
        put: async (u, res) => { m.set(String(u), new Response(await res.arrayBuffer(), { headers: res.headers })); },
        delete: async (u) => m.delete(String(u)),
        keys: async () => [...m.keys()],
      });
    }
    return stores.get(name);
  };
  return { open, match: async (u) => { for (const s of stores.values()) { const r = await s.match(u); if (r) return r; } return undefined; }, stores };
}
function fixtureModel(id, files, extra = {}) {
  return { id, label: id, purpose: '', licence: 'MIT', bundle: true, publish: true, host: 'this site', ...extra,
    files: files.map(([name, body]) => ({ name, bytes: body.length, sha256: createHash('sha256').update(body).digest('hex') })),
    bytes: files.reduce((n, [, b]) => n + b.length, 0), complete: true };
}

test('model store: download hashes + caches, refuses a mismatch, re-verifies at start, cancel, quota', async () => {
  const { createModelStore } = await mod('engine/web/ml/models.js');
  const a = Buffer.from('A'.repeat(5000));
  const b = Buffer.from('{"x":1}');
  const served = new Map([[`${BASE}models/m1/a.bin`, a], [`${BASE}models/m1/b.json`, b], [`${BASE}models/m2/a.bin`, Buffer.from('tampered')]]);
  const requests = [];
  const fetch = async (url, init = {}) => {
    requests.push({ url: String(url), init });
    if (String(url).endsWith('vendor/manifest.json')) return new Response(JSON.stringify({ files: [{ file: 'transformers/ort.wasm', bytes: 3 }] }));
    if (String(url).endsWith('vendor/transformers/ort.wasm')) return new Response('ort');
    const body = served.get(String(url));
    if (init.method === 'HEAD') return new Response(null, { status: body ? 200 : 404 });
    return body ? new Response(body) : new Response('nope', { status: 404 });
  };
  const caches = memCaches();
  const events = [];
  const catalog = [fixtureModel('m1', [['a.bin', a], ['b.json', b]]), fixtureModel('m2', [['a.bin', Buffer.from('original')]]),
    fixtureModel('hidden', [['a.bin', a]], { publish: false, bundle: false })];
  const mk = (extra = {}) => createModelStore({ fetch, caches, base: BASE, catalog, runtimeUrls: [`${BASE}vendor/transformers/ort.wasm`],
    emit: (t, d) => events.push([t, d && d.id ? `${d.id}:${d.state}${d.error ? ':' + d.error : ''}` : d]), ...extra });
  const s = mk();
  await s.ready;
  assert.deepEqual(s.list().map((m) => m.id), ['m1', 'm2']);                // publish:false not served -> hidden
  assert.equal(s.get('m1').downloadBytes, a.length + b.length + 3);          // + the lazy ORT wasm
  await s.download(['m1']);
  assert.equal(s.isReady('m1'), true);
  const dl = requests.filter((r) => r.url.includes('/models/m1/') && r.init.method !== 'HEAD');
  assert.ok(dl.every((r) => r.init.headers['X-Sift-Model-Download'] === '1'));
  assert.ok(events.some(([t, d]) => t === 'modelReady' && d === 'm1'));
  assert.equal(s.get('m2').downloadBytes, 8);                                // runtime now cached
  await assert.rejects(s.download(['m2']), (e) => e.code === 'E_HASH_MISMATCH');
  assert.deepEqual(s.get('m2'), { ...s.get('m2'), state: 'failed', error: 'E_HASH_MISMATCH' });
  assert.equal(await (await caches.open('sift-models-v1')).match(`${BASE}models/m2/a.bin`), undefined);
  // new session: m1 re-verified and ready; then a tampered cache entry makes it absent at the next start
  const s2 = mk();
  await s2.ready;
  assert.equal(s2.isReady('m1'), true);
  await (await caches.open('sift-models-v1')).put(`${BASE}models/m1/b.json`, new Response('{"x":2}'));
  assert.equal(await s2.verify('m1'), false);
  assert.equal(s2.get('m1').state, 'absent');
  const s3 = mk();
  await s3.ready;
  assert.equal(s3.get('m1').state, 'absent');
  // cancel a queued model: m1 downloads first, m3 (queued behind it) is cancelled before its turn
  served.set(`${BASE}models/m2/a.bin`, Buffer.from('original'));
  const { done } = await s3.start(['m1', 'm2']);
  await s3.cancel('m2');
  await done;
  assert.equal(s3.get('m1').state, 'ready');
  assert.equal(s3.get('m2').state, 'absent');
  // remove
  await s3.remove('m1');
  assert.equal(s3.get('m1').state, 'absent');
  assert.equal((await (await caches.open('sift-models-v1')).keys()).filter((k) => k.includes('/m1/')).length, 0);
  // quota
  const s4 = mk({ storage: { estimate: async () => ({ quota: 100, usage: 0 }) } });
  await s4.ready;
  await assert.rejects(s4.start(['m1']), (e) => e.code === 'E_QUOTA');
  await assert.rejects(s4.start(['zzz']), (e) => e.code === 'E_BAD_REQUEST');
  // publish:false is listed once served (local build) or when includeUnpublished
  served.set(`${BASE}models/hidden/a.bin`, a);
  const s5 = mk();
  await s5.ready;
  assert.ok(s5.list().some((m) => m.id === 'hidden'));
  const s6 = mk({ includeUnpublished: false });
  await s6.ready;
  assert.ok(!s6.list().some((m) => m.id === 'hidden'));
});

test('model store: a model whose runtime is gone (update dropped it) is not ready offline; the download fetches only the runtime (W1)', async () => {
  const { createModelStore } = await mod('engine/web/ml/models.js');
  const a = Buffer.from('A'.repeat(500));
  const ORT = `${BASE}vendor/transformers/ort.wasm`;
  let online = false;
  const requests = [];
  const fetch = async (url, init = {}) => {
    requests.push({ url: String(url), init });
    // vendor/manifest.json is a shell file: the service worker serves it offline too
    if (String(url).endsWith('vendor/manifest.json')) return new Response(JSON.stringify({ files: [{ file: 'transformers/ort.wasm', bytes: 3 }] }));
    if (!online) throw new TypeError('Failed to fetch');
    if (String(url) === ORT) return new Response('ort');
    if (String(url) === `${BASE}models/m1/a.bin`) return new Response(a);
    return new Response('nope', { status: 404 });
  };
  const caches = memCaches();
  // the model files were downloaded earlier and are intact; the runtime was in the old shell cache, now deleted
  await (await caches.open('sift-models-v1')).put(`${BASE}models/m1/a.bin`, new Response(a));
  const catalog = [fixtureModel('m1', [['a.bin', a]])];
  const mk = () => createModelStore({ fetch, caches, base: BASE, catalog, runtimeUrls: [ORT], includeUnpublished: false });
  const s = mk();
  await s.ready;
  assert.equal(s.isReady('m1'), false);
  assert.deepEqual({ state: s.get('m1').state, error: s.get('m1').error, downloadBytes: s.get('m1').downloadBytes },
    { state: 'failed', error: 'E_DOWNLOAD', downloadBytes: 3 });
  assert.ok(await (await caches.open('sift-models-v1')).match(`${BASE}models/m1/a.bin`), 'model files are kept');
  // back online: the download verifies the cached files and fetches the runtime only
  online = true;
  requests.length = 0;
  await s.download(['m1']);
  assert.equal(s.isReady('m1'), true);
  assert.deepEqual(requests.map((r) => r.url).filter((u) => !u.endsWith('manifest.json')), [ORT]);
  // the runtime in Cache Storage (the service worker's shell cache): ready with no runtime request at all
  await (await caches.open('sift-shell-test')).put(ORT, new Response('ort'));
  online = false;
  requests.length = 0;
  const s2 = mk();
  await s2.ready;
  assert.equal(s2.isReady('m1'), true);
  assert.equal(requests.filter((r) => r.url === ORT).length, 0);
  // the runtime disappears mid-session while offline: verify (before a worker load) says not ready
  (await caches.open('sift-shell-test')).m.clear();
  assert.equal(await s2.verify('m1'), false);
  assert.equal(s2.get('m1').state, 'failed');
});

test('catalog: models-web.json parses, every file pinned (sha256 + bytes), commit-pinned URLs', async () => {
  const { parseCatalog } = await mod('engine/web/ml/catalog.js');
  const doc = json('shared/models-web.json');
  const cat = parseCatalog(doc);
  assert.deepEqual(cat.map((m) => m.id), ['potion-base-8M', 'tinyclip-39m', 'moonshine-base', 'silero-vad', 'ppocr-v5',
    'whisper-tiny.en', 'whisper-base']);
  for (const m of cat) assert.equal(m.complete, true, m.id);
  for (const m of cat) assert.equal(m.publish, true, m.id);
  const text = JSON.stringify(doc);
  assert.ok(!/resolve\/main/.test(text), 'model URLs must be pinned to a commit');
});

// ------------------------------------------------------------------ OCR error codes
test('ocr pool: tesseract/WASM failures are E_INTERNAL (retried), only an unreadable picture is E_CORRUPT', async () => {
  const { createOcrPool } = await mod('engine/web/ml/ocr.js');
  const { ERR } = await mod('engine/contract.js');
  const prepare = async (img) => ({ blob: new Blob(['png']), width: img.width, height: img.height });
  const made = [];
  const fakeWorker = (behaviour) => async () => {
    const w = { terminated: false, terminate() { this.terminated = true; },
      async recognize() { return behaviour(); } };
    made.push(w);
    return w;
  };
  const img = { width: 100, height: 50 };
  // the worker / WASM blows up: not the file's fault
  const crashing = createOcrPool({ idleMs: 0, prepare, createWorker: fakeWorker(() => { throw new Error('RuntimeError: memory access out of bounds'); }) });
  await assert.rejects(crashing.recognize(img), (e) => e.code === ERR.INTERNAL && /memory access/.test(e.message));
  assert.equal(made[0].terminated, true);                             // a worker that threw is never reused
  const rejecting = createOcrPool({ idleMs: 0, prepare, createWorker: fakeWorker(() => Promise.reject('worker terminated')) });
  await assert.rejects(rejecting.recognize(img), (e) => e.code === ERR.INTERNAL);
  // the writer retries E_INTERNAL; E_CORRUPT is final (NO_RETRY)
  assert.notEqual(ERR.INTERNAL, ERR.CORRUPT);
  // a picture that cannot be prepared (drawn / encoded) is the file's fault
  const badPicture = createOcrPool({ idleMs: 0, prepare: async () => { throw new Error('The source image could not be decoded.'); },
    createWorker: fakeWorker(() => ({ data: { blocks: [] } })) });
  await assert.rejects(badPicture.recognize(img), (e) => e.code === ERR.CORRUPT);
  // and the happy path still works with the injected fakes
  const ok = createOcrPool({ idleMs: 0, prepare, createWorker: fakeWorker(() => ({ data: { blocks: [{ paragraphs: [{ lines: [
    { text: ' Total  9.99 ', bbox: { x0: 10, y0: 5, x1: 60, y1: 15 }, confidence: 88 }] }] }] } })) });
  const r = await ok.recognize(img);
  assert.equal(r.text, 'Total 9.99');
  for (const p of [crashing, rejecting, badPicture, ok]) p.close();
});

// ------------------------------------------------------------------ audio streaming stops at maxSec
/** A fake mediabunny module: `seconds` one-second samples; counts what the decoder produced and whether it was closed. */
function fakeMediabunny(seconds, rate = 16000) {
  const stats = { produced: 0, returned: false, finished: false };
  class Input { async getPrimaryAudioTrack() { return { codec: 'aac', sampleRate: rate, canDecode: async () => true }; } async computeDuration() { return null; } }
  class BlobSource {}
  class AudioSampleSink {
    async *samples() {
      try {
        for (let i = 0; i < seconds; i++) {
          stats.produced++;
          yield { numberOfFrames: rate, numberOfChannels: 1, timestamp: i, duration: 1,
            copyTo(dst) { dst.fill(0.25); }, close() {} };
        }
        stats.finished = true;
      } finally { stats.returned = !stats.finished; }
    }
  }
  return { mb: { Input, BlobSource, AudioSampleSink, ALL_FORMATS: [] }, stats };
}

test('streamAudio: stops decoding at maxSec (decoder closed), or when onPcm returns false; no metadata needed', async () => {
  const { streamAudio, SR } = await mod('engine/web/ml/audio.js');
  const hadDecoder = 'AudioDecoder' in globalThis;
  if (!hadDecoder) globalThis.AudioDecoder = class {};
  try {
    // 1 hour of audio, no duration metadata, maxSec 10: only ~10 s are ever decoded
    let a = fakeMediabunny(3600);
    let got = 0;
    let r = await streamAudio(new Blob(['x']), async (pcm) => { got += pcm.length; }, { webkit: false, maxSec: 10, mb: a.mb });
    assert.equal(a.stats.produced, 10);
    assert.equal(a.stats.returned, true);                       // the iterator was returned: mediabunny closes its decoder
    assert.equal(r.duration, null);
    assert.equal(r.stoppedAt, 10);
    assert.ok(Math.abs(got - 10 * SR) <= 2, String(got));
    // the consumer says "enough" (the transcriber is full)
    a = fakeMediabunny(3600);
    let calls = 0;
    r = await streamAudio(new Blob(['x']), async () => ++calls < 3, { webkit: false, mb: a.mb });
    assert.equal(a.stats.produced, 3);
    assert.equal(a.stats.returned, true);
    // no cap: the whole (short) file
    a = fakeMediabunny(5);
    r = await streamAudio(new Blob(['x']), async () => {}, { webkit: false, mb: a.mb });
    assert.equal(a.stats.produced, 5);
    assert.equal(a.stats.finished, true);
    assert.equal(r.stoppedAt, null);
    // the speech worker's consumer: a transcriber with maxSec stops the decoder through onPcm
    const { createTranscriber } = await mod('engine/web/ml/whisper.js');
    a = fakeMediabunny(3600);
    const tr = createTranscriber(async () => ({ chunks: [] }), { maxSec: 45 });
    await streamAudio(new Blob(['x']), async (pcm) => { if (!tr.full) await tr.push(pcm); return !tr.full; }, { webkit: false, mb: a.mb });
    assert.ok(a.stats.produced <= 46, String(a.stats.produced));
    assert.equal((await tr.end()).seconds, 45);
  } finally { if (!hadDecoder) delete globalThis.AudioDecoder; }
});

// ------------------------------------------------------------------ MlClient (fake workers, in-memory model store)
/**
 * spawnWorker stand-in: every "worker" is a MessageChannel whose far end serves `handlers(name)` through the real
 * rpc.js. Tracks how many are alive per lane and the peak of model-heavy (speech + ml) workers alive together.
 */
async function fakeWorkers(handlers) {
  const { createRpc } = await mod('engine/rpc.js');
  const alive = new Map();
  const st = { spawned: [], heavyPeak: 0, alive };
  const heavyAlive = () => (alive.get('speech') || 0) + (alive.get('ml') || 0);
  const spawnWorker = (url, opts) => {
    const name = String(opts && opts.name).replace(/^sift-/, '');
    const { port1, port2 } = new MessageChannel();
    const far = createRpc(port2, handlers(name));
    alive.set(name, (alive.get(name) || 0) + 1);
    st.spawned.push(name);
    st.heavyPeak = Math.max(st.heavyPeak, heavyAlive());
    port1.terminate = () => {
      if (port1.dead) return;
      port1.dead = true;
      alive.set(name, alive.get(name) - 1);
      try { far.close(); } catch { /* closed */ }
      port1.close(); port2.close();
    };
    return port1;
  };
  return { spawnWorker, st };
}

async function readyMlClient(spawnWorker, ids, extra = {}) {
  const { createMlClient } = await mod('engine/web/ml/client.js');
  const bodies = new Map(ids.map((id) => [id, Buffer.from(`model ${id}`)]));
  const catalog = ids.map((id) => fixtureModel(id, [['model.bin', bodies.get(id)]]));
  const fetch = async (url, init = {}) => {
    const u = String(url);
    if (u.endsWith('vendor/manifest.json')) return new Response(JSON.stringify({ files: [] }));
    const id = ids.find((m) => u.endsWith(`/models/${m}/model.bin`));
    if (init.method === 'HEAD') return new Response(null, { status: id ? 200 : 404 });
    return id ? new Response(bodies.get(id)) : new Response('', { status: 200 });
  };
  const ml = createMlClient({ spawnWorker, fetch, caches: memCaches(), base: BASE, catalog, webkit: false, idleMs: 0, ocrWorkers: 1,
    labelsDoc: { mobileclip: { 'a chart': 'chart', 'a dog': 'dog' } }, ...extra,
    storage: { estimate: async () => ({ quota: 1e12, usage: 0 }) } });
  await ml.ready();
  await ml.downloadModels(ids);
  for (const id of ids) assert.equal(ml.isReady(id), true, id);
  return ml;
}

test('MlClient contract: createMlClient returns every §6.7 method', async () => {
  const { createMlClient } = await mod('engine/web/ml/client.js');
  const ml = createMlClient({ spawnWorker: () => { throw new Error('no workers in this test'); }, catalog: [], webkit: false,
    fetch: async () => new Response('{}'), caches: memCaches(), base: BASE, idleMs: 0 });
  const methods = ['ocr', 'labels', 'embedText', 'labelTable', 'transcribe', 'videoText', 'frameAt', 'posterFrame', 'listModels', 'downloadModels', 'cancelDownload',
    'removeModel', 'isReady', 'on', 'close'];
  for (const m of methods) assert.equal(typeof ml[m], 'function', `MlClient.${m}`);
  await ml.ready();
  assert.ok(Array.isArray(ml.listModels()));
  assert.equal(ml.isReady('whisper-tiny.en'), false);
  const off = ml.on('modelReady', () => {});
  assert.equal(typeof off, 'function');
  assert.throws(() => ml.on('nope', () => {}), (e) => e.code === 'E_BAD_REQUEST');
  // labels / transcribe without the model: E_UNSUPPORTED with details.model (the stages turn it into needs_model)
  await assert.rejects(ml.labels({ width: 1, height: 1 }), (e) => e.code === 'E_UNSUPPORTED' && e.details.model === 'tinyclip-39m');
  await assert.rejects(ml.embedText(['a dog']), (e) => e.code === 'E_UNSUPPORTED' && e.details.model === 'tinyclip-39m');
  await assert.rejects(ml.transcribe(new Blob(['x']), { name: 'a.m4a' }), (e) => e.code === 'E_UNSUPPORTED' && e.details.model === 'moonshine-base');
  await assert.rejects(ml.ocr(null), (e) => e.code === 'E_BAD_REQUEST');
  assert.equal(await ml.frameAt(new Blob(['x']), {}, 0, 320), null);           // never rejects
  assert.equal(await ml.posterFrame(new Blob(['x']), {}, 256), null);
  ml.close();
});

// §14.1 "only one model-heavy lane at a time", runnable without TinyCLIP or Whisper: fake speech/ml workers behind
// the real MlClient and model store. (labels.spec.mjs keeps the real-model checks, which need both models cached.)
test('MlClient: only one model-heavy worker (speech, ml) is alive at a time; jobs interleave without overlap', async () => {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const running = { speech: 0, ml: 0, overlap: 0 };
  const enter = (lane) => { running[lane]++; if (running.speech && running.ml) running.overlap++; };
  const { spawnWorker, st } = await fakeWorkers((name) => ({
    load: async ([id]) => ({ model: id }),
    transcribeFile: async () => { enter('speech'); await sleep(15); running.speech--; return { segments: [{ start: 0, end: 1, text: 'the passport' }], text: 'the passport', language: 'en' }; },
    labels: async () => { enter('ml'); await sleep(15); running.ml--; return { labels: [{ label: 'chart', confidence: 0.9 }], embedding: new Float32Array(512) }; },
    embed: async ([texts]) => ({ dim: 512, vecs: new Float32Array(texts.length * 512).map((_, i) => (i % 512 ? 0 : 1)) }),
  }));
  const ml = await readyMlClient(spawnWorker, ['whisper-tiny.en', 'tinyclip-39m']);
  const audio = new Blob(['audio']);
  const pic = { width: 8, height: 8 };
  const out = await Promise.all([
    ml.transcribe(audio, { name: 'a.webm', duration: 4000 }), ml.labels(pic),
    ml.transcribe(audio, { name: 'a.webm', duration: 4000 }), ml.labels(pic),
  ]);
  assert.equal(out[0].text, 'the passport');
  assert.equal(out[1].labels[0].label, 'chart');
  assert.equal(out[1].model, 'tinyclip-39m@3db5c5bb');
  assert.equal(st.spawned.filter((n) => n === 'clip-text').length, 1);      // light: one worker, beside either
  assert.equal(running.overlap, 0);
  assert.equal(st.heavyPeak, 1);                                           // never two heavy workers alive together
  assert.equal(ml._debug().heavyPeak, 1);
  assert.ok(st.spawned.filter((n) => n === 'speech' || n === 'ml').length >= 2);
  const dbg = ml._debug();
  assert.equal(dbg.speech.alive && dbg.ml.alive, false);
  ml.close();
  assert.equal((st.alive.get('speech') || 0) + (st.alive.get('ml') || 0), 0);
});
