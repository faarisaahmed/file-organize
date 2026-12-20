// Browser stage 'video': on-screen text in videos with timestamps (docs/SPEC.md §6.7, §7.1, §7.4). Owner: P09.
// mediabunny demux + WebCodecs at 1 fps (stretched to at most limits.videoMaxSamples), a frame-difference gate,
// tesseract on the frames that changed (at most limits.videoMaxOcr). Automatic for videos up to
// limits.videoTextMaxSecWeb (20 min) while `reading.videoTextAuto` is on; otherwise only through
// prioritize(ids, {include:['video']}) (args.force). applies() cannot see settings, so run() checks the setting and
// finishes 'skipped' ('disabled') when it is off; a later prioritize resets that row.
// Output: doc.ocr (one line per on-screen line) + segments.ocr {char_start, char_end, t_start, t_end, box}: a hit
// seeks the player to t_start. Codecs this browser cannot decode -> E_CODEC (names and metadata stay findable).
import { K, mediaTimeoutMs } from '../ml/limits.js';
import { videoToDoc } from '../ml/docs.js';
import { eligible, forced, infoOf } from '../ml/stagekit.js';

const PRODUCER = 'webcodecs-tesseract-video';

export const stage = {
  name: 'video', lane: 'video', version: K.stageVersions.video, priority: K.priorities.video,
  requires: ['meta'], needsModel: null,
  applies(file) {
    return eligible(file) && file.kind === 'video' && (file.duration == null || Number(file.duration) <= K.limits.videoTextMaxSecWeb);
  },
  priorityFor(file) { return this.priority; },
  cost(file) { return Math.max(1, (Number(file.duration) || 0) / 10); },
  timeoutMs(file) { return mediaTimeoutMs(file.duration); },
  async run(file, ctx, args) {
    const force = forced(args);
    if (!force && ctx.settings && ctx.settings['reading.videoTextAuto'] === false) return { skip: 'disabled', producer: PRODUCER };
    if (!force && file.duration != null && Number(file.duration) > K.limits.videoTextMaxSecWeb) return { skip: 'E_TOO_LARGE', producer: PRODUCER };
    if (typeof globalThis.VideoDecoder === 'undefined') return { skip: 'E_CODEC', producer: PRODUCER };
    const blob = await ctx.getFile();
    const r = await ctx.ml.videoText(blob, infoOf(file), { signal: ctx.signal, maxSamples: K.limits.videoMaxSamples, maxOcr: K.limits.videoMaxOcr });
    const { text, rows } = videoToDoc(r);
    return { doc: { ocr: text }, segments: { ocr: rows }, offsets: 'cp', producer: PRODUCER };
  },
};
