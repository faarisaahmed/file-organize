// Leader-worker RPC handlers: models (thin wrappers over ctx.ml) (docs/SPEC.md §6.7). Merged by leader.js (duplicates throw).
// stub->P09: created by P00 with the exact exports of docs/SPEC.md; ownership transfers to P09 in wave 1.
// Signature: methodName: async (ctx, ...args) => result; ctx = the leader context (§6.7).
import { notImplemented } from '../../contract.js';

export const handlers = {
  listModels: async (ctx, ...args) => { throw notImplemented('listModels'); },
  downloadModels: async (ctx, ...args) => { throw notImplemented('downloadModels'); },
  cancelDownload: async (ctx, ...args) => { throw notImplemented('cancelDownload'); },
  removeModel: async (ctx, ...args) => { throw notImplemented('removeModel'); },
};
