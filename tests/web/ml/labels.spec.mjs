// Photo labels with the real TinyCLIP-39M (docs/SPEC.md §7.1 labels, §10.7; docs/V2-PLAN.md §5.3): the helper downloads
// in-app, the text tower makes the label table once, the vision tower labels pictures through transformers.js on the
// shared ORT wasm, and the labels stage returns canonical labels plus the image vector. Owner: P09; v2: W2-PHOTOS.
// "Only one model-heavy worker (speech, ml) alive at a time" runs in units.test.mjs with fake workers.
import { test, expect } from 'playwright/test';
import { setup, openHarness, call, callWithFile, ensureModels } from './_setup.mjs';

const CLIP = 'tinyclip-39m';
let env; let context; let page; let log;
test.describe.configure({ mode: 'serial' });
test.beforeAll(async ({ browser }) => {
  test.setTimeout(10 * 60000);
  await ensureModels([CLIP]);
  env = await setup({ models: [CLIP] });
  context = await browser.newContext();
  page = await context.newPage();
  log = await openHarness(page, env);
});
test.afterAll(async () => { if (context) await context.close(); if (env) await env.close(); });

const labelsOf = async (rel) => (await callWithFile(page, 'labelsFile', rel)).labels;
const tableKeys = () => page.evaluate(() => new Promise((resolve, reject) => {
  const r = indexedDB.open('sift', 1);
  r.onupgradeneeded = () => { for (const s of ['handles', 'backup']) r.result.createObjectStore(s); };
  r.onerror = () => reject(r.error);
  r.onsuccess = () => {
    const q = r.result.transaction('backup').objectStore('backup').getAllKeys();
    q.onsuccess = () => { r.result.close(); resolve(q.result.filter((k) => String(k).startsWith('clip-labels:'))); };
  };
}));

test('labels() is E_UNSUPPORTED until the helper is installed; the helper is offered with its real size', async () => {
  await call(page, 'configure', {});
  const m = (await call(page, 'ready')).find((x) => x.id === CLIP);
  expect(m).toMatchObject({ state: 'absent', label: 'Photo search', feature: 'photos', bundle: true });
  expect(m.bytes).toBeGreaterThan(80e6);
  expect(m.downloadBytes).toBeGreaterThan(m.bytes);                 // with the ML runtime
  const err = await callWithFile(page, 'labelsFile', 'clip/IMG_2201.jpg').catch((e) => String(e));
  expect(String(err)).toMatch(/not installed/);
  expect((await call(page, 'debug')).ml.spawned).toBe(0);
});

test('TinyCLIP labels photos and drawn pictures; the label table is made once and kept', async () => {
  test.setTimeout(6 * 60000);
  await call(page, 'download', [CLIP]);
  expect(await call(page, 'isReady', CLIP)).toBe(true);
  for (const [file, label] of [['IMG_2201', 'dog'], ['IMG_2202', 'cat'], ['IMG_2203', 'receipt'], ['IMG_2204', 'mountain'], ['IMG_2205', 'beach'], ['IMG_2206', 'coffee']]) {
    const l = await labelsOf(`clip/${file}.jpg`);
    console.log(`[labels] ${file}: ${l.slice(0, 3).map((x) => `${x.label} ${x.confidence}`).join(', ')}`);
    expect(l[0].label, file).toBe(label);
    expect(l[0].confidence, file).toBeGreaterThanOrEqual(0.6);      // what core/categories and tag suggestions act on
    for (let i = 1; i < l.length; i++) expect(l[i].confidence).toBeLessThanOrEqual(l[i - 1].confidence);
  }
  for (const k of ['chart', 'sunset']) {               // not the drawn barcode: TinyCLIP takes it for a spreadsheet
    await page.evaluate((kind) => window.__p09.picture(kind), k);
    const l = await labelsOf(`${k}.png`);
    console.log(`[labels] ${k}: ${l.slice(0, 3).map((x) => `${x.label} ${x.confidence}`).join(', ')}`);
    expect(l.slice(0, 3).map((x) => x.label), k).toContain(k);
  }
  const shot = await labelsOf('Screenshots/Screenshot 2024-07-09 at 16.42.10.png');
  expect(shot[0].label).toBe('screenshot');
  const d = await call(page, 'debug');
  expect(d).toMatchObject({ tablesMade: 1, clipText: { alive: true, spawned: 1 }, ml: { alive: true, spawned: 1 }, speech: { alive: false } });
  expect(await tableKeys()).toHaveLength(1);

  // the next session takes the table from IndexedDB: the text tower is not even started
  await call(page, 'configure', {});
  await call(page, 'ready');
  expect((await labelsOf('clip/IMG_2201.jpg'))[0].label).toBe('dog');
  expect(await call(page, 'debug')).toMatchObject({ tablesMade: 0, clipText: { spawned: 0 } });
  expect(log.requests.external()).toEqual([]);
});

test('the labels stage: canonical labels >= 0.3 and one float16 image vector; removing the helper blocks it again', async () => {
  test.setTimeout(3 * 60000);
  const row = { id: 9, kind: 'image', ext: 'jpg', name: 'IMG_2201.jpg', width: 768, height: 512, sensitivity: 0, status: 'ok' };
  const run = () => page.evaluate(async (r) => {
    const st = await window.__p09.call('runStage', 'labels', r, await window.__p09.file('clip/IMG_2201.jpg'), null, {});
    const e = (st.result.embeddings || [])[0];
    return { ...st, result: { ...st.result, embeddings: undefined }, vectors: (st.result.embeddings || []).length, vector: e && { ...e, vec: e.vec.byteLength } };
  }, row);
  const st = await run();
  expect(st.applies).toBe(true);
  expect(st.priority).toBe(3);
  expect(st.result.labels[0].label).toBe('dog');
  for (const l of st.result.labels) expect(l.confidence).toBeGreaterThanOrEqual(0.3);
  expect(st.vectors).toBe(1);
  expect(st.vector).toEqual({ col: 'image', charStart: 0, charEnd: 0, model: 'tinyclip-39m@3db5c5bb', vec: 1024 });
  await call(page, 'removeModel', CLIP);
  expect((await run()).result.blocked).toBe('needs_model:tinyclip-39m');
  await expect.poll(tableKeys).toEqual([]);
  expect((await call(page, 'debug')).clipText.alive).toBe(false);
});
