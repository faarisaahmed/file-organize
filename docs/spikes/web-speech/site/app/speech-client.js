// speech-client.js — tiny promise wrapper around speech-worker.js (what the browser "engine" would use).
export class SpeechClient {
  constructor({ onDownload, onSegments } = {}) {
    this.onDownload = onDownload; this.onSegments = onSegments; this.pending = new Map(); this.nextId = 1;
    this.#spawn();
  }
  #spawn() {
    this.worker = new Worker(new URL('./speech-worker.js', import.meta.url), { type: 'module' });
    this.worker.onmessage = ({ data: m }) => {
      if (m.type === 'download') this.onDownload?.(m);
      else if (m.type === 'segments') this.onSegments?.(m);
      else if (m.type === 'ready') { this._ready?.resolve(m); this._ready = null; }
      else if (m.type === 'done') { this.pending.get(m.id)?.resolve(m); this.pending.delete(m.id); }
      else if (m.type === 'error') {
        const p = m.id ? this.pending.get(m.id) : this._ready;
        p?.reject(new Error(m.message)); if (m.id) this.pending.delete(m.id); else this._ready = null;
      }
    };
    this.worker.onerror = (e) => { this._ready?.reject(new Error(e.message || 'worker failed to start')); };
  }
  /** Loads (downloads on first use, then from Cache Storage) a model. Resolves with {loadMs, threads,...}. */
  load(cfg) {
    this.cfg = cfg;
    return new Promise((resolve, reject) => { this._ready = { resolve, reject }; this.worker.postMessage({ type: 'load', ...cfg }); });
  }
  /** audio: Float32Array 16 kHz mono (transferred, not copied). */
  transcribe(audio, opts = {}) {
    const id = this.nextId++;
    const p = new Promise((resolve, reject) => this.pending.set(id, { resolve, reject }));
    this.worker.postMessage({ type: 'transcribe', id, audio, ...opts }, [audio.buffer]);
    return Object.assign(p, { id });
  }
  /** Soft cancel: the worker stops after the token it is decoding; resolves the transcribe() promise with cancelled:true. */
  cancel(id) { this.worker.postMessage({ type: 'cancel', id }); }
  /** Hard cancel: kills the worker immediately (frees all WASM memory). The model must be loaded again (fast: it is cached). */
  terminate() {
    this.worker.terminate();
    for (const p of this.pending.values()) p.reject(new Error('terminated'));
    this.pending.clear(); this.#spawn();
  }
}
