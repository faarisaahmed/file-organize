// audio-decode.js — turn any audio/video File/Blob into 16 kHz mono Float32 PCM for Whisper.
//
// Two strategies:
//  A. decodeWithWebAudio(blob)   main thread only. One call, widest codec coverage (whatever the
//     browser's media stack can play), but needs the WHOLE compressed file in an ArrayBuffer and
//     produces the whole PCM at once. Fine up to a few hundred MB.
//  B. streamWithMediabunny(blob, onPcm)   works in a Worker. Reads the Blob in small ranges,
//     demuxes in JS, decodes with WebCodecs AudioDecoder, resamples to 16 kHz mono and hands out
//     PCM incrementally -> memory stays bounded however large the file is (multi-GB videos).
//  decodeTo16kMono(blob) picks B when possible and falls back to A.
export const SR = 16000;

/** A. Web Audio. OfflineAudioContext(…, 16000).decodeAudioData resamples to 16 kHz for us. */
export async function decodeWithWebAudio(blob) {
  const Ctx = globalThis.OfflineAudioContext || globalThis.webkitOfflineAudioContext;
  if (!Ctx) throw new Error('Web Audio is not available here (it does not exist in Workers)');
  const ctx = new Ctx(1, 1, SR);
  const buf = await ctx.decodeAudioData(await blob.arrayBuffer()); // throws EncodingError on unsupported codecs / no audio track
  const out = new Float32Array(buf.length);
  for (let c = 0; c < buf.numberOfChannels; c++) {
    const ch = buf.getChannelData(c);
    for (let i = 0; i < ch.length; i++) out[i] += ch[i] / buf.numberOfChannels; // downmix
  }
  return out;
}

/** Streaming linear-interpolation resampler + downmix (good enough for ASR; input is low-passed by a box filter when downsampling by >=2). */
export class Resampler16k {
  constructor(inRate) { this.ratio = inRate / SR; this.pos = 0; this.tail = new Float32Array(0); }
  /** mono Float32Array at the input rate -> Float32Array at 16 kHz */
  push(mono) {
    const src = new Float32Array(this.tail.length + mono.length); src.set(this.tail); src.set(mono, this.tail.length);
    const r = this.ratio, n = Math.max(0, Math.floor((src.length - 1 - this.pos) / r) + 1), out = new Float32Array(n);
    const w = Math.max(1, Math.round(r)); // box-filter width
    for (let i = 0; i < n; i++) {
      const p = this.pos + i * r, i0 = Math.floor(p);
      if (w === 1) { const f = p - i0; out[i] = src[i0] * (1 - f) + (src[i0 + 1] ?? src[i0]) * f; }
      else { let s = 0, k = 0; for (let j = i0; j < i0 + w && j < src.length; j++, k++) s += src[j]; out[i] = s / k; }
    }
    const consumed = Math.floor(this.pos + n * r);
    this.tail = src.slice(Math.min(consumed, src.length)); this.pos = this.pos + n * r - consumed;
    return out;
  }
}

/**
 * B. mediabunny + WebCodecs. `onPcm(Float32Array16k, endTimeSec)` is awaited (back-pressure).
 * Returns { duration, codec, sampleRate, channels } or throws if there is no decodable audio track.
 */
export async function streamWithMediabunny(blob, onPcm, { signal } = {}) {
  const { Input, BlobSource, ALL_FORMATS, AudioSampleSink } = await import('../vendor/mediabunny.min.mjs');
  const input = new Input({ source: new BlobSource(blob), formats: ALL_FORMATS });
  const track = await input.getPrimaryAudioTrack();
  if (!track) throw new Error('no audio track');
  if (!(await track.canDecode())) throw new Error(`cannot decode audio codec "${track.codec}" with WebCodecs in this browser`);
  const info = { duration: await input.computeDuration(), codec: track.codec, sampleRate: track.sampleRate, channels: track.numberOfChannels };
  const rs = new Resampler16k(track.sampleRate);
  const sink = new AudioSampleSink(track);
  for await (const sample of sink.samples()) {
    if (signal?.aborted) { sample.close(); break; }
    const frames = sample.numberOfFrames, ch = sample.numberOfChannels, mono = new Float32Array(frames), tmp = new Float32Array(frames);
    for (let c = 0; c < ch; c++) {
      sample.copyTo(tmp, { planeIndex: c, format: 'f32-planar' });
      for (let i = 0; i < frames; i++) mono[i] += tmp[i] / ch;
    }
    const end = sample.timestamp + sample.duration;
    sample.close();
    await onPcm(rs.push(mono), end);
  }
  return info;
}

/** Collect the streamed PCM into one buffer (use the callback form directly for very long files). */
export async function decodeWithMediabunny(blob) {
  const parts = []; let n = 0;
  const info = await streamWithMediabunny(blob, (pcm) => { parts.push(pcm); n += pcm.length; });
  const out = new Float32Array(n); let o = 0; for (const p of parts) { out.set(p, o); o += p.length; }
  return Object.assign(out, { info });
}

/**
 * Pick a decoder. Order chosen from the measured format matrix (results/decode-*.json):
 *  1. Web Audio first when we are on the main thread and the file is not huge: it is the fastest
 *     path in every browser (Firefox: 12.5 s vs 214 s for the 12-min m4a) and covers wav, mp3,
 *     m4a/aac, flac, ogg/vorbis, opus, mp4, webm everywhere except WebKit (no ogg/opus, no .mov).
 *  2. mediabunny + WebCodecs for files too big to hold in memory, inside Workers (no Web Audio
 *     there), and for WebKit's .mov. NEVER for vorbis/opus in WebKit: its AudioDecoder claims
 *     support and then crashes or hangs the page (measured in WebKit 26.0).
 * Throws if neither works (e.g. a video with no audio track) -> mark the file "no speech" and move on.
 */
export async function decodeTo16kMono(blob, { maxWebAudioBytes = 512 * 1024 * 1024 } = {}) {
  const errors = [];
  const hasWebAudio = typeof (globalThis.OfflineAudioContext || globalThis.webkitOfflineAudioContext) !== 'undefined';
  if (hasWebAudio && blob.size <= maxWebAudioBytes) {
    try { return { pcm: await decodeWithWebAudio(blob), via: 'webaudio' }; } catch (e) { errors.push('webaudio: ' + (e.message || e.name)); }
  }
  if (typeof AudioDecoder !== 'undefined') {
    const isWebKit = /AppleWebKit/.test(navigator.userAgent) && !/Chrome|Chromium|Edg/.test(navigator.userAgent);
    try {
      if (isWebKit) { // codec check BEFORE decoding: decoding opus/vorbis kills the WebKit page
        const { Input, BlobSource, ALL_FORMATS } = await import('../vendor/mediabunny.min.mjs');
        const t = await new Input({ source: new BlobSource(blob), formats: ALL_FORMATS }).getPrimaryAudioTrack();
        if (t && /opus|vorbis/.test(t.codec)) throw new Error(`codec ${t.codec} is not safely decodable in this browser`);
      }
      return { pcm: await decodeWithMediabunny(blob), via: 'mediabunny+webcodecs' };
    } catch (e) { errors.push('webcodecs: ' + e.message); }
  }
  throw new Error('could not decode audio: ' + errors.join(' | '));
}
