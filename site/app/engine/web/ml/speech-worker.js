// Speech worker (docs/SPEC.md §7.1 speech, §7.3, §7.5, §10.2; docs/V2-PLAN.md §5.3). Owner: P09; v2: W3-SPEECH.
// Module worker, blob-bootstrapped by the MlClient; terminated after web.speechIdleKillSec idle and on cancel (instant,
// frees all WASM memory). Everything runs through transformers.js 4.3.2 on the plain ORT wasm build.
//   moonshine-base   English: Silero VAD finds the speech, Moonshine transcribes it segment by segment (moonshine.js)
//   whisper-base     other languages: 30 s windows, the language is asked from the model first (whisper.js)
//   whisper-tiny.en  English, for people who installed it before Moonshine
// Which of them runs is decided outside (moonshine.js speechRoute). With `detect: 'whisper-base'` Moonshine's worker
// also has whisper-base: it names the language of the first speech and takes over when that is not English.
// RPC (rpc.js wire format, called by the leader):
//   load(modelId, {detect?})                        -> {model}
//   transcribePcm(samples:Float32Array 16 kHz mono, {model, detect?, maxSec?}) -> {segments, text, language, seconds}
//   transcribeFile(file, {model, detect?, maxSec?})  -> same, decoded here with mediabunny + WebCodecs in pieces
//                                                      (long audio, §7.5); {noAudio:true} when there is no audio track
//   probe(file)                                      -> {codec, duration, hasAudio}
import { createRpc } from '../../rpc.js';
import { ERR, SiftError } from '../../contract.js';
import { loadTransformers } from './tf.js';
import { createTranscriber, loadWhisper, pieces } from './whisper.js';
import { MOONSHINE, createSpeechTranscriber, loadMoonshine } from './moonshine.js';
import { loadVad } from './vad.js';
import { streamAudio, probeAudio } from './audio.js';

const OTHER_LANGUAGE_P = 0.5;        // whisper-base must be this sure before it takes over from Moonshine

let T = null;
let loaded = null;                   // {id, detect, whisper?, moonshine?, vad?, dispose()}

const checkId = (id) => {
  if (typeof id !== 'string' || !/^[\w.-]+$/.test(id)) throw new SiftError(ERR.BAD_REQUEST, 'bad model id');
  return id;
};

async function load(id, { detect = null } = {}) {
  checkId(id);
  if (detect) checkId(detect);
  if (loaded && loaded.id === id && loaded.detect === detect) return;
  if (loaded) { const old = loaded; loaded = null; try { await old.dispose(); } catch { /* gone */ } }
  T = await loadTransformers();
  const parts = {};
  try {
    if (id === MOONSHINE) {
      parts.vad = await loadVad(T);
      parts.moonshine = await loadMoonshine(T, { id });
      if (detect) parts.whisper = await loadWhisper(T, detect);
    } else parts.whisper = await loadWhisper(T, id);
  } catch (e) {
    await disposeAll(parts);
    throw e;
  }
  loaded = { id, detect, ...parts, dispose: () => disposeAll(parts) };
}

async function disposeAll(parts) {
  for (const m of Object.values(parts)) { try { await m.dispose(); } catch { /* gone */ } }
}

/** A push-style transcriber for the loaded models plus the language of what it heard. */
function start(signal, maxSec) {
  const stop = new T.InterruptableStoppingCriteria();
  if (signal) signal.addEventListener('abort', () => stop.interrupt(), { once: true });
  const o = { signal, maxSec };
  const whisperTranscriber = (session, extra) => createTranscriber((win) => session.asr(win, { stopping_criteria: stop }), { ...o, ...extra });
  const { whisper, moonshine, vad } = loaded;
  if (!moonshine) {
    const session = whisper.session();
    return { tr: whisperTranscriber(session), language: () => session.language() || 'und' };
  }
  let language = 'en';
  const other = whisper ? async (pcm) => {
    const d = await whisper.detect(pcm);
    if (!d.language || d.language === 'en' || d.p < OTHER_LANGUAGE_P) return null;
    language = d.language;
    // what it gets is already cut at maxSec
    return (startSec) => whisperTranscriber(whisper.session(language), { startSec, maxSec: 0 });
  } : null;
  const tr = createSpeechTranscriber({ score: vad.scorer(), transcribe: (pcm) => moonshine.transcribe(pcm, { stop }), other }, o);
  return { tr, language: () => language };
}

async function finish({ tr, language }) {
  const r = await tr.end();
  if (r.cancelled) throw new SiftError(ERR.CANCELLED, 'cancelled');
  return { segments: r.segments, text: r.segments.map((s) => s.text).join(' '), language: language(), seconds: r.seconds };
}

const handlers = {
  async load([id, opts]) { await load(id, opts || {}); return { model: loaded.id }; },
  async transcribePcm([samples, opts = {}], meta) {
    if (!(samples instanceof Float32Array)) throw new SiftError(ERR.BAD_REQUEST, 'samples must be a Float32Array');
    await load(opts.model, opts);
    const run = start(meta.signal, opts.maxSec || 0);
    for (const p of pieces(samples)) { await run.tr.push(p); if (run.tr.full || meta.signal.aborted) break; }
    return finish(run);
  },
  async transcribeFile([file, opts = {}], meta) {
    await load(opts.model, opts);
    const run = start(meta.signal, opts.maxSec || 0);
    // stop decoding as soon as maxSec of audio is in (tr.full): the rest of a long file is never decoded
    const info = await streamAudio(file, async (pcm) => {
      if (!run.tr.full) await run.tr.push(pcm);
      return !run.tr.full && !meta.signal.aborted;
    }, { signal: meta.signal, maxSec: opts.maxSec || 0 });
    if (!info) return { segments: [], text: '', language: 'und', seconds: 0, noAudio: true };
    return finish(run);
  },
  async probe([file]) {
    const p = await probeAudio(file);
    return { codec: p.codec, duration: p.duration, hasAudio: Boolean(p.track) };
  },
};

createRpc(self, handlers);
