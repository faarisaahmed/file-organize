// postMessage RPC between the page and workers, and between workers (docs/SPEC.md §10.3). Owner: P00.
// Lifted from docs/spikes/web-deploy (createRpcClient/serveRpc) and merged into one symmetric endpoint.
//
// Wire format:
//   request  {t:'req', id, method, params}          params = positional args array
//   response {t:'res', id, ok:true, v} | {t:'res', id, ok:false, e:{code, message, details}}
//   event    {t:'evt', type, data}
//   cancel   {t:'cancel', id}
//
// const rpc = createRpc(port, handlers)
//   port      Worker | DedicatedWorkerGlobalScope (self) | MessagePort
//   handlers  {method(params, meta) -> value | Promise}   (may be null for a pure client)
//             meta = {id, signal: AbortSignal (aborted by a cancel message), emit(type, data, transfer?)}
//             A handler returns withTransfer(value, [ArrayBuffer|ImageBitmap…]) to transfer instead of copying.
//   rpc.call(method, params = [], {transfer, signal}) -> Promise (rejects with SiftError)
//   rpc.on(type, fn) -> unsubscribe;   rpc.emit(type, data, transfer?);   rpc.close()
import { ERR, SiftError, toSiftError } from './contract.js';

const TRANSFER = Symbol('sift.transfer');

/** Mark a handler result for transfer. */
export function withTransfer(value, transfer) {
  return { [TRANSFER]: true, value, transfer: transfer || [] };
}

export function createRpc(port, handlers = null) {
  let seq = 0;
  let closed = false;
  const pending = new Map();      // id -> {resolve, reject, cleanup}
  const running = new Map();      // id -> AbortController (server side)
  const listeners = new Map();    // type -> Set<fn>

  const post = (msg, transfer) => {
    if (closed) return;
    try {
      port.postMessage(msg, transfer && transfer.length ? transfer : undefined);
    } catch (e) {
      // DataCloneError etc.: report on the response channel when possible
      if (msg.t === 'res' && msg.ok) {
        port.postMessage({ t: 'res', id: msg.id, ok: false, e: toSiftError(e).toJSON() });
      } else {
        throw e;
      }
    }
  };

  const emit = (type, data, transfer) => post({ t: 'evt', type, data }, transfer);

  async function serve(m) {
    const ac = new AbortController();
    running.set(m.id, ac);
    try {
      if (!handlers || !Object.prototype.hasOwnProperty.call(handlers, m.method)) {
        throw new SiftError(ERR.NOT_FOUND, `unknown method ${m.method}`, { method: m.method });
      }
      const params = Array.isArray(m.params) ? m.params : (m.params === undefined ? [] : [m.params]);
      let v = await handlers[m.method](params, { id: m.id, signal: ac.signal, emit });
      let transfer;
      if (v && v[TRANSFER]) { transfer = v.transfer; v = v.value; }
      if (ac.signal.aborted) throw new SiftError(ERR.CANCELLED, 'cancelled');
      post({ t: 'res', id: m.id, ok: true, v: v === undefined ? null : v }, transfer);
    } catch (e) {
      post({ t: 'res', id: m.id, ok: false, e: toSiftError(e).toJSON() });
    } finally {
      running.delete(m.id);
    }
  }

  function onMessage(ev) {
    const m = ev.data;
    if (!m || typeof m !== 'object') return;
    if (m.t === 'res') {
      const p = pending.get(m.id);
      if (!p) return;
      pending.delete(m.id);
      p.cleanup();
      if (m.ok) p.resolve(m.v);
      else p.reject(new SiftError(m.e && m.e.code, m.e && m.e.message, m.e && m.e.details));
    } else if (m.t === 'evt') {
      for (const fn of [...(listeners.get(m.type) || [])]) {
        try { fn(m.data); } catch (err) { setTimeout(() => { throw err; }); }
      }
    } else if (m.t === 'req') {
      serve(m);
    } else if (m.t === 'cancel') {
      const ac = running.get(m.id);
      if (ac) ac.abort();
    }
  }

  function onError(ev) {
    const err = new SiftError(ERR.INTERNAL, 'worker error: ' + ((ev && ev.message) || 'failed to load'));
    for (const p of pending.values()) { p.cleanup(); p.reject(err); }
    pending.clear();
  }

  port.addEventListener('message', onMessage);
  port.addEventListener('error', onError);
  if (typeof port.start === 'function') port.start();

  return {
    call(method, params = [], opts = {}) {
      if (closed) return Promise.reject(new SiftError(ERR.CANCELLED, 'rpc closed'));
      const { transfer, signal } = opts || {};
      if (signal && signal.aborted) return Promise.reject(new SiftError(ERR.CANCELLED, 'cancelled'));
      return new Promise((resolve, reject) => {
        const id = ++seq;
        let onAbort = null;
        const cleanup = () => { if (signal && onAbort) signal.removeEventListener('abort', onAbort); };
        if (signal) {
          onAbort = () => {
            if (!pending.has(id)) return;
            pending.delete(id);
            cleanup();
            post({ t: 'cancel', id });
            reject(new SiftError(ERR.CANCELLED, 'cancelled'));
          };
          signal.addEventListener('abort', onAbort, { once: true });
        }
        pending.set(id, { resolve, reject, cleanup });
        try {
          post({ t: 'req', id, method, params: Array.isArray(params) ? params : [params] }, transfer);
        } catch (e) {
          pending.delete(id);
          cleanup();
          reject(toSiftError(e));
        }
      });
    },
    on(type, fn) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type).add(fn);
      return () => { const s = listeners.get(type); if (s) s.delete(fn); };
    },
    emit,
    close() {
      if (closed) return;
      for (const p of pending.values()) { p.cleanup(); p.reject(new SiftError(ERR.CANCELLED, 'rpc closed')); }
      pending.clear();
      for (const ac of running.values()) ac.abort();
      running.clear();
      port.removeEventListener('message', onMessage);
      port.removeEventListener('error', onError);
      closed = true;
    },
  };
}
