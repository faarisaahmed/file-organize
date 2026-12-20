// speech-worker.js — module Worker that runs Whisper with transformers.js (onnxruntime-web).
// Everything is loaded from THIS origin. Nothing here ever contacts huggingface.co or a CDN.
//
// Protocol (main -> worker)
//   { type:'load', model, device?, dtype?, threads?, ort? }      load / switch model
//        ort: 'plain' | 'asyncify' | 'jspi' (default: plain for CPU, asyncify when WebGPU is used)
//   { type:'transcribe', id, audio:Float32Array(16 kHz mono), mode?:'sequential'|'builtin', wordTimestamps?, language? }
//   { type:'cancel', id }                                         soft cancel (stops within one decoded token)
// Protocol (worker -> main)
//   { type:'download', file, loaded, total }   model download progress (bytes)
//   { type:'ready', loadMs, device, threads, crossOriginIsolated }
//   { type:'segments', id, segments:[{start,end,text}], processedSec, totalSec }   incremental results
//   { type:'done', id, segments, text, ms, cancelled }
//   { type:'error', id?, message }
import { env, pipeline, InterruptableStoppingCriteria, WhisperTextStreamer } from '../vendor/transformers/transformers.min.js';

// ---- the configuration that keeps every request same-origin ----------------------------------
const SITE = new URL('../', import.meta.url);            // -> https://<user>.github.io/file-organize/
// transformers.js has two ways to find a model: "local" (env.localModelPath) and "remote"
// (env.remoteHost, default https://huggingface.co/). We point the REMOTE host at our own site:
//   <site>/models/<org>/<name>/{config.json, tokenizer.json, ..., onnx/*.onnx}
// Why not the "local" mode? In 4.3.2 it (a) silently breaks if localModelPath is an absolute URL
// (the "does this file exist" probe is skipped -> "Cannot read properties of null (reading
// 'feature_extractor')"), and (b) with a root-relative path it probes every file with a full GET,
// so each .onnx is requested twice. The "remote" code path probes with `Range: bytes=0-0`,
// downloads each file once, and stores it in Cache Storage under its real same-origin URL.
env.allowLocalModels = false;
env.allowRemoteModels = true;
env.remoteHost = SITE.href;                              // NOT huggingface.co
env.remotePathTemplate = 'models/{model}/';              // default is '{model}/resolve/{revision}/'
env.useBrowserCache = true;                              // Cache Storage bucket "transformers-cache" (download once, offline afterwards)
env.useWasmCache = true;                                 // also keeps the ORT .wasm/.mjs in that bucket

const SR = 16000, WINDOW_S = 30;
let asr = null, loaded = null;
const stops = new Map(); // id -> InterruptableStoppingCriteria

function configureOrt({ ort, threads = 1, device }) {
  const w = env.backends.onnx.wasm;
  // Default: the plain CPU build (14.3 MB) unless some part of the model runs on WebGPU, which
  // needs the asyncify (or JSPI) build. Measured: plain is as fast as asyncify on CPU in Chromium,
  // WebKit and Firefox, and 12.6 MB smaller.
  ort ??= JSON.stringify(device).includes('webgpu') ? 'asyncify' : 'plain';
  // Without this, transformers.js points wasmPaths at https://cdn.jsdelivr.net/npm/onnxruntime-web@<ver>/dist/
  //   ''         -> ort-wasm-simd-threaded.wasm          14.3 MB  CPU only
  //   '.asyncify'-> ort-wasm-simd-threaded.asyncify.wasm 26.9 MB  CPU + WebGPU (the transformers.js default)
  //   '.jspi'    -> ort-wasm-simd-threaded.jspi.wasm     16.8 MB  CPU + WebGPU, needs WebAssembly JSPI
  const suffix = ort === 'plain' ? '' : '.' + ort;
  w.wasmPaths = {
    mjs: new URL(`vendor/ort/ort-wasm-simd-threaded${suffix}.mjs`, SITE).href,
    wasm: new URL(`vendor/ort/ort-wasm-simd-threaded${suffix}.wasm`, SITE).href,
  };
  // Threads need SharedArrayBuffer => only when the page is cross-origin isolated. ORT silently
  // falls back to 1 thread otherwise, we make it explicit.
  w.numThreads = self.crossOriginIsolated ? threads : 1;
  w.proxy = false; // we already are in a worker
}

async function load(msg) {
  const { model, device = 'wasm', dtype = 'q8', threads = 1, ort } = msg;
  const key = JSON.stringify([model, device, dtype, threads, ort]);
  if (loaded === key) return;
  if (asr) { await asr.dispose(); asr = null; }
  configureOrt({ ort, threads, device });
  const t0 = performance.now();
  asr = await pipeline('automatic-speech-recognition', model, {
    device, dtype,                    // both accept per-file objects, e.g. {encoder_model:'webgpu', decoder_model_merged:'wasm'}
    progress_callback: (p) => { if (p.status === 'progress') postMessage({ type: 'download', file: p.file, loaded: p.loaded, total: p.total }); },
  });
  loaded = key;
  postMessage({ type: 'ready', loadMs: Math.round(performance.now() - t0), model, device, dtype,
    threads: env.backends.onnx.wasm.numThreads, crossOriginIsolated: self.crossOriginIsolated });
}

const clean = (chunks, offset, limit) => chunks
  .map((c) => ({ start: +(offset + c.timestamp[0]).toFixed(2), end: +(offset + (c.timestamp[1] ?? limit)).toFixed(2), text: c.text.trim() }))
  .filter((c) => c.text);

// Sequential long-form decoding (same idea as openai/whisper's transcribe()):
// decode one 30 s window, keep the segments that finished inside it, and start the next window
// where the last finished segment ended. Gives progress + cancellation + bounded work per step.
async function transcribeSequential(id, audio, opts, stop) {
  const total = audio.length / SR, all = [];
  let seek = 0; // samples
  while (seek < audio.length && !stop.interrupted) {
    const win = audio.subarray(seek, seek + WINDOW_S * SR);
    const winS = win.length / SR, offset = seek / SR, isLast = seek + win.length >= audio.length;
    const out = await asr(win, { return_timestamps: opts.wordTimestamps ? 'word' : true, stopping_criteria: stop, ...opts.generate });
    if (stop.interrupted) break;
    let chunks = out.chunks ?? (out.text ? [{ timestamp: [0, winS], text: out.text }] : []); // models without timestamp tokens (Moonshine)
    let advance = winS;
    if (!opts.wordTimestamps && !isLast && chunks.length > 1) {
      // the last segment may be cut by the window edge: drop it and re-decode it in the next window
      const last = chunks[chunks.length - 1];
      if (last.timestamp[1] == null || last.timestamp[1] >= winS - 0.5) {
        advance = last.timestamp[0]; chunks = chunks.slice(0, -1);
      } else advance = last.timestamp[1];
    }
    if (!(advance > 1)) advance = winS; // never stall
    const segs = clean(chunks, offset, winS);
    all.push(...segs);
    seek += Math.round(advance * SR);
    postMessage({ type: 'segments', id, segments: segs, processedSec: Math.min(seek / SR, total), totalSec: total });
    await new Promise((r) => setTimeout(r)); // let a queued 'cancel' message in
  }
  return all;
}

// Built-in transformers.js chunking (30 s windows, 5 s stride, merged by longest common token run).
// One call for the whole buffer: it computes the mel features of ALL windows up front and only
// then starts decoding, so the only progress signal is a streamer's on_finalize (one per window).
async function transcribeBuiltin(id, audio, opts, stop) {
  const total = audio.length / SR; let n = 0;
  const streamer = new WhisperTextStreamer(asr.tokenizer, {
    on_finalize: () => { n++; postMessage({ type: 'segments', id, segments: [], processedSec: Math.min(n * 20, total), totalSec: total }); },
  });
  const out = await asr(audio, {
    return_timestamps: opts.wordTimestamps ? 'word' : true, chunk_length_s: 30, stride_length_s: 5,
    stopping_criteria: stop, streamer, ...opts.generate,
  });
  return clean(out.chunks ?? [{ timestamp: [0, total], text: out.text }], 0, total);
}

self.onmessage = async ({ data: msg }) => {
  try {
    if (msg.type === 'load') await load(msg);
    else if (msg.type === 'cancel') stops.get(msg.id)?.interrupt();
    else if (msg.type === 'transcribe') {
      const stop = new InterruptableStoppingCriteria(); stops.set(msg.id, stop);
      const t0 = performance.now();
      const opts = { wordTimestamps: !!msg.wordTimestamps, generate: msg.language ? { language: msg.language, task: 'transcribe' } : {} };
      const segments = await (msg.mode === 'builtin' ? transcribeBuiltin : transcribeSequential)(msg.id, msg.audio, opts, stop);
      stops.delete(msg.id);
      postMessage({ type: 'done', id: msg.id, segments, text: segments.map((s) => s.text).join(' '), ms: Math.round(performance.now() - t0), cancelled: stop.interrupted });
    }
  } catch (e) {
    postMessage({ type: 'error', id: msg.id, message: String(e?.stack || e) });
  }
};
