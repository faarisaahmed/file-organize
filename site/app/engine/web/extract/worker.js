// worker.js (P08; hashing: W2-SPEED) - the extract worker (docs/SPEC.md §10.2): a module worker started by client.js through
// spawnWorker (blob bootstrap, so the page CSP applies inside it). Formats, metadata, image decode, thumbnails and
// PDF page renders all run here, never in the leader or the page. Wire format: engine/rpc.js (§10.3).
// v2 (docs/V2-PLAN.md §6): it also hashes files, so the leader (which answers searches) never does. client.js gives hashing
// a worker of its own; it loads neither the format code's libraries nor the shared JSON for it.
//   sha256(blob)         -> hex                      full SHA-256, read in 4 MB slices, WebAssembly (vendor/hash-wasm, MIT);
//                                                    the JS of core/sha256.js where that cannot load
//   quickHashes(blobs)   -> (32 hex chars|null)[]    core/sha256.js quickHash of each blob; null for one that cannot be read
import { createRpc } from '../../rpc.js';
import { quickHash, sha256Blob } from '../../core/sha256.js';
import { createHandlers } from './handlers.js';

const CHUNK = 4 * 1024 * 1024;
const TOGETHER = 8;                  // small reads in flight at once

/** @param {{load?:()=>Promise<{createSHA256:Function}>}} [o] load: the WebAssembly module (tests replace it) */
export function createHashHandlers(o = {}) {
  const load = o.load || (() => import('../../../vendor/hash-wasm/sha256.mjs'));
  let wasm = null;
  const hasher = () => (wasm ??= Promise.resolve().then(load).then((m) => m.createSHA256()).catch(() => null));
  return {
    async sha256([blob]) {
      const h = await hasher();
      if (!h) return sha256Blob(blob, { chunk: CHUNK });
      h.init();
      const read = (at) => (at < blob.size ? blob.slice(at, at + CHUNK).arrayBuffer() : null);
      let next = read(0);
      for (let at = 0; at < blob.size; at += CHUNK) {
        const buf = await next;
        next = read(at + CHUNK);                          // read ahead while this slice is hashed
        if (next) next.catch(() => {});                   // reported when it is awaited
        h.update(new Uint8Array(buf));
      }
      return h.digest('hex');
    },
    async quickHashes([blobs]) {
      const out = new Array(blobs.length).fill(null);
      let i = 0;
      const lane = async () => {
        while (i < blobs.length) {
          const k = i++;
          try { out[k] = await quickHash(blobs[k]); } catch { out[k] = null; }
        }
      };
      await Promise.all(Array.from({ length: TOGETHER }, lane));
      return out;
    },
  };
}

if (typeof WorkerGlobalScope !== 'undefined' && globalThis instanceof WorkerGlobalScope) {
  createRpc(self, { ...createHandlers(), ...createHashHandlers() });
}
