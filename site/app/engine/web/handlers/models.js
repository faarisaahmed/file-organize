// Leader-worker RPC handlers: models (docs/SPEC.md §6.2, §6.7, §10.7). Owner: P09; v2: W1-ENGINE. Merged by leader.js.
// Thin wrappers over ctx.ml (the MlClient). Like the Mac (sift.rpc.models), downloadModels validates the ids and the
// free space, then returns at once: progress, failure and readiness arrive as `models` events (§6.3), which the
// leader forwards from ml.on('models').
// v2 (docs/V2-PLAN.md §7.6): listModels returns only the catalogue models a registered stage or provider declares
// (legacy ones only while installed), each with `feature`, `auto` and its declared `role`. ctx.declared() (the
// leader) gives the id -> role map; without it (older test contexts) every catalogue model is listed as before.
import { ERR, SiftError } from '../../contract.js';
import { listDeclared } from '../ml/models.js';

function mlOf(ctx) {
  if (!ctx || !ctx.ml) throw new SiftError(ERR.INTERNAL, 'The model service is not running');
  return ctx.ml;
}

function modelId(id) {
  if (typeof id !== 'string' || !id || id.length > 100) throw new SiftError(ERR.BAD_REQUEST, 'id must be a model id');
  return id;
}

/** ModelState[] the engine offers (declared models only, §7.6). */
export function listedModels(ctx) {
  const all = mlOf(ctx).listModels() || [];
  const declared = typeof ctx.declared === 'function' ? ctx.declared() : null;
  return declared ? listDeclared(all, declared) : all;
}

export const handlers = {
  listModels: async (ctx) => listedModels(ctx),
  downloadModels: async (ctx, ids) => {
    const ml = mlOf(ctx);
    if (!Array.isArray(ids) || !ids.length || ids.some((i) => typeof i !== 'string' || !i || i.length > 100)) {
      throw new SiftError(ERR.BAD_REQUEST, "downloadModels needs a list of model ids (or ['bundle'])");
    }
    if (typeof ctx.declared === 'function') {
      // only what this engine offers: an undeclared catalogue model would download and never be used
      const listed = new Set(listedModels(ctx).map((m) => m.id));
      for (const id of ids) if (id !== 'bundle' && !listed.has(id)) throw new SiftError(ERR.BAD_REQUEST, `unknown model ${id}`, { id });
      if (ids.includes('bundle')) {
        const bundle = listedModels(ctx).filter((m) => m.bundle && m.role !== 'legacy').map((m) => m.id);
        ids = [...new Set([...ids.filter((i) => i !== 'bundle'), ...bundle])];
        if (!ids.length) return null;
      }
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
