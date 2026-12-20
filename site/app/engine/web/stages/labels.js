// Browser stage 'labels': MobileCLIP-S0 image labels (when installed) (docs/SPEC.md §6.7, §7.1).
// stub->P09: created by P00 with the exact exports of docs/SPEC.md; ownership transfers to P09 in wave 1.
// Until then applies() is false, so the scheduler never runs it.
import { notImplemented } from '../../contract.js';

export const stage = {
  name: 'labels', lane: 'ml', version: 1, priority: 3,
  requires: ["meta"], needsModel: "mobileclip-s0",
  applies(file) { return false; },
  priorityFor(file) { return this.priority; },
  cost(file) { return 1; },
  timeoutMs(file) { return 30000; },
  async run(file, ctx, args) { throw notImplemented('stage labels'); },
};
