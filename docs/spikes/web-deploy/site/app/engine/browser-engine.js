// BrowserEngine: main-thread facade over a dedicated module Worker that does all the work.
//
// Why a dedicated Worker and not a SharedWorker: OPFS sync access handles (needed by SQLite-WASM)
// exist only in dedicated workers, and Chrome for Android has no SharedWorker. One tab owns the
// engine; a Web Lock tells a second tab that it is not the owner (capabilities.primary === false).
import { NO_CAPABILITIES } from './contract.js';
import { createRpcClient } from './rpc.js';

export class BrowserEngine {
  kind = 'browser';
  #rpc; #worker; #urls = new Set();

  static async start() {
    const e = new BrowserEngine();
    // new URL(..., import.meta.url) is what makes the worker (and, inside it, the .wasm) resolve
    // correctly under /file-organize/app/ and under /. Never a bare or root-absolute path.
    const entry = new URL('./worker/engine-worker.js', import.meta.url).href;
    // Privacy: a worker loaded straight from a URL does NOT inherit this page's <meta> CSP (measured in
    // Chromium, Firefox and WebKit) - it could fetch any origin. A blob: worker DOES inherit it. So the
    // worker is started from a one-line blob that imports the real module; import.meta.url inside the
    // real module is unchanged (only self.location is a blob: URL - never resolve against it).
    const boot = URL.createObjectURL(new Blob([`import ${JSON.stringify(entry)};`], { type: 'text/javascript' }));
    e.#worker = new Worker(boot, { type: 'module', name: 'sift-engine' });
    e.#rpc = createRpcClient(e.#worker);
    const fromWorker = await e.#rpc.call('init', { isolated: globalThis.crossOriginIsolated === true });
    URL.revokeObjectURL(boot);

    // Single-owner check: the first tab holds the lock for its whole life.
    const primary = await new Promise((resolve) => {
      if (!navigator.locks) return resolve(true);
      navigator.locks.request('sift-engine-owner', { ifAvailable: true }, (lock) => {
        resolve(!!lock);
        return lock ? new Promise(() => {}) : undefined;      // never resolves => held until the tab closes
      });
    });

    e.capabilities = Object.freeze({
      ...NO_CAPABILITIES,
      ...fromWorker,                                           // what the worker measured (wasm, threads, OffscreenCanvas)
      fileInput: true,
      directoryPicker: typeof globalThis.showDirectoryPicker === 'function',
      persistentFolderAccess: typeof globalThis.showDirectoryPicker === 'function',
      webgpu: 'gpu' in navigator,
      offline: !!navigator.serviceWorker?.controller,
      primary,
    });
    return e;
  }

  on(type, fn) { return this.#rpc.on(type, fn); }
  addFiles(files) { return this.#rpc.call('addFiles', { files }); }        // File objects are structured-cloned by reference: no copy
  addFolder() { throw Object.assign(new Error('not supported by this engine'), { code: 'ENOCAP' }); }
  startJob(kind, params) { return this.#rpc.call('startJob', { kind, params }); }
  cancelJob(jobId) { return this.#rpc.call('cancelJob', { jobId }); }
  search(q, opts) { return this.#rpc.call('search', { q, ...opts }); }
  async thumbnail(id, { size = 96 } = {}) {
    const blob = await this.#rpc.call('thumbnail', { id, size });
    const url = URL.createObjectURL(blob);
    this.#urls.add(url);
    return { url, release: () => { URL.revokeObjectURL(url); this.#urls.delete(url); } };
  }
  reveal() { throw Object.assign(new Error('not supported by this engine'), { code: 'ENOCAP' }); }
  selfTest(opts) { return this.#rpc.call('selfTest', opts); }
  async close() { for (const u of this.#urls) URL.revokeObjectURL(u); this.#worker.terminate(); }
}
