// HttpEngine: the Mac engine, a thin client of the local server (docs/SPEC.md §6.2, §9). Owner: P00. Complete:
// every RPC method of contract.RPC_METHODS is a POST /api/<method> with {"args": [...]}; page methods build URLs;
// MAC_UNSUPPORTED methods reject with E_UNSUPPORTED without a request; events come from GET /api/events (SSE).
import { ERR, EVENTS, MAC_UNSUPPORTED, RPC_METHODS, SiftError, THUMB_SIZES, toSiftError } from '../contract.js';

const MAX_SSE_FAILURES = 3;
const MAX_STATUS_FAILURES = 3;
const STATUS_RETRY_MS = 1000;

function readCsrf() {
  try {
    const m = globalThis.document && globalThis.document.querySelector('meta[name="sift-csrf"]');
    return (m && m.getAttribute('content')) || '';
  } catch { return ''; }
}

export class HttpEngine {
  /**
   * @param {{base?:string, csrf?:string, fetch?:Function, EventSource?:Function}} [opts]
   *   base: app root URL (default: two levels above this module); fetch/EventSource injectable for tests.
   */
  constructor(opts = {}) {
    this.kind = 'mac';
    this.base = opts.base || new URL('../../', import.meta.url).href;
    this.csrf = opts.csrf != null ? opts.csrf : readCsrf();
    this._fetch = opts.fetch || globalThis.fetch.bind(globalThis);
    this._EventSource = opts.EventSource || globalThis.EventSource;
    this._listeners = new Map();
    this._es = null;
    this._sseFailures = 0;
    this._lost = false;
    this._closed = false;
    this.info = null;
    this.capabilities = null;
  }

  // ------------------------------------------------------------------ transport
  async _call(method, args) {
    if (this._closed) throw new SiftError(ERR.CANCELLED, 'engine closed');
    if (MAC_UNSUPPORTED.includes(method)) throw new SiftError(ERR.UNSUPPORTED, `${method} is not available on the Mac`);
    let res;
    try {
      res = await this._fetch(new URL(`api/${method}`, this.base).href, {
        method: 'POST',
        credentials: 'same-origin',
        cache: 'no-store',
        headers: { 'Content-Type': 'application/json', 'X-Sift-Token': this.csrf },
        body: JSON.stringify({ args: args.length && args[args.length - 1] === undefined ? trimUndefined(args) : args }),
      });
    } catch (e) {
      throw new SiftError(ERR.OFFLINE, 'Sift is not responding', { cause: String((e && e.message) || e) });
    }
    let doc = null;
    try { doc = await res.json(); } catch { doc = null; }
    if (doc && doc.ok === true) return doc.v;
    if (doc && doc.ok === false && doc.e) throw new SiftError(doc.e.code, doc.e.message, doc.e.details);
    if (res.status === 403) throw new SiftError(ERR.AUTH, 'not allowed');
    throw new SiftError(ERR.INTERNAL, `HTTP ${res.status}`);
  }

  // ------------------------------------------------------------------ page methods
  async mediaUrl(id) { return new URL(`media/${encodeURIComponent(id)}`, this.base).href; }
  /** The first `max` bytes of the original (Uint8Array), or null when it is not available. */
  async mediaBytes(id, max) {
    try {
      const res = await this._fetch(await this.mediaUrl(id), { credentials: 'same-origin', cache: 'no-store', headers: { Range: `bytes=0-${max - 1}` } });
      return res.ok ? new Uint8Array(await res.arrayBuffer()).subarray(0, max) : null;
    } catch { return null; }
  }
  async thumbnailUrl(id, opts = {}) {
    const size = THUMB_SIZES.includes(opts.size) ? opts.size : 256;
    return new URL(`thumb/${encodeURIComponent(id)}?s=${size}`, this.base).href;
  }
  async frameUrl(id, t) {
    const ms = Math.max(0, Math.round((Number(t) || 0) * 10) * 100);        // rounded to 100 ms (§9.1)
    return new URL(`frame/${encodeURIComponent(id)}?t=${ms}`, this.base).href;
  }
  async pageUrl(id, page, opts = {}) {
    const w = [600, 1200, 2400].includes(opts.width) ? opts.width : 1200;
    return new URL(`page/${encodeURIComponent(id)}/${Math.max(1, page | 0)}?w=${w}`, this.base).href;
  }
  async releaseUrl(_url) { /* no-op on the Mac: URLs are server routes, not blobs */ }

  // ------------------------------------------------------------------ events
  /** @param {string} type one of EVENTS @param {(data:any)=>void} fn @returns {() => void} */
  on(type, fn) {
    if (!EVENTS.includes(type)) throw new SiftError(ERR.BAD_REQUEST, `unknown event ${type}`);
    if (!this._listeners.has(type)) this._listeners.set(type, new Set());
    this._listeners.get(type).add(fn);
    this._ensureEvents();
    return () => { const s = this._listeners.get(type); if (s) s.delete(fn); };
  }

  _emit(type, data) {
    for (const fn of [...(this._listeners.get(type) || [])]) {
      try { fn(data); } catch (err) { setTimeout(() => { throw err; }); }
    }
  }

  _ensureEvents() {
    if (this._es || this._closed || this._lost || !this._EventSource) return;
    const es = new this._EventSource(new URL('api/events', this.base).href, { withCredentials: true });
    this._es = es;
    es.onopen = () => { this._sseFailures = 0; };
    for (const type of EVENTS) {
      es.addEventListener(type, (ev) => {
        let data = null;
        try { data = JSON.parse(ev.data); } catch { return; }
        if (type === 'bye') { this._closeEvents(); }
        if (type === 'capabilities') this._setCapabilities(data);
        this._emit(type, data);
      });
    }
    es.onerror = () => {
      if (this._closed) return;
      this._sseFailures += 1;
      if (this._sseFailures > MAX_SSE_FAILURES || es.readyState === 2) {
        this._closeEvents();
        this._probe();
      }
    };
  }

  /** A helper was installed or removed: new flags for everyone who reads the engine, before the listeners hear it. */
  _setCapabilities(d) {
    if (!d || !d.capabilities) return;
    if (this.info) this.info = { ...this.info, capabilities: d.capabilities };
    if (this.capabilities) this.capabilities = Object.freeze({ ...d.capabilities });
  }

  _closeEvents() {
    if (this._es) { try { this._es.close(); } catch { /* ignore */ } }
    this._es = null;
  }

  async _probe() {
    for (let i = 0; i < MAX_STATUS_FAILURES; i++) {
      try {
        await this._call('status', []);
        this._sseFailures = 0;
        this._ensureEvents();
        return;
      } catch { await new Promise((r) => setTimeout(r, STATUS_RETRY_MS)); }
    }
    this._lost = true;
    this._emit('bye', { reason: 'lost' });
  }

  /** Every engine method is async (§6.2); the state flips synchronously, before the first await. */
  async close() {
    this._closed = true;
    this._closeEvents();
    this._listeners.clear();
  }
}

function trimUndefined(args) {
  const a = [...args];
  while (a.length && a[a.length - 1] === undefined) a.pop();
  return a;
}

// one async method per RPC name
for (const name of RPC_METHODS) {
  if (Object.prototype.hasOwnProperty.call(HttpEngine.prototype, name)) continue;
  Object.defineProperty(HttpEngine.prototype, name, {
    value: async function rpcMethod(...args) {
      try { return await this._call(name, args); } catch (e) { throw toSiftError(e); }
    },
    writable: true, configurable: true,
  });
}
