// Work that waits on an optional download (docs/SPEC.md §3.8 Activity, §3.9, §7.2 'needs_model:<id>').
// Pure, DOM-free: Activity, the status pill, result rows and the preview all read the queue the same way.
// QueueStatus.blockedByReason holds one 'needs_model:<id>' key per missing model for every stage; the keys are not
// in stage order (the browser scheduler's GROUP BY sorts them alphabetically), so a stage's model is matched by id.

/** Stage → model id pattern, used when the engine's model list does not say which feature an id serves. */
export const STAGE_MODEL = Object.freeze({
  speech: /whisper|moonshine|speech/i, labels: /clip|label/i, ocr: /tesseract|ocr/i,
});
/** ModelState.feature → the stage that waits for it ('meaning' has no stage of its own: words always work). */
const FEATURE_STAGE = Object.freeze({ speech: 'speech', 'speech-multi': 'speech', photos: 'labels', ocr: 'ocr' });

/** Which result groups each deep stage reads (photos: OCR + labels, recordings: speech, videos: text + speech). */
const GROUP_STAGES = Object.freeze({ photos: ['ocr', 'labels'], audio: ['speech'], videos: ['video', 'speech'], documents: ['ocr'] });
const KIND_GROUP = Object.freeze({ image: 'photos', design: 'photos', audio: 'audio', video: 'videos', pdf: 'documents' });

const PREFIX = 'needs_model:';
const left = (l) => (l ? (l.queued || 0) + (l.running || 0) : 0);

/** The stage a model id serves: by ModelState.feature when the list has the id, else by the id's name. */
export function stageOfModel(id, models) {
  const m = (models || []).find((x) => x && x.id === id);
  if (m && m.feature) return FEATURE_STAGE[m.feature] || null;
  return Object.keys(STAGE_MODEL).find((st) => STAGE_MODEL[st].test(id)) || null;
}

/**
 * The model id `stage` is blocked on (a 'needs_model:<id>' key of blockedByReason that serves the stage), or null.
 * 'unavailable:<stage>' (this engine has no model for the stage, V2-PLAN D1) is not waiting: nothing can be fetched.
 */
export function blockedModelId(stage, blockedByReason, models = null) {
  if (!STAGE_MODEL[stage]) return null;
  for (const [k, n] of Object.entries(blockedByReason || {})) {
    if (!k.startsWith(PREFIX) || !(n > 0)) continue;
    const id = k.slice(PREFIX.length);
    if (stageOfModel(id, models) === stage) return id;
  }
  return null;
}

/**
 * {stage: modelId} for every stage whose remaining work only waits on a model (blocked, nothing queued or running).
 * `models` (ModelState[], optional) names each model's feature.
 */
export function waitingOnModel(queue, models = null) {
  const out = {};
  if (!queue) return out;
  const stages = queue.stages || {};
  for (const stage of Object.keys(STAGE_MODEL)) {
    const l = stages[stage];
    const id = blockedModelId(stage, queue.blockedByReason, models);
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
export function hitNeeds(hit, queue, models = null) {
  if (!hit || !hit.pendingDeep || !queue) return null;
  const stages = GROUP_STAGES[hit.group || KIND_GROUP[hit.kind]];
  if (!stages) return null;
  const st = queue.stages || {};
  if (stages.some((s) => left(st[s]) > 0)) return null;
  const waiting = waitingOnModel(queue, models);
  const s = stages.find((x) => waiting[x]);
  return s ? helperWord(s) : null;
}
