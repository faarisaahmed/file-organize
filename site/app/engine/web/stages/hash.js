// Browser stage 'hash': content_hash for size collisions (enqueued by the writer, not by applies()) (docs/SPEC.md §6.7, §7.1).
// stub->P07: created by P00 with the exact exports of docs/SPEC.md; ownership transfers to P07 in wave 1.
// Until then applies() is false, so the scheduler never runs it.
import { notImplemented } from '../../contract.js';

export const stage = {
  name: 'hash', lane: 'io', version: 1, priority: 3,
  requires: [], needsModel: null,
  applies(file) { return false; },
  priorityFor(file) { return this.priority; },
  cost(file) { return 1; },
  timeoutMs(file) { return 30000; },
  async run(file, ctx, args) { throw notImplemented('stage hash'); },
};
