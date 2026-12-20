// Meaning search provider (docs/V2-PLAN.md §5.3, §7.5). Owner: W1-ENGINE creates the stub; W2-MEANING implements it.
// Stub: never on, no candidates. W2-MEANING keeps the potion-base-8M vectors of `embeddings` as an int8 matrix in its
// own worker and flips capabilities.semanticSearch to true once it can answer.
// `stub: true`: its models are listed but never fetched automatically (the `auto` potion table would be 8 MB that
// nothing reads, and the network audit expects no model request before a Download click). W2-MEANING drops the flag.
export const provider = {
  name: 'semantic',
  stub: true,
  capabilities: { semanticSearch: false },
  models: [{ id: 'potion-base-8M', role: 'primary' }],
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
