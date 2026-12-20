// P09 unit tests (node --test tests/web/ml/): pure parts of the browser ML package (docs/SPEC.md §6.7, §7.1,
// §10.7): constants mirror, doc/segment builders, the Whisper window loop, the MobileCLIP table + ranking, the
// video gate, stage applies/priority/timeouts/results against fakes, handlers/models.js, and the model store
// (hashing, refusal, re-verification, cancel, quota, probe) against an in-memory fetch + Cache Storage.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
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

// ------------------------------------------------------------------ MobileCLIP table
test('clip.js: labels.json table decodes (512-d int16, unit rows) and rank() sums prompts per label', async () => {
  const { decodeTable, rank } = await mod('engine/web/ml/clip.js');
  const p = path.join(APP, 'models/mobileclip-s0/labels.json');
  const cat = json('shared/models-web.json').models.find((m) => m.id === 'mobileclip-s0');
  const pinned = cat.files.find((f) => f.name === 'labels.json');
  if (existsSync(p)) {
    const buf = readFileSync(p);
    assert.equal(createHash('sha256').update(buf).digest('hex'), pinned.sha256);
    const t = decodeTable(JSON.parse(buf));
    const prompts = Object.keys(json('shared/labels.json').mobileclip);
    assert.equal(t.labels.length, prompts.length);
    assert.equal(t.dim, 512);
    for (const k of [0, 50, t.labels.length - 1]) {
      let s = 0;
      for (let i = 0; i < 512; i++) s += t.emb[k * 512 + i] ** 2;
      assert.ok(Math.abs(s - 1) < 1e-4);
    }
  }
  const r = rank([0.30, 0.29, 0.10], ['people', 'people', 'dog'], 8);
  assert.equal(r[0].label, 'people');
  assert.ok(r[0].confidence > 0.99);
  assert.equal(r.length, 2);
});

// ------------------------------------------------------------------ video gate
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

test('labels stage: needs mobileclip-s0, keeps canonical labels >= 0.3, max 8, source mobileclip', async () => {
  const { stage, keepLabels } = await mod('engine/web/stages/labels.js');
  assert.equal(stage.needsModel, 'mobileclip-s0');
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
  assert.deepEqual(await stage.run(row({ kind: 'image' }), ctx), { blocked: 'needs_model:mobileclip-s0' });
});

test('speech stage: applies to audio and video with audio and no subtitles, <= 2 h unless forced', async () => {
  const { stage } = await mod('engine/web/stages/speech.js');
  assert.equal(stage.needsModel, 'whisper-tiny.en');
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
  const blocked = { ...ctx, ml: { transcribe: async () => { const e = new Error('x'); e.code = 'E_UNSUPPORTED'; e.details = { model: 'whisper-tiny.en' }; throw e; } } };
  assert.deepEqual(await stage.run(row({ kind: 'audio', duration: 5 }), blocked, null), { blocked: 'needs_model:whisper-tiny.en' });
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

test('catalog: models-web.json parses, every file pinned (sha256 + bytes), commit-pinned URLs', async () => {
  const { parseCatalog } = await mod('engine/web/ml/catalog.js');
  const doc = json('shared/models-web.json');
  const cat = parseCatalog(doc);
  assert.deepEqual(cat.map((m) => m.id), ['whisper-tiny.en', 'whisper-base', 'mobileclip-s0']);
  for (const m of cat) assert.equal(m.complete, true, m.id);
  assert.equal(cat.find((m) => m.id === 'mobileclip-s0').publish, false);
  const text = JSON.stringify(doc);
  assert.ok(!/resolve\/main/.test(text), 'model URLs must be pinned to a commit');
});
