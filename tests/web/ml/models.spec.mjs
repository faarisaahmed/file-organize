// P09 model fetcher (docs/SPEC.md §10.7, §10.9, §14.1 P09): hashes every file while streaming and refuses a
// mismatch (nothing cached), re-verifies installed models at start and again before a worker loads them (a tampered
// cache entry deletes the model), cancel/remove, the quota check, 'bundle', and the SW model rule. A tampered server
// copy of one whisper file stands in for a compromised or truncated download.
import { test, expect } from 'playwright/test';
import { setup, openHarness, call, callWithFile, modelAvailable } from './_setup.mjs';

const MODEL = 'whisper-tiny.en';
let env; let context; let page;
test.describe.configure({ mode: 'serial' });
test.skip(!modelAvailable(MODEL), `${MODEL} is not in the model cache`);
test.beforeAll(async ({ browser }) => {
  test.setTimeout(120000);
  env = await setup({ models: [MODEL, 'whisper-base'], tamper: { id: 'whisper-base', name: 'config.json' } });
  context = await browser.newContext();
  page = await context.newPage();
  await openHarness(page, env);
});
test.afterAll(async () => { if (context) await context.close(); if (env) await env.close(); });

const state = async (id) => (await call(page, 'listModels')).find((m) => m.id === id);
const keysOf = async (id) => (await call(page, 'cacheKeys')).filter((k) => k.includes(`/models/${id}/`));

test('a file whose bytes do not match the pinned SHA-256 is refused: failed E_HASH_MISMATCH, never cached', async () => {
  test.setTimeout(180000);
  await call(page, 'configure', {});
  await call(page, 'ready');
  const err = await call(page, 'download', ['whisper-base']).catch((e) => String(e));
  expect(String(err)).toMatch(/didn.t match/);
  const s = await state('whisper-base');
  expect(s).toMatchObject({ state: 'failed', error: 'E_HASH_MISMATCH' });
  const keys = await keysOf('whisper-base');
  expect(keys.some((k) => k.endsWith('/config.json'))).toBe(false);
  expect(await call(page, 'isReady', 'whisper-base')).toBe(false);
});

test('quota check before downloading (E_QUOTA), then cancel and remove', async () => {
  test.setTimeout(180000);
  await call(page, 'configure', { fakeQuota: 1000000 });
  await call(page, 'ready');
  const q = await call(page, 'startDownload', [MODEL]).catch((e) => String(e));
  expect(String(q)).toMatch(/not enough free space/);
  expect(await state(MODEL)).toMatchObject({ state: 'absent' });
  await call(page, 'configure', {});
  await call(page, 'ready');
  await call(page, 'startDownload', [MODEL]);
  await call(page, 'cancelDownload', MODEL);
  await page.waitForFunction(async () => (await window.__p09.call('listModels')).find((m) => m.id === 'whisper-tiny.en').state === 'absent');
  expect(await call(page, 'isReady', MODEL)).toBe(false);
  // full download, then remove: files leave the cache, state absent, the SW refuses the URL again
  await call(page, 'download', [MODEL]);
  expect((await keysOf(MODEL)).length).toBe(7);
  await call(page, 'removeModel', MODEL);
  expect(await state(MODEL)).toMatchObject({ state: 'absent' });
  expect((await keysOf(MODEL)).length).toBe(0);
  expect(await call(page, 'fetchStatus', `../models/${MODEL}/config.json`)).toBe(403);
});

test('installed models are re-verified at start and before each worker load', async () => {
  test.setTimeout(240000);
  await call(page, 'configure', {});
  await call(page, 'ready');
  await call(page, 'download', [MODEL]);
  // another page of the origin replaces a cached file: the next session drops the model
  expect(await call(page, 'cacheTamper', `../models/${MODEL}/tokenizer.json`)).toBe(true);
  await call(page, 'configure', {});
  await call(page, 'ready');
  expect(await state(MODEL)).toMatchObject({ state: 'absent' });
  expect((await keysOf(MODEL)).length).toBe(0);
  // reinstall; tamper while ready: the load-time re-hash catches it before whisper runs
  await call(page, 'download', [MODEL]);
  expect(await call(page, 'cacheTamper', `../models/${MODEL}/onnx/encoder_model_quantized.onnx`)).toBe(true);
  const e = await callWithFile(page, 'transcribe', 'audio/voice note.webm', { duration: 4 }).catch((x) => String(x));
  expect(String(e)).toMatch(/failed verification/);
  expect(await state(MODEL)).toMatchObject({ state: 'absent' });
  expect((await call(page, 'debug')).speech.spawned).toBe(0);
});

test("'bundle' expands to the listed bundle:true models; unknown ids are refused", async () => {
  test.setTimeout(240000);
  await call(page, 'configure', {});
  await call(page, 'ready');
  const bad = await call(page, 'download', ['nope']).catch((e) => String(e));
  expect(String(bad)).toMatch(/unknown model/);
  await call(page, 'download', ['bundle']);
  // bundle:true = whisper-tiny.en + mobileclip-s0; mobileclip is publish:false and not served here, so not listed
  expect(await state(MODEL)).toMatchObject({ state: 'ready' });
  expect(await state('mobileclip-s0')).toBeUndefined();
  expect(await state('whisper-base')).toMatchObject({ state: 'absent' });   // bundle:false: untouched
});
