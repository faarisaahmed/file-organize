// WebEngine: the browser engine's page-side facade (docs/SPEC.md §6.2, §10.1, §10.2).
// stub->P07: created by P00 with the exact exports; ownership transfers to P07 in wave 1. This wave-0 version
// spawns the leader worker (blob bootstrap) and forwards every RPC method; WEB_UNSUPPORTED methods reject with
// E_UNSUPPORTED in the page; page methods (URLs) return null until P07 implements rendering.
import { ERR, EVENTS, RPC_METHODS, SiftError, WEB_UNSUPPORTED, toSiftError } from '../contract.js';
import { createRpc } from '../rpc.js';
import { spawnWorker } from './worker-boot.js';

export class WebEngine {
  /** @param {{base?:string}} [opts] */
  constructor(opts = {}) {
    this.kind = 'web';
    this.base = opts.base || new URL('../../', import.meta.url).href;
    this._worker = spawnWorker(new URL('./leader.js', import.meta.url).href, { name: 'sift-leader' });
    this._rpc = createRpc(this._worker);
    this._urls = new Set();
    this.info = null;
    this.capabilities = null;
  }

  async _call(method, args) {
    if (WEB_UNSUPPORTED.includes(method)) throw new SiftError(ERR.UNSUPPORTED, `${method} is not available in the browser`);
    try { return await this._rpc.call(method, args); } catch (e) { throw toSiftError(e); }
  }

  async engineInfo() {
    const info = await this._call('engineInfo', []);
    const fsa = typeof globalThis.showDirectoryPicker === 'function';
    const caps = { ...info.capabilities, directoryPicker: fsa, persistentFolderAccess: fsa, watchFolders: fsa,
      snapshotRoots: !fsa, organize: fsa, renameFiles: fsa, moveFiles: fsa, siftTrash: fsa,
      offline: Boolean(globalThis.navigator && navigator.serviceWorker && navigator.serviceWorker.controller),
      autoBackupFile: typeof globalThis.showSaveFilePicker === 'function' };
    return { ...info, capabilities: caps };
  }

  async mediaUrl(id) { return null; }
  async thumbnailUrl(id, opts) { return null; }
  async frameUrl(id, t) { return null; }
  async pageUrl(id, page, opts) { return null; }
  async releaseUrl(url) { if (this._urls.delete(url)) URL.revokeObjectURL(url); }

  on(type, fn) {
    if (!EVENTS.includes(type)) throw new SiftError(ERR.BAD_REQUEST, `unknown event ${type}`);
    return this._rpc.on(type, fn);
  }

  async close() {
    for (const u of this._urls) URL.revokeObjectURL(u);
    this._urls.clear();
    this._rpc.close();
    this._worker.terminate();
  }
}

for (const name of RPC_METHODS) {
  if (Object.prototype.hasOwnProperty.call(WebEngine.prototype, name)) continue;
  Object.defineProperty(WebEngine.prototype, name, {
    value: async function rpcMethod(...args) { return this._call(name, args); },
    writable: true, configurable: true,
  });
}
