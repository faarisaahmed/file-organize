#!/usr/bin/env node
// MobileCLIP-S0 label table generator (docs/SPEC.md §6.10.5, §7.1 labels). Owner: P09. Dev/build time only.
//
//   node tools/gen_clip_labels.mjs [--out site/app/models/mobileclip-s0/labels.json] [--check <sha256>] [--with-model]
//
// --with-model also places the other pinned files of the browser model (models-web.json "mobileclip-s0": the fp16
// vision encoder, config.json, preprocessor_config.json) next to labels.json, fetched once into the model cache and
// hash-checked, so a local build (tools/build-site.mjs copies site/app/models/) serves the whole optional model and
// Settings -> Helpers lists it (it is publish:false: never built for GitHub Pages, §16.3 Q1).
//
// The browser never runs the MobileCLIP *text* tower: it ships only the vision encoder plus this table of text
// embeddings, one row per prompt of site/app/shared/labels.json "mobileclip" (prompt -> canonical label id).
// The text model (Xenova/mobileclip_s0 onnx/text_model.onnx, fp32, 170 MB, pinned revision + SHA-256 below) is
// downloaded once into node_modules/.cache/sift-models/ and run with transformers.js 4.3.2 (browser build, pinned
// onnxruntime-web wasm, one thread) in headless Chromium through Playwright; nothing leaves the machine but the
// pinned Hugging Face downloads.
//
// Output (deterministic for pinned inputs; embeddings are L2-normalised, then stored as int16 = round(x * 32767),
// which removes last-bit float noise between machines and halves the size):
//   {schema:1, model:'mobileclip-s0', revision, template:'a photo of {}', dim:512, dtype:'int16', scale:32767,
//    labels:[canonical id per row], prompts:[prompt per row], b64:<base64 little-endian int16 rows x dim>}
// Prints bytes + sha256 so they can be pinned in site/app/shared/models-web.json.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CACHE = path.join(ROOT, 'node_modules/.cache/sift-models');
export const REPO = 'Xenova/mobileclip_s0';
export const REVISION = '757d59c9c6870a76a4b0306f05f5061bca15c39f';
export const TEMPLATE = 'a photo of {}';
export const SCALE = 32767;
// Text-side files of the pinned revision (size + SHA-256 verified on every fetch).
// Output of this generator for these inputs: 233,168 bytes, sha256 7f3c73263030cdb272a21276749cf1ddcee0d75e4b312b3692d9b7f1744907a1
// (pinned in site/app/shared/models-web.json; --check <sha256> fails on any difference).
export const TEXT_FILES = [
  { name: 'config.json', bytes: 344, sha256: '8e33c1f2634a33de3e38715f9809ef86742aacbe31c310c66fc2636755458d56' },
  { name: 'tokenizer.json', bytes: 2224081, sha256: '72ed5c96db5729294468543e4bc75fce14ca63f58e37300290189ba1c1e52b85' },
  { name: 'tokenizer_config.json', bytes: 763, sha256: 'a7d9d24f248071b792e4a3b56ab0539c2f40eec8da56d6fd91fb3a50058acebd' },
  { name: 'onnx/text_model.onnx', bytes: 169807789, sha256: 'f6e9bd5742bfc515889e901634d8a2ff2a57fab8564e4ad3760e800b1a51b77c' },
];

const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex');

async function fetchPinned(f) {
  fs.mkdirSync(CACHE, { recursive: true });
  if (f.sha256) {
    const cached = path.join(CACHE, f.sha256);
    if (fs.existsSync(cached)) return fs.readFileSync(cached);
  }
  const byName = path.join(CACHE, `mobileclip-text-${REVISION.slice(0, 12)}-${f.name.replace(/\//g, '_')}`);
  if (!f.sha256 && fs.existsSync(byName)) {
    const buf = fs.readFileSync(byName);
    if (buf.length === f.bytes) return buf;
  }
  const url = `https://huggingface.co/${REPO}/resolve/${REVISION}/${f.name}`;
  const res = await fetch(url, { redirect: 'follow', headers: { 'user-agent': 'sift-build' } });
  if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`);
  const buf = Buffer.from(await res.arrayBuffer());
  if (buf.length !== f.bytes) throw new Error(`${f.name}: ${buf.length} bytes, expected ${f.bytes}`);
  if (f.sha256 && sha256(buf) !== f.sha256) throw new Error(`${f.name}: sha256 mismatch`);
  fs.writeFileSync(f.sha256 ? path.join(CACHE, f.sha256) : byName, buf);
  return buf;
}

/** Rows of the table in a stable order: labels.json "mobileclip" insertion order. */
export function promptRows(labelsJson) {
  const map = labelsJson.mobileclip || {};
  return Object.keys(map).filter((p) => !p.startsWith('...') && map[p]).map((p) => ({ prompt: p, label: map[p] }));
}

/** Float rows (already L2-normalised) -> the int16 base64 table document. */
export function encodeTable(rows, vectors, dim) {
  const q = new Int16Array(rows.length * dim);
  for (let r = 0; r < rows.length; r++) {
    const v = vectors[r];
    let n = 0;
    for (let i = 0; i < dim; i++) n += v[i] * v[i];
    n = Math.sqrt(n) || 1;
    for (let i = 0; i < dim; i++) q[r * dim + i] = Math.max(-SCALE, Math.min(SCALE, Math.round((v[i] / n) * SCALE)));
  }
  const le = Buffer.alloc(q.length * 2);
  for (let i = 0; i < q.length; i++) le.writeInt16LE(q[i], i * 2);
  return {
    schema: 1, model: 'mobileclip-s0', revision: REVISION, template: TEMPLATE, dim, dtype: 'int16', scale: SCALE,
    labels: rows.map((r) => r.label), prompts: rows.map((r) => r.prompt), b64: le.toString('base64'),
  };
}

const MIME = { '.js': 'text/javascript', '.mjs': 'text/javascript', '.wasm': 'application/wasm', '.json': 'application/json',
  '.onnx': 'application/octet-stream', '.html': 'text/html' };

export async function generate() {
  const labelsJson = JSON.parse(fs.readFileSync(path.join(ROOT, 'site/app/shared/labels.json'), 'utf8'));
  const rows = promptRows(labelsJson);
  if (!rows.length) throw new Error('labels.json has no "mobileclip" prompts');
  const files = new Map();
  for (const f of TEXT_FILES) files.set(`/models/mobileclip-text/${f.name}`, await fetchPinned(f));
  // transformers.js 4.3.2 (browser build) + the pinned onnxruntime-web wasm, run single-threaded in headless
  // Chromium: onnxruntime-node 1.30 needs macOS 14, and WASM float math is the same on every machine.
  const T = path.join(ROOT, 'node_modules/@huggingface/transformers/dist/transformers.min.js');
  const ORT = path.join(ROOT, 'node_modules/onnxruntime-web/dist');
  files.set('/transformers.min.js', fs.readFileSync(T));
  for (const ext of ['mjs', 'wasm']) files.set(`/ort/ort-wasm-simd-threaded.${ext}`, fs.readFileSync(path.join(ORT, `ort-wasm-simd-threaded.${ext}`)));
  files.set('/', Buffer.from('<!doctype html><title>gen</title>'));
  // a loopback-only static server (Playwright route bodies of 170 MB kill the page)
  const http = await import('node:http');
  const server = http.createServer((req, res) => {
    const body = files.get(new URL(req.url, 'http://x').pathname);
    if (!body) { res.writeHead(404); res.end('missing'); return; }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(req.url)] || 'text/html', 'Content-Length': body.length });
    res.end(body);
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const ORIGIN = `http://127.0.0.1:${server.address().port}`;
  const { chromium } = await import('playwright');
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage();
    // nothing but the loopback server may be contacted
    await page.route('**/*', (route) => (route.request().url().startsWith(ORIGIN + '/') ? route.continue() : route.abort()));
    page.on('crash', () => console.error('gen_clip_labels: page crashed'));
    page.on('console', (m) => { if (process.env.SIFT_DEBUG) console.error('page:', m.text()); });
    await page.goto(ORIGIN + '/');
    const texts = rows.map((r) => TEMPLATE.replace('{}', r.prompt));
    const out = await page.evaluate(async ({ texts, origin }) => {
      const T = await import(origin + '/transformers.min.js');
      T.env.allowLocalModels = false; T.env.allowRemoteModels = true;
      T.env.remoteHost = origin + '/'; T.env.remotePathTemplate = 'models/{model}/';
      T.env.useBrowserCache = false; T.env.useWasmCache = false;
      T.env.backends.onnx.wasm.wasmPaths = { mjs: origin + '/ort/ort-wasm-simd-threaded.mjs', wasm: origin + '/ort/ort-wasm-simd-threaded.wasm' };
      T.env.backends.onnx.wasm.numThreads = 1;
      const tokenizer = await T.AutoTokenizer.from_pretrained('mobileclip-text');
      const model = await T.CLIPTextModelWithProjection.from_pretrained('mobileclip-text', { dtype: 'fp32', device: 'wasm' });
      const vectors = []; let dim = 0;
      for (let i = 0; i < texts.length; i += 16) {
        const inputs = tokenizer(texts.slice(i, i + 16), { padding: 'max_length', max_length: 77, truncation: true });
        const { text_embeds: e } = await model(inputs);
        dim = e.dims[1];
        for (let b = 0; b < e.dims[0]; b++) vectors.push(Array.from(e.data.subarray(b * dim, (b + 1) * dim)));
      }
      await model.dispose();
      return { vectors, dim };
    }, { texts, origin: ORIGIN });
    return encodeTable(rows, out.vectors, out.dim);
  } finally {
    await browser.close();
    server.close();
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const at = (k) => { const i = args.indexOf(k); return i >= 0 ? args[i + 1] : null; };
  const out = path.resolve(ROOT, at('--out') || 'site/app/models/mobileclip-s0/labels.json');
  const check = at('--check');
  const withModel = args.includes('--with-model');
  generate().then(async (doc) => {
    const buf = Buffer.from(JSON.stringify(doc) + '\n');
    const h = sha256(buf);
    fs.mkdirSync(path.dirname(out), { recursive: true });
    fs.writeFileSync(out, buf);
    console.log(`gen_clip_labels: ${doc.labels.length} rows x ${doc.dim} -> ${path.relative(ROOT, out)} ${buf.length} bytes sha256 ${h}`);
    if (check && check !== h) { console.error(`gen_clip_labels: sha256 ${h} != expected ${check}`); process.exit(1); }
    if (withModel) {
      const cat = JSON.parse(fs.readFileSync(path.join(ROOT, 'site/app/shared/models-web.json'), 'utf8')).models.find((m) => m.id === 'mobileclip-s0');
      for (const f of cat.files) {
        if (f.name === 'labels.json') continue;
        const buf = await fetchPinned({ name: f.name, bytes: f.bytes, sha256: f.sha256 });
        const dst = path.join(path.dirname(out), f.name);
        fs.mkdirSync(path.dirname(dst), { recursive: true });
        fs.writeFileSync(dst, buf);
        console.log(`gen_clip_labels: ${f.name} ${buf.length} bytes -> ${path.relative(ROOT, dst)}`);
      }
    }
  }).catch((e) => { console.error(String((e && e.stack) || e)); process.exit(1); });
}
