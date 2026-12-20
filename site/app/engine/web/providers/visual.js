// Photo search provider (docs/V2-PLAN.md §5.3, §7.5). Owner: W1-ENGINE creates the stub; W2-PHOTOS implements it.
// Stub: never on, no candidates. W2-PHOTOS keeps the TinyCLIP image vectors in memory, embeds the query with the text
// tower in a small worker and flips capabilities.imageSearch to true once it can answer.
// `models` stays empty in the stub: a declared model is listed in Helpers (and offered by Welcome), and TinyCLIP does
// nothing until W2-PHOTOS declares [{id: 'tinyclip-39m', role: 'primary'}] here and in stages/labels.js.
export const provider = {
  name: 'visual',
  stub: true,                // see providers/semantic.js; W2-PHOTOS drops it
  capabilities: { imageSearch: false },
  models: [],
  /** @param {{db:object, repo:object, writer:object, spawnWorker:Function, ml:object, models:object, settings:object,
   *   emit:Function, constants:object}} ctx */
  async init(ctx) {},
  /** Called 2 s after boot when idle, if the primary model is installed (and again when it becomes ready). */
  async warm() {},
  /** Submitted searches only: [{id, score, col?, charStart?, charEnd?}], best first. */
  async candidates(q, { terms, text, chips } = {}) { return []; },
  /** Files changed or removed (ids): refresh or drop their vectors. */
  onLibrary(ids) {},
  async close() {},
};
