// Meaning search units (node --test tests/web/ml/; docs/V2-PLAN.md §5.3, §7.5, W2-MEANING): the int8 vector matrix
// (search, replace, drop, 25,000-chunk time), the semantic worker over an in-memory Cache Storage, and the provider +
// embed stage against the real repo and writer on sqlite-wasm. The worker runs here over a MessageChannel with the synthetic
// 210-word table of tests/vectors/embed.json: no browser and no model download. Owner: W2-MEANING.
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { memoryDbs, coreDeps, sharedData, addRoot, until, mod, ROOT } from '../engine/_node.mjs';
import * as E from '../../../site/app/engine/core/embed.js';
import { createRpc } from '../../../site/app/engine/rpc.js';
import { VectorMatrix, createSemanticWorker, embedDocument, readModelFile } from '../../../site/app/engine/web/ml/semantic-worker.js';
import { createSemanticProvider, nameWords, plainWords, searchable, titleText, provider, EMBEDDING_MODEL, MODEL_ID } from '../../../site/app/engine/web/providers/semantic.js';
import { stage } from '../../../site/app/engine/web/stages/embed.js';

const shared = sharedData();
const C = shared.constants;

// ------------------------------------------------------------------ matrix
let seed = 11;
const rnd = () => { seed = (seed * 48271) % 2147483647; return seed / 2147483647 - 0.5; };
const randomVec = (dims) => Float32Array.from({ length: dims }, rnd);
const unit = (v) => { const n = Math.hypot(...v); return v.map((x) => x / n); };

test('matrix: scores are the cosine (int8 error < 0.01), best chunk per file, floors, top, ties by id', () => {
  const m = new VectorMatrix(64);
  const vecs = [];
  for (let i = 0; i < 400; i++) {
    const v = unit(randomVec(64));
    vecs.push(v);
    assert.equal(m.add(1000 + (i % 100), E.COLUMNS[i % 4], i, i + 5, v), true);
  }
  assert.deepEqual([m.n, m.files], [400, 100]);
  const q = randomVec(64);
  const want = new Map();
  vecs.forEach((v, i) => { const s = E.cosine(q, v); const id = 1000 + (i % 100); if (!want.has(id) || s > want.get(id)[0]) want.set(id, [s, i]); });
  const got = m.search(q, { top: 100, minCos: -1 });
  assert.equal(got.length, 100);
  for (const r of got) {
    assert.ok(Math.abs(r.score - want.get(r.id)[0]) < 0.01, `${r.id}: ${r.score} vs ${want.get(r.id)[0]}`);
    assert.equal(E.COLUMNS[r.charStart % 4], r.col);
    assert.equal(r.charEnd, r.charStart + 5);
  }
  for (let i = 1; i < got.length; i++) assert.ok(got[i - 1].score >= got[i].score);
  const [first] = got;
  assert.equal(m.search(q, { top: 3, minCos: -1 }).length, 3);
  assert.ok(m.search(q, { minCos: 0.2 }).every((r) => r.score >= 0.2));
  assert.ok(m.search(q, { minCos: 0, relCos: 0.8 }).every((r) => r.score >= first.score * 0.8 - 1e-6));
  assert.deepEqual(m.search(q, { minCos: 1.1 }), []);

  const t = new VectorMatrix(4);
  t.add(9, 'content', 5, 6, [1, 0, 0, 0]); t.add(3, 'content', 0, 4, [2, 0, 0, 0]); t.add(9, 'title', 0, 0, [1, 0, 0, 0]);
  assert.deepEqual(t.search([1, 0, 0, 0]).map((r) => [r.id, r.score, r.col]), [[3, 1, 'content'], [9, 1, 'content']]);
  // a title that wins hands over to the file's best passage, unless none is close enough
  t.add(5, 'title', 0, 0, [1, 0, 0, 0]); t.add(5, 'content', 10, 20, [1, 1, 0, 0]); t.add(5, 'ocr', 30, 40, [1, 3, 0, 0]);
  const at = (minCos) => t.search([1, 0, 0, 0], { minCos }).find((r) => r.id === 5);
  assert.deepEqual([at(0.3).col, at(0.3).charStart, at(0.3).score], ['content', 10, 1]);
  assert.deepEqual([at(0.8).col, at(0.8).charStart, at(0.8).score], ['title', 0, 1]);
});

test('matrix: refuses bad rows, replaces and drops files without holes', () => {
  const m = new VectorMatrix(4);
  for (const bad of [[1, 2, 3], [0, 0, 0, 0], [NaN, 1, 1, 1], [Infinity, 0, 0, 0], null]) assert.equal(m.add(1, 'content', 0, 1, bad), false);
  assert.equal(m.add(1, 'image', 0, 0, [1, 0, 0, 0]), false);         // the photo vectors are not ours
  assert.deepEqual(m.search([1, 0, 0, 0]), []);
  // many files with several rows, dropped in a mixed order: every surviving row keeps its own data
  const vec = (id, k) => Float32Array.from([id % 7, k + 1, id % 3, 1]);
  const alive = new Map();
  for (let id = 1; id <= 300; id++) {
    const n = 1 + (id % 5);
    for (let k = 0; k < n; k++) m.add(id, 'content', k * 10, k * 10 + 9, vec(id, k));
    alive.set(id, n);
  }
  for (let id = 2; id <= 300; id += 3) { assert.equal(m.drop(id), alive.get(id)); alive.delete(id); }
  assert.equal(m.drop(2), 0);
  for (let id = 1; id <= 300; id += 6) { m.drop(id); m.add(id, 'ocr', 7, 8, vec(id, 0)); alive.set(id, 1); }
  assert.equal(m.files, alive.size);
  assert.equal(m.n, [...alive.values()].reduce((a, b) => a + b, 0));
  const seen = new Map();
  for (let r = 0; r < m.n; r++) {
    const id = m.file[r];
    seen.set(id, (seen.get(id) || 0) + 1);
    assert.ok(m.rowsOf.get(id).includes(r));
    assert.ok(m.score(vec(id, m.start[r] === 7 ? 0 : m.start[r] / 10), r) > 0.999, `row ${r}`);
  }
  for (const [id, n] of alive) assert.equal(seen.get(id), n);
  for (const id of [...alive.keys()]) m.drop(id);
  assert.deepEqual([m.n, m.files], [0, 0]);
  assert.deepEqual(m.search([1, 1, 1, 1]), []);
});

test('matrix: a query over 25,000 chunks of 256 dimensions takes at most 40 ms', () => {
  const m = new VectorMatrix(256);
  for (let i = 0; i < 25000; i++) m.add(1 + (i >> 2), 'content', i, i + 1, randomVec(256));
  const q = randomVec(256);
  const ms = [];
  for (let i = 0; i < 15; i++) {
    const t0 = performance.now();
    m.search(q, { top: C.search.extraTop, minCos: C.semantic.minCos });
    ms.push(performance.now() - t0);
  }
  ms.sort((a, b) => a - b);
  console.log(`# 25,000 chunks: fastest ${ms[0].toFixed(1)} ms, median ${ms[7].toFixed(1)} ms, slowest ${ms[14].toFixed(1)} ms`);
  assert.ok(ms[0] <= 40, `fastest ${ms[0]} ms`);               // the fastest run: other work on the machine only adds time
});

// ------------------------------------------------------------------ names and queries
test('title text: the words of a real name + the smart title; junk names add nothing; short queries are not compared', () => {
  assert.equal(nameWords('HarbourPlan_v2-final.docx', 'docx'), 'Harbour Plan v2 final');
  assert.equal(nameWords('Caf\u00e9 menu.DOCX', 'docx'), 'Caf\u00e9 menu');
  assert.equal(nameWords('.env', ''), 'env');
  assert.equal(nameWords('archive.tar.gz', 'gz'), 'archive tar');
  assert.equal(titleText({ name: 'Annual report 2023.pdf', ext: 'pdf', junk_name: 0 }, null), 'Annual report 2023');
  assert.equal(titleText({ name: 'IMG_4821.jpg', ext: 'jpg', junk_name: 1 }, ' WiFi password '), 'WiFi password');
  for (const [q, ok] of [['r', false], ['go', false], ['c++', false], ['car', true], ['\u732b', true], ['', false]]) assert.equal(searchable(q), ok, q);
  for (const q of ['rental contract', 'type:pdf rental contract', 'meeting at 10:30', 're: lease', 'well-known café']) {
    assert.equal(plainWords(q, q.startsWith('type:') ? [{ span: [0, 8] }] : []), true, q);
  }
  for (const q of ['"disk quota"', 'lease -renewal', 'lease OR rent', '(lease rent)', 'said:passport', 'ocr:harbour lease', 'symbol:render_kestrel']) {
    assert.equal(plainWords(q), false, q);
  }
  assert.equal(plainWords('tag:"tax 2026" receipts', [{ span: [0, 14] }]), true);      // the quotes belong to the filter
});

// ------------------------------------------------------------------ worker + provider over sqlite
const V = JSON.parse(readFileSync(path.join(ROOT, 'tests/vectors/embed.json'), 'utf8'));
const DIMS = E.DIMS;
const small = E.readTable(new Uint8Array(Buffer.from(V.table, 'base64')));
// the synthetic table is 16-d; the index stores 256-d vectors: repeat it
const table256 = (() => {
  const q = new Int8Array(small.rows * DIMS);
  for (let r = 0; r < small.rows; r++) for (let d = 0; d < DIMS; d++) q[r * DIMS + d] = small.q[r * small.dims + (d % small.dims)];
  return Buffer.from(E.writeTable({ rows: small.rows, dims: DIMS, scale: small.scale, q }));
})();
const vocabText = Buffer.from(V.vocab.join('\n') + '\n', 'utf8');
const vocab = new E.Vocab(V.vocab);
const pin = (name, b) => ({ name, bytes: b.length, sha256: createHash('sha256').update(b).digest('hex') });
const ENTRY = { id: MODEL_ID, files: [pin('embeddings.int8.bin', table256), pin('vocab.txt', vocabText)] };
const cacheOf = (files) => ({ async open() { return { async match(url) { const n = String(url).split('/').pop(); return files[n] ? new Response(files[n]) : undefined; } }; } });

test('worker: the table is re-hashed at load; a changed or missing file is refused', async () => {
  const good = { 'embeddings.int8.bin': table256, 'vocab.txt': vocabText };
  const make = (files) => createSemanticWorker({ catalog: async () => [ENTRY], readFile: (e, n) => readModelFile(e, n, { cachesApi: cacheOf(files) }) });
  const w = make(good);
  assert.throws(() => w.search(['lease', {}]), (e) => e.code === 'E_UNSUPPORTED');
  const r = await w.load([{ id: MODEL_ID }]);
  assert.deepEqual([r.rows, r.dims], [small.rows, DIMS]);
  const bent = Buffer.from(table256); bent[5000] ^= 1;
  await assert.rejects(make({ ...good, 'embeddings.int8.bin': bent }).load([{ id: MODEL_ID }]), (e) => e.code === 'E_HASH_MISMATCH');
  await assert.rejects(make({ ...good, 'vocab.txt': vocabText.subarray(3) }).load([{ id: MODEL_ID }]), (e) => e.code === 'E_HASH_MISMATCH');
  await assert.rejects(make({ 'vocab.txt': vocabText }).load([{ id: MODEL_ID }]), (e) => e.code === 'E_UNSUPPORTED');
  await assert.rejects(make(good).load([{ id: 'other' }]), (e) => e.code === 'E_UNSUPPORTED');
});

test('embedDocument: chunks of core/embed as float16; the title chunk has offsets 0, 0', () => {
  const words = V.vocab.filter((w) => /^[a-z]{3,}$/.test(w));
  const doc = { title: words.slice(0, 5).join(' '), content: words.slice(5, 60).join(' '), ocr: 'zz' };
  const out = embedDocument(doc, vocab, E.readTable(table256), { chunkChars: 80, maxChunks: 3 });
  assert.deepEqual(out.map((x) => x.col), ['title', 'content', 'content']);
  assert.deepEqual([out[0].charStart, out[0].charEnd], [0, 0]);
  for (const x of out) assert.equal(x.vec.byteLength, DIMS * 2);
  const piece = doc.content.slice(out[1].charStart, out[1].charEnd);
  assert.ok(E.cosine(E.fromF16(out[1].vec), E.embed(piece, vocab, E.readTable(table256))) > 0.9999);
});

const opened = [];
after(() => { for (const f of opened.reverse()) f(); });

/** The real repo + writer over an in-memory index, and the provider with its worker on a MessageChannel. */
async function library({ provider: p = createSemanticProvider(), ready = true, listed = true, mlReady = Promise.resolve(), files = null } = {}) {
  const [{ createRepo, createWriter }, deps, dbs] = await Promise.all([mod('engine/web/writer.js'), coreDeps(), memoryDbs()]);
  const db = dbs.index;
  const state = { ready, listed, workers: 0, alive: 0, calls: [], caps: 0, events: { models: new Set(), modelReady: new Set() } };
  const repo = createRepo({ deps, shared, now: () => 1797700000, stages: [stage], isModelReady: () => state.ready, isModelOffered: () => state.listed });
  const writer = createWriter({ db, constants: C });
  const cached = files || { 'embeddings.int8.bin': table256, 'vocab.txt': vocabText };
  const ctx = {
    db, repo, writer, constants: C, settings: {}, emit() {}, capabilitiesChanged() { state.caps++; },
    models: { list: () => (state.listed ? [{ id: MODEL_ID }] : []), isReady: (id) => id === MODEL_ID && state.ready, url: () => null },
    ml: { ready: () => mlReady, on(type, fn) { state.events[type].add(fn); return () => state.events[type].delete(fn); } },
    spawnWorker() {
      state.workers++; state.alive++;
      const { port1, port2 } = new MessageChannel();
      const real = createSemanticWorker({ catalog: async () => [ENTRY], readFile: (e, n) => readModelFile(e, n, { cachesApi: cacheOf(cached) }) });
      const handlers = Object.fromEntries(Object.entries(real).map(([k, fn]) => [k, (...a) => { state.calls.push(k); return fn(...a); }]));
      const server = createRpc(port1, handlers);
      port2.terminate = () => { state.alive--; server.close(); port1.close(); };
      return port2;
    },
  };
  const root = addRoot(db);
  let n = 0;
  const add = (name, doc = {}, extra = {}) => {
    const id = repo.upsertFile(db, { root_id: root, rel_path: name, path: `Docs/${name}`, name, ext: name.split('.').pop(), kind: 'text',
      mime: 'text/plain', size: 10, mtime: 1797000000 + n++, ...extra });
    if (Object.keys(doc).length) repo.setDoc(db, id, doc);
    return id;
  };
  /** Run the queued embed rows like the scheduler does. */
  const runStage = async () => {
    const done = [];
    for (;;) {
      const t = db.get("SELECT file_id FROM tasks WHERE stage = 'embed' AND state = 0 ORDER BY file_id LIMIT 1");
      if (!t) return done;
      db.run("UPDATE tasks SET state = 1 WHERE file_id = ? AND stage = 'embed'", [t.file_id]);
      let list;
      const file = repo.fileRow(db, t.file_id);
      try { list = { embeddings: (await p.embedFile(file)).map((x) => ({ ...x, model: EMBEDDING_MODEL })), embeddingModel: EMBEDDING_MODEL }; } catch (e) {
        list = { blocked: `needs_model:${MODEL_ID}`, e };
      }
      done.push([t.file_id, repo.applyResult(db, t.file_id, 'embed', list)]);
    }
  };
  const lib = { p, db, repo, writer, ctx, state, root, add, runStage };
  opened.push(() => { p.close(); writer.close(); dbs.close(); });
  return lib;
}

const W = V.vocab.filter((w) => /^[a-z]{4,}$/.test(w));
const say = (...i) => i.map((k) => { assert.ok(W[k], `no word ${k}`); return W[k]; }).join(' ');

test('provider: loads stored vectors in pages, answers with the best chunk, follows library changes', async () => {
  const L = await library();
  const a = L.add('a.txt', { content: say(0, 1, 2, 3) });
  const b = L.add('b.txt', { content: say(10, 11, 12, 13), ocr: say(0, 1, 2, 3) });
  await L.p.init(L.ctx);
  assert.equal(L.p.capabilities.semanticSearch, true);
  assert.deepEqual((await L.runStage()).map((x) => x[1]), ['done', 'done']);
  // a page boundary: more rows than one page of the initial load
  const fill = L.add('fill.txt');
  const other = E.toF16(E.embed(say(20, 21, 22), vocab, E.readTable(table256)));
  L.repo.setEmbeddings(L.db, fill, Array.from({ length: 1500 }, (_, i) => ({ col: 'content', charStart: i, charEnd: i + 1, model: EMBEDDING_MODEL, vec: other })));
  L.db.run("INSERT INTO embeddings(file_id, col, char_start, char_end, model, vec) VALUES (?, 'image', 0, 0, 'tinyclip-39m@3db5c5bb', ?)", [a, new Uint8Array(1024)]);
  await L.p.close();
  await L.p.init(L.ctx);
  await L.p.warm();
  const rows = L.db.value('SELECT count(*) FROM embeddings WHERE model = ?', [EMBEDDING_MODEL]);
  assert.deepEqual(await L.p.stats().then((s) => [s.rows, s.files, s.loaded]), [rows, 3, true]);

  const ask = (text, extra) => L.p.candidates(text, { text, terms: [], chips: [], ...extra });
  let got = await ask(say(0, 1, 2, 3));
  assert.deepEqual(got.slice(0, 2).map((r) => r.id), [a, b]);
  assert.deepEqual([got[0].col, got[0].charStart, got[0].charEnd], ['content', 0, say(0, 1, 2, 3).length]);
  assert.equal(got[1].col, 'ocr');
  assert.ok(got[0].score > 0.99);

  // text of a changes: the writer queues embed, the stage rewrites its rows, onLibrary replaces them in the matrix
  L.repo.setDoc(L.db, a, { content: say(30, 31, 32, 33) });
  assert.deepEqual(await L.runStage(), [[a, 'done']]);
  L.p.onLibrary([a]);
  await L.p.stats();
  got = await ask(say(30, 31, 32, 33));
  assert.equal(got[0].id, a);
  assert.ok(!(await ask(say(0, 1, 2, 3))).some((r) => r.id === a && r.score > 0.99));
  // made private, then removed: gone from the matrix
  L.db.run('UPDATE files SET sensitivity = 1 WHERE id = ?', [a]);
  L.repo.setFlags(L.db, a);
  L.repo.deleteFiles(L.db, [fill]);
  L.p.onLibrary([a, fill, 987654]);
  assert.deepEqual(await L.p.stats().then((s) => s.files), 1);
  assert.deepEqual((await ask(say(30, 31, 32, 33), { chips: [{ raw: 'type:text' }] })).filter((r) => r.id === a), []);
  assert.deepEqual(await ask('go'), []);
  // close ends the worker and turns the flag off
  assert.equal(L.state.alive, 1);
  await L.p.close();
  assert.equal(L.state.alive, 0);
  assert.equal(L.p.capabilities.semanticSearch, false);
});

test('provider: a renamed file is embedded again once; a file whose text failed gets its name embedded', async () => {
  const L = await library();
  const id = L.add(`${say(0, 1, 2).replace(/ /g, '_')}.txt`, { content: say(5, 6, 7, 8) });
  await L.p.init(L.ctx);
  await L.runStage();
  await L.p.warm();
  const state = () => L.db.value("SELECT state FROM tasks WHERE file_id = ? AND stage = 'embed'", [id]);
  L.p.onLibrary([id]);                                   // nothing changed: nothing queued
  await L.p.stats(); await L.writer.flush();
  assert.equal(state(), 2);
  const name = `${say(40, 41, 42).replace(/ /g, '_')}.txt`;
  L.repo.moveFileRow(L.db, id, L.root, name, `Docs/${name}`);
  L.p.onLibrary([id]);
  await L.p.stats(); await L.writer.flush();
  assert.equal(state(), 0);
  await L.runStage();
  L.p.onLibrary([id]);
  await L.p.stats(); await L.writer.flush();
  assert.equal(state(), 2);
  const [hit] = await L.p.candidates('', { text: say(40, 41, 42) });
  assert.deepEqual([hit.id, hit.col, hit.charStart, hit.charEnd], [id, 'title', 0, 0]);

  const bad = L.add(`${say(45, 46, 49)}.txt`);
  L.db.run("INSERT INTO tasks(file_id, stage, state, priority, sort_key, updated_at) VALUES (?, 'text', 3, 1, 0, 0)", [bad]);
  assert.equal(L.db.value("SELECT count(*) FROM tasks WHERE file_id = ? AND stage = 'embed'", [bad]), 0);
  L.p.onLibrary([bad]);
  await L.p.stats(); await L.writer.flush();
  assert.deepEqual(await L.runStage(), [[bad, 'done']]);
  // one that failed before the vectors were loaded is found by the load
  const early = L.add(`${say(20, 21, 22)}.txt`);
  L.db.run("INSERT INTO tasks(file_id, stage, state, priority, sort_key, updated_at) VALUES (?, 'text', 3, 1, 0, 0)", [early]);
  await L.p.close();
  await L.p.init(L.ctx);
  await L.p.warm();
  await L.p.stats(); await L.writer.flush();
  assert.deepEqual(await L.runStage(), [[early, 'done']]);
  L.p.onLibrary([bad]);
  await L.p.stats();
  assert.equal((await L.p.candidates('', { text: say(45, 46, 49) }))[0].id, bad);
});

test('provider: nothing runs until the table is installed; removing it frees the worker; not offered: flag off', async () => {
  const L = await library({ ready: false });
  await L.p.init(L.ctx);
  assert.equal(L.p.capabilities.semanticSearch, true);           // offered: this engine can answer meaning searches
  await L.p.warm();
  L.p.onLibrary([1]);
  assert.deepEqual(await L.p.candidates('', { text: say(0, 1, 2) }), []);
  assert.equal(L.state.workers, 0);
  await assert.rejects(L.p.embedFile({ id: 1, name: 'a.txt', ext: 'txt' }), (e) => e.code === 'E_UNSUPPORTED');
  L.state.ready = true;
  await L.p.warm();                                              // the leader calls it on modelReady
  assert.equal(L.state.alive, 1);
  L.state.ready = false;
  for (const fn of L.state.events.models) fn({ id: MODEL_ID, state: 'absent' });
  assert.equal(L.state.alive, 0);
  assert.deepEqual(await L.p.candidates('', { text: say(0, 1, 2) }), []);
  await L.p.close();
  assert.deepEqual([L.state.events.models.size, L.state.events.modelReady.size], [0, 0]);

  // the catalogue answers late: the flag follows with a capabilities event
  let open;
  const late = await library({ listed: false, mlReady: new Promise((r) => { open = r; }) });
  const t0 = Date.now();
  await late.p.init(late.ctx);
  assert.ok(Date.now() - t0 >= 1000);
  assert.equal(late.p.capabilities.semanticSearch, false);
  late.state.listed = true;
  open();
  await until(() => late.state.caps === 1);
  assert.equal(late.p.capabilities.semanticSearch, true);
  // no catalogue entry at all
  const none = await library({ listed: false });
  await none.p.init(none.ctx);
  assert.equal(none.p.capabilities.semanticSearch, false);
});

test('provider: a table that is not the published one blocks the stage instead of failing files', async () => {
  const bent = Buffer.from(table256); bent[9000] ^= 1;
  const L = await library({ files: { 'embeddings.int8.bin': bent, 'vocab.txt': vocabText } });
  const id = L.add('a.txt', { content: say(0, 1, 2, 3) });
  await L.p.init(L.ctx);
  assert.deepEqual(await L.runStage(), [[id, 'blocked']]);
  assert.equal(L.state.alive, 0);
  await assert.rejects(L.p.candidates('', { text: say(0, 1, 2) }), (e) => ['E_UNSUPPORTED', 'E_HASH_MISMATCH'].includes(e.code));
  assert.equal(L.state.workers, 1);                              // not tried again at once
});

test('embed stage: declared model, who gets it, results', async () => {
  assert.equal(stage.stub, undefined);
  assert.deepEqual(stage.models, [{ id: MODEL_ID, role: 'primary' }]);
  assert.equal(stage.version, C.stageVersions.embed);
  const f = (o) => ({ id: 1, name: 'a.txt', ext: 'txt', kind: 'text', status: 'ok', sensitivity: 0, indexed_at: null, ...o });
  assert.equal(stage.applies(f()), false);                       // its text stage comes first
  assert.equal(stage.applies(f({ indexed_at: 5 })), true);
  assert.equal(stage.applies(f({ kind: 'image', ext: 'jpg' })), true);
  assert.equal(stage.applies(f({ kind: 'image', sensitivity: 1 })), false);
  assert.equal(stage.applies(f({ indexed_at: 5, status: 'missing' })), false);
  assert.deepEqual(await stage.run(f({ sensitivity: 1 })), { skip: 'private' });
  assert.deepEqual(await stage.run(f()), { blocked: `needs_model:${MODEL_ID}` });      // the module's provider was never started
  const L = await library({ provider });
  const id = L.add('b.txt', { content: say(0, 1, 2, 3) });
  await provider.init(L.ctx);
  const r = await stage.run(L.repo.fileRow(L.db, id), {});
  assert.equal(r.embeddingModel, EMBEDDING_MODEL);
  // the title chunk (smart title of the text) and the text itself
  assert.deepEqual(r.embeddings.map((x) => [x.col, x.charStart, x.model, x.vec.byteLength]),
    [['title', 0, EMBEDDING_MODEL, 512], ['content', 0, EMBEDDING_MODEL, 512]]);
  const empty = L.add('x.bin', {}, { kind: 'other' });
  assert.deepEqual((await stage.run({ ...L.repo.fileRow(L.db, empty) }, {})).embeddings, []);
  // the pinned revision of the catalogue is the one the rows are labelled with
  const cat = JSON.parse(readFileSync(path.join(ROOT, 'site/app/shared/models-web.json'), 'utf8')).models.find((m) => m.id === MODEL_ID);
  assert.ok(cat.base.includes(`/resolve/${EMBEDDING_MODEL.split('@')[1]}`));
});
