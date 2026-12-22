// Audio decoding helpers for the speech worker (docs/SPEC.md §7.5 memory budgets). Owner: P09.
// Lifted from docs/spikes/web-speech/site/app/audio-decode.js: a streaming 16 kHz mono resampler and the
// mediabunny + WebCodecs AudioDecoder path (bounded memory, works in workers). Short audio is decoded by Web Audio
// in the page instead (host.call('decodeAudio'), P07), because Web Audio does not exist in workers.
import { ERR, SiftError } from '../../contract.js';
import { MEDIABUNNY_URL } from './paths.js';

export const SR = 16000;
const OPUS_VORBIS = /opus|vorbis/i;

let mb = null;
export function mediabunny() { mb = mb || import(MEDIABUNNY_URL); return mb; }

/** WebKit (Safari) - its AudioDecoder claims opus/vorbis support, then crashes or hangs the page (web-speech). */
export function isWebKit(ua = (globalThis.navigator && navigator.userAgent) || '') {
  return /AppleWebKit/.test(ua) && !/Chrome|Chromium|Edg|OPR|Firefox/.test(ua);
}

/** Containers/codecs WebKit must never decode, judged from the name/mime alone (before any decode). */
export function webkitUnsafe(info = {}) {
  const mime = String(info.mime || '').toLowerCase();
  const ext = String(info.ext || '').toLowerCase().replace(/^\./, '');
  return /ogg|opus|webm|vorbis/.test(mime) || ['ogg', 'oga', 'opus', 'webm', 'weba', 'spx'].includes(ext);
}

/** Streaming linear-interpolation resampler + box filter when downsampling by >= 2. */
export class Resampler16k {
  constructor(inRate) { this.ratio = inRate / SR; this.pos = 0; this.tail = new Float32Array(0); }
  push(mono) {
    const src = new Float32Array(this.tail.length + mono.length);
    src.set(this.tail);
    src.set(mono, this.tail.length);
    const r = this.ratio;
    const n = Math.max(0, Math.floor((src.length - 1 - this.pos) / r) + 1);
    const out = new Float32Array(n);
    const w = Math.max(1, Math.round(r));
    for (let i = 0; i < n; i++) {
      const p = this.pos + i * r;
      const i0 = Math.floor(p);
      if (w === 1) { const f = p - i0; out[i] = src[i0] * (1 - f) + (src[i0 + 1] ?? src[i0]) * f; } else {
        let s = 0; let k = 0;
        for (let j = i0; j < i0 + w && j < src.length; j++, k++) s += src[j];
        out[i] = k ? s / k : 0;
      }
    }
    // never more than there is: the rest of a step past the end stays in pos, or every piece would add to the length
    const consumed = Math.min(Math.floor(this.pos + n * r), src.length);
    this.tail = src.slice(consumed);
    this.pos = this.pos + n * r - consumed;
    return out;
  }
}

/** Open the primary audio track of a Blob with mediabunny: {input, track, codec, duration}. Demux only, no decode.
 *  `mb` replaces the mediabunny module (tests). */
export async function probeAudio(blob, mb = null) {
  const { Input, BlobSource, ALL_FORMATS } = mb || await mediabunny();
  const input = new Input({ source: new BlobSource(blob), formats: ALL_FORMATS });
  let track = null;
  try { track = await input.getPrimaryAudioTrack(); } catch (e) { throw new SiftError(ERR.UNSUPPORTED_FORMAT, 'unreadable container'); }
  if (!track) return { input, track: null, codec: null, duration: null };
  let duration = null;
  try { duration = await input.computeDuration(); } catch { duration = null; }
  return { input, track, codec: track.codec || null, duration };
}

/**
 * Decode the primary audio track to 16 kHz mono PCM in pieces: `onPcm(Float32Array, endSec)` is awaited
 * (back-pressure). Decoding STOPS (the sample iterator is returned, which closes mediabunny's decoder) as soon as
 * onPcm returns false or `maxSec` seconds of audio were delivered: nothing past what the caller wants is decoded.
 * Returns {duration, codec, stoppedAt} (stoppedAt: seconds decoded when stopped early, else null) or null when the
 * file has no audio track. `mb` replaces the mediabunny module (tests).
 */
export async function streamAudio(blob, onPcm, { signal, webkit = isWebKit(), maxSec = 0, mb = null } = {}) {
  const lib = mb || await mediabunny();
  const { AudioSampleSink } = lib;
  const { track, codec, duration } = await probeAudio(blob, lib);
  if (!track) return null;
  if (webkit && OPUS_VORBIS.test(String(codec))) throw new SiftError(ERR.CODEC, `codec ${codec} is not safely decodable in this browser`);
  if (typeof AudioDecoder === 'undefined' || !(await track.canDecode())) {
    throw new SiftError(ERR.CODEC, `can't decode ${codec || 'this'} audio in this browser`);
  }
  const rs = new Resampler16k(track.sampleRate);
  const sink = new AudioSampleSink(track);
  const cap = Number(maxSec) > 0 ? Number(maxSec) : Infinity;
  let stoppedAt = null;
  for await (const sample of sink.samples()) {
    if (signal && signal.aborted) { sample.close(); throw new SiftError(ERR.CANCELLED, 'cancelled'); }
    const frames = sample.numberOfFrames;
    const ch = sample.numberOfChannels;
    const mono = new Float32Array(frames);
    const tmp = new Float32Array(frames);
    for (let c = 0; c < ch; c++) {
      sample.copyTo(tmp, { planeIndex: c, format: 'f32-planar' });
      for (let i = 0; i < frames; i++) mono[i] += tmp[i] / ch;
    }
    const end = sample.timestamp + sample.duration;
    sample.close();
    const more = await onPcm(rs.push(mono), end);
    if (more === false || end >= cap) { stoppedAt = end; break; }     // break -> iterator.return(): decoder closed
  }
  return { duration, codec, stoppedAt };
}
