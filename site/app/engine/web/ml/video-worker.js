// Video worker (docs/SPEC.md §7.1 video, §10.2): mediabunny demux + WebCodecs frames, video text sampling and
// frameAt. Owner: P09. Module worker, blob-bootstrapped by the MlClient; ends after a few idle minutes.
// RPC served to the leader:
//   videoText(file, {maxSamples, maxOcr, interval?}) -> {frames:[{t, lines:[{text, box, conf}]}], duration, lastT,
//            sampled, ocrCalls, noVideo?}     (OCR runs in the leader's tesseract pool: this worker calls back
//            `ocr(bitmap)` on the same channel, transferring each frame it wants read)
//   frameAt(file, t, width) -> {mime, bytes}|null     (WebP; JPEG where the browser cannot encode WebP)
//   posterFrame(file, width) -> {mime, bytes, t}|null (the thumbnail: first frame of frames.js posterTimes that is
//            not blank, else the first frame there is)
// Undecodable codecs (WebKit AV1, Firefox HEVC, ProRes, MPEG-4 Part 2) -> E_CODEC; no video track -> noVideo.
import { createRpc, withTransfer } from '../../rpc.js';
import { ERR, SiftError } from '../../contract.js';
import { mediabunny } from './audio.js';
import { makeSignature, sampleTimes, createGate, posterTimes, isBlankSignature, SW, SH } from './frames.js';

const OCR_MAX_WIDTH = 1920;

async function openVideo(file) {
  const { Input, ALL_FORMATS, BlobSource } = await mediabunny();
  const input = new Input({ formats: ALL_FORMATS, source: new BlobSource(file) });
  let track = null;
  try { track = await input.getPrimaryVideoTrack(); } catch { throw new SiftError(ERR.UNSUPPORTED_FORMAT, 'unreadable video container'); }
  if (!track) return { input, track: null };
  let duration = 0;
  try { duration = await input.computeDuration(); } catch { duration = 0; }
  let decodable = false;
  try { decodable = typeof VideoDecoder !== 'undefined' && (await track.canDecode()); } catch { decodable = false; }
  return { input, track, duration, decodable, codec: track.codec, width: track.displayWidth, height: track.displayHeight };
}

let rpc = null;

const handlers = {
  async videoText([file, opts = {}], meta) {
    const v = await openVideo(file);
    if (!v.track) return { frames: [], duration: 0, lastT: 0, sampled: 0, ocrCalls: 0, noVideo: true };
    if (!v.decodable) throw new SiftError(ERR.CODEC, `can't decode ${v.codec || 'this'} video in this browser`, { codec: v.codec });
    const { CanvasSink } = await mediabunny();
    const width = Math.min(v.width || OCR_MAX_WIDTH, OCR_MAX_WIDTH);
    const sink = new CanvasSink(v.track, { width, poolSize: 2 });
    const start = await v.track.getFirstTimestamp();
    const rel = sampleTimes(v.duration - Math.max(0, start), { interval: opts.interval || 1, maxSamples: opts.maxSamples || 1800 });
    const maxOcr = opts.maxOcr || 600;
    const scratch = new OffscreenCanvas(SW, SH);
    const gate = createGate();
    const frames = [];
    let pending = null;
    let ocrCalls = 0;
    let sampled = 0;
    let lastT = 0;
    const read = async (bitmap, t) => {
      if (ocrCalls >= maxOcr) { bitmap.close(); return; }
      ocrCalls++;
      const r = await rpc.call('ocr', [bitmap], { transfer: [bitmap], signal: meta.signal });
      frames.push({ t, lines: (r && r.lines) || [] });
    };
    let i = 0;
    for await (const wrapped of sink.canvasesAtTimestamps(rel.map((t) => start + t))) {
      const t = rel[i++];
      if (meta.signal.aborted) throw new SiftError(ERR.CANCELLED, 'cancelled');
      if (!wrapped) continue;
      sampled++;
      lastT = t;
      const canvas = wrapped.canvas;
      const sig = makeSignature(canvas, scratch);
      const d = gate.decide(sig, t);
      if (d === 'skip') continue;
      if (d === 'pending') {
        if (pending) pending.bitmap.close();
        pending = { bitmap: await createImageBitmap(canvas), t, sig };
        continue;
      }
      if (d === 'scene' && pending) await read(pending.bitmap, pending.t);
      else if (pending) pending.bitmap.close();
      pending = null;
      await read(await createImageBitmap(canvas), t);
      gate.commit(sig, t);
      if (ocrCalls >= maxOcr) break;
    }
    if (pending) await read(pending.bitmap, pending.t);
    return { frames, duration: v.duration, lastT, sampled, ocrCalls };
  },

  async frameAt([file, t, width]) {
    const v = await openVideo(file);
    if (!v.track || !v.decodable) return null;
    const { sink, start, clamp } = await frameSink(v, width);
    const wrapped = await sink.getCanvas(start + clamp(t));
    if (!wrapped) return null;
    const out = await encodeCanvas(wrapped.canvas);
    return withTransfer(out, [out.bytes.buffer]);
  },

  async posterFrame([file, width]) {
    const v = await openVideo(file);
    if (!v.track || !v.decodable) return null;
    const { sink, start, clamp } = await frameSink(v, width);
    const scratch = new OffscreenCanvas(SW, SH);
    let first = null;
    for (const t of posterTimes(v.duration - Math.max(0, start))) {
      const at = clamp(t);
      const wrapped = await sink.getCanvas(start + at);
      if (!wrapped) continue;
      if (!isBlankSignature(makeSignature(wrapped.canvas, scratch))) {
        const out = await encodeCanvas(wrapped.canvas);
        return withTransfer({ ...out, t: at }, [out.bytes.buffer]);
      }
      if (!first) first = { out: await encodeCanvas(wrapped.canvas), t: at };      // the sink may reuse canvases
    }
    if (!first) return null;
    return withTransfer({ ...first.out, t: first.t }, [first.out.bytes.buffer]);
  },
};

async function frameSink(v, width) {
  const { CanvasSink } = await mediabunny();
  const w = Math.max(16, Math.min(Number(width) || 640, v.width || 4096));
  const sink = new CanvasSink(v.track, { width: w });
  const start = await v.track.getFirstTimestamp();
  const clamp = (t) => Math.max(0, Math.min(Number(t) || 0, Math.max(0, v.duration - start - 0.05)));
  return { sink, start, clamp };
}

/** Canvas -> {mime, bytes}: WebP, JPEG where the browser cannot encode WebP. */
async function encodeCanvas(canvas) {
  if (typeof canvas.convertToBlob !== 'function') {
    const c = new OffscreenCanvas(canvas.width, canvas.height);
    c.getContext('2d').drawImage(canvas, 0, 0);
    canvas = c;
  }
  let blob = await canvas.convertToBlob({ type: 'image/webp', quality: 0.8 });
  if (blob.type !== 'image/webp') blob = await canvas.convertToBlob({ type: 'image/jpeg', quality: 0.85 });
  return { mime: blob.type, bytes: new Uint8Array(await blob.arrayBuffer()) };
}

rpc = createRpc(self, handlers);
