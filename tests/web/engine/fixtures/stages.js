// Fake browser stages for P07 integration specs (§6.7 shape). meta: mime from the File; text: the File's text for
// textual kinds; ocr (lane ocr): a canned string for images. hash: the real P07 stage.
import { stage as hash } from '../engine/web/stages/hash.js';

const TEXTUAL = new Set(['text', 'code', 'document', 'data', 'markup']);
const base = { version: 1, needsModel: null, cost: () => 1, timeoutMs: () => 10000,
  priorityFor(f) { return this.priority; } };

export const STAGES = [
  hash,
  { ...base, name: 'meta', lane: 'io', priority: 1, requires: [], applies: () => true,
    async run(file, ctx) { const f = await ctx.getFile(); return { files: { mime: f.type || null } }; } },
  { ...base, name: 'text', lane: 'extract', priority: 1, requires: ['meta'], applies: (f) => TEXTUAL.has(f.kind) || f.ext === 'txt' || f.ext === 'md',
    async run(file, ctx) { const f = await ctx.getFile(); globalThis.__textRuns = (globalThis.__textRuns || 0) + 1; return { doc: { content: await f.text() } }; } },
  { ...base, name: 'ocr', lane: 'ocr', priority: 2, requires: ['meta'], applies: (f) => f.kind === 'image',
    async run(file) { return { doc: { ocr: `ocr text of ${file.name}` } }; } },
];
