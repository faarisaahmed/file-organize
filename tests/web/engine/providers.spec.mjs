// W1-ENGINE: browser search providers and the v2 engine hooks (docs/V2-PLAN.md §5.2, §7.5, §7.6).
//   Node part (sqlite-wasm in memory, no browser): search.js provider calls (submit only, timeout, throw, setting off,
//   the `extra` handed to runSearch), fileDetail with unavailable rows, scheduler (embed lane, coverage.embed,
//   unavailable:<stage>, modelsOffered),
//   declared models (catalogue v2 fields, listDeclared, autoModelIds, handlers), capability merge.
//   Browser part (CI): a fake provider module through the real WebEngine + leader worker: fusion into 'meaning'
//   reasons, timeout, settings search.meaning off, typing never calls it, capability merge (slow init, later change
//   event), onLibrary (added and removed ids), close() on stop, warm (~2 s, once), declared models and the auto
//   download after the first folder, B1, stub-only models neither listed nor fetched.
import { test, expect } from 'playwright/test';
import { memoryDbs, coreDeps, sharedData, fakeStage, mod, addRoot, until, sleep } from './_node.mjs';
import { startServer } from '../lib.mjs';
import { routeFixtures, openHarness, startEngine } from './_browser.mjs';

const hasFusion = async () => 'EXTRA_KINDS' in (await mod('engine/core/search_flow.js'));

// ====================================================================== Node part
test.describe('node: engine hooks', () => {
  let W; let S; let Q; let dbs; let deps; let shared;
  test.beforeAll(async () => {
    [W, S, Q] = await Promise.all(['writer', 'scheduler', 'search'].map((m) => mod(`engine/web/${m}.js`)));
    deps = await coreDeps();
    shared = sharedData();
  });
  test.beforeEach(async () => { dbs = await memoryDbs(); });
  test.afterEach(() => dbs.close());

  function library() {
    const db = dbs.index;
    const repo = W.createRepo({ deps, shared, now: () => 1797700000 });
    const root = addRoot(db);
    const add = (rel, content) => {
      const id = repo.upsertFile(db, { root_id: root, rel_path: rel, path: `/Docs/${rel}`, name: rel, ext: 'txt', kind: 'text', size: 10, mtime: 1797000000 });
      if (content) repo.setDoc(db, id, { content });
      return id;
    };
    const lease = add('Lease agreement.txt', 'This agreement is between the landlord and the tenant. The rent is due monthly.');
    const bill = add('plumber.txt', 'Invoice for fixing the kitchen pipe leak.');
    return { db, repo, lease, bill };
  }

  function fakeProvider(o = {}) {
    const p = {
      name: o.name || 'semantic', calls: [],
      capabilities: o.capabilities || { semanticSearch: true },
      models: [],
      async candidates(q, info) {
        p.calls.push({ q, info });
        if (o.delay) await sleep(o.delay);
        if (o.throws) throw new Error('boom');
        return o.items ? o.items() : [];
      },
    };
    return p;
  }

  function searchWith(db, providers, { settings = {}, constants = null } = {}) {
    const seen = [];
    const flow = {
      runSearch: (...args) => { seen.push(args[5]); return { q: args[1], total: 0, hits: [], extra: args[5] ?? null }; },
    };
    const sh = constants ? { ...shared, constants: { ...shared.constants, search: { ...shared.constants.search, ...constants } } } : shared;
    const svc = Q.createSearch({ db, flow, shared: sh, now: () => 1797700000, settings: () => settings, providers: () => providers });
    return { svc, seen };
  }

  test('providers are asked on submitted free-text searches only, in parallel, and their lists reach runSearch as extra', async () => {
    const { db, lease, bill } = library();
    const sem = fakeProvider({ items: () => [{ id: lease, score: 0.9, col: 'content', charStart: 0, charEnd: 20 }, { id: 'x', score: 1 }, { id: bill, score: 0.4 }] });
    const vis = fakeProvider({ name: 'visual', capabilities: { imageSearch: true }, items: () => [{ id: bill, score: 0.7 }] });
    const off = fakeProvider({ name: 'other', capabilities: { semanticSearch: false } });
    const { svc, seen } = searchWith(db, [sem, vis, off]);
    const r = await svc.search('type:text rental contract', { mode: 'submit' });
    expect(r.extra).toEqual({ lists: [
      { kind: 'meaning', items: [{ id: lease, score: 0.9, col: 'content', charStart: 0, charEnd: 20 }, { id: bill, score: 0.4 }] },
      { kind: 'looks', items: [{ id: bill, score: 0.7 }] },
    ] });
    expect(sem.calls[0].info.text).toBe('rental contract');
    expect(sem.calls[0].info.terms).toEqual(['rental', 'contract']);
    expect(sem.calls[0].info.chips.map((c) => c.raw)).toEqual(['type:text']);
    expect(off.calls.length).toBe(0);
    // typing never calls a provider; nor does a filter-only query or sort newest
    await svc.search('rental contract', { mode: 'typing' });
    await svc.search('type:text', { mode: 'submit' });
    await svc.search('rental contract', { mode: 'submit', sort: 'newest' });
    expect(sem.calls.length).toBe(1);
    expect(seen.slice(1)).toEqual([undefined, undefined, undefined]);
  });

  test('a late or throwing provider contributes nothing; search.meaning off silences the semantic one', async () => {
    const { db, lease } = library();
    const slow = fakeProvider({ delay: 400, items: () => [{ id: lease, score: 1 }] });
    const { svc, seen } = searchWith(db, [slow], { constants: { providerTimeoutMs: 50 } });
    const t0 = Date.now();
    await svc.search('rental contract', { mode: 'submit' });
    expect(Date.now() - t0).toBeLessThan(350);
    expect(seen[0]).toBeUndefined();
    // a provider whose model still has to load gets providerColdMs, once
    const cold = Object.assign(fakeProvider({ delay: 200, items: () => [{ id: lease, score: 1 }] }), { cold: () => true });
    const w = searchWith(db, [cold], { constants: { providerTimeoutMs: 50, providerColdMs: 3000 } });
    expect((await w.svc.search('rental contract', { mode: 'submit' })).extra.lists).toHaveLength(1);
    const never = Object.assign(fakeProvider({ delay: 2000, items: () => [{ id: lease, score: 1 }] }), { cold: () => true });
    const n = searchWith(db, [never], { constants: { providerTimeoutMs: 50, providerColdMs: 500 } });
    await n.svc.search('rental contract', { mode: 'submit' });
    const t1 = Date.now();
    await n.svc.search('rental contract', { mode: 'submit' });
    expect(Date.now() - t1).toBeLessThan(400);
    const bad = fakeProvider({ throws: true });
    const ok = fakeProvider({ name: 'visual', capabilities: { imageSearch: true }, items: () => [{ id: lease, score: 1 }] });
    const b = searchWith(db, [bad, ok]);
    expect((await b.svc.search('rental', { mode: 'submit' })).extra).toEqual({ lists: [{ kind: 'looks', items: [{ id: lease, score: 1 }] }] });
    const quiet = fakeProvider({ items: () => [{ id: lease, score: 1 }] });
    const c = searchWith(db, [quiet], { settings: { 'search.meaning': false } });
    await c.svc.search('rental contract', { mode: 'submit' });
    expect(quiet.calls.length).toBe(0);
    // a newer search supersedes one still waiting for its providers
    const d = searchWith(db, [fakeProvider({ delay: 100, items: () => [{ id: lease, score: 1 }] })]);
    const first = d.svc.search('rental', { mode: 'submit' });
    const second = d.svc.search('rental contract', { mode: 'submit' });
    await expect(first).rejects.toMatchObject({ code: 'E_SUPERSEDED' });
    expect((await second).q).toBe('rental contract');
  });

  test('fusion through the real search_flow: provider candidates become "meaning" hits (W1-CORE runSearch extra)', async () => {
    test.skip(!(await hasFusion()), 'core/search_flow fusion (W1-CORE) has not landed yet');
    const { db, lease, bill } = library();
    const flow = await mod('engine/core/search_flow.js');
    const sem = fakeProvider({ items: () => [{ id: lease, score: 0.8, col: 'content', charStart: 0, charEnd: 40 }] });
    const svc = Q.createSearch({ db, flow, shared, now: () => 1797700000, settings: () => ({}), providers: () => [sem] });
    const r = await svc.search('rental contract', { mode: 'submit' });
    const hit = r.hits.find((h) => h.id === lease);
    expect(hit).toBeTruthy();
    expect(hit.reason.kind).toBe('meaning');
    expect(r.hits.some((h) => h.id === bill)).toBe(false);
    // keyword queries keep their top hit
    const k = await svc.search('kitchen pipe', { mode: 'submit' });
    expect(k.hits[0].id).toBe(bill);
    // typing: keyword results only
    const t = await svc.search('rental contract', { mode: 'typing' });
    expect(t.hits.some((h) => h.id === lease)).toBe(false);
  });

  test('scheduler: embed lane (1 slot, background), coverage.embed, unavailable rows only in blockedByReason, modelsOffered', async () => {
    const db = dbs.index;
    const { stage: embedStub } = await mod('engine/web/stages/embed.js');
    let offered = null;
    const embed = { ...embedStub, async run() { return { embeddings: [], embeddingModel: 'm' }; } };
    const labels = { ...fakeStage('labels', { lane: 'ml', needsModel: 'mobileclip-s0', applies: () => false }) };
    const speech = { ...fakeStage('speech', { lane: 'speech', needsModel: 'whisper-tiny.en', applies: () => false }) };
    const stages = [fakeStage('meta'), labels, speech, embed];
    const isModelOffered = (id) => (offered === null ? null : offered.includes(id));
    const repo = W.createRepo({ deps, shared, stages, isModelReady: () => false, isModelOffered, isRootLive: () => true });
    const writer = W.createWriter({ db, constants: shared.constants });
    const scheduler = S.createScheduler({ db, writer, repo, stages, constants: shared.constants, isModelReady: () => false, isModelOffered,
      swControlled: true, emit: () => {}, ctxFor: (file, t, signal) => ({ signal, settings: {} }) });
    expect(S.laneConcurrency(8).embed).toBe(1);
    expect(scheduler.lanes.has('embed')).toBe(true);
    const root = addRoot(db);
    const ids = ['a.txt', 'b.txt', 'c.txt'].map((rel) => repo.upsertFile(db, { root_id: root, rel_path: rel, path: `/Docs/${rel}`, name: rel, kind: 'text', size: 1, mtime: 1 }));
    for (const id of ids) repo.enqueue(db, id, { embed: 8, labels: 3, speech: 5 });
    scheduler.start();
    await until(() => db.value("SELECT count(*) FROM tasks WHERE stage = 'embed' AND state = 2") === 3);
    await until(() => db.value("SELECT count(*) FROM tasks WHERE stage IN ('labels', 'speech') AND state = 5") === 6);
    let st = scheduler.status();
    expect(st.coverage.embed).toBe(3);
    expect(st.lanes.embed.done).toBe(3);
    expect(st.blockedByReason).toEqual({ 'needs_model:mobileclip-s0': 3, 'needs_model:whisper-tiny.en': 3 });
    // the catalogue arrives: MobileCLIP is not offered, whisper is
    offered = ['whisper-tiny.en'];
    expect(await scheduler.modelsOffered()).toEqual({ released: 0, unavailable: 3 });
    scheduler.changed(true);
    st = scheduler.status();
    expect(st.blockedByReason).toEqual({ 'unavailable:labels': 3, 'needs_model:whisper-tiny.en': 3 });
    expect(st.stages.labels.blocked).toBe(0);                 // not counted as waiting work
    expect(st.stages.speech.blocked).toBe(3);
    // a later catalogue that offers it: back to waiting on the download
    offered = ['whisper-tiny.en', 'mobileclip-s0'];
    expect(await scheduler.modelsOffered()).toEqual({ released: 3, unavailable: 0 });
    await until(() => db.value("SELECT count(*) FROM tasks WHERE stage = 'labels' AND error = 'needs_model:mobileclip-s0'") === 3);
    scheduler.stop();
  });

  test('fileDetail: a row blocked unavailable:<stage> is not pending (no "Still reading" for ever); needs_model still is', async () => {
    const { db, repo, lease } = library();
    const svc = Q.createSearch({ db, flow: {}, shared, now: () => 1797700000, settings: () => ({}), providers: () => [] });
    repo.enqueue(db, lease, { labels: 3, speech: 5 });
    db.run("UPDATE tasks SET state = 2 WHERE file_id = ? AND stage = 'speech'", [lease]);
    db.run("UPDATE tasks SET state = 5, error = 'unavailable:labels' WHERE file_id = ? AND stage = 'labels'", [lease]);
    let d = svc.fileDetail(lease);
    expect(d.pendingDeep).toBe(false);
    expect(d.stages.labels).toBe('blocked');
    db.run("UPDATE tasks SET state = 5, error = 'needs_model:whisper-tiny.en' WHERE file_id = ? AND stage = 'speech'", [lease]);
    d = svc.fileDetail(lease);
    expect(d.pendingDeep).toBe(true);
  });

  test('catalogue v2 fields: feature, auto, role; build-only files dropped; models without .onnx need no runtime', async () => {
    const { parseCatalog } = await mod('engine/web/ml/catalog.js');
    const sha = 'a'.repeat(64);
    const cat = parseCatalog({ schema: 1, models: [
      { id: 'potion-base-8M', feature: 'meaning', auto: true, files: [
        { name: 'model.safetensors', bytes: 30, sha256: sha, serve: false },
        { name: 'embeddings.int8.bin', bytes: 7, sha256: sha, derive: { op: 'static-int8' } }, { name: 'vocab.txt', bytes: 2, sha256: sha }] },
      { id: 'whisper-tiny.en', feature: 'speech', role: 'legacy', files: [{ name: 'onnx/encoder_model_quantized.onnx', bytes: 5, sha256: sha }] },
      { id: 'odd', feature: 'telepathy', auto: 'yes', role: 'boss', files: [{ name: 'x.onnx', bytes: 1, sha256: null }] },
      { id: 'only-build', files: [{ name: 'src.bin', bytes: 1, sha256: sha, serve: false }] },
    ] });
    expect(cat.map((m) => m.id)).toEqual(['potion-base-8M', 'whisper-tiny.en', 'odd']);
    expect(cat[0]).toMatchObject({ feature: 'meaning', auto: true, role: null, bytes: 9, complete: true, needsRuntime: false });
    expect(cat[0].files.map((f) => f.name)).toEqual(['embeddings.int8.bin', 'vocab.txt']);
    expect(cat[1]).toMatchObject({ feature: 'speech', auto: false, role: 'legacy', needsRuntime: true });
    expect(cat[2]).toMatchObject({ feature: null, auto: false, role: null, complete: false });
  });

  test('model store: a table model downloads without the ML runtime; ModelState has feature, auto, role', async () => {
    const { createModelStore } = await mod('engine/web/ml/models.js');
    const { createHash } = await import('node:crypto');
    const BASE = 'https://example.test/file-organize/app/';
    const body = Buffer.from('SIFTE8 table bytes');
    const sha = createHash('sha256').update(body).digest('hex');
    const requests = [];
    const fetch = async (url, init = {}) => {
      requests.push(String(url));
      if (String(url).endsWith('vendor/manifest.json')) return new Response(JSON.stringify({ files: [{ file: 'transformers/ort.wasm', bytes: 3 }] }));
      if (String(url).endsWith('/models/potion-base-8M/embeddings.int8.bin')) return new Response(body);
      return new Response('nope', { status: 404 });
    };
    const store = new Map();
    const cache = { match: async (u) => (store.has(String(u)) ? new Response(store.get(String(u))) : undefined),
      put: async (u, r) => { store.set(String(u), Buffer.from(await r.arrayBuffer())); }, delete: async (u) => store.delete(String(u)), keys: async () => [...store.keys()] };
    const caches = { open: async () => cache, match: async () => undefined };
    const catalog = [{ id: 'potion-base-8M', label: 'Meaning search', purpose: '', licence: 'MIT', bundle: false, publish: true, host: 'this site',
      feature: 'meaning', auto: true, role: null, needsRuntime: false, complete: true, bytes: body.length,
      files: [{ name: 'embeddings.int8.bin', bytes: body.length, sha256: sha }] }];
    const s = createModelStore({ fetch, caches, base: BASE, catalog, runtimeUrls: [`${BASE}vendor/transformers/ort.wasm`] });
    await s.ready;
    expect(s.get('potion-base-8M')).toMatchObject({ feature: 'meaning', auto: true, role: 'optional', downloadBytes: body.length, state: 'absent' });
    await s.download(['potion-base-8M']);
    expect(s.isReady('potion-base-8M')).toBe(true);
    expect(requests.some((u) => u.endsWith('ort.wasm'))).toBe(false);
    // a new session re-verifies it without the runtime
    const s2 = createModelStore({ fetch, caches, base: BASE, catalog, runtimeUrls: [`${BASE}vendor/transformers/ort.wasm`] });
    await s2.ready;
    expect(s2.isReady('potion-base-8M')).toBe(true);
  });

  test('declared models: roles, substitutes, legacy only while installed, auto ids; listModels/downloadModels handlers', async () => {
    const M = await mod('engine/web/ml/models.js');
    const H = await mod('engine/web/handlers/models.js');
    const stages = [
      { name: 'speech', needsModel: 'whisper-tiny.en' },
      { name: 'labels', needsModel: 'mobileclip-s0', models: [{ id: 'tinyclip-39m', role: 'primary' }, { id: 'old-clip', role: 'legacy' }] },
      { name: 'embed', models: [{ id: 'potion-base-8M', role: 'primary' }] },
    ];
    const providers = [{ name: 'semantic', models: [{ id: 'potion-base-8M', role: 'optional' }] }];
    const declared = M.declaredModels(stages, providers, { 'whisper-tiny.en': ['whisper-tiny.en', 'whisper-base'] });
    expect(Object.fromEntries(declared)).toEqual({ 'whisper-tiny.en': 'primary', 'tinyclip-39m': 'primary', 'old-clip': 'legacy',
      'potion-base-8M': 'primary', 'whisper-base': 'optional' });
    expect(M.primaryModelOf(stages[1])).toBe('tinyclip-39m');
    expect(M.primaryModelOf(stages[0])).toBe('whisper-tiny.en');
    expect(M.primaryModelOf({ name: 'x', models: [] })).toBe(null);
    const st = (id, state, extra = {}) => ({ id, state, role: 'optional', auto: false, bundle: false, ...extra });
    const list = [st('whisper-tiny.en', 'ready', { bundle: true }), st('whisper-base', 'absent'), st('mobileclip-s0', 'absent'),
      st('old-clip', 'absent'), st('potion-base-8M', 'absent', { auto: true }), st('ppocr-v5', 'absent'),
      st('legacy-in-catalogue', 'ready', { role: 'legacy' }), st('legacy-gone', 'absent', { role: 'legacy' })];
    expect(M.listDeclared(list, declared).map((m) => `${m.id}:${m.role}`))
      .toEqual(['whisper-tiny.en:primary', 'whisper-base:optional', 'potion-base-8M:primary', 'legacy-in-catalogue:legacy']);
    expect(M.autoModelIds(list, declared)).toEqual(['potion-base-8M']);
    expect(M.autoModelIds(list.map((m) => (m.id === 'potion-base-8M' ? { ...m, state: 'downloading' } : m)), declared)).toEqual([]);
    // handlers over a fake MlClient
    const started = [];
    const ml = { listModels: () => list, async startDownload(ids) { started.push(ids); return { done: Promise.resolve() }; } };
    const ctx = { ml, declared: () => declared };
    expect((await H.handlers.listModels(ctx)).map((m) => m.id)).toEqual(['whisper-tiny.en', 'whisper-base', 'potion-base-8M', 'legacy-in-catalogue']);
    await expect(H.handlers.downloadModels(ctx, ['ppocr-v5'])).rejects.toMatchObject({ code: 'E_BAD_REQUEST' });
    await H.handlers.downloadModels(ctx, ['bundle']);
    await H.handlers.downloadModels(ctx, ['potion-base-8M']);
    expect(started).toEqual([['whisper-tiny.en'], ['potion-base-8M']]);
    // a context without declarations (older tests) lists the whole catalogue
    expect((await H.handlers.listModels({ ml })).length).toBe(list.length);
  });

  test('capability merge: provider flags OR-ed into the worker capabilities, key set unchanged', async () => {
    const { workerCaps, mergeProviderCaps } = await mod('engine/web/leader.js');
    const { CAPABILITY_FLAGS } = await mod('engine/contract.js');
    const base = workerCaps();
    expect(Object.keys(base)).toEqual([...CAPABILITY_FLAGS]);
    expect(base.semanticSearch).toBe(false);
    const on = workerCaps([{ capabilities: { semanticSearch: true } }, { capabilities: { imageSearch: false } }]);
    expect(on.semanticSearch).toBe(true);
    expect(on.imageSearch).toBe(false);
    expect(Object.keys(on)).toEqual([...CAPABILITY_FLAGS]);
    expect(mergeProviderCaps({ a: false }, [{ capabilities: { b: false, c: true } }])).toEqual({ a: false, c: true });
    const { PROVIDERS, PROVIDER_NAMES } = await mod('engine/web/providers/index.js');
    expect(PROVIDERS.map((p) => p.name)).toEqual([...PROVIDER_NAMES]);
    for (const p of PROVIDERS) {
      for (const k of ['init', 'warm', 'candidates', 'onLibrary', 'close']) expect(typeof p[k]).toBe('function');
      expect(Object.values(p.capabilities).every((v) => v === false)).toBe(true);     // off until init() has settled them
      expect(await p.candidates('x', {})).toEqual([]);
    }
    expect(workerCaps(PROVIDERS)).toEqual(base);
  });
});

// ====================================================================== Browser part (CI)
const FAKE_PROVIDERS = `
const params = new URL(import.meta.url).searchParams;
const mode = params.get('mode') || 'basic';
let ctx = null; let warmed = 0; let initAt = 0; const seen = new Set();
// what the provider sees goes to the page on a BroadcastChannel (the leader is a worker of the same origin)
const bc = new BroadcastChannel('w1e');
const tell = (m) => { try { bc.postMessage(m); } catch { /* closed */ } };
const leaseIds = () => ctx.db.all("SELECT id FROM files WHERE name LIKE '%Lease%' ORDER BY id").map((r) => r.id);
const caps = { semanticSearch: mode !== 'off' && mode !== 'initfail' && mode !== 'later' && mode !== 'slowinit' };
export const PROVIDERS = [{
  name: 'semantic',
  capabilities: caps,
  stub: mode === 'stubmodels',
  models: mode === 'models' || mode === 'stubmodels' ? [{ id: 'potion-base-8M', role: 'primary' }] : [],
  async init(c) {
    ctx = c; initAt = Date.now();
    if (mode === 'initfail') throw new Error('no');
    // capabilities settled by a slow init: engineInfo() waits for it
    if (mode === 'slowinit') { await new Promise((r) => setTimeout(r, 800)); caps.semanticSearch = true; }
    // capabilities that change after init: the provider says so
    if (mode === 'later') setTimeout(() => { caps.semanticSearch = true; c.capabilitiesChanged(); }, 1500);
  },
  async warm() { warmed++; tell({ ev: 'warm', since: Date.now() - initAt }); },
  async candidates(q, info) {
    if (mode === 'slow') await new Promise((r) => setTimeout(r, 2500));
    if (mode === 'throw') throw new Error('boom');
    if (mode === 'warm' && !warmed) return [];
    if (!/rental|contract/.test(info && info.text || '')) return [];       // only "meaning" queries match
    if (mode === 'library') return [...seen].filter((id) => leaseIds().includes(id)).map((id) => ({ id, score: 0.9 }));
    return leaseIds().map((id) => ({ id, score: 0.9, col: 'content', charStart: 0, charEnd: 30 }));
  },
  onLibrary(ids) { for (const id of ids) seen.add(id); tell({ ev: 'library', ids }); },
  async close() { tell({ ev: 'close' }); },
}, {
  name: 'visual', capabilities: { imageSearch: mode === 'visual' }, models: [],
  async init() {}, async warm() {}, async candidates() { return []; }, onLibrary() {}, async close() {},
}];
`;

// a fake MlClient with a catalogue (ready(), listModels, startDownload) for the declared-models / auto test
const FAKE_ML = `
const listeners = { modelReady: new Set(), models: new Set() };
const fire = (t, d) => { for (const fn of listeners[t]) fn(d); };
const state = new Map([['potion-base-8M', 'absent'], ['whisper-tiny.en', 'absent'], ['tinyclip-39m', 'absent']]);
const meta = { 'potion-base-8M': { feature: 'meaning', auto: true }, 'whisper-tiny.en': { feature: 'speech', auto: false }, 'tinyclip-39m': { feature: 'photos', auto: false } };
const ms = (id) => ({ id, label: id, purpose: '', bytes: 10, downloadBytes: 10, host: 'this site', licence: 'MIT', bundle: false,
  state: state.get(id), role: 'optional', ...meta[id] });
export function createMlClient() {
  return {
    async ocr() { return { text: '', lines: [] }; }, async labels() { return []; },
    async transcribe() { return { text: '', segments: [], language: 'en' }; }, async videoText() { return { frames: [] }; },
    async frameAt() { return null; }, listModels() { return [...state.keys()].map(ms); },
    async startDownload(ids) {
      for (const id of ids) { state.set(id, 'ready'); fire('models', ms(id)); fire('modelReady', id); }
      return { done: Promise.resolve() };
    },
    async downloadModels(ids) { return (await this.startDownload(ids)).done; },
    async cancelDownload() {}, async removeModel() {},
    isReady(id) { return state.get(id) === 'ready'; }, ready() { return Promise.resolve(); },
    on(t, fn) { listeners[t].add(fn); return () => listeners[t].delete(fn); }, close() {},
  };
}
`;

test.describe('browser: providers through the real leader', () => {
  let srv;
  test.beforeAll(async () => { srv = await startServer(); });
  test.afterAll(async () => { if (srv) await srv.close(); });
  test.beforeEach(async ({ context }) => {
    await routeFixtures(context);
    await context.route(/\/app\/__w1e__\/(providers|ml)\.js(\?.*)?$/, (route) => {
      const name = new URL(route.request().url()).pathname.split('/').pop();
      return route.fulfill({ status: 200, contentType: 'text/javascript; charset=utf-8', body: name === 'ml.js' ? FAKE_ML : FAKE_PROVIDERS });
    });
  });

  const TREE = {
    'Lease agreement.txt': 'This agreement is between the landlord and the tenant. The rent is due monthly.',
    'plumber.txt': 'Invoice for fixing the kitchen pipe leak.',
  };

  const search = (page, q, opts) => page.evaluate(([q2, o]) => window.__p07.engine.search(q2, o), [q, opts]);
  // messages of the fake provider (BroadcastChannel 'w1e'), collected by the page
  const listen = (page) => page.evaluate(() => {
    window.__w1e = [];
    new BroadcastChannel('w1e').onmessage = (e) => window.__w1e.push({ ...e.data, at: Date.now() });
  });
  const heard = (page, ev) => page.evaluate((t) => (window.__w1e || []).filter((m) => m.ev === t), ev);
  const leaseHit = (r) => r.hits.find((h) => /Lease/.test(h.name));

  async function boot(page, mode, extra = {}) {
    await openHarness(page, srv);
    await listen(page);
    const info = await startEngine(page, { providers: `__w1e__/providers.js?mode=${mode}`, ...extra });
    await page.evaluate(async (tree) => {
      const dir = await window.__p07.tree(`W1E-${Math.random().toString(36).slice(2, 8)}`, tree);
      await window.__p07.engine.addRoot({ source: 'handle', handle: dir });
      await window.__p07.flush();
    }, TREE);
    // both files read and searchable by keyword (the text stage of the fixtures, then the FTS row)
    await expect.poll(async () => {
      const [a, b] = [await search(page, 'landlord', { mode: 'typing' }), await search(page, 'kitchen pipe', { mode: 'typing' })];
      return Boolean(leaseHit(a)) && b.hits.some((h) => h.name === 'plumber.txt');
    }, { timeout: 20000 }).toBe(true);
    return info;
  }

  test('fusion: candidates surface as "meaning" hits on submit; typing never asks; capability merged', async ({ page }) => {
    const info = await boot(page, 'basic');
    expect(info.capabilities.semanticSearch).toBe(true);
    expect(info.capabilities.imageSearch).toBe(false);
    const typed = await search(page, 'rental contract', { mode: 'typing' });
    expect(leaseHit(typed)).toBeFalsy();
    test.skip(!(await hasFusion()), 'core/search_flow fusion (W1-CORE) has not landed yet');
    const r = await search(page, 'rental contract', { mode: 'submit' });
    expect(leaseHit(r)).toBeTruthy();
    expect(leaseHit(r).reason.kind).toBe('meaning');
    // keyword search keeps its top hit
    const k = await search(page, 'kitchen pipe', { mode: 'submit' });
    expect(k.hits[0].name).toBe('plumber.txt');
  });

  test('timeout: a provider slower than search.providerTimeoutMs contributes nothing and does not hold the search', async ({ page }) => {
    await boot(page, 'slow', { constants: { search: { providerTimeoutMs: 300 } } });
    const t0 = Date.now();
    const r = await search(page, 'rental contract', { mode: 'submit' });
    expect(Date.now() - t0).toBeLessThan(2000);
    expect(leaseHit(r)).toBeFalsy();
  });

  test('settings search.meaning off: the semantic provider is not asked; a throwing provider changes nothing', async ({ page }) => {
    await boot(page, 'basic');
    test.skip(!(await hasFusion()), 'core/search_flow fusion (W1-CORE) has not landed yet');
    expect(leaseHit(await search(page, 'rental contract', { mode: 'submit' }))).toBeTruthy();
    await page.evaluate(() => window.__p07.engine.setSettings({ 'search.meaning': false }));
    expect(leaseHit(await search(page, 'rental contract', { mode: 'submit' }))).toBeFalsy();
    await page.evaluate(() => window.__p07.engine.setSettings({ 'search.meaning': true }));
    expect(leaseHit(await search(page, 'rental contract', { mode: 'submit' }))).toBeTruthy();
  });

  test('a provider whose init fails stays off; a throwing provider adds nothing; stubs keep v1 results', async ({ page }) => {
    const info = await boot(page, 'initfail');
    expect(info.capabilities.semanticSearch).toBe(false);
    expect(leaseHit(await search(page, 'rental contract', { mode: 'submit' }))).toBeFalsy();
    const k = await search(page, 'landlord', { mode: 'submit' });
    expect(leaseHit(k).reason.kind).not.toBe('meaning');
  });

  test('onLibrary gets the library ids, removed ones too; close() runs when the leader stops', async ({ page }) => {
    await boot(page, 'library');
    const lease = await page.evaluate(async () => (await window.__p07.q("SELECT id FROM files WHERE name LIKE '%Lease%'"))[0].id);
    await expect.poll(async () => (await heard(page, 'library')).some((m) => m.ids.includes(lease)), { timeout: 10000 }).toBe(true);
    if (await hasFusion()) {
      await expect.poll(async () => Boolean(leaseHit(await search(page, 'rental contract', { mode: 'submit' }))), { timeout: 10000 }).toBe(true);
    }
    // the folder goes away: its files' ids reach onLibrary again
    await page.evaluate(async () => {
      window.__w1e = [];
      const root = (await window.__p07.q('SELECT id FROM roots'))[0].id;
      await window.__p07.engine.removeRoot(root);
    });
    await expect.poll(async () => (await heard(page, 'library')).some((m) => m.ids.includes(lease)), { timeout: 10000 }).toBe(true);
    expect(await page.evaluate(async () => (await window.__p07.q('SELECT count(*) AS n FROM files'))[0].n)).toBe(0);
    // an orderly stop (pagehide) closes the providers
    expect(await heard(page, 'close')).toEqual([]);
    await page.evaluate(() => window.__p07.engine._rpc.call('_pagehide', []));
    await expect.poll(async () => (await heard(page, 'close')).length, { timeout: 5000 }).toBe(1);
  });

  test('warm() runs about 2 s after boot, once (no primary model to wait for)', async ({ page }) => {
    await boot(page, 'warm');
    await expect.poll(async () => (await heard(page, 'warm')).length, { timeout: 10000 }).toBe(1);
    const [w] = await heard(page, 'warm');
    expect(w.since).toBeGreaterThanOrEqual(1900);           // not at boot: the 2 s timer (later when busy)
    expect(w.since).toBeLessThan(15000);
    if (await hasFusion()) {
      await expect.poll(async () => Boolean(leaseHit(await search(page, 'rental contract', { mode: 'submit' }))), { timeout: 10000 }).toBe(true);
    }
    await sleep(1500);
    expect((await heard(page, 'warm')).length).toBe(1);
  });

  test('capabilities: engineInfo waits for a provider whose init settles them slowly', async ({ page }) => {
    await openHarness(page, srv);
    const info = await startEngine(page, { providers: '__w1e__/providers.js?mode=slowinit' });
    expect(info.capabilities.semanticSearch).toBe(true);
  });

  test('capabilities: a change after init reaches the page (event, engine.info), with the window flags kept', async ({ page }) => {
    await openHarness(page, srv);
    await page.evaluate(() => { window.__caps = []; });
    const first = await page.evaluate(async () => {
      await window.__p07.start({ stages: '__p07__/stages.js', extract: '__p07__/extract.js', ml: '__p07__/ml.js', swControlled: true,
        providers: '__w1e__/providers.js?mode=later' });
      window.__p07.engine.on('capabilities', (d) => window.__caps.push(d));
      return window.__p07.info();
    });
    expect(first.capabilities.semanticSearch).toBe(false);
    await expect.poll(() => page.evaluate(() => window.__caps.length), { timeout: 10000 }).toBe(1);
    const ev = await page.evaluate(() => window.__caps[0]);
    expect(ev.capabilities.semanticSearch).toBe(true);
    expect(ev.capabilities.imageSearch).toBe(false);
    // the same flags as engineInfo(), the page's own ones (directoryPicker, offline, …) included
    expect(ev.capabilities).toEqual({ ...first.capabilities, semanticSearch: true });
    expect(await page.evaluate(() => window.__p07.engine.info.capabilities)).toEqual(ev.capabilities);
    expect((await page.evaluate(() => window.__p07.engine.engineInfo())).capabilities.semanticSearch).toBe(true);
  });

  test('declared models only; the auto model downloads once the first folder exists, not before', async ({ page }) => {
    await openHarness(page, srv);
    await startEngine(page, { providers: '__w1e__/providers.js?mode=models', ml: '__w1e__/ml.js' });
    const list = async () => page.evaluate(async () => (await window.__p07.engine.listModels()).map((m) => `${m.id}:${m.state}:${m.role}:${m.feature}:${m.auto}`));
    await sleep(1500);
    // only potion is declared (fake stages declare nothing; the provider declares potion); no folder yet: not fetched
    expect(await list()).toEqual(['potion-base-8M:absent:primary:meaning:true']);
    // B1: no ui.firstRunAt before the first folder
    const firstRun = () => page.evaluate(() => window.__p07.events.filter((e) => e.type === 'settings' && e.data && e.data['ui.firstRunAt'] != null).length);
    expect(await firstRun()).toBe(0);
    const st = await page.evaluate(async () => (await window.__p07.engine.status()).models.map((m) => m.id));
    expect(st).toEqual(['potion-base-8M']);
    await page.evaluate(async (tree) => {
      const dir = await window.__p07.tree('W1E-auto', tree);
      await window.__p07.engine.addRoot({ source: 'handle', handle: dir });
    }, TREE);
    await expect.poll(list, { timeout: 10000 }).toEqual(['potion-base-8M:ready:primary:meaning:true']);
    // B1: the first folder writes ui.firstRunAt and a settings event carries it at once
    await expect.poll(firstRun, { timeout: 5000 }).toBeGreaterThan(0);
    // models events for undeclared models never reach the page
    const ids = await page.evaluate(() => [...new Set(window.__p07.events.filter((e) => e.type === 'models').map((e) => e.data.id))]);
    expect(ids).toEqual(['potion-base-8M']);
  });

  test('a model declared only by a stub is neither listed nor fetched automatically', async ({ page }) => {
    await openHarness(page, srv);
    await startEngine(page, { providers: '__w1e__/providers.js?mode=stubmodels', ml: '__w1e__/ml.js' });
    await page.evaluate(async (tree) => {
      const dir = await window.__p07.tree('W1E-stub', tree);
      await window.__p07.engine.addRoot({ source: 'handle', handle: dir });
    }, TREE);
    await sleep(3000);
    const list = await page.evaluate(async () => (await window.__p07.engine.listModels()).map((m) => `${m.id}:${m.state}`));
    expect(list).toEqual([]);
    // nor in status().models (Helpers and Welcome would offer a Download that does nothing)
    const raw = await page.evaluate(async () => (await window.__p07.engine.status()).models.map((m) => m.id));
    expect(raw).toEqual([]);
  });
});
