// Where people speak in a recording: Silero VAD v5 on 16 kHz mono PCM (docs/V2-PLAN.md §5.3). Owner: W3-SPEECH.
// Two parts: a scorer (one speech probability per 32 ms frame, needs the model) and a segmenter (pure rules over those
// probabilities, Node-testable). Moonshine has no timestamps, so the segments' start and end are the transcript's
// times; what is not in a segment (silence, room tone, music) never reaches the speech model.
export const SR = 16000;
export const FRAME = 512;            // Silero v5 scores 512 samples (32 ms) at 16 kHz ...
const CONTEXT = 64;                  // ... each prefixed with the last 64 samples of the frame before it
const STATE = 2 * 128;

const SILENCE_PEAK = 0.004;          // the same gate as whisper.js: a stretch this quiet is not speech
const QUIET_FRAMES = 16;             // after 0.5 s of it, frames are 0 without running the model

/** The VAD model id in models-web.json. */
export const VAD_MODEL = 'silero-vad';

export const VAD_RULES = Object.freeze({
  threshold: 0.5,                    // speech starts here ...
  release: 0.35,                     // ... and goes on until the probability drops below this (Silero's threshold - 0.15)
  minSpeechSec: 0.25,                // shorter bursts are dropped (a click, a cough)
  minSilenceSec: 0.3,                // a shorter dip does not end a segment
  padSec: 0.2,                       // kept on both sides (soft consonants)
  mergeGapSec: 0.3,                  // padded segments closer than this become one
  maxSec: 25,                        // longer speech without a pause is cut where speech is least likely
});

/**
 * Streaming segmentation: push one probability per frame, get the segments that are settled.
 *   const s = createSegmenter(); for (p of probs) out.push(...s.push(p)); out.push(...s.finish(totalSamples));
 * Segments are {start, end} in samples, in order, never overlapping. `keepFrom` is the first sample a later segment
 * can still need: everything before it may be dropped.
 */
export function createSegmenter(rules = {}) {
  const r = { ...VAD_RULES, ...rules };
  const S = (sec) => Math.round(sec * SR);
  const minSpeech = S(r.minSpeechSec); const minSilence = S(r.minSilenceSec); const pad = S(r.padSec);
  const mergeGap = S(r.mergeGapSec); const max = S(r.maxSec);
  let pos = 0;                 // samples scored
  let open = null;             // speech going on: {start, last, probs, cont} (cont: goes on after a cut)
  let hold = null;             // a finished segment the next one may still join: {start, end, raw} (raw: unpadded end)
  let floor = 0;               // end of the last segment given out

  const paddedStart = (o) => (o.cont ? o.start : Math.max(floor, o.start - pad));
  const joins = (o, end) => Boolean(hold) && !o.cont && o.start - pad - hold.end < mergeGap && end + pad - hold.start <= max;

  /** Give out the held segment; `next` (the following speech) shares a short pause with it. */
  function release(out, next) {
    if (!hold) return;
    const end = next ? Math.min(hold.end, Math.round((hold.raw + next.start) / 2)) : hold.end;
    out.push({ start: hold.start, end });
    floor = end;
    hold = null;
  }

  function close(out) {
    const o = open;
    open = null;
    if (o.last - o.start < minSpeech && !o.cont) return;
    if (joins(o, o.last)) { hold.end = o.last + pad; hold.raw = o.last; return; }
    release(out, o);
    hold = { start: paddedStart(o), end: o.last + pad, raw: o.last };
  }

  /** Cut speech that has gone on for maxSec at the least speech-like frame of its second half. */
  function cut(out) {
    const { probs, start, last } = open;
    let at = probs.length >> 1;
    for (let i = at; i < probs.length; i++) if (probs[i] < probs[at]) at = i;
    release(out, open);
    const end = start + at * FRAME + (FRAME >> 1);
    out.push({ start: paddedStart(open), end });
    floor = end;
    open = { start: end, last: Math.max(last, end), probs: probs.slice(at + 1), cont: true };
  }

  return {
    push(p) {
      const out = [];
      const end = pos + FRAME;
      if (open) {
        open.probs.push(p);
        if (p >= r.release) open.last = end;
        else if (end - open.last >= minSilence) close(out);
      } else if (p >= r.threshold) open = { start: pos, last: end, probs: [p], cont: false };
      pos = end;
      if (open) {
        if (open.last - open.start >= minSpeech && hold && !joins(open, open.last)) release(out, open);
        if (end - open.start >= max) cut(out);
      } else if (hold && end - pad - hold.end >= mergeGap) release(out);
      return out;
    },
    finish(total = pos) {
      const out = [];
      if (open) close(out);
      release(out);
      return out.map((s) => ({ start: s.start, end: Math.min(s.end, total) })).filter((s) => s.end > s.start);
    },
    get keepFrom() {
      if (hold) return hold.start;
      return open ? paddedStart(open) : Math.max(floor, pos - pad);
    },
  };
}

/** Segments of a whole list of probabilities (tests). */
export function segmentsOf(probs, rules, total) {
  const s = createSegmenter(rules);
  const out = [];
  for (const p of probs) out.push(...s.push(p));
  return out.concat(s.finish(total));
}

/**
 * Silero's recurrent state around `run(input, state) -> {p, state}`: 64 samples of context and the 2x1x128 state go from
 * frame to frame. Returns `score(frame: Float32Array(512)) -> Promise<number>`; long quiet stretches answer 0 without
 * the model, which then starts afresh.
 */
export function createScorer(run) {
  const input = new Float32Array(CONTEXT + FRAME);
  let state = new Float32Array(STATE);
  let quiet = 0;
  return async function score(frame) {
    let peak = 0;
    for (let i = 0; i < FRAME; i++) { const v = Math.abs(frame[i]); if (v > peak) peak = v; }
    quiet = peak < SILENCE_PEAK ? quiet + 1 : 0;
    input.copyWithin(0, FRAME);
    input.set(frame, CONTEXT);
    if (quiet > QUIET_FRAMES) {
      if (quiet === QUIET_FRAMES + 1) state = new Float32Array(STATE);
      return 0;
    }
    const r = await run(input, state);
    state = r.state;
    return r.p;
  };
}

/** Load Silero VAD through transformers.js (its ORT build, its same-origin fetch). @returns {{scorer(), dispose()}} */
export async function loadVad(T, { id = VAD_MODEL, device = 'wasm' } = {}) {
  const model = await T.AutoModel.from_pretrained(id, { config: { model_type: 'custom' }, dtype: 'fp32', device });
  const sr = new T.Tensor('int64', [BigInt(SR)], []);
  const run = async (input, state) => {
    const r = await model({
      input: new T.Tensor('float32', input.slice(), [1, input.length]), sr, state: new T.Tensor('float32', state, [2, 1, 128]),
    });
    return { p: Number(r.output.data[0]), state: Float32Array.from(r.stateN.data) };
  };
  return {
    /** A scorer with its own state: one per recording. */
    scorer: () => createScorer(run),
    async dispose() { await model.dispose(); },
  };
}
