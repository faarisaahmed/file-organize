// Leader-worker RPC handlers: organize (docs/SPEC.md §6.2, §6.7, §11). Merged by leader.js (duplicates throw).
// Owner: P10. Signature: methodName: async (ctx, ...args) => result; ctx = the leader context (§6.7).
// `start(ctx)` is the organize recovery hook the leader calls once at boot (§7.8 step 1, §11.8).
import { createOrganizer } from '../organize/organizer.js';

const instances = new WeakMap();

/** The organizer of a leader context (one per context; created on first use). */
export function organizerOf(ctx) {
  let o = instances.get(ctx);
  if (!o) {
    o = createOrganizer(ctx);
    instances.set(ctx, o);
  }
  return o;
}

/** Leader boot: journal pruning, interrupted-batch notices, background root checks (recovery, _Sift Trash). */
export async function start(ctx) {
  await organizerOf(ctx).start();
}

export const handlers = {
  suggestNames: async (ctx, ids) => organizerOf(ctx).suggestNames(ids),
  planOrganize: async (ctx, req) => organizerOf(ctx).plan(req),
  applyPlan: async (ctx, planId, planHash) => {
    const { batchId } = await organizerOf(ctx).apply(planId, planHash);
    return { batchId };
  },
  createFolder: async (ctx, rootId, rel, name) => organizerOf(ctx).createFolder(rootId, rel, name),
  listBatches: async (ctx, opts) => organizerOf(ctx).listBatches(opts),
  recoverBatch: async (ctx, batchId, action) => organizerOf(ctx).recover(batchId, action),
  emptySiftTrash: async (ctx, rootId) => organizerOf(ctx).emptySiftTrash(rootId),
};
