// Leader-worker RPC handlers: models (docs/SPEC.md §6.2, §6.7, §10.7). Owner: P09. Merged by leader.js.
// Thin wrappers over ctx.ml (the MlClient). Like the Mac (sift.rpc.models), downloadModels validates the ids and the
// free space, then returns at once: progress, failure and readiness arrive as `models` events (§6.3), which the
// leader forwards from ml.on('models').
import { ERR, SiftError } from '../../contract.js';

function mlOf(ctx) {
  if (!ctx || !ctx.ml) throw new SiftError(ERR.INTERNAL, 'The model service is not running');
  return ctx.ml;
}

function modelId(id) {
  if (typeof id !== 'string' || !id || id.length > 100) throw new SiftError(ERR.BAD_REQUEST, 'id must be a model id');
  return id;
}

export const handlers = {
  listModels: async (ctx) => mlOf(ctx).listModels(),
  downloadModels: async (ctx, ids) => {
    const ml = mlOf(ctx);
    if (!Array.isArray(ids) || !ids.length || ids.some((i) => typeof i !== 'string' || !i || i.length > 100)) {
      throw new SiftError(ERR.BAD_REQUEST, "downloadModels needs a list of model ids (or ['bundle'])");
    }
    if (typeof ml.startDownload === 'function') {
      const { done } = await ml.startDownload(ids);
      done.catch(() => { /* reported through `models` events (state 'failed' / 'absent') */ });
    } else {
      ml.downloadModels(ids).catch(() => {});
    }
    return null;
  },
  cancelDownload: async (ctx, id) => { await mlOf(ctx).cancelDownload(modelId(id)); return null; },
  removeModel: async (ctx, id) => { await mlOf(ctx).removeModel(modelId(id)); return null; },
};
