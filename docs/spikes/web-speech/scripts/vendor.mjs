#!/usr/bin/env node
// DEV-TIME vendoring step (the only thing in this spike that talks to the internet).
// Copies the prebuilt runtimes out of node_modules and downloads model files into site/, so the
// site is 100% self-hosted at runtime. In the real project this is what a CI step (or a one-off
// `npm run vendor`) would do before publishing the Pages artifact.
//
//   node scripts/vendor.mjs            # runtimes + default model set
//   node scripts/vendor.mjs --all      # also the bigger comparison models used in the spike
import { mkdir, copyFile, stat, writeFile, rename } from 'node:fs/promises';
import { createWriteStream, existsSync } from 'node:fs';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SITE = path.join(ROOT, 'site');
const NM = path.join(ROOT, 'node_modules');
const ALL = process.argv.includes('--all');

async function cp(src, dst) {
  await mkdir(path.dirname(dst), { recursive: true });
  await copyFile(src, dst);
  console.log('copied', path.relative(SITE, dst), ((await stat(dst)).size / 1e6).toFixed(2), 'MB');
}
async function dl(url, dst) {
  if (existsSync(dst)) return;
  await mkdir(path.dirname(dst), { recursive: true });
  for (let attempt = 1; ; attempt++) {
    try {
      const r = await fetch(url, { headers: { 'user-agent': 'vendor-script' } });
      if (!r.ok) throw new Error(`${r.status} ${url}`);
      await pipeline(Readable.fromWeb(r.body), createWriteStream(dst + '.part'));
      await rename(dst + '.part', dst);
      console.log('downloaded', path.relative(SITE, dst), ((await stat(dst)).size / 1e6).toFixed(2), 'MB');
      return;
    } catch (e) {
      if (attempt >= 4 || /^404/.test(e.message)) throw e;
      console.log('retry', url, e.message);
    }
  }
}

// ---- 1. runtimes -----------------------------------------------------------------------------
// transformers.min.js is the fully-bundled browser build (onnxruntime-web JS is inside it).
await cp(path.join(NM, '@huggingface/transformers/dist/transformers.min.js'), path.join(SITE, 'vendor/transformers/transformers.min.js'));
// The ORT WASM binaries are NOT inside that bundle; by default they come from cdn.jsdelivr.net.
// The files must be from the exact onnxruntime-web version transformers.js depends on.
// SHIP: the plain build (CPU, 14.3 MB). Only add .asyncify (26.9 MB, CPU+WebGPU) if the WebGPU
// option is offered; .jspi (16.8 MB) works in Chromium only. All three are copied here for the spike.
for (const v of ['', '.asyncify', '.jspi']) for (const ext of ['mjs', 'wasm'])
  await cp(path.join(NM, `onnxruntime-web/dist/ort-wasm-simd-threaded${v}.${ext}`), path.join(SITE, `vendor/ort/ort-wasm-simd-threaded${v}.${ext}`));
// whisper.cpp WASM build (needs SharedArrayBuffer -> only usable when cross-origin isolated)
await cp(path.join(NM, '@transcribe/shout/src/shout/shout.wasm.js'), path.join(SITE, 'vendor/transcribe/shout.wasm.js'));
for (const f of ['index.js', 'FileTranscriber.js', 'StreamTranscriber.js', 'Transcriber.js', 'utils.js'])
  await cp(path.join(NM, '@transcribe/transcriber/src', f), path.join(SITE, 'vendor/transcribe/transcriber', f));
await cp(path.join(NM, 'coi-serviceworker/coi-serviceworker.js'), path.join(SITE, 'vendor/coi/coi-serviceworker.upstream.js'));

// ---- 2. models -------------------------------------------------------------------------------
const HF = 'https://huggingface.co';
const JSON_FILES = ['config.json', 'generation_config.json', 'preprocessor_config.json', 'tokenizer.json', 'tokenizer_config.json'];
const Q8 = ['onnx/encoder_model_quantized.onnx', 'onnx/decoder_model_merged_quantized.onnx'];
const models = {
  'onnx-community/whisper-tiny.en': [...Q8, ...(ALL ? ['onnx/encoder_model.onnx', 'onnx/encoder_model_fp16.onnx', 'onnx/decoder_model_merged_fp16.onnx', 'onnx/decoder_model_merged_q4.onnx'] : [])],
  'onnx-community/whisper-base.en': [...Q8, ...(ALL ? ['onnx/encoder_model.onnx', 'onnx/encoder_model_fp16.onnx'] : [])],
  ...(ALL ? {
    'onnx-community/whisper-base': Q8,
    'onnx-community/whisper-tiny': Q8,
    'onnx-community/whisper-small.en': Q8,          // decoder is 156.8 MB -> over the 100 MB Pages limit
    'distil-whisper/distil-small.en': Q8,           // 92.3 + 79.8 MB -> both under 100 MB
    'onnx-community/whisper-base.en_timestamped': Q8, // exports cross-attentions -> word-level timestamps
    'onnx-community/moonshine-base-ONNX': Q8,
  } : {}),
};
for (const [repo, files] of Object.entries(models))
  for (const f of [...JSON_FILES, ...files]) {
    try { await dl(`${HF}/${repo}/resolve/main/${f}`, path.join(SITE, 'models', repo, f)); }
    catch (e) { console.log('SKIP', repo, f, e.message); }
  }
// whisper.cpp ggml models
const ggml = ['ggml-tiny.en-q5_1.bin', 'ggml-base.en-q5_1.bin', ...(ALL ? ['ggml-small.en-q5_1.bin'] : [])];
for (const f of ggml) await dl(`${HF}/ggerganov/whisper.cpp/resolve/main/${f}`, path.join(SITE, 'models/ggml', f));
console.log('done');
