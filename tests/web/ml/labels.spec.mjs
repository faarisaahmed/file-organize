// P09 photo labels (docs/SPEC.md §7.1 labels, §10.7, §14.1 P09): the optional MobileCLIP-S0 (publish:false, listed
// only because this local build serves it) downloads in-app, labels test pictures through transformers.js on the
// shared ORT wasm, the labels stage keeps canonical labels >= minIndexConfidence. The §14.1 "only one model-heavy
// worker (speech, ml) alive at a time" check lives in tests/web/ml/units.test.mjs (fake workers behind the real
// MlClient), so it runs in CI without MobileCLIP, which only tools/gen_clip_labels.mjs --with-model produces.
import { test, expect } from 'playwright/test';
import { setup, openHarness, call, callWithFile, modelAvailable } from './_setup.mjs';

const CLIP = 'mobileclip-s0';
let env; let context; let page; let log;
test.describe.configure({ mode: 'serial' });
test.skip(!modelAvailable(CLIP), 'MobileCLIP-S0 is not in the model cache (node tools/gen_clip_labels.mjs --with-model)');
test.beforeAll(async ({ browser }) => {
  test.setTimeout(120000);
  env = await setup({ models: [CLIP] });
  context = await browser.newContext();
  page = await context.newPage();
  log = await openHarness(page, env);
});
test.afterAll(async () => { if (context) await context.close(); if (env) await env.close(); });

const labelsOf = (page, rel) => page.evaluate((r) => window.__p09.withFile('labelsFile', r), rel);

test('labels() is E_UNSUPPORTED until installed; publish:false model listed when served (local build)', async () => {
  await call(page, 'configure', {});
  const list = await call(page, 'ready');
  const m = list.find((x) => x.id === CLIP);
  expect(m).toMatchObject({ state: 'absent' });
  const err = await callWithFile(page, 'labelsFile', 'photos/IMG_4821.jpg').catch((e) => String(e));
  expect(String(err)).toMatch(/not installed/);
  // includeUnpublished:false hides it (GitHub Pages: the files are never deployed)
  await call(page, 'configure', { includeUnpublished: false });
  expect((await call(page, 'ready')).find((x) => x.id === CLIP)).toBeUndefined();
});

test('MobileCLIP-S0 labels synthetic pictures sensibly; the labels stage output', async () => {
  test.setTimeout(240000);
  await call(page, 'configure', {});
  await call(page, 'ready');
  await call(page, 'download', [CLIP]);
  expect(await call(page, 'isReady', CLIP)).toBe(true);
  for (const k of ['chart', 'barcode', 'sunset']) await page.evaluate((kind) => window.__p09.picture(kind), k);
  const top3 = async (rel) => (await labelsOf(page, rel)).slice(0, 3).map((l) => l.label);
  expect(await top3('chart.png')).toContain('chart');
  expect(await top3('barcode.png')).toContain('barcode');
  expect(await top3('sunset.png')).toContain('sunset');
  const shot = await labelsOf(page, 'Screenshots/Screenshot 2024-05-01 at 10.00.00.png');
  expect(shot.length).toBeLessThanOrEqual(8);
  const sum = shot.reduce((n, l) => n + l.confidence, 0);
  expect(sum).toBeLessThanOrEqual(1.001);
  for (let i = 1; i < shot.length; i++) expect(shot[i].confidence).toBeLessThanOrEqual(shot[i - 1].confidence);
  const st = await page.evaluate(async () => {
    const f = await window.__p09.file('chart.png');
    return window.__p09.call('runStage', 'labels', { id: 9, kind: 'image', ext: 'png', name: 'chart.png', width: 640, height: 480, sensitivity: 0, status: 'ok' }, f, null, {});
  });
  expect(st.applies).toBe(true);
  expect(st.priority).toBe(3);
  expect(st.result.labels.length).toBeGreaterThan(0);
  for (const l of st.result.labels) { expect(l.source).toBe('mobileclip'); expect(l.confidence).toBeGreaterThanOrEqual(0.3); }
  expect(st.result.labels[0].label).toBe('chart');
  expect(log.requests.external()).toEqual([]);
});
