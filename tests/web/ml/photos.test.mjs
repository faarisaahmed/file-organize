// Photo search without a browser (docs/V2-PLAN.md §5.3, §7.5): the pure TinyCLIP helpers, the label table's cache in the
// MlClient (fake workers) and the visual provider over a fake database. Owner: W2-PHOTOS.
// The real model runs in photos.spec.mjs and labels.spec.mjs.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const mod = (p) => import(path.join(ROOT, 'site/app', p));
const json = (p) => JSON.parse(readFileSync(path.join(ROOT, 'site/app', p), 'utf8'));
const clip = await mod('engine/web/ml/clip.js');
const { toF16 } = await mod('engine/core/embed.js');
const { createVisualProvider } = await mod('engine/web/providers/visual.js');
const { DIM, CLIP_MODEL, CLIP_TAG } = clip;

/** A unit vector from {axis: weight}. */
const vec = (w) => { const v = new Float32Array(DIM); for (const [i, x] of Object.entries(w)) v[i] = x; return clip.normalizeRows(v, DIM); };
const tableOf = (rows) => ({ model: CLIP_TAG, dim: DIM, labels: rows.map((r) => r.label), emb: Float32Array.from(rows.flatMap((_, i) => [...vec({ [i]: 1 })])) });

test('the model tag is the pinned revision of models-web.json; nothing of MobileCLIP is left in the catalogue', () => {
  const doc = json('shared/models-web.json');
  const m = doc.models.find((x) => x.id === CLIP_MODEL);
  assert.equal(`${m.id}@${m.base.match(/resolve\/([0-9a-f]{40})\//)[1].slice(0, 8)}`, CLIP_TAG);
  assert.equal(m.bundle, true);
  assert.equal(m.label, 'Photo search');
  assert.doesNotMatch(JSON.stringify(doc), /mobileclip/i);
});

test('label table: every prompt has a canonical label; the key follows the prompts; a damaged table is refused', () => {
  const labels = json('shared/labels.json');
  const rows = clip.promptRows(labels);
  assert.ok(rows.length > 150);
  for (const r of rows) assert.ok(labels.canonical[r.label], r.prompt);
  assert.ok(clip.tableKey(rows).startsWith(`clip-labels:${CLIP_TAG}:`));
  assert.notEqual(clip.tableKey(rows), clip.tableKey(rows.slice(1)));
  const small = rows.slice(0, 3);
  const t = tableOf(small);
  assert.equal(clip.validTable(t, small), true);
  assert.equal(clip.validTable(t, rows), false);
  assert.equal(clip.validTable({ ...t, model: 'other@1' }, small), false);
  assert.equal(clip.validTable({ ...t, emb: new Float32Array(3 * DIM) }, small), false);
  assert.equal(clip.validTable(null, small), false);
});

test('rank: prompts of one label add up, an invoice is a document too, a weak best match is never confident', () => {
  const two = clip.rank([0.30, 0.29, 0.10], ['people', 'people', 'dog'], 8);
  assert.equal(two[0].label, 'people');
  assert.ok(two[0].confidence > 0.99);
  const inv = Object.fromEntries(clip.rank([0.29, 0.27, 0.12], ['invoice', 'document', 'dog']).map((l) => [l.label, l.confidence]));
  assert.ok(inv.invoice >= 0.6 && inv.document >= 0.95 && inv.document <= 1, JSON.stringify(inv));
  assert.ok(clip.rank([0.18, 0.05], ['dog', 'cat'])[0].confidence < 0.3);
});

test('preprocessing: shortest edge to 224, centred crop, CLIP normalisation', () => {
  const pre = { crop_size: { width: 224, height: 224 }, size: { shortest_edge: 224 }, do_normalize: true, do_rescale: true, rescale_factor: 1 / 255,
    image_mean: [0.5, 0.25, 0], image_std: [0.5, 0.25, 1] };
  assert.deepEqual(clip.cropPlan(448, 896, pre), { crop: 224, w: 224, h: 448, x: 0, y: -112 });
  const x = clip.toPixelValues(Uint8ClampedArray.from([255, 0, 51, 255]), 1, pre);
  assert.deepEqual([...x].map((v) => Math.round(v * 1000) / 1000), [1, -1, 0.2]);
});

test('vector index: replace, delete, growth; the floor and the "a prompt explains it better" rule', () => {
  const ix = clip.createVectorIndex();
  for (let i = 1; i <= 600; i++) ix.set(i, vec({ [i % 500]: 1 }));
  assert.equal(ix.size, 600);
  const s = ix.search(vec({ 7: 1 }), null);
  assert.deepEqual(s.map((h) => h.id), [7, 507]);
  assert.ok(Math.abs(s[0].score - 1) < 0.01);
  ix.set(507, vec({ 9: 1 }));
  ix.delete(7);
  assert.deepEqual(ix.search(vec({ 7: 1 }), null), []);
  assert.deepEqual(ix.search(vec({ 9: 1 }), null).map((h) => h.id), [9, 507, 509]);
  assert.equal(ix.size, 599);
  assert.equal(ix.set(1, new Float32Array(3)), false);
  // the picture is mostly prompt 0: a query that shares a little with it does not find it, prompt 0 itself does
  const one = clip.createVectorIndex();
  one.set(1, vec({ 0: 1, 40: 0.4 }));
  const table = tableOf([{ label: 'receipt' }]);
  assert.deepEqual(one.search(vec({ 40: 1 }), table), []);
  assert.equal(one.search(vec({ 40: 1 }), null).length, 1);
  assert.equal(one.search(vec({ 0: 1 }), table).length, 1);
});

test('describes: file names, numbers and single letters are not looked for in pictures', () => {
  for (const q of ['dog on a beach', 'IMG_4821 receipt', '海', 'été']) assert.equal(clip.describes(q), true, q);
  for (const q of ['IMG_4821', '2024', 'a', '', null]) assert.equal(clip.describes(q), false, String(q));
});

test('ORT threads: at most 4, one core left free, 1 without cross-origin isolation', async () => {
  const { threadCount } = await mod('engine/web/ml/tf.js');
  assert.deepEqual([1, 2, 3, 8, undefined].map((cores) => threadCount({ isolated: true, cores: cores ?? null })), [1, 1, 2, 4, 3]);
  assert.equal(threadCount({ isolated: false, cores: 8 }), 1);
});

// ------------------------------------------------------------------ provider
function setup({ installed = true } = {}) {
  const rows = new Map();                       // file id -> unit vector
  const on = { modelReady: [], models: [] };
  const st = { ready: installed, embeds: 0, changes: 0 };
  const text = { 'dog on a beach': vec({ 1: 1 }), 'grey cat': vec({ 2: 1 }) };
  const ctx = {
    db: { all: (sql, p) => {
      assert.equal(p[0], CLIP_TAG);
      const ids = [...rows.keys()].sort((a, b) => a - b);
      const want = /IN \(/.test(sql) ? ids.filter((i) => p.slice(1).includes(i)) : ids.filter((i) => i > p[1]).slice(0, p[2]);
      return want.map((id) => ({ file_id: id, vec: toF16(rows.get(id)) }));
    } },
    models: { isReady: (id) => id === CLIP_MODEL && st.ready },
    ml: {
      on: (t, fn) => { on[t].push(fn); return () => { on[t] = on[t].filter((f) => f !== fn); }; },
      embedText: async (texts) => { st.embeds++; return texts.map(() => text[texts[0]] || vec({ 400: 1 })); },
      labelTable: async () => tableOf([{ label: 'receipt' }]),
    },
    capabilitiesChanged: () => { st.changes++; },
  };
  return { ctx, rows, st, fire: (t, v) => on[t].forEach((f) => f(v)), on };
}
const find = (p, text) => p.candidates(text, { text, terms: [], chips: [] });

test('provider: off without the helper, on when it is ready, off when it is removed', async () => {
  const s = setup({ installed: false });
  const p = createVisualProvider();
  assert.equal(p.stub, undefined);
  assert.deepEqual(p.models, [{ id: CLIP_MODEL, role: 'primary' }]);
  s.rows.set(5, vec({ 1: 1 }));
  await p.init(s.ctx);
  assert.equal(p.capabilities.imageSearch, false);
  assert.equal(p.cold(), false);
  await p.warm();
  assert.deepEqual(await find(p, 'dog on a beach'), []);
  assert.equal(s.st.embeds, 0);
  s.st.ready = true;
  s.fire('modelReady', 'whisper-tiny.en');
  assert.equal(p.capabilities.imageSearch, false);
  s.fire('modelReady', CLIP_MODEL);
  assert.equal(p.capabilities.imageSearch, true);
  assert.equal(p.cold(), true);                               // installed, still to load
  assert.equal(s.st.changes, 1);
  const [hit] = await find(p, 'dog on a beach');
  assert.deepEqual({ ...hit, score: Math.round(hit.score) }, { id: 5, score: 1, col: 'image', charStart: 0, charEnd: 0 });
  assert.equal(p.cold(), false);                              // the text tower has answered
  s.st.ready = false;
  s.fire('models', { id: CLIP_MODEL, state: 'absent' });
  assert.equal(p.capabilities.imageSearch, false);
  assert.deepEqual(await find(p, 'dog on a beach'), []);
  await p.close();
  assert.deepEqual(s.on, { modelReady: [], models: [] });
});

test('provider: follows the library (added, changed, removed), repeats a query without the model', async () => {
  const s = setup();
  for (let i = 1; i <= 1200; i++) s.rows.set(i, vec({ 100: 1 }));      // three pages
  const p = createVisualProvider();
  await p.init(s.ctx);
  assert.equal(p.capabilities.imageSearch, true);
  assert.deepEqual(await find(p, 'dog on a beach'), []);
  assert.equal(p._debug().vectors, 1200);
  s.rows.set(1300, vec({ 1: 1 }));
  s.rows.set(7, vec({ 1: 1, 3: 0.5 }));
  p.onLibrary([1300, 7, 9999]);
  assert.deepEqual((await find(p, 'dog on a beach')).map((h) => h.id), [1300, 7]);
  s.rows.delete(1300);
  p.onLibrary([1300]);
  assert.deepEqual((await find(p, 'Dog on a beach')).map((h) => h.id), [7]);
  assert.equal(s.st.embeds, 1);
  for (const q of ['IMG_4821', '"dog on a beach"', 'dog on a -beach', 'dog OR beach']) assert.deepEqual(await find(p, q), [], q);
  assert.equal(s.st.embeds, 1);
  await p.close();
});

// ------------------------------------------------------------------ the label table's cache (real MlClient)
test('MlClient.labelTable: made once with the text tower, kept, reused by the next session, dropped with the model', async () => {
  const { createMlClient } = await mod('engine/web/ml/client.js');
  const { createRpc } = await mod('engine/rpc.js');
  const { createHash } = await import('node:crypto');
  const labelsDoc = { mobileclip: Object.fromEntries(Array.from({ length: 40 }, (_, i) => [`a thing ${i}`, `thing${i}`])) };
  let embeds = 0;
  const spawnWorker = (url, o) => {
    assert.equal(o.name, 'sift-clip-text');
    const { port1, port2 } = new MessageChannel();
    createRpc(port2, { load: async () => ({ dim: DIM }), embed: async ([texts]) => { embeds++; return { dim: DIM, vecs: Float32Array.from(texts.flatMap((_, i) => [...vec({ [i]: 1 })])) }; } });
    port1.terminate = () => { port1.close(); port2.close(); };
    return port1;
  };
  const cacheStore = new Map();
  const caches = { open: async () => ({ match: async (u) => { const b = cacheStore.get(String(u)); return b && new Response(b); }, put: async (u, r) => { cacheStore.set(String(u), await r.arrayBuffer()); }, delete: async (u) => cacheStore.delete(String(u)) }),
    match: async () => new Response('runtime') };
  const body = Buffer.from('weights');
  const catalog = [{ id: CLIP_MODEL, label: 'Photo search', publish: true, complete: true, bytes: body.length, files: [{ name: 'm.bin', bytes: body.length, sha256: createHash('sha256').update(body).digest('hex') }] }];
  const kept = new Map();
  const tableCache = { get: async (k) => kept.get(k) || null, put: async (k, t) => { kept.clear(); kept.set(k, t); }, clear: async () => { kept.clear(); } };
  const make = async () => {
    const ml = createMlClient({ spawnWorker, caches, catalog, tableCache, labelsDoc, webkit: false, idleMs: 0, ocrWorkers: 1, base: 'https://x.test/app/',
      storage: { estimate: async () => ({ quota: 1e12, usage: 0 }) }, fetch: async (u) => new Response(String(u).endsWith('manifest.json') ? '{"files":[]}' : body) });
    await ml.ready();
    return ml;
  };
  const a = await make();
  await assert.rejects(a.labelTable(), (e) => e.code === 'E_UNSUPPORTED');
  await a.downloadModels([CLIP_MODEL]);
  const [t1, t2] = await Promise.all([a.labelTable(), a.labelTable()]);
  assert.equal(t1, t2);
  assert.equal(t1.labels.length, 40);
  assert.equal(embeds, 3);                                   // 40 prompts, 16 at a time
  assert.equal(a._debug().tablesMade, 1);
  a.close();
  const b = await make();
  assert.equal((await b.labelTable()).labels[39], 'thing39');
  assert.equal(embeds, 3);
  assert.equal(b._debug().clipText.spawned, 0);
  await b.removeModel(CLIP_MODEL);
  assert.equal(kept.size, 0);
  await assert.rejects(b.labelTable(), (e) => e.code === 'E_UNSUPPORTED');
  b.close();
});
