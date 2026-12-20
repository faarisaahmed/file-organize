// Test-only organize fault hook for P10 browser specs (docs/SPEC.md §14.5). The leader imports it only when the page
// set window.__SIFT_TEST__.organize (cfg.test, never in production). `?fault=<seq>:<phase>` makes the executor stop
// for good at that point (phases before_intent | after_intent | after_op | after_done) and tells the page through a
// BroadcastChannel, so the spec can close the page "between ops" exactly there.
const spec = new URL(import.meta.url).searchParams.get('fault') || '';
const [seqS, phase] = spec.split(':');
const seq = Number(seqS);
const bc = new BroadcastChannel('sift-p10-fault');

globalThis.__SIFT_ORGANIZE_FAULT__ = async (s, p, info) => {
  if (s === seq && p === phase) {
    bc.postMessage({ seq: s, phase: p, batchId: info && info.batchId });
    await new Promise(() => {});
  }
};
