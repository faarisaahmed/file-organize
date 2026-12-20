// Leader-worker RPC handlers: organize (docs/SPEC.md §6.7). Merged by leader.js (duplicates throw).
// stub->P10: created by P00 with the exact exports of docs/SPEC.md; ownership transfers to P10 in wave 1.
// Signature: methodName: async (ctx, ...args) => result; ctx = the leader context (§6.7).
import { notImplemented } from '../../contract.js';

export const handlers = {
  suggestNames: async (ctx, ...args) => { throw notImplemented('suggestNames'); },
  planOrganize: async (ctx, ...args) => { throw notImplemented('planOrganize'); },
  applyPlan: async (ctx, ...args) => { throw notImplemented('applyPlan'); },
  listBatches: async (ctx, ...args) => { throw notImplemented('listBatches'); },
  recoverBatch: async (ctx, ...args) => { throw notImplemented('recoverBatch'); },
  emptySiftTrash: async (ctx, ...args) => { throw notImplemented('emptySiftTrash'); },
};
