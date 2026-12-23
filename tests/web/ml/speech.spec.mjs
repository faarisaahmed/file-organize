// P09 models + speech (docs/SPEC.md §7.1 speech, §10.7, §14.1 P09), v2 W3-SPEECH (docs/V2-PLAN.md §5.3).
//   units     (no browser) VAD segments on synthetic audio, sentence times, which model runs, the language takeover
//   whisper   whisper-tiny.en, the helper of people who installed speech before Moonshine: the in-app downloader fetches
//             it from this origin through the service worker's model rule, hashes it, caches it in sift-models-v1; it
//             transcribes the `say` fixture (WER <= 25%), still works with the network fully blocked, long audio runs in
//             30 s windows through mediabunny + WebCodecs, cancel is instant, and no request leaves the origin
//   moonshine the real speech worker with Moonshine base + Silero VAD: WER, times after long silences, nothing for silence and music
//   whisper-base  the real one next to Moonshine: a Spanish recording is noticed and written down in Spanish
//   update    the whole engine for people who installed speech before Moonshine (docs/V2-PLAN.md §11.1): with whisper-tiny.en nothing
//             is fetched and new recordings are read; with the old whisper-base they wait for a download that is offered
import { test, expect } from 'playwright/test';
import { cpSync } from 'node:fs';
import path from 'node:path';
import { setup, openHarness, call, callWithFile, ensureModels, wer, CATALOG, HERE, ROOT, SPEECH_TEXT } from './_setup.mjs';
import { FRAME, SR, createScorer, segmentsOf } from '../../../site/app/engine/web/ml/vad.js';
import { createSpeechTranscriber, loadMoonshine, speechRoute, timeSentences } from '../../../site/app/engine/web/ml/moonshine.js';
import { createTranscriber, pickLanguage } from '../../../site/app/engine/web/ml/whisper.js';
import { Resampler16k } from '../../../site/app/engine/web/ml/audio.js';

// ------------------------------------------------------------------ units (no page)
const frames = (sec) => Math.round((sec * SR) / FRAME);
/** Probabilities of alternating stretches: [[seconds, p], ...]. */
const probs = (...parts) => parts.flatMap(([sec, p]) => Array(frames(sec)).fill(p));
const secs = (list) => list.map((s) => [s.start / SR, s.end / SR]);
const near = (got, want, tol = 0.05) => {
  expect(got.length, JSON.stringify(got)).toBe(want.length);
  got.forEach((g, i) => g.forEach((v, j) => expect(Math.abs(v - want[i][j]), `${JSON.stringify(got)} vs ${JSON.stringify(want)}`).toBeLessThanOrEqual(tol)));
};
/** A recording: [[seconds, amplitude], ...] of a 200 Hz tone. */
function tone(...parts) {
  const out = new Float32Array(parts.reduce((n, [s]) => n + Math.round(s * SR), 0));
  let at = 0;
  for (const [s, a] of parts) { const n = Math.round(s * SR); for (let i = 0; i < n; i++) out[at + i] = a * Math.sin((2 * Math.PI * 200 * i) / SR); at += n; }
  return out;
}
/** A stand-in for Silero: loud frames are speech. */
const loud = async (f) => (f.some((v) => Math.abs(v) > 0.05) ? 0.95 : 0.02);
async function run(tr, pcm, size = 5000) {
  for (let i = 0; i < pcm.length; i += size) await tr.push(pcm.subarray(i, i + size));
  return tr.end();
}

test.describe('speech units', () => {
  test('VAD segments: padding, short bursts, short dips, near segments joined', () => {
    near(secs(segmentsOf(probs([2, 0], [3, 0.9], [2, 0]))), [[1.8, 5.2]]);
    near(secs(segmentsOf(probs([1, 0], [0.16, 0.9], [2, 0]))), []);                              // under 250 ms: a click
    near(secs(segmentsOf(probs([1, 0], [1, 0.9], [0.2, 0.1], [1, 0.9], [2, 0]))), [[0.8, 3.4]]);   // a dip under 300 ms
    near(secs(segmentsOf(probs([1, 0], [1, 0.9], [0.6, 0.1], [1, 0.9], [2, 0]))), [[0.8, 3.8]]);   // 0.2 s apart once padded
    near(secs(segmentsOf(probs([1, 0], [1, 0.9], [1, 0.1], [1, 0.9], [2, 0]))), [[0.8, 2.2], [2.8, 4.2]]);
    near(secs(segmentsOf(probs([1, 0], [1, 0.9], [1, 0.4], [1, 0.9], [2, 0]))), [[0.8, 4.2]]);     // 0.4 keeps speech going
    near(secs(segmentsOf(probs([2, 0.4]))), []);                                                  // ... but does not start it
    const total = Math.round(1.5 * SR);
    expect(segmentsOf(probs([1.504, 0.9]), {}, total)).toEqual([{ start: 0, end: total }]);        // never past the end
  });

  test('VAD segments: more than 25 s without a pause is cut at the least speech-like place, nothing lost', () => {
    const p = probs([60, 0.95]);
    p[frames(18)] = 0.6;
    const s = segmentsOf(p);
    near(secs(s.slice(0, 1)), [[0, 18]]);
    for (const x of s) expect((x.end - x.start) / SR).toBeLessThanOrEqual(25.3);
    for (let i = 1; i < s.length; i++) expect(s[i].start).toBe(s[i - 1].end);
    expect(s.at(-1).end / SR).toBeGreaterThan(59.9);
    // two long stretches with a short pause are not joined past 25 s
    const two = segmentsOf(probs([15, 0.9], [0.5, 0], [15, 0.9], [1, 0]));
    expect(two.length).toBe(2);
    expect(two[1].start).toBeGreaterThanOrEqual(two[0].end);
  });

  test('VAD scorer: 64 samples of context and the state go from frame to frame; quiet audio skips the model', async () => {
    const seen = [];
    const score = createScorer(async (input, state) => { seen.push({ n: input.length, ctx: input[63], first: input[64], state: state[0] }); return { p: 0.7, state: state.map((v) => v + 1) }; });
    const f = (v) => new Float32Array(FRAME).fill(v);
    expect(await score(f(0.1))).toBe(0.7);
    await score(f(0.2));
    expect(seen).toEqual([{ n: 576, ctx: 0, first: Math.fround(0.1), state: 0 }, { n: 576, ctx: Math.fround(0.1), first: Math.fround(0.2), state: 1 }]);
    let last = 1;
    for (let i = 0; i < 40; i++) last = await score(f(0.001));
    expect(last).toBe(0);
    expect(seen.length).toBe(18);                                      // 0.5 s of quiet, then no more model runs
    await score(f(0.3));
    expect(seen.at(-1).state).toBe(0);                                 // and a fresh start after it
  });

  test('segments become transcript times; the model never hears the silence; pieces of any size', async () => {
    const pcm = tone([1, 0], [2, 0.3], [52, 0], [1.5, 0.3], [1, 0]);
    for (const size of [333, 16000, pcm.length]) {
      const heard = [];
      const r = await run(createSpeechTranscriber({ score: loud, transcribe: async (p) => { heard.push(p.length / SR); return ` said ${heard.length} `; } }), pcm, size);
      expect(r.segments.map((s) => s.text)).toEqual(['said 1', 'said 2']);
      near(r.segments.map((s) => [s.start, s.end]), [[0.8, 3.2], [54.8, 56.7]]);
      expect(Math.max(...heard)).toBeLessThan(2.6);
      expect(r).toMatchObject({ cancelled: false, taken: false });
      expect(r.seconds).toBeCloseTo(57.5, 2);
    }
    const none = await run(createSpeechTranscriber({ score: loud, transcribe: async () => { throw new Error('not for silence'); } }), tone([20, 0]));
    expect(none.segments).toEqual([]);
    expect((await run(createSpeechTranscriber({ score: loud, transcribe: async () => ' ' }), tone([2, 0.3]))).segments).toEqual([]);
  });

  test('maxSec stops reading; abort ends without a transcript', async () => {
    const tr = createSpeechTranscriber({ score: loud, transcribe: async (p) => `${Math.round(p.length / SR)} s` }, { maxSec: 3 });
    const r = await run(tr, tone([10, 0.3]));
    expect(tr.full).toBe(true);
    expect(r.seconds).toBe(3);
    expect(r.segments).toEqual([{ start: 0, end: 3, text: '3 s' }]);
    const ac = new AbortController();
    const c = await run(createSpeechTranscriber({ score: loud, transcribe: async () => { ac.abort(); return 'x'; } }, { signal: ac.signal }), tone([1, 0.3], [2, 0], [1, 0.3], [2, 0]));
    expect(c).toMatchObject({ cancelled: true, segments: [] });
  });

  test('a long segment is timed sentence by sentence, at the pauses', () => {
    const pcm = tone([4, 0.3], [0.15, 0], [6, 0.3], [0.15, 0], [3, 0.3]);
    const text = `${'word '.repeat(8).trim()}. ${'word '.repeat(12).trim()}. ${'word '.repeat(6).trim()}.`;
    const t = timeSentences(text, pcm);
    near(t.map((x) => [x.start, x.end]), [[0, 4.07], [4.07, 10.22], [10.22, 13.3]], 0.1);
    expect(t.map((x) => x.text).join(' ')).toBe(text);
    expect(timeSentences('Short one. Really.', tone([3, 0.3]))).toEqual([{ start: 0, end: 3, text: 'Short one. Really.' }]);
    const plain = timeSentences('word '.repeat(60).trim(), tone([24, 0.3]));    // no punctuation, no pause
    expect(plain.length).toBeGreaterThanOrEqual(3);
    for (const x of plain) expect(x.end).toBeGreaterThan(x.start);
  });

  test('resampling in decoder-sized pieces keeps time (no drift over a long recording)', () => {
    const rs = new Resampler16k(44100);
    let n = 0;
    for (let i = 0; i < 44100 * 60; i += 1024) n += rs.push(new Float32Array(Math.min(1024, 44100 * 60 - i))).length;
    expect(Math.abs(n - 16000 * 60)).toBeLessThanOrEqual(2);
  });

  test('Moonshine hears silence around speech that starts at the first sample (else "blue drawer" becomes "blue Drora")', async () => {
    let heard = null;
    const T = {
      Tensor: class { constructor(type, data, dims) { Object.assign(this, { type, data, dims }); } },
      AutoModelForSpeechSeq2Seq: { from_pretrained: async () => ({ generate: async (o) => { heard = o; return [[1]]; }, dispose: async () => {} }) },
      AutoTokenizer: { from_pretrained: async () => ({ batch_decode: () => ['hi'] }) },
    };
    const m = await loadMoonshine(T);
    expect(await m.transcribe(new Float32Array(SR).fill(0.5))).toBe('hi');
    const { data, dims } = heard.input_values;
    expect(dims).toEqual([1, 1.4 * SR]);
    expect([data[0], data[0.2 * SR - 1], data[0.2 * SR], data[1.2 * SR - 1], data[1.2 * SR], data.at(-1)]).toEqual([0, 0, 0.5, 0.5, 0, 0]);
    expect(heard.max_new_tokens).toBe(12);                             // bounded by the length: it repeats itself otherwise
  });

  test('which model runs: Moonshine with its VAD, else whisper-base, else whisper-tiny.en', () => {
    const route = (...ids) => speechRoute((id) => ids.includes(id));
    expect(route('moonshine-base', 'silero-vad')).toEqual({ model: 'moonshine-base', needs: ['moonshine-base', 'silero-vad'], detect: null });
    expect(route('moonshine-base', 'silero-vad', 'whisper-tiny.en').model).toBe('moonshine-base');
    expect(route('whisper-tiny.en')).toMatchObject({ model: 'whisper-tiny.en', needs: ['whisper-tiny.en'] });
    expect(route('whisper-tiny.en', 'moonshine-base').model).toBe('whisper-tiny.en');       // the VAD is still missing
    expect(route('whisper-tiny.en', 'whisper-base').model).toBe('whisper-base');
    expect(route('moonshine-base', 'silero-vad', 'whisper-base')).toEqual({ model: 'moonshine-base', needs: ['moonshine-base', 'silero-vad', 'whisper-base'], detect: 'whisper-base' });
    expect(route()).toMatchObject({ model: null, missing: 'moonshine-base' });
    expect(route('moonshine-base')).toMatchObject({ model: null, missing: 'silero-vad' });
  });

  test('another language: whisper-base takes over from the first word, English stays with Moonshine', async () => {
    const pcm = tone([5, 0], [2, 0.3], [2, 0], [2, 0.3], [2, 0], [3, 0.3], [1, 0]);
    const whisper = (startSec) => createTranscriber(async (win) => ({ chunks: [{ timestamp: [0, win.length / SR], text: 'hola' }] }), { startSec });
    const heard = [];
    const es = await run(createSpeechTranscriber({ score: loud, transcribe: async () => { throw new Error('Moonshine is English only'); },
      other: async (p) => { heard.push(p.length / SR); return whisper; } }), pcm);
    expect(es.taken).toBe(true);
    expect(heard.length).toBe(1);
    expect(heard[0]).toBeGreaterThan(6);                               // speech only, without the pauses
    expect(es.segments[0].text).toBe('hola');
    expect(Math.abs(es.segments[0].start - 4.8)).toBeLessThan(0.1);      // in the recording's time
    expect(es.seconds).toBeCloseTo(17, 1);
    const en = await run(createSpeechTranscriber({ score: loud, transcribe: async () => 'hello', other: async () => null }), pcm);
    expect(en.segments.map((s) => s.text)).toEqual(['hello', 'hello', 'hello']);
    near(en.segments.map((s) => [s.start]), [[4.8], [8.8], [12.8]]);
    expect(pickLanguage([0, 1, 9, 2], { '<|en|>': 1, '<|es|>': 2, '<|fr|>': 3 })).toMatchObject({ language: 'es' });
    expect(pickLanguage([0, 1, 9, 2], { '<|en|>': 1, '<|es|>': 2, '<|fr|>': 3 }).p).toBeGreaterThan(0.99);
  });
});

// ------------------------------------------------------------------ the real models
const MODEL = 'whisper-tiny.en';
const MOONSHINE = ['moonshine-base', 'silero-vad'];
const MULTI = 'whisper-base';
const SPANISH = 'speech/quijote.webm';                                  // fixtures/speech/README.md
const SPANISH_TEXT = 'Que trata de la condición y ejercicio del famoso hidalgo Don Quijote de la Mancha. En un lugar de la Mancha, de cuyo nombre no quiero acordarme';
const plain = (s) => s.normalize('NFD').replace(/\p{M}/gu, '');        // wer() knows a-z only
const addSpanish = (env) => cpSync(path.join(HERE, 'fixtures/speech'), path.join(env.dist, 'app/__p09__/fx/speech'), { recursive: true });

test.describe('speech models', () => {
let env; let context; let page; let log;
test.describe.configure({ mode: 'serial' });
// one browser context for the whole block: the model cache (sift-models-v1) must survive from test to test
test.beforeAll(async ({ browser }) => {
  test.setTimeout(10 * 60000);
  await ensureModels([MODEL, MULTI, ...MOONSHINE]);
  env = await setup({ models: [MODEL, MULTI, ...MOONSHINE] });
  addSpanish(env);
  context = await browser.newContext();
  page = await context.newPage();
  log = await openHarness(page, env);
});
test.afterAll(async () => { if (context) await context.close(); if (env) await env.close(); });
// every test starts a fresh MlClient (as a new session would: installed models are re-verified on start)
const fresh = async () => { await call(page, 'configure', {}); await page.evaluate(() => { window.__p09.decodeAudioCalls = 0; }); };

test('download whisper-tiny.en in-app: states, hashes, cache, SW model rule', async () => {
  test.setTimeout(180000);
  await fresh();
  const { requests } = log;
  // before: a model URL that is not cached is refused by the service worker without the download header
  expect(await call(page, 'fetchStatus', `../models/${MODEL}/config.json`)).toBe(403);
  const before = await call(page, 'ready');
  const m0 = before.find((m) => m.id === MODEL);
  expect(m0).toMatchObject({ state: 'absent', bundle: false });
  expect(m0.downloadBytes).toBeGreaterThan(m0.bytes);       // + the lazy ORT wasm, fetched in the same flow
  expect(before.find((m) => m.id === 'tinyclip-39m')).toMatchObject({ state: 'absent' });   // offered, never fetched on its own
  const after = await call(page, 'download', [MODEL]);
  expect(after.find((m) => m.id === MODEL)).toMatchObject({ state: 'ready', downloadBytes: 0 });
  const ev = await page.evaluate(() => window.__p09.events.filter((e) => e.id === 'whisper-tiny.en'));
  const states = ev.filter((e) => e.type === 'models').map((e) => e.state);
  expect(states).toContain('downloading');
  expect(states.at(-1)).toBe('ready');
  expect(ev.some((e) => e.type === 'modelReady')).toBe(true);
  expect(ev.filter((e) => e.state === 'downloading' && e.received > 0).length).toBeGreaterThan(0);
  const keys = await call(page, 'cacheKeys');
  expect(keys.filter((k) => k.includes(`/models/${MODEL}/`)).length).toBe(7);
  // after: the cached file is served without the header (transformers.js fetches it plainly)
  expect(await call(page, 'fetchStatus', `../models/${MODEL}/config.json`)).toBe(200);
  expect(await call(page, 'inShellCache', '../vendor/transformers/ort-wasm-simd-threaded.wasm')).toBe(true);
  expect(requests.external()).toEqual([]);
});

test('whisper-tiny.en transcribes the say fixture (WER <= 25%), Web Audio path, timestamps', async () => {
  test.setTimeout(180000);
  await fresh();
  const { requests } = log;
  await call(page, 'ready');
  expect(await call(page, 'isReady', MODEL)).toBe(true);
  const r = await callWithFile(page, 'transcribe', 'audio/voice note.webm', { duration: 4, mime: 'audio/webm' });
  expect(wer(SPEECH_TEXT, r.text)).toBeLessThanOrEqual(0.25);
  expect(r.language).toBe('en');
  expect(r.segments.length).toBeGreaterThan(0);
  expect(r.segments[0].start).toBeGreaterThanOrEqual(0);
  expect(await page.evaluate(() => window.__p09.decodeAudioCalls)).toBe(1);
  // the stage: doc.transcript + rows with t_start/t_end, code-point offsets
  const st = await page.evaluate(async () => {
    const f = await window.__p09.file('audio/voice note.webm');
    return window.__p09.call('runStage', 'speech', { id: 3, kind: 'audio', ext: 'webm', name: 'voice note.webm', mime: 'audio/webm', duration: 4, sensitivity: 0, status: 'ok' }, f, null, {});
  });
  expect(st.applies).toBe(true);
  expect(st.result.offsets).toBe('cp');
  expect(st.result.doc.transcript.toLowerCase()).toContain('passport');
  expect(st.result.segments.transcript[0]).toMatchObject({ char_start: 0 });
  expect(st.result.segments.transcript[0].t_end).toBeGreaterThan(st.result.segments.transcript[0].t_start);
  const dbg = await call(page, 'debug');
  expect(dbg.speech).toMatchObject({ alive: true, loaded: MODEL });
  expect(requests.external()).toEqual([]);
});

test('works with the network fully blocked after download (cache-only model load)', async () => {
  test.setTimeout(180000);
  await fresh();
  await call(page, 'ready');
  await env.srv.pause();
  try {
    const r = await callWithFile(page, 'transcribe', 'audio/voice note.webm', { duration: 4, mime: 'audio/webm' }).catch((e) => ({ error: String(e) }));
    // the fixture fetch itself goes through the network; preload it before pausing when that fails
    if (r.error) throw new Error(r.error);
    expect(wer(SPEECH_TEXT, r.text)).toBeLessThanOrEqual(0.25);
  } finally { await env.srv.resume(); }
});

test('long audio: mediabunny + WebCodecs in 30 s windows (speech across window edges); cancel is instant', async () => {
  test.setTimeout(300000);
  await fresh();
  // AAC m4a whose metadata says it is longer than webAudioMaxSec: decoded in the speech worker, not by Web Audio
  const r = await callWithFile(page, 'transcribe', 'audio/New Recording 12.m4a', { duration: 5000, mime: 'audio/mp4' });
  expect(await page.evaluate(() => window.__p09.decodeAudioCalls)).toBe(0);
  expect(wer(SPEECH_TEXT, r.text)).toBeLessThanOrEqual(0.25);
  // 95 s of audio with the sentence at 2 s, 28 s (cut by the first 30 s window edge) and 70 s
  await page.evaluate(() => window.__p09.longWav('audio/voice note.webm', [2, 28, 70], 95));
  const long = await callWithFile(page, 'transcribe', 'long.wav', { duration: 5000, mime: 'audio/wav' });
  const hits = long.segments.filter((s) => /passport|drawer|lighthouse/i.test(s.text));
  const near = (t) => hits.some((s) => s.start <= t + 3 && s.end >= t);
  expect([near(2), near(28), near(70)]).toEqual([true, true, true]);
  expect((long.text.match(/passport/gi) || []).length).toBe(3);          // the cut sentence is not duplicated
  for (let i = 1; i < long.segments.length; i++) expect(long.segments[i].start).toBeGreaterThanOrEqual(long.segments[i - 1].start);
  expect(long.segments.at(-1).end).toBeLessThanOrEqual(95.5);
  // cancel: the worker is terminated at once (frees the WASM heap) and the call rejects with E_CANCELLED
  const t0 = Date.now();
  const c = await callWithFile(page, 'transcribe', 'long.wav', { duration: 5000 }, { abortAfterMs: 300 }).catch((e) => String(e));
  expect(String(c)).toMatch(/E_CANCELLED|cancelled/);
  expect(Date.now() - t0).toBeLessThan(5000);
  expect((await call(page, 'debug')).speech.alive).toBe(false);
});

test('WebKit guard: opus/webm refused (E_CODEC) before any decode; AAC is probed in the worker first', async () => {
  test.setTimeout(180000);
  await call(page, 'configure', { webkit: true });
  await page.evaluate(() => { window.__p09.decodeAudioCalls = 0; });
  await call(page, 'ready');
  const e = await callWithFile(page, 'transcribe', 'audio/voice note.webm', { duration: 4, mime: 'audio/webm' }).catch((x) => String(x));
  expect(String(e)).toMatch(/can.t safely decode/);
  expect(await page.evaluate(() => window.__p09.decodeAudioCalls)).toBe(0);
  expect((await call(page, 'debug')).speech.spawned).toBe(0);       // refused before a worker even started
  const r = await callWithFile(page, 'transcribe', 'audio/New Recording 12.m4a', { duration: 3.3, mime: 'audio/mp4' });
  expect(wer(SPEECH_TEXT, r.text)).toBeLessThanOrEqual(0.25);
});

test('the speech worker ends after web.speechIdleKillSec idle (shortened here) and reloads on demand', async () => {
  test.setTimeout(180000);
  await call(page, 'configure', { idleMs: 800 });
  await call(page, 'ready');
  await callWithFile(page, 'transcribe', 'audio/voice note.webm', { duration: 4 });
  expect((await call(page, 'debug')).speech.alive).toBe(true);
  await page.waitForTimeout(2000);
  expect((await call(page, 'debug')).speech).toMatchObject({ alive: false, spawned: 1 });
  const r = await callWithFile(page, 'transcribe', 'audio/voice note.webm', { duration: 4 });
  expect(r.text.toLowerCase()).toContain('passport');
  expect((await call(page, 'debug')).speech.spawned).toBe(2);
});

/** Run the real speech worker on a fixture: decoded by Web Audio in the page (`pcm`) or by the worker itself. */
const worker = (rel, { pcm = true, silence = 0, opts = {} } = {}) => page.evaluate(async ([r, viaPage, quiet, o]) => {
  const at = (p) => new URL(p, location.href).href;
  if (!window.__speech) {
    const { spawnWorker } = await import(at('../engine/web/worker-boot.js'));
    const { createRpc } = await import(at('../engine/rpc.js'));
    window.__speech = createRpc(spawnWorker(at('../engine/web/ml/speech-worker.js'), { name: 'speech-spec' }));
  }
  const opts = { model: 'moonshine-base', ...o };
  if (quiet) return window.__speech.call('transcribePcm', [new Float32Array(quiet * 16000), opts]);
  const file = await window.__p09.file(r);
  if (!viaPage) return window.__speech.call('transcribeFile', [file, opts]);
  const { decodeAudio } = await import(at('../engine/web/host.js'));
  const { samples } = await decodeAudio({ file });
  return window.__speech.call('transcribePcm', [samples, opts]);
}, [rel, pcm, silence, opts]);

test('Moonshine + Silero VAD: the say fixture, sentences after a long silence, nothing for silence and music', async () => {
  test.setTimeout(300000);
  await fresh();
  await call(page, 'ready');
  const after = await call(page, 'download', MOONSHINE);
  for (const id of MOONSHINE) expect(after.find((m) => m.id === id), id).toMatchObject({ state: 'ready' });
  const note = await worker('audio/voice note.webm');
  expect(wer(SPEECH_TEXT, note.text)).toBeLessThanOrEqual(0.1);
  expect(note.language).toBe('en');
  expect(note.segments[0].start).toBeLessThan(0.5);
  // 95 s with the sentence at 2 s, 28 s and 70 s: every one is there once, where it is said
  await page.evaluate(() => window.__p09.longWav('audio/voice note.webm', [2, 28, 70], 95));
  const long = await worker('long.wav', { pcm: false });
  expect((long.text.match(/passport/gi) || []).length).toBe(3);
  const starts = long.segments.filter((s) => /passport/i.test(s.text)).map((s) => s.start);
  [2, 28, 70].forEach((t, i) => expect(Math.abs(starts[i] - t), `${starts}`).toBeLessThanOrEqual(1));
  const cut = await worker('long.wav', { pcm: false, opts: { maxSec: 20 } });
  expect((cut.text.match(/passport/gi) || []).length).toBe(1);
  // no words where nobody speaks
  expect((await worker(null, { silence: 40 })).segments).toEqual([]);
  expect((await worker('audio/song.mp3')).segments).toEqual([]);
  expect(log.requests.external()).toEqual([]);
});

test('the client uses Moonshine when it is installed and an installed whisper-tiny.en when it is not', async () => {
  test.setTimeout(300000);
  await fresh();
  await call(page, 'ready');
  const a = await callWithFile(page, 'transcribe', 'audio/voice note.webm', { duration: 4, mime: 'audio/webm' });
  expect(wer(SPEECH_TEXT, a.text)).toBeLessThanOrEqual(0.1);
  expect((await call(page, 'debug')).speech).toMatchObject({ alive: true, loaded: 'moonshine-base' });
  await call(page, 'removeModel', 'silero-vad');                       // half of the pair is not enough
  expect((await call(page, 'debug')).speech.alive).toBe(false);
  const b = await callWithFile(page, 'transcribe', 'audio/voice note.webm', { duration: 4, mime: 'audio/webm' });
  expect(wer(SPEECH_TEXT, b.text)).toBeLessThanOrEqual(0.25);
  expect((await call(page, 'debug')).speech).toMatchObject({ alive: true, loaded: MODEL });
});

test('the lecture: Moonshine is not worse than whisper-tiny.en and keeps the sentence after 52 s of room tone', async () => {
  test.setTimeout(300000);
  const said = 'Welcome to the second lecture on coastal erosion. Your homework is to measure the shingle beach at low tide.';
  const m = await worker('audio/Lecture part 2.m4a');
  const w = await worker('audio/Lecture part 2.m4a', { opts: { model: MODEL } });
  console.log(`lecture WER: moonshine-base ${wer(said, m.text).toFixed(3)}, ${MODEL} ${wer(said, w.text).toFixed(3)}; ${JSON.stringify(m.segments)}`);
  expect(wer(said, m.text)).toBeLessThanOrEqual(wer(said, w.text));
  const late = m.segments.find((s) => /homework|shingle/i.test(s.text));
  expect(late && late.start).toBeGreaterThan(50);
});

test('whisper-base next to Moonshine: Spanish is noticed and written down in Spanish, English stays with Moonshine', async () => {
  test.setTimeout(300000);
  await fresh();
  await call(page, 'ready');
  await call(page, 'download', MOONSHINE);                             // an earlier test removed the VAD
  const only = await callWithFile(page, 'transcribe', SPANISH, { duration: 11.5, mime: 'audio/webm' });
  expect(only.language).toBe('en');                                    // Moonshine alone writes English words
  expect(wer(plain(SPANISH_TEXT), plain(only.text))).toBeGreaterThan(0.6);
  const after = await call(page, 'download', [MULTI]);
  expect(after.find((m) => m.id === MULTI)).toMatchObject({ state: 'ready', downloadBytes: 0 });
  const es = await callWithFile(page, 'transcribe', SPANISH, { duration: 11.5, mime: 'audio/webm' });
  console.log(`Spanish: ${es.language}, WER ${wer(plain(SPANISH_TEXT), plain(es.text)).toFixed(3)}, ${es.ms} ms; ${JSON.stringify(es.segments)}`);
  expect(es.language).toBe('es');
  expect(wer(plain(SPANISH_TEXT), plain(es.text))).toBeLessThanOrEqual(0.25);
  const place = es.segments.find((s) => /acordarme/i.test(s.text));    // said from 7.4 s on
  expect(place && place.start).toBeGreaterThan(5);
  const en = await callWithFile(page, 'transcribe', 'audio/voice note.webm', { duration: 4, mime: 'audio/webm' });
  expect(en.language).toBe('en');
  expect(wer(SPEECH_TEXT, en.text)).toBeLessThanOrEqual(0.1);
  expect((await call(page, 'debug')).speech).toMatchObject({ alive: true, loaded: 'moonshine-base' });
  expect(log.requests.external()).toEqual([]);
});
});

// ------------------------------------------------------------------ an update from the version before Moonshine
test.describe('speech helpers installed before Moonshine', () => {
  test.describe.configure({ mode: 'serial' });
  const SPEECH = [MODEL, MULTI, ...MOONSHINE];
  const ENCODER = 'onnx/encoder_model_fp16.onnx';
  const OLD_ENCODER = 'onnx/encoder_model_quantized.onnx';            // whisper-base had this one before
  const filesOf = (id) => CATALOG.models.find((m) => m.id === id).files;
  let env; let context; let page; let log;
  test.beforeAll(async ({ browser }) => {
    test.setTimeout(10 * 60000);
    await ensureModels(SPEECH);
    env = await setup({ models: SPEECH });
    addSpanish(env);
    cpSync(path.join(ROOT, 'tests/web/engine/fixtures'), path.join(env.dist, 'app/__p07__'), { recursive: true });   // the whole engine
    context = await browser.newContext();
    await context.addInitScript(() => { window.__SIFT_TEST__ = {}; });  // the real app with the read-only _query
    page = await context.newPage();
    log = await openHarness(page, env);
  });
  test.afterAll(async () => { if (context) await context.close(); if (env) await env.close(); });

  /** Put model files where the downloader of the earlier version left them. */
  const seed = async (id, names) => { await copyModel(id, names); await quiet(); };
  /** Chromium may still send a second request for a file just copied (seen 1 to 50 ms later, before Sift started): let it arrive before counting. */
  const quiet = async () => { for (let n = -1; n !== env.srv.log.length;) { n = env.srv.log.length; await new Promise((ok) => { setTimeout(ok, 1000); }); } };
  const copyModel = (id, names) => page.evaluate(async ([base, files]) => {
    const cache = await caches.open('sift-models-v1');
    for (const name of files) {
      const url = new URL(name, base).href;
      const res = await fetch(url, { headers: { 'X-Sift-Model-Download': '1' } });
      if (!res.ok) throw new Error(`${name}: HTTP ${res.status}`);
      await cache.put(url, new Response(await res.blob()));
    }
  }, [`${env.srv.appUrl}models/${id}/`, names]);
  const start = async () => {
    await page.goto(`${env.srv.appUrl}__p07__/harness.html`);
    await page.waitForFunction(() => window.__p07ready === true);
    await page.evaluate(async () => { await window.__p07.start({}); await window.__p07.info(); });   // the real stages and models
  };
  const add = (folder, name, fixture) => page.evaluate(async ([dir, n, rel]) => {
    const p = window.__p07;
    const res = await fetch(new URL(`__p09__/fx/${rel.split('/').map(encodeURIComponent).join('/')}`, p.base).href);
    if (!res.ok) throw new Error(`${rel}: HTTP ${res.status}`);
    await p.engine.addRoot({ source: 'handle', handle: await p.tree(dir, { [n]: await res.blob() }) });
  }, [folder, name, fixture]);
  // in the harness and in the real app alike
  const engine = (method, ...args) => page.evaluate(([m, a]) => (window.__p07 ? window.__p07.engine : globalThis.__sift.engine)[m](...a), [method, args]);
  const q = (sql) => page.evaluate((x) => (window.__p07 ? window.__p07.q(x) : globalThis.__sift.engine._call('_query', [x])), sql);
  const task = async (name) => (await q(`SELECT t.state, t.error FROM tasks t JOIN files f ON f.id = t.file_id WHERE t.stage = 'speech' AND f.name = '${name}'`))[0] || null;
  const transcript = async (name) => ((await q(`SELECT d.transcript AS t FROM doc_text d JOIN files f ON f.id = d.file_id WHERE f.name = '${name}'`))[0] || {}).t || '';
  const hits = async (text) => (await engine('search', text, { mode: 'submit' })).hits.map((h) => h.name);
  const models = async () => Object.fromEntries((await engine('listModels')).filter((m) => SPEECH.includes(m.id)).map((m) => [m.id, m]));
  /** Speech model files this server sent since `from`. */
  const sent = (from) => env.srv.log.slice(from).filter((r) => r.method === 'GET').map((r) => decodeURIComponent(r.url))
    .map((u) => u.replace(/^.*\/app\/models\//, '')).filter((u) => SPEECH.some((id) => u.startsWith(`${id}/`)));

  test('only whisper-tiny.en: still listed and ready, reads new recordings, nothing is fetched', async () => {
    test.setTimeout(5 * 60000);
    await seed(MODEL, filesOf(MODEL).map((f) => f.name));
    const from = env.srv.log.length;
    const seeded = Date.now();
    await start();
    await expect.poll(async () => ((await models())[MODEL] || {}).state, { timeout: 60000 }).toBe('ready');
    await add('Before', 'New Recording 7.webm', 'audio/voice note.webm');
    await expect.poll(() => task('New Recording 7.webm'), { timeout: 120000 }).toEqual({ state: 2, error: null });
    await expect.poll(() => hits('said:passport'), { timeout: 20000 }).toEqual(['New Recording 7.webm']);
    expect(wer(SPEECH_TEXT, await transcript('New Recording 7.webm'))).toBeLessThanOrEqual(0.25);
    const m = await models();
    expect(m[MODEL]).toMatchObject({ state: 'ready', role: 'legacy', downloadBytes: 0 });
    expect(m['moonshine-base']).toMatchObject({ state: 'absent', role: 'primary' });       // offered, not fetched on its own
    expect(m['silero-vad']).toMatchObject({ state: 'absent', role: 'primary' });
    // who asked, when it was not this test: the time after the copies were in place, the page or worker, the header
    const extra = env.srv.log.slice(from).filter((r) => r.url.includes('/app/models/')).map((r) => ({ ...r, at: r.at - seeded }));
    if (extra.length) console.log(`model requests after the copies: ${JSON.stringify(extra)}`);
    expect(sent(from)).toEqual([]);
    expect(await page.evaluate((ids) => window.__p07.events.filter((e) => e.type === 'models' && ids.includes(e.data.id) && e.data.state === 'downloading').length, SPEECH)).toBe(0);
    expect(log.requests.external()).toEqual([]);
  });

  test('only the old whisper-base: new recordings wait for an offered download, no error, old transcripts stay', async () => {
    test.setTimeout(6 * 60000);
    const before = await transcript('New Recording 7.webm');
    expect(before).toMatch(/passport/i);
    // whisper-base as the first release installed it: the q8 encoder (its bytes play no part) and no fp16 one
    await seed(MULTI, filesOf(MULTI).map((f) => f.name).filter((n) => n !== ENCODER));
    await page.evaluate(async ([base, gone, old]) => {
      const cache = await caches.open('sift-models-v1');
      for (const r of await cache.keys()) if (r.url.includes(`/models/${gone}/`)) await cache.delete(r);
      await cache.put(new URL(old, base).href, new Response('q8'));
    }, [`${env.srv.appUrl}models/${MULTI}/`, MODEL, OLD_ENCODER]);
    const from = env.srv.log.length;
    await start();
    await add('After', 'New Recording 8.webm', SPANISH);
    await expect.poll(() => task('New Recording 8.webm'), { timeout: 60000 }).toEqual({ state: 5, error: 'needs_model:moonshine-base' });
    const encoder = filesOf(MULTI).find((f) => f.name === ENCODER).bytes;
    let m = await models();
    expect(m[MODEL]).toBeUndefined();                                  // gone and no longer offered
    expect(m[MULTI]).toMatchObject({ state: 'absent', role: 'optional', downloadBytes: encoder });       // only what is missing
    expect(m['moonshine-base']).toMatchObject({ state: 'absent', role: 'primary', bundle: true });
    const { queue } = await engine('status');
    expect(queue.blockedByReason).toMatchObject({ 'needs_model:moonshine-base': 1 });
    expect(queue.failedByReason).toEqual({});
    expect(sent(from)).toEqual([]);
    expect(await transcript('New Recording 7.webm')).toBe(before);
    expect(await hits('said:passport')).toEqual(['New Recording 7.webm']);

    // the real app says what is missing and offers it
    await page.goto(env.srv.appUrl);
    await page.waitForFunction(() => globalThis.__sift && globalThis.__sift.ready === true && globalThis.__sift.engine.info, null, { timeout: 60000 });
    await page.evaluate(() => globalThis.__sift.store.set({ sheet: 'activity', sheetArgs: {} }));
    const row = page.locator('[data-row="speech"]');
    await expect(row).toContainText('needs the speech model', { timeout: 30000 });
    await expect(row.locator('[data-act="download"]')).toHaveText(/^Download \d+ MB$/);
    await expect(page.locator('[data-row="failed"]')).toHaveCount(0);

    // fetching whisper-base brings the one missing file, and the recording is read
    await engine('downloadModels', [MULTI]);
    await expect.poll(async () => ((await models())[MULTI] || {}).state, { timeout: 60000 }).toBe('ready');
    await expect.poll(() => task('New Recording 8.webm'), { timeout: 120000 }).toEqual({ state: 2, error: null });
    expect(sent(from)).toEqual([`${MULTI}/${ENCODER}`]);
    await expect.poll(() => hits('said:acordarme'), { timeout: 20000 }).toEqual(['New Recording 8.webm']);
    expect(await transcript('New Recording 7.webm')).toBe(before);
    m = await models();
    expect(m['moonshine-base'].state).toBe('absent');
    expect(log.requests.external()).toEqual([]);
  });
});
