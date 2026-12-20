// Test-only organize fault hook for P10 browser specs (docs/SPEC.md §14.5). The leader imports it only when the page
// set window.__SIFT_TEST__.organize (cfg.test, never in production). Phases: before_intent | after_intent | after_op |
// after_done (as on the Mac) and at_temp (inside a two-step move, the file at its temp name).
//   ?fault=<seq>:<phase>   the executor stops for good at that point and tells the page through a BroadcastChannel,
//                          so the spec can close the page "between ops" exactly there;
//   ?pause=<seq>:<phase>,… the executor waits at each listed point: it posts {pause, seq, phase, batchId, op} (op =
//                          the op's journal row at that moment) and goes on when it receives {resume: '<seq>:<phase>'}.
//                          The real-folder spec uses it to look at the disk between journal writes and file operations.
const params = new URL(import.meta.url).searchParams;
const [seqS, phase] = (params.get('fault') || '').split(':');
const seq = Number(seqS);
const pauses = new Set((params.get('pause') || '').split(',').filter(Boolean));
const bc = new BroadcastChannel('sift-p10-fault');
const waiting = new Map();
bc.onmessage = (m) => {
  const key = m.data && m.data.resume;
  if (key && waiting.has(key)) { waiting.get(key)(); waiting.delete(key); }
};

globalThis.__SIFT_ORGANIZE_FAULT__ = async (s, p, info) => {
  const batchId = info && info.batchId;
  if (s === seq && p === phase) {
    bc.postMessage({ seq: s, phase: p, batchId });
    await new Promise(() => {});
  }
  const key = `${s}:${p}`;
  if (pauses.has(key)) {
    const op = info && typeof info.op === 'function' ? info.op() : null;
    const resumed = new Promise((r) => waiting.set(key, r));
    bc.postMessage({ pause: key, seq: s, phase: p, batchId, op });
    await resumed;
  }
};
