// P09 models + speech (docs/SPEC.md §7.1 speech, §10.7, §14.1 P09): the in-app downloader fetches whisper-tiny.en
// from this origin through the service worker's model rule, hashes it, caches it in sift-models-v1; whisper then
// transcribes the `say` fixture (WER <= 25%), still works with the network fully blocked, long audio runs in 30 s
// windows through mediabunny + WebCodecs, cancel is instant, and no request leaves the origin.
import { test, expect } from 'playwright/test';
import { setup, openHarness, call, callWithFile, modelAvailable, wer, SPEECH_TEXT } from './_setup.mjs';

const MODEL = 'whisper-tiny.en';
let env; let context; let page; let log;
test.describe.configure({ mode: 'serial' });
// one browser context for the whole file: the model cache (sift-models-v1) must survive from test to test
test.beforeAll(async ({ browser }) => {
  test.setTimeout(120000);
  env = await setup({ models: [MODEL] });
  context = await browser.newContext();
  page = await context.newPage();
  log = await openHarness(page, env);
});
test.afterAll(async () => { if (context) await context.close(); if (env) await env.close(); });
// every test starts a fresh MlClient (as a new session would: installed models are re-verified on start)
const fresh = async () => { await call(page, 'configure', {}); await page.evaluate(() => { window.__p09.decodeAudioCalls = 0; }); };
test.skip(!modelAvailable(MODEL), `${MODEL} is not in the model cache (run node tools/build-site.mjs --models once)`);

test('download whisper-tiny.en in-app: states, hashes, cache, SW model rule', async () => {
  test.setTimeout(180000);
  await fresh();
  const { requests } = log;
  // before: a model URL that is not cached is refused by the service worker without the download header
  expect(await call(page, 'fetchStatus', `../models/${MODEL}/config.json`)).toBe(403);
  const before = await call(page, 'ready');
  const m0 = before.find((m) => m.id === MODEL);
  expect(m0).toMatchObject({ state: 'absent', bundle: true });
  expect(m0.downloadBytes).toBeGreaterThan(m0.bytes);       // + the lazy ORT wasm, fetched in the same flow
  expect(before.find((m) => m.id === 'mobileclip-s0')).toBeUndefined();   // publish:false, not served here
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
