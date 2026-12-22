// English speech: Moonshine base over Silero VAD segments (docs/V2-PLAN.md §5.3). Owner: W3-SPEECH.
// Moonshine (MIT) hears English better than whisper-tiny.en at higher speed, but it gives no timestamps and loses
// sentences after a long silence, so it is fed one VAD segment at a time (vad.js) and the segment's start and end are
// the transcript's times (timeSentences() refines long ones). Everything here but loadMoonshine is free of the model (Node-testable).
import { FRAME, SR, VAD_MODEL, createSegmenter } from './vad.js';

export const MOONSHINE = 'moonshine-base';
export const WHISPER_MULTI = 'whisper-base';
export const WHISPER_LEGACY = 'whisper-tiny.en';

const TOKENS_PER_SEC = 6.5;          // Moonshine repeats itself without a limit; people say fewer tokens than this
const MARGIN = Math.round(0.2 * SR);   // silence around every segment (loadMoonshine)
const DETECT_SPEECH_SEC = 6;         // speech listened to before the language is decided ...
const DETECT_SPAN_SEC = 60;          // ... or this much audio since the first word

/**
 * Which installed models transcribe a file: {model, needs, detect}. `needs` is every model the worker loads; `detect`
 * (whisper-base, when it is installed too) names the language first and takes over when it is not English.
 * Without a usable set: {model: null, missing: <the id to install>}.
 *   Moonshine + Silero VAD  English; the default
 *   whisper-base            other languages (English too when Moonshine is not there)
 *   whisper-tiny.en         English, for people who installed it before Moonshine
 */
export function speechRoute(isReady) {
  const multi = isReady(WHISPER_MULTI);
  if (isReady(MOONSHINE) && isReady(VAD_MODEL)) {
    return multi ? { model: MOONSHINE, needs: [MOONSHINE, VAD_MODEL, WHISPER_MULTI], detect: WHISPER_MULTI }
      : { model: MOONSHINE, needs: [MOONSHINE, VAD_MODEL], detect: null };
  }
  if (multi) return { model: WHISPER_MULTI, needs: [WHISPER_MULTI], detect: null };
  if (isReady(WHISPER_LEGACY)) return { model: WHISPER_LEGACY, needs: [WHISPER_LEGACY], detect: null };
  return { model: null, needs: [], detect: null, missing: isReady(MOONSHINE) ? VAD_MODEL : MOONSHINE };
}

const r2 = (v) => Math.round(v * 100) / 100;

const PART_SEC = 5;                  // a segment longer than this is timed sentence by sentence
const PART_MAX_SEC = 8;              // text without punctuation is cut at a word after this much
const HOP = 160;                     // 10 ms
const PAUSE_REACH_SEC = 2.5;         // a pause this far from where a sentence should end can still be its end

/** Text -> parts of a few seconds each: at sentence ends, and at commas (or any word) where a sentence is long. */
function textParts(text, sec) {
  const perChar = sec / Math.max(1, text.length);
  const out = [];
  let cur = '';
  for (const word of text.split(/\s+/).filter(Boolean)) {
    cur += (cur ? ' ' : '') + word;
    const t = cur.length * perChar;
    if ((/[.?!]["')\]]*$/.test(word) && t >= 1.5) || (/[,;:]$/.test(word) && t >= PART_SEC) || t >= PART_MAX_SEC) { out.push(cur); cur = ''; }
  }
  if (cur) { if (out.length && cur.length * perChar < 1.5) out[out.length - 1] += ` ${cur}`; else out.push(cur); }
  return out;
}

/**
 * Times inside a long segment: people who talk without a 0.3 s pause give 25 s segments, too coarse for "Said at 0:42".
 * The text is cut into sentences; each ends at the longest short pause near the place its share of the letters says.
 * @returns {{start:number, end:number, text:string}[]} seconds from the start of `pcm`
 */
export function timeSentences(text, pcm) {
  const sec = pcm.length / SR;
  const parts = sec > PART_SEC ? textParts(text, sec) : [text];
  if (parts.length < 2) return [{ start: 0, end: sec, text }];
  const n = Math.floor(pcm.length / HOP);
  const rms = new Float32Array(n);
  for (let f = 0; f < n; f++) { let e = 0; for (let i = f * HOP; i < (f + 1) * HOP; i++) e += pcm[i] * pcm[i]; rms[f] = Math.sqrt(e / HOP); }
  const loud = Float32Array.from(rms).sort()[Math.floor(n * 0.9)] || 0;
  const pauses = [];                 // {at, len} in seconds
  for (let f = 0, from = -1; f <= n; f++) {
    if (f < n && rms[f] < loud * 0.08) { if (from < 0) from = f; } else if (from >= 0) {
      if (f - from >= 5) pauses.push({ at: ((from + f) / 2) * (HOP / SR), len: (f - from) * (HOP / SR) });
      from = -1;
    }
  }
  const out = [];
  let start = 0;
  let left = parts.reduce((a, p) => a + p.length, 0);
  for (let i = 0; i < parts.length; i++) {
    let end = sec;
    if (i < parts.length - 1) {
      const guess = start + (sec - start) * (parts[i].length / left);
      let best = -Infinity;
      end = guess;
      for (const p of pauses) {
        const off = Math.abs(p.at - guess);
        const score = Math.min(p.len, 0.5) - off * 0.15;
        if (p.at > start + 0.3 && p.at < sec - 0.3 && off <= PAUSE_REACH_SEC && score > best) { best = score; end = p.at; }
      }
    }
    out.push({ start, end, text: parts[i] });
    left -= parts[i].length;
    start = end;
  }
  return out;
}

/**
 * Push-style transcriber with the interface of whisper.js createTranscriber: await push(pcm) ...; await end().
 * push() finishes every settled segment before it resolves (back-pressure); at most about a segment of audio is kept.
 * @param {{score:(frame:Float32Array)=>Promise<number>, transcribe:(pcm:Float32Array)=>Promise<string>,
 *   other?:(pcm:Float32Array)=>Promise<null|((startSec:number)=>{push:Function, end:Function})>}} m
 *   `other` hears the first seconds of speech and answers null (English) or the transcriber that takes over from there.
 * @param {{signal?:AbortSignal, maxSec?:number, rules?:object}} [o]
 */
export function createSpeechTranscriber(m, o = {}) {
  const seg = createSegmenter(o.rules);
  const maxSamples = o.maxSec ? Math.floor(o.maxSec * SR) : Infinity;
  const aborted = () => Boolean(o.signal && o.signal.aborted);
  const segments = [];
  let buf = new Float32Array(SR * 4);
  let base = 0;                // sample number of buf[0]
  let len = 0;
  let scored = 0;              // samples scored
  let total = 0;
  let full = false;
  let held = m.other ? [] : null;      // segments waiting for the language
  let taken = null;                    // the transcriber that took over

  const audio = (s) => buf.subarray(s.start - base, Math.min(s.end - base, len));

  function append(p) {
    const keep = Math.min(held && held.length ? held[0].start : seg.keepFrom, scored);
    if (len + p.length > buf.length) {
      const drop = Math.max(0, keep - base);
      const size = Math.max(buf.length, len - drop + p.length);
      const next = size > buf.length ? new Float32Array(Math.ceil(size * 1.5)) : buf;
      next.set(buf.subarray(drop, len));
      buf = next;
      base += drop;
      len -= drop;
    }
    buf.set(p, len);
    len += p.length;
  }

  async function write(s) {
    if (aborted()) return;
    const pcm = audio(s).slice();
    const text = String(await m.transcribe(pcm) || '').trim();
    if (!text || aborted()) return;
    const at = s.start / SR;
    for (const t of timeSentences(text, pcm)) segments.push({ start: r2(at + t.start), end: r2(Math.min(at + t.end, total / SR)), text: t.text });
  }

  async function decide() {
    const list = held;
    held = null;
    if (!list.length || aborted()) return;
    const n = list.reduce((sum, s) => sum + audio(s).length, 0);
    const pcm = new Float32Array(n);
    let at = 0;
    for (const s of list) { pcm.set(audio(s), at); at += audio(s).length; }
    const make = await m.other(pcm);
    if (make) {
      const from = list[0].start;
      taken = make(from / SR);
      await taken.push(buf.slice(from - base, len));
      return;
    }
    for (const s of list) await write(s);
  }

  async function settle(list) {
    for (const s of list) {
      if (taken || aborted()) return;
      if (!held) { await write(s); continue; }
      held.push(s);
      const speech = held.reduce((sum, h) => sum + h.end - h.start, 0);
      if (speech >= DETECT_SPEECH_SEC * SR || s.end - held[0].start >= DETECT_SPAN_SEC * SR) await decide();
    }
  }

  async function frames(end) {
    while (scored + FRAME <= end && !taken && !aborted()) {
      const p = await m.score(buf.subarray(scored - base, scored - base + FRAME));
      scored += FRAME;
      await settle(seg.push(p));
    }
  }

  return {
    get full() { return full; },
    async push(piece) {
      if (full || aborted()) return;
      let p = piece;
      if (total + p.length >= maxSamples) { p = p.subarray(0, Math.max(0, maxSamples - total)); full = true; }
      total += p.length;
      if (taken) { await taken.push(p); return; }
      append(p);
      await frames(base + len);
    },
    async end() {
      if (!taken && !aborted()) {
        const rest = (FRAME - ((base + len - scored) % FRAME)) % FRAME;
        if (base + len > scored) append(new Float32Array(rest));         // the last frame, filled up with silence
        await frames(base + len);
        if (!taken) await settle(seg.finish(total));
        if (held) await decide();
      }
      const more = taken && !aborted() ? (await taken.end()).segments : [];
      return { segments: segments.concat(more), seconds: total / SR, cancelled: aborted(), taken: Boolean(taken) };
    },
  };
}

/** Load Moonshine base (fp16 encoder, q8 decoder). @returns {{transcribe(pcm, {stop}?): Promise<string>, dispose()}} */
export async function loadMoonshine(T, { id = MOONSHINE, device = 'wasm' } = {}) {
  const [model, tokenizer] = await Promise.all([
    T.AutoModelForSpeechSeq2Seq.from_pretrained(id, { dtype: { encoder_model: 'fp16', decoder_model_merged: 'q8' }, device }),
    T.AutoTokenizer.from_pretrained(id),
  ]);
  return {
    async transcribe(speech, { stop } = {}) {
      // Moonshine mishears or drops the first and last word when the audio starts or stops in the middle of speech (a
      // recording that begins with its first word, a cut after 25 s): "blue drawer" came back as "blue Drora"
      const pcm = new Float32Array(speech.length + 2 * MARGIN);
      pcm.set(speech, MARGIN);
      const ids = await model.generate({
        input_values: new T.Tensor('float32', pcm, [1, pcm.length]),
        max_new_tokens: Math.ceil((pcm.length / SR) * TOKENS_PER_SEC) + 2, ...(stop ? { stopping_criteria: stop } : {}),
      });
      return tokenizer.batch_decode(ids, { skip_special_tokens: true })[0] || '';
    },
    async dispose() { await model.dispose(); },
  };
}
