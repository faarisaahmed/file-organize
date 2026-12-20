// Browser stage 'speech': speech to text with whisper-tiny.en (q8) via transformers.js (docs/SPEC.md §6.7, §7.1,
// §7.4, §7.5). Owner: P09.
// Applies to audio, and to video with audio_track 1 or NULL and no subtitles (embedded subtitles already fill the
// transcript), with duration <= limits.speechMaxSecWeb (2 h; unknown counts as short) unless enqueued by
// prioritize(ids, {include:['speech']}) (args.force). Blocked as 'needs_model:whisper-tiny.en' until the model is
// ready; whisper-base is used instead when installed (MlClient). Audio <= limits.webAudioMaxSec is decoded by Web
// Audio in the page, longer audio in pieces by mediabunny + WebCodecs in the speech worker; WebKit skips
// opus/vorbis/webm (E_CODEC). Output: doc.transcript (one segment per line) + segments.transcript
// {char_start, char_end, t_start, t_end} ("Said at 2:05"). Silence and files without audio finish done, empty.
// Budget: timeouts.mediaBaseSec + duration x timeouts.mediaPerSecWeb.
import { K, mediaTimeoutMs } from '../ml/limits.js';
import { speechToDoc } from '../ml/docs.js';
import { eligible, forced, infoOf } from '../ml/stagekit.js';

const PRODUCER = 'whisper-transformers.js';

export const stage = {
  name: 'speech', lane: 'speech', version: K.stageVersions.speech, priority: K.priorities.speech,
  requires: ['meta'], needsModel: 'whisper-tiny.en',
  applies(file) {
    if (!eligible(file)) return false;
    if (file.kind === 'video') {
      if (file.audio_track === 0 || Number(file.subtitles || 0)) return false;
    } else if (file.kind !== 'audio') return false;
    return file.duration == null || Number(file.duration) <= K.limits.speechMaxSecWeb;
  },
  priorityFor(file) { return this.priority; },
  cost(file) { return Math.max(1, (Number(file.duration) || 0) / 30); },
  timeoutMs(file) { return mediaTimeoutMs(file.duration); },
  async run(file, ctx, args) {
    const force = forced(args);
    if (!force && file.duration != null && Number(file.duration) > K.limits.speechMaxSecWeb) return { skip: 'E_TOO_LARGE', producer: PRODUCER };
    const blob = await ctx.getFile();
    let r;
    try {
      r = await ctx.ml.transcribe(blob, infoOf(file), { signal: ctx.signal, maxSec: force ? 0 : K.limits.speechMaxSecWeb });
    } catch (e) {
      if (e && e.code === 'E_UNSUPPORTED' && e.details && e.details.model) return { blocked: `needs_model:${this.needsModel}` };
      throw e;
    }
    const { text, rows } = speechToDoc(r && r.segments);
    return { doc: { transcript: text }, segments: { transcript: rows }, offsets: 'cp', producer: PRODUCER };
  },
};
