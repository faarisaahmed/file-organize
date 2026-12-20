// Work that waits on an optional download (docs/SPEC.md §3.8 Activity, §3.9, §7.2 'needs_model:<id>').
// Pure, DOM-free: Activity, the status pill, result rows and the preview all read the queue the same way.
// QueueStatus.blockedByReason holds one 'needs_model:<id>' key per missing model for every stage; the keys are not
// in stage order (the browser scheduler's GROUP BY sorts them alphabetically), so a stage's model is matched by id.

/** Stage → model id pattern. */
export const STAGE_MODEL = Object.freeze({ speech: /whisper|speech/i, labels: /clip|label/i, ocr: /tesseract|ocr/i });

/** Which result groups each deep stage reads (photos: OCR + labels, recordings: speech, videos: text + speech). */
const GROUP_STAGES = Object.freeze({ photos: ['ocr', 'labels'], audio: ['speech'], videos: ['video', 'speech'], documents: ['ocr'] });
const KIND_GROUP = Object.freeze({ image: 'photos', design: 'photos', audio: 'audio', video: 'videos', pdf: 'documents' });

const PREFIX = 'needs_model:';
const left = (l) => (l ? (l.queued || 0) + (l.running || 0) : 0);

/** The model id `stage` is blocked on (a 'needs_model:<id>' key of blockedByReason whose id fits the stage), or null. */
export function blockedModelId(stage, blockedByReason) {
  const re = STAGE_MODEL[stage];
  if (!re) return null;
  for (const [k, n] of Object.entries(blockedByReason || {})) {
    if (!k.startsWith(PREFIX) || !(n > 0)) continue;
    const id = k.slice(PREFIX.length);
    if (re.test(id)) return id;
  }
  return null;
}

/** {stage: modelId} for every stage whose remaining work only waits on a model (blocked, nothing queued or running). */
export function waitingOnModel(queue) {
  const out = {};
  if (!queue) return out;
  const stages = queue.stages || {};
  for (const stage of Object.keys(STAGE_MODEL)) {
    const l = stages[stage];
    const id = blockedModelId(stage, queue.blockedByReason);
    if (id && l && (l.blocked || 0) > 0 && left(l) === 0) out[stage] = id;
  }
  return out;
}

/** 'photo' | 'speech' for a model stage. */
export function helperWord(stage) { return stage === 'speech' ? 'speech' : 'photo'; }

/**
 * For a hit (or file) with pendingDeep: 'photo' | 'speech' when what it still waits for is a model download, else null
 * (its stages are still queued or running somewhere, or it waits on something else).
 */
export function hitNeeds(hit, queue) {
  if (!hit || !hit.pendingDeep || !queue) return null;
  const stages = GROUP_STAGES[hit.group || KIND_GROUP[hit.kind]];
  if (!stages) return null;
  const st = queue.stages || {};
  if (stages.some((s) => left(st[s]) > 0)) return null;
  const waiting = waitingOnModel(queue);
  const s = stages.find((x) => waiting[x]);
  return s ? helperWord(s) : null;
}
