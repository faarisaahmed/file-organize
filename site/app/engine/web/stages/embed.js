// Meaning vectors stage (docs/V2-PLAN.md §5.3, §7.4, §7.6). Owner: W1-ENGINE creates the stub; W2-MEANING implements it.
//
// Stub: declares its model and skips with 'not ready'. The writer (writer.js) enqueues this stage whenever a file's
// content, ocr or transcript text changes (never for private files), so applies() is false here: the generic "who
// enqueues what" rule never queues it on its own. When W2-MEANING bumps constants.stageVersions.embed, the leader's
// version re-run also re-queues rows that skipped with 'not ready' (leader.js versionReruns).
//
// The real stage (W2-MEANING): chunks the file's title (name identifiers + smart title), content, ocr and transcript
// with core/embed.js chunks(), embeds each chunk in ml/semantic-worker.js and returns
//   { embeddings: [{col, charStart, charEnd, model: 'potion-base-8M@bf8b0566', vec: Uint8Array (float16 LE)}],
//     embeddingModel: 'potion-base-8M@bf8b0566' }
// The writer replaces every row of that file + model (embeddingModel names it even when the list is empty, so a file
// whose text went away loses its old vectors).
// `stub: true`: its models are not fetched automatically (see providers/semantic.js); W2-MEANING drops the flag.
export const stage = {
  name: 'embed', lane: 'embed', version: 1, priority: 8, stub: true,
  requires: ['meta'], needsModel: null,
  models: Object.freeze([Object.freeze({ id: 'potion-base-8M', role: 'primary' })]),
  applies() { return false; },
  priorityFor() { return this.priority; },
  cost() { return 0.01; },
  timeoutMs() { return 30000; },
  async run() { return { skip: 'not ready' }; },
};
