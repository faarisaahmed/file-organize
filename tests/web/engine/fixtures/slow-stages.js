// Fake stages for the tab-lifecycle spec (§7.2): meta finishes at once, ocr (lane ocr) runs until it is aborted, so a
// test can close, reload or crash the tab while an OCR task is running. hash: the real P07 stage.
import { stage as hash } from '../engine/web/stages/hash.js';

const base = { version: 1, needsModel: null, cost: () => 1, timeoutMs: () => 600000, priorityFor(f) { return this.priority; } };

export const STAGES = [
  hash,
  { ...base, name: 'meta', lane: 'io', priority: 1, requires: [], applies: () => true, async run() { return { files: {} }; } },
  { ...base, name: 'ocr', lane: 'ocr', priority: 2, requires: ['meta'], applies: (f) => f.kind === 'image',
    run: (file, ctx) => new Promise((resolve) => {
      const t = setTimeout(() => resolve({ doc: { ocr: 'late' } }), 600000);
      if (ctx.signal) ctx.signal.addEventListener('abort', () => { clearTimeout(t); resolve({ error: { code: 'E_CANCELLED', message: 'cancelled', retry: true } }); });
    }) },
];
