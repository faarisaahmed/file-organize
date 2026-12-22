// Meaning vectors stage (docs/V2-PLAN.md §5.3, §7.4, §7.6). Owner: W2-MEANING.
//
// Chunks a file's title (the words of its name + its smart title), content, on-screen/photo text and transcript with
// core/embed.js and embeds each chunk with the static potion-base-8M table (a few milliseconds per file: no model run,
// a mean of table rows). The work happens in ml/semantic-worker.js, which providers/semantic.js owns; this module only
// asks for one file at a time, so the leader stays free and the lane (1 slot, after every other lane) can stop between
// files. A file without words is done with no vectors.
//
// Result: {embeddings: [{col, charStart, charEnd, model, vec: float16 LE}], embeddingModel}: the writer replaces every row
// of that file + model (embeddingModel names it even when the list is empty, so a file whose text went away loses its
// old vectors). The provider sees the change through onLibrary and updates its matrix.
//
// When it runs: once per readable file, after the text stage when the file has one (applies() below), and again
// whenever content, ocr or transcript changes (writer.js enqueueEmbed), when the title changes or the text could not be
// read (providers/semantic.js), or when constants.stageVersions.embed goes up. Files indexed by an older Sift are
// queued at start (repo.backfillEmbed). Until the table is installed a row that runs is blocked by run() with
// 'needs_model:potion-base-8M', which the scheduler releases when the table is ready.
import { ERR } from '../../contract.js';
import { eligible } from '../ml/stagekit.js';
import { EMBEDDING_MODEL, MODEL_ID, provider } from '../providers/semantic.js';
import { stage as text } from './text.js';

export const stage = {
  name: 'embed', lane: 'embed', version: 1, priority: 8,
  requires: ['meta'], needsModel: null,
  models: Object.freeze([Object.freeze({ id: MODEL_ID, role: 'primary' })]),
  /** Not private, there, and its text stage (if it has one) is over: indexed_at is set when that stage finishes. */
  applies(file) { return eligible(file) && (file.indexed_at != null || !text.applies(file)); },
  priorityFor() { return this.priority; },
  cost() { return 0.01; },
  timeoutMs() { return 30000; },
  async run(file, ctx = {}) {
    if (Number(file.sensitivity || 0) !== 0) return { skip: 'private' };
    let list;
    try { list = await provider.embedFile(file, { signal: ctx.signal }); } catch (e) {
      // the table went away or is not the published file (it is fetched again): wait for it like any helper
      if (e && (e.code === ERR.UNSUPPORTED || e.code === ERR.HASH_MISMATCH)) return { blocked: `needs_model:${MODEL_ID}` };
      throw e;
    }
    return { embeddings: list.map((x) => ({ ...x, model: EMBEDDING_MODEL })), embeddingModel: EMBEDDING_MODEL, producer: MODEL_ID };
  },
};
