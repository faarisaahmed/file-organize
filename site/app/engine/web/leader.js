// Leader worker (docs/SPEC.md §10.2). Owner: P07. Created by P00 as a wave-0 placeholder so the browser build boots
// and the worker RPC answers engineInfo/status (P00 smoke test, §15); P07 replaces it with the real leader (Web Lock,
// sqlite-wasm, scheduler, writer, search, render).
import { createRpc } from '../rpc.js';
import { CAPABILITY_FLAGS, NO_CAPABILITIES, SiftError, ERR, emptyQueueStatus } from '../contract.js';
import { handlers as coreHandlers } from './handlers/core.js';
import { handlers as organizeHandlers } from './handlers/organize.js';
import { handlers as modelHandlers } from './handlers/models.js';

const VERSION = '0.1.0';

function merge(...tables) {
  const out = {};
  for (const t of tables) {
    for (const [k, fn] of Object.entries(t)) {
      if (Object.prototype.hasOwnProperty.call(out, k)) throw new Error(`duplicate handler ${k}`);
      out[k] = fn;
    }
  }
  return out;
}

const table = merge(coreHandlers, organizeHandlers, modelHandlers);
const ctx = { emit: (type, data) => rpc.emit(type, data), now: () => Date.now() / 1000 };

function workerCaps() {
  const caps = { ...NO_CAPABILITIES };
  caps.fileInput = true;
  caps.ocrImages = true;
  caps.imageLabels = true;
  caps.transcribeAudio = true;
  caps.pdfPageRender = true;
  caps.frameExtraction = typeof globalThis.VideoDecoder === 'function';
  caps.videoText = caps.frameExtraction;
  caps.threads = globalThis.crossOriginIsolated === true;
  caps.jobsSurviveReload = true;
  caps.exportIndex = true;
  caps.serviceWorker = true;
  return Object.fromEntries(CAPABILITY_FLAGS.map((f) => [f, Boolean(caps[f])]));
}

const local = {
  engineInfo: async () => ({ engine: 'web', version: VERSION, commit: '', capabilities: workerCaps(),
    limits: { maxFiles: 100000, rankCap: 20000 } }),
  status: async () => ({ queue: emptyQueueStatus(), roots: [], models: [], notices: [], settings: {} }),
};

const handlers = {};
for (const name of new Set([...Object.keys(table), ...Object.keys(local)])) {
  handlers[name] = (params) => {
    const fn = local[name] || table[name];
    if (!fn) throw new SiftError(ERR.NOT_FOUND, `unknown method ${name}`);
    return local[name] ? fn(...params) : fn(ctx, ...params);
  };
}

const rpc = createRpc(self, handlers);
