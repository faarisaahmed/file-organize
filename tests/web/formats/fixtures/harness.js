// P08 test harness (served by tests/web/formats/_lib.mjs at <app>/__p08__/): the real ExtractClient, extract
// worker and the meta/text stages, under the app's CSP, without the rest of the engine.
import { spawnWorker } from '../engine/web/worker-boot.js';
import { createExtractClient } from '../engine/web/extract/client.js';
import { stage as metaStage, metaToResult, cuesToTranscript } from '../engine/web/stages/meta.js';
import { stage as textStage, toResult } from '../engine/web/stages/text.js';

const FX = new URL('./fx/', import.meta.url).href;
const LOCAL = new URL('./', import.meta.url).href;

async function file(path, name) {
  const local = path.startsWith('local:');
  const url = local ? LOCAL + encodeURIComponent(path.slice(6)) : FX + path.split('/').map(encodeURIComponent).join('/');
  const res = await fetch(url);
  if (!res.ok) throw new Error(`fixture ${path}: HTTP ${res.status}`);
  const blob = await res.blob();
  return new File([blob], name || path.split('/').pop(), { lastModified: 1700000000000 });
}

let client = null;
const x = (opts = {}) => (client ??= createExtractClient({ spawnWorker, count: 1, limits: { webImageMaxPixels: 100000000 }, ...opts }));

/** run a stage the way the P07 scheduler does: run(file, ctx, args) with ctx.getFile/extract/signal */
async function runStage(name, path, row = {}) {
  const f = await file(path, row.name);
  const st = name === 'meta' ? metaStage : textStage;
  const fileRow = { id: 1, name: f.name, ext: (f.name.includes('.') ? f.name.split('.').pop().toLowerCase() : ''), size: f.size,
    kind: 'other', mime: null, sensitivity: 0, status: 'ok', ...row };
  const ac = new AbortController();
  const ctx = { getFile: async () => f, extract: x(), ml: null, host: null, settings: {}, signal: ac.signal, modelUrl: () => null };
  return st.run(fileRow, ctx, null);
}

window.__p08 = { spawnWorker, createExtractClient, metaStage, textStage, metaToResult, cuesToTranscript, toResult, file, x, runStage,
  fresh(opts) { if (client) client.close(); client = null; return x(opts); } };
window.__p08ready = true;
