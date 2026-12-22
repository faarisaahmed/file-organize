// Long-form Whisper decoding in 30 s windows (docs/SPEC.md §7.1 speech). Owner: P09.
// Lifted from docs/spikes/web-speech/site/app/speech-worker.js (transcribeSequential), reshaped to consume PCM as
// a stream so long files decoded piecewise by mediabunny never sit in memory whole: decode one 30 s window, keep the
// segments that finished inside it, and start the next window where the last finished segment ended (a segment cut
// by the window edge is decoded again in the next window). Pure: `asr(window)` is injected (Node-testable).
// v2 (W3-SPEECH): whisper-tiny.en is the legacy English helper and whisper-base (fp16 encoder) the one for other
// languages; transformers.js decodes a multilingual Whisper as English unless it is told the language, so
// detectLanguage() asks the model first (loadWhisper).
export const SR = 16000;
export const WINDOW_S = 30;
const SILENCE_PEAK = 0.004;          // a window this quiet is skipped (Whisper invents words in silence)

const FRAME = 320;                   // 20 ms analysis frames for the leading-quiet check
const QUIET_RMS_MIN = 0.002;         // frames below this RMS are never speech
const QUIET_REL = 0.1;               // ... nor frames below 10% of the window's loudest frame
const LEAD_TRIM_S = 1.0;             // a window starting with more quiet than this is moved to the speech onset
const LEAD_PAD_S = 0.4;              // kept before the onset (soft consonants)

/**
 * Seconds of quiet (silence or a noise floor) at the start of a window: the first 20 ms frame whose RMS reaches
 * max(QUIET_RMS_MIN, 10% of the loudest frame). Whisper stamps the first segment of a window at 0 s whatever
 * silence precedes it (the screen recording's "deploy the staging server" said at 5 s came back at 0 s, the
 * lecture's second sentence at 54.8 s came back at 30 s, the start of its window), so windows start at the speech.
 */
export function leadingQuiet(pcm) {
  const n = Math.floor(pcm.length / FRAME);
  if (!n) return 0;
  const rms = new Float32Array(n);
  let ref = 0;
  for (let f = 0; f < n; f++) {
    let sum = 0;
    for (let i = f * FRAME, e = i + FRAME; i < e; i++) sum += pcm[i] * pcm[i];
    rms[f] = Math.sqrt(sum / FRAME);
    if (rms[f] > ref) ref = rms[f];
  }
  const thr = Math.max(QUIET_RMS_MIN, ref * QUIET_REL);
  for (let f = 0; f < n; f++) if (rms[f] >= thr) return (f * FRAME) / SR;
  return (n * FRAME) / SR;
}

/** Peak absolute sample value. */
export function peak(pcm) {
  let p = 0;
  for (let i = 0; i < pcm.length; i++) { const v = Math.abs(pcm[i]); if (v > p) p = v; }
  return p;
}

/**
 * Window bookkeeping: chunks [{timestamp:[start, end|null], text}] of a window of winS seconds starting at offset.
 * Returns {segments:[{start, end, text}], advance} (advance in seconds, > 1 unless the window is the last one).
 */
export function settleWindow(chunks, { offset, winS, isLast }) {
  let list = (chunks || []).filter((c) => c && Array.isArray(c.timestamp));
  let advance = winS;
  if (!isLast && list.length > 1) {
    const last = list[list.length - 1];
    if (last.timestamp[1] == null || last.timestamp[1] >= winS - 0.5) { advance = last.timestamp[0]; list = list.slice(0, -1); } else advance = last.timestamp[1];
  }
  if (!(advance > 1)) advance = winS;           // never stall
  const segments = list.map((c) => ({
    start: Math.round((offset + Number(c.timestamp[0] || 0)) * 100) / 100,
    end: Math.round((offset + Number(c.timestamp[1] ?? winS)) * 100) / 100,
    text: String(c.text || '').trim(),
  })).filter((s) => s.text);
  return { segments, advance };
}

/**
 * Push-style windowed transcriber over 16 kHz mono PCM pieces.
 *   const tr = createTranscriber(asr, {signal, onWindow, maxSec, startSec}); await tr.push(pcm) …; const r = await tr.end();
 * push() runs every full window before it resolves (back-pressure for a streaming decoder). startSec is where the first
 * pushed sample is in the recording (a transcriber that takes over in the middle).
 * @param {(win:Float32Array)=>Promise<{chunks?:object[], text?:string}>} asr
 * @param {{signal?:AbortSignal, onWindow?:(segs:object[], processedSec:number)=>void, maxSec?:number, startSec?:number}} [o]
 */
export function createTranscriber(asr, o = {}) {
  const WIN = WINDOW_S * SR;
  const buf = new Float32Array(WIN * 2);
  let len = 0;                 // samples in buf
  let offset = Number(o.startSec) || 0;   // seconds at buf[0]
  let total = 0;               // samples received
  let full = false;            // maxSec reached
  const all = [];
  const maxSamples = o.maxSec ? Math.floor(o.maxSec * SR) : Infinity;
  const aborted = () => Boolean(o.signal && o.signal.aborted);

  async function step(isLast) {
    const n = Math.min(len, WIN);
    const win = buf.subarray(0, n);
    const winS = n / SR;
    let segments = [];
    let advance = winS;
    const loud = peak(win) >= SILENCE_PEAK;
    const lead = loud ? leadingQuiet(win) : 0;
    if (lead > LEAD_TRIM_S) {
      // move the window to the speech onset; it refills from the stream before the model runs
      const drop = Math.round((lead - LEAD_PAD_S) * SR);
      buf.copyWithin(0, drop, len);
      len -= drop;
      offset += drop / SR;
      return;
    }
    if (loud) {
      const out = await asr(win.slice());
      const chunks = out && Array.isArray(out.chunks) ? out.chunks : (out && out.text ? [{ timestamp: [0, winS], text: out.text }] : []);
      ({ segments, advance } = settleWindow(chunks, { offset, winS, isLast }));
    }
    all.push(...segments);
    const drop = Math.min(len, Math.max(1, Math.round(advance * SR)));
    buf.copyWithin(0, drop, len);
    len -= drop;
    offset += drop / SR;
    if (o.onWindow) o.onWindow(segments, offset);
  }

  return {
    get full() { return full; },
    async push(piece) {
      if (full || aborted()) return;
      let p = piece;
      if (total + p.length >= maxSamples) { p = p.subarray(0, Math.max(0, maxSamples - total)); full = true; }
      total += p.length;
      let i = 0;
      while (i < p.length) {
        const take = Math.min(p.length - i, buf.length - len);
        buf.set(p.subarray(i, i + take), len);
        len += take;
        i += take;
        while (len >= WIN) {
          if (aborted()) return;
          await step(false);
        }
      }
    },
    async end() {
      while (len > SR / 2 && !aborted()) await step(true);
      return { segments: all, seconds: total / SR, cancelled: aborted() };
    },
  };
}

/** Transcribe an (async) iterable of PCM pieces. */
export async function transcribeStream(pcmPieces, asr, o = {}) {
  const tr = createTranscriber(asr, o);
  for await (const p of pcmPieces) { await tr.push(p); if (tr.full || (o.signal && o.signal.aborted)) break; }
  return tr.end();
}

/** Split one PCM buffer into window-sized pieces (no copies). */
export function* pieces(pcm, size = WINDOW_S * SR) {
  for (let i = 0; i < pcm.length; i += size) yield pcm.subarray(i, Math.min(pcm.length, i + size));
}

// ------------------------------------------------------------------ the models
const LANGUAGE_MIN_P = 0.5;          // less sure than this: the language of this window only, asked again for the next

/** The likeliest language of a multilingual Whisper's first decoder step: {language, p} (p over the languages only). */
export function pickLanguage(logits, langToId) {
  const all = Object.entries(langToId || {}).map(([token, id]) => ({ language: token.replace(/^<\|(.+)\|>$/, '$1'), v: logits[id] }));
  if (!all.length) return { language: null, p: 0 };
  const top = all.reduce((a, b) => (b.v > a.v ? b : a));
  const sum = all.reduce((n, x) => n + Math.exp(x.v - top.v), 0);
  return { language: top.language, p: 1 / sum };
}

/**
 * Load a Whisper model: {multilingual, detect(pcm) -> {language, p}, session() -> {asr(win, extra), language()}, dispose()}.
 * A session keeps the language of one recording: decided by the first window the model is sure about.
 */
export async function loadWhisper(T, id, { device = 'wasm' } = {}) {
  const multilingual = !/\.en$/.test(id);
  // the fp16 encoder is what makes whisper-base better (docs/v2-audit/web-power.md section 5)
  const dtype = multilingual ? { encoder_model: 'fp16', decoder_model_merged: 'q8' } : 'q8';
  const pipe = await T.pipeline('automatic-speech-recognition', id, { dtype, device });

  async function detect(pcm) {
    if (!multilingual) return { language: 'en', p: 1 };
    const { input_features } = await pipe.processor(pcm.length > WINDOW_S * SR ? pcm.subarray(0, WINDOW_S * SR) : pcm);
    const conf = pipe.model.generation_config;
    const start = new T.Tensor('int64', [BigInt(conf.decoder_start_token_id)], [1, 1]);
    const { logits } = await pipe.model({ input_features, decoder_input_ids: start });
    return pickLanguage(logits.data, conf.lang_to_id);
  }

  return {
    multilingual,
    detect,
    session(known = null) {
      let sure = multilingual ? known : 'en';
      let last = sure;
      return {
        language: () => last,
        async asr(win, extra = {}) {
          if (!sure) {
            const d = await detect(win);
            last = d.language || last;
            if (d.p >= LANGUAGE_MIN_P) sure = d.language;
          }
          return pipe(win, { return_timestamps: true, ...(multilingual ? { language: sure || last || 'en', task: 'transcribe' } : {}), ...extra });
        },
      };
    },
    async dispose() { await pipe.dispose(); },
  };
}
