// Speech worker (docs/SPEC.md §7.1 speech, §7.3, §7.5, §10.2). Owner: P09. Module worker, blob-bootstrapped by the
// MlClient; terminated after web.speechIdleKillSec idle and on cancel (instant, frees all WASM memory).
// Whisper (whisper-tiny.en q8 by default, whisper-base q8 if installed) through transformers.js 4.3.2 on the plain
// ORT wasm build, decoded in 30 s windows (whisper.js). Lifted from docs/spikes/web-speech/site/app/speech-worker.js.
// RPC (rpc.js wire format, called by the leader):
//   load(modelId)                                   -> {model}
//   transcribePcm(samples:Float32Array 16 kHz mono, {model, maxSec?}) -> {segments, text, language, seconds}
//   transcribeFile(file, {model, maxSec?})           -> same, decoded here with mediabunny + WebCodecs in pieces
//                                                      (long audio, §7.5); {noAudio:true} when there is no audio track
//   probe(file)                                      -> {codec, duration, hasAudio}
import { createRpc } from '../../rpc.js';
import { ERR, SiftError } from '../../contract.js';
import { loadTransformers } from './tf.js';
import { createTranscriber, pieces } from './whisper.js';
import { streamAudio, probeAudio } from './audio.js';

let asr = null;
let loadedId = null;
let T = null;

async function load(id) {
  if (typeof id !== 'string' || !/^[\w.-]+$/.test(id)) throw new SiftError(ERR.BAD_REQUEST, 'bad model id');
  if (asr && loadedId === id) return;
  if (asr) { try { await asr.dispose(); } catch { /* gone */ } asr = null; loadedId = null; }
  T = await loadTransformers();
  asr = await T.pipeline('automatic-speech-recognition', id, { dtype: 'q8', device: 'wasm' });
  loadedId = id;
}

const englishOnly = (id) => /\.en$/.test(String(id));

function runner(signal) {
  const stop = new T.InterruptableStoppingCriteria();
  if (signal) signal.addEventListener('abort', () => stop.interrupt(), { once: true });
  return (win) => asr(win, { return_timestamps: true, stopping_criteria: stop });
}

function result(r, id) {
  const segments = r.segments;
  return { segments, text: segments.map((s) => s.text).join(' '), language: englishOnly(id) ? 'en' : 'und', seconds: r.seconds };
}

const handlers = {
  async load([id]) { await load(id); return { model: loadedId }; },
  async transcribePcm([samples, opts = {}], meta) {
    if (!(samples instanceof Float32Array)) throw new SiftError(ERR.BAD_REQUEST, 'samples must be a Float32Array');
    await load(opts.model);
    const tr = createTranscriber(runner(meta.signal), { signal: meta.signal, maxSec: opts.maxSec || 0 });
    for (const p of pieces(samples)) { await tr.push(p); if (tr.full || meta.signal.aborted) break; }
    const r = await tr.end();
    if (r.cancelled) throw new SiftError(ERR.CANCELLED, 'cancelled');
    return result(r, loadedId);
  },
  async transcribeFile([file, opts = {}], meta) {
    await load(opts.model);
    const tr = createTranscriber(runner(meta.signal), { signal: meta.signal, maxSec: opts.maxSec || 0 });
    // stop decoding as soon as maxSec of audio is in (tr.full): the rest of a long file is never decoded
    const info = await streamAudio(file, async (pcm) => {
      if (!tr.full) await tr.push(pcm);
      return !tr.full && !meta.signal.aborted;
    }, { signal: meta.signal, maxSec: opts.maxSec || 0 });
    if (!info) return { segments: [], text: '', language: englishOnly(loadedId) ? 'en' : 'und', seconds: 0, noAudio: true };
    const r = await tr.end();
    if (r.cancelled) throw new SiftError(ERR.CANCELLED, 'cancelled');
    return result(r, loadedId);
  },
  async probe([file]) {
    const p = await probeAudio(file);
    return { codec: p.codec, duration: p.duration, hasAudio: Boolean(p.track) };
  },
};

createRpc(self, handlers);
