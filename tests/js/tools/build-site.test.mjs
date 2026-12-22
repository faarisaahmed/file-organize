// tools/build-site.mjs lazy rules (docs/SPEC.md §10.6): the ML runtime is not part of the eager shell.
import test from 'node:test';
import assert from 'node:assert/strict';
import { isLazy } from '../../../tools/build-site.mjs';

test('vendor/transformers/* (wasm, .mjs loader, transformers.min.js) is lazy; the shell stays eager', () => {
  for (const rel of ['vendor/transformers/transformers.min.js', 'vendor/transformers/ort-wasm-simd-threaded.mjs',
    'vendor/transformers/ort-wasm-simd-threaded.wasm', 'vendor/pdfjs/pdf.min.mjs', 'lib/hljs/languages/rust.min.js']) {
    assert.equal(isLazy(rel), true, rel);
  }
  for (const rel of ['index.html', 'sw.js', 'boot.js', 'engine/web/ml/tf.js', 'vendor/manifest.json',
    'vendor/sqlite/sqlite3.wasm', 'vendor/transformers-extra/x.js', 'vendor/transformers/sub/x.js']) {
    assert.equal(isLazy(rel), false, rel);
  }
});

// W1-INFRA (docs/V2-PLAN.md §7.7): absolute src, derive verification, serve:false, the served catalogue, gates.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { fetchModels, modelFileUrl, servedCatalog, gates, LIMITS, runDeriveModel } from '../../../tools/build-site.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');
const tmp = (p) => fs.mkdtempSync(path.join(os.tmpdir(), `sift-bs-${p}-`));
const quiet = () => {};

/** A fake fetch over a URL -> bytes map that records every URL it is asked for. */
function fakeFetch(files) {
  const asked = [];
  const fn = async (url) => {
    asked.push(String(url));
    const b = files[String(url)];
    return b ? new Response(b) : new Response('nope', { status: 404 });
  };
  return { fn, asked };
}
const pin = (name, buf, extra = {}) => ({ name, bytes: buf.length, sha256: sha(buf), ...extra });

test('modelFileUrl: relative src/name against base; absolute https src as is; other schemes refused', () => {
  const m = { id: 'm', base: 'https://hub.example/org/m/resolve/abc/' };
  assert.equal(modelFileUrl(m, { name: 'onnx/a.onnx' }), 'https://hub.example/org/m/resolve/abc/onnx/a.onnx');
  assert.equal(modelFileUrl(m, { name: 'det.onnx', src: 'PP/det/x.onnx' }), 'https://hub.example/org/m/resolve/abc/PP/det/x.onnx');
  assert.equal(modelFileUrl(m, { name: 'x', src: 'https://other.example/r/x.bin' }), 'https://other.example/r/x.bin');
  assert.equal(modelFileUrl({ id: 'n' }, { name: 'x', src: 'https://other.example/x' }), 'https://other.example/x');
  assert.throws(() => modelFileUrl(m, { name: 'x', src: 'http://insecure.example/x' }), /https/);
  assert.throws(() => modelFileUrl({ id: 'n' }, { name: 'x' }), /base/);
});

test('fetchModels: absolute src, serve:false fetched+verified but not published, derive output verified, cache reuse', async () => {
  const out = tmp('out'); const cache = tmp('cache');
  const plain = Buffer.from('plain file');
  const other = Buffer.from('from another repo');
  const source = Buffer.from('fp32 source table');
  const derived = Buffer.from('DERIVED:' + source.toString());
  const base = 'https://hub.example/org/m/resolve/abc/';
  const net = fakeFetch({ [base + 'plain.txt']: plain, 'https://two.example/x/other.bin': other, [base + 'model.safetensors']: source });
  const calls = [];
  const derive = async ({ op, args, srcPath, outPath }) => {
    calls.push({ op, args });
    fs.writeFileSync(outPath, 'DERIVED:' + fs.readFileSync(srcPath, 'utf8'));
  };
  const spec = { schema: 1, models: [
    { id: 'm', base, files: [
      pin('table.bin', derived, { derive: { op: 'static-int8', from: 'model.safetensors', fromSha256: sha(source), fromBytes: source.length, args: { tensor: 'embeddings' } } }),
      pin('model.safetensors', source, { serve: false }),
      pin('plain.txt', plain),
      pin('other.bin', other, { src: 'https://two.example/x/other.bin' }),
    ] },
    { id: 'hidden', publish: false, base, files: [pin('h.bin', Buffer.from('h'))] },
  ] };
  const done = await fetchModels(out, { spec, cache, fetchFn: net.fn, derive, log: quiet });
  assert.deepEqual(net.asked.sort(), [base + 'model.safetensors', base + 'plain.txt', 'https://two.example/x/other.bin'].sort());
  assert.deepEqual(calls, [{ op: 'static-int8', args: { tensor: 'embeddings' } }]);
  const models = path.join(out, 'app/models');
  assert.equal(fs.readFileSync(path.join(models, 'm/table.bin'), 'utf8'), derived.toString());
  assert.equal(fs.readFileSync(path.join(models, 'm/other.bin'), 'utf8'), other.toString());
  assert.ok(!fs.existsSync(path.join(models, 'm/model.safetensors')), 'serve:false is not published');
  assert.ok(!fs.existsSync(path.join(models, 'hidden')), 'publish:false is skipped');
  assert.ok(fs.existsSync(path.join(cache, sha(source))) && fs.existsSync(path.join(cache, sha(derived))));
  assert.deepEqual(done.map((d) => [d.name, d.served, d.derived]),
    [['model.safetensors', false, false], ['plain.txt', true, false], ['other.bin', true, false], ['table.bin', true, true]]);
  // second build: everything from the cache, no network, no derive step (so no venv bootstrap)
  const net2 = fakeFetch({});
  const out2 = tmp('out2');
  await fetchModels(out2, { spec, cache, fetchFn: net2.fn, derive: () => { throw new Error('derive must not run'); }, log: quiet });
  assert.deepEqual(net2.asked, []);
  assert.equal(fs.readFileSync(path.join(out2, 'app/models/m/table.bin'), 'utf8'), derived.toString());
  for (const d of [out, cache, out2]) fs.rmSync(d, { recursive: true, force: true });
});

test('fetchModels: a derived file whose output differs from its pin fails the build; bad source pins too', async () => {
  const source = Buffer.from('src');
  const base = 'https://hub.example/r/';
  const net = fakeFetch({ [base + 'src.bin']: source, 'https://elsewhere.example/src.bin': source });
  const mk = (file) => ({ schema: 1, models: [{ id: 'm', base, files: [pin('src.bin', source, { serve: false }), file] }] });
  const run = (spec, derive = async ({ outPath }) => fs.writeFileSync(outPath, 'something else')) =>
    fetchModels(tmp('o'), { spec, cache: tmp('c'), fetchFn: net.fn, derive, log: quiet });
  const want = Buffer.from('expected');
  await assert.rejects(run(mk(pin('d.bin', want, { derive: { op: 'onnx-meta', from: 'src.bin', fromSha256: sha(source), fromBytes: 3 } }))),
    /d\.bin \(derived by onnx-meta\): size\/hash mismatch/);
  await assert.rejects(run(mk(pin('d.bin', want, { derive: { op: 'onnx-meta', from: 'src.bin', fromSha256: 'f'.repeat(64), fromBytes: 3 } }))),
    /disagree with src\.bin/);
  await assert.rejects(run(mk(pin('d.bin', want, { derive: { op: 'onnx-meta', from: 'src.bin' } }))), /fromSha256 and fromBytes/);
  await assert.rejects(run(mk(pin('d.bin', want, { derive: { op: 'onnx-meta', from: 'src.bin', fromSha256: sha(source), fromBytes: 3 } })),
    async () => {}), /wrote no output/);
  // derive.from as an absolute URL (a source that is not a file of the entry), pinned by fromSha256
  const ok = Buffer.from('DERIVED');
  await run({ schema: 1, models: [{ id: 'm', base, files: [
    pin('d.bin', ok, { derive: { op: 'onnx-extract', from: 'https://elsewhere.example/src.bin', fromSha256: sha(source), fromBytes: 3 } })] }] },
    async ({ outPath }) => fs.writeFileSync(outPath, 'DERIVED'));
  assert.ok(net.asked.includes('https://elsewhere.example/src.bin'));
  // a fetched file that does not match its pin
  const bad = { schema: 1, models: [{ id: 'm', base, files: [{ name: 'src.bin', bytes: 3, sha256: 'e'.repeat(64) }] }] };
  await assert.rejects(run(bad), /size\/hash mismatch/);
  await assert.rejects(run({ schema: 1, models: [{ id: 'm', base, files: [{ name: 'x', bytes: 1, sha256: null }] }] }), /no pinned sha256/);
});

test('servedCatalog: drops base/src/derive/serve and serve:false files, keeps everything the app reads', () => {
  const doc = { schema: 1, models: [{ id: 'm', label: 'L', licence: 'MIT', feature: 'meaning', auto: true, bundle: false,
    upstream: 'https://huggingface.co/x', licenceFile: 'LICENSES/models/m.txt', base: 'https://hub.example/r/', files: [
      { name: 'model.safetensors', bytes: 1, sha256: 'a'.repeat(64), serve: false },
      { name: 't.bin', bytes: 2, sha256: 'b'.repeat(64), derive: { op: 'static-int8', from: 'model.safetensors' } },
      { name: 'det.onnx', src: 'https://www.modelscope.example/det.onnx', bytes: 3, sha256: 'c'.repeat(64) },
    ] }] };
  const s = servedCatalog(doc);
  assert.deepEqual(s, { schema: 1, models: [{ id: 'm', label: 'L', licence: 'MIT', feature: 'meaning', auto: true, bundle: false,
    upstream: 'https://huggingface.co/x', licenceFile: 'LICENSES/models/m.txt', files: [
      { name: 't.bin', bytes: 2, sha256: 'b'.repeat(64) }, { name: 'det.onnx', bytes: 3, sha256: 'c'.repeat(64) }] }] });
  assert.equal(doc.models[0].files.length, 3, 'input untouched');
  // publish:false entries are not served, so the published catalogue does not name them; local test builds keep them
  const hidden = { schema: 1, models: [...doc.models, { id: 'local-only', publish: false, files: [{ name: 'a.onnx', bytes: 1, sha256: 'd'.repeat(64) }] }] };
  assert.deepEqual(servedCatalog(hidden).models.map((m) => m.id), ['m']);
  assert.deepEqual(servedCatalog(hidden, { unpublished: true }).models.map((m) => m.id), ['m', 'local-only']);
  const real = servedCatalog(JSON.parse(fs.readFileSync(path.join(ROOT, 'site/app/shared/models-web.json'), 'utf8')));
  assert.ok(real.models.length >= 6 && real.models.every((m) => m.publish !== false));
});

test('gates: per-file 95 MB, dist 700 MB, source maps', () => {
  assert.equal(LIMITS.fileBytes, 95 * 1024 * 1024);
  assert.equal(LIMITS.distBytes, 700 * 1024 * 1024);
  const out = tmp('gates');
  const appDir = path.join(out, 'app');
  fs.mkdirSync(path.join(appDir, 'models/m'), { recursive: true });
  const sparse = (rel, size) => { const p = path.join(out, rel); fs.writeFileSync(p, ''); fs.truncateSync(p, size); };
  sparse('app/models/m/ok.onnx', LIMITS.fileBytes - 1);
  let g = gates(out, [], appDir);
  assert.deepEqual(g.problems.filter((p) => !p.includes('scan_external_urls')), []);
  sparse('app/models/m/big.onnx', LIMITS.fileBytes);
  g = gates(out, [], appDir);
  assert.ok(g.problems.some((p) => /big\.onnx is 95\.0 MB \(limit 95 MB\)/.test(p)), g.problems.join('; '));
  fs.rmSync(path.join(out, 'app/models/m/big.onnx'));
  for (let i = 0; i < 7; i++) sparse(`app/models/m/part${i}.bin`, 90 * 1024 * 1024);
  g = gates(out, [], appDir);
  assert.ok(g.problems.some((p) => /^dist is \d+\.\d MB \(limit 700 MB\)$/.test(p)), g.problems.join('; '));
  fs.writeFileSync(path.join(appDir, 'x.js.map'), '{}');
  g = gates(out, [], appDir);
  assert.ok(g.problems.some((p) => /source map shipped: app\/x\.js\.map/.test(p)));
  fs.rmSync(out, { recursive: true, force: true });
});

test('the catalogue pins every file and every derive source; derived files are produced by tools/derive_model.py ops', () => {
  const cat = JSON.parse(fs.readFileSync(path.join(ROOT, 'site/app/shared/models-web.json'), 'utf8'));
  for (const m of cat.models) {
    const names = new Map(m.files.map((f) => [f.name, f]));
    for (const f of m.files) {
      assert.match(f.sha256, /^[0-9a-f]{64}$/, `${m.id}/${f.name}`);
      assert.ok(f.bytes > 0 && f.bytes < LIMITS.fileBytes, `${m.id}/${f.name} size`);
      if (f.src) assert.ok(!/^[a-z]+:/i.test(f.src) || f.src.startsWith('https://'), `${m.id}/${f.name} src`);
      if (!f.derive) continue;
      assert.ok(['static-int8', 'onnx-extract', 'onnx-meta'].includes(f.derive.op), f.derive.op);
      assert.match(f.derive.fromSha256, /^[0-9a-f]{64}$/);
      const src = names.get(f.derive.from);
      if (src) assert.deepEqual([src.sha256, src.bytes], [f.derive.fromSha256, f.derive.fromBytes], `${m.id}/${f.name} source pin`);
      else assert.match(f.derive.from, /^https:\/\//);
    }
    if (m.publish !== false) {
      const served = m.files.filter((f) => f.serve !== false);
      assert.ok(served.length > 0, `${m.id} serves files`);
      assert.ok(typeof m.feature === 'string' && typeof m.auto === 'boolean', `${m.id} feature/auto`);
    }
  }
});

// the real derive step, when this machine has a Python with numpy (tools/derive_model.py static-int8 needs only numpy)
function pythonWithNumpy() {
  for (const py of [path.join(ROOT, '.venv/bin/python'), path.join(ROOT, 'node_modules/.cache/sift-derive-venv/bin/python')]) {
    try { execFileSync(py, ['-c', 'import numpy'], { stdio: 'ignore' }); return py; } catch { /* next */ }
  }
  return null;
}

test('tools/derive_model.py static-int8 through the derive command line (golden bytes)', { skip: !pythonWithNumpy() && 'no Python with numpy' }, () => {
  const py = pythonWithNumpy();
  const dir = tmp('derive');
  const x = new Float32Array([0.5, -1.0, 0.25, 0.0, 0, 0, 0, 0, 2.54, -1.27, 0.01, -0.635]);
  const header = Buffer.from(JSON.stringify({ embeddings: { dtype: 'F32', shape: [3, 4], data_offsets: [0, 48] } }));
  const len = Buffer.alloc(8); len.writeBigUInt64LE(BigInt(header.length));
  fs.writeFileSync(path.join(dir, 'm.safetensors'), Buffer.concat([len, header, Buffer.from(x.buffer)]));
  execFileSync(py, ['-I', path.join(ROOT, 'tools/derive_model.py'), 'static-int8', '--in', path.join(dir, 'm.safetensors'),
    '--out', path.join(dir, 't.bin'), '--args', '{"tensor":"embeddings"}'], { stdio: 'ignore' });
  assert.equal(fs.readFileSync(path.join(dir, 't.bin')).toString('hex'),
    '5349465445380000010000000300000004000000000000000402013c0000803f0ad7a33c40812000000000007fc001e0');
  assert.equal(typeof runDeriveModel, 'function');
  fs.rmSync(dir, { recursive: true, force: true });
});
