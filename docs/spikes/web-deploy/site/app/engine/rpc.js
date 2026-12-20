// Hand-rolled postMessage RPC (60 lines; Comlink 4.4.2 would also work, but it has no notion of
// events and hides transferables behind a WeakMap). Works over a Worker, a MessagePort or a
// SharedWorker port. Wire format:
//   -> { t:'req', id, method, params }        <- { t:'res', id, ok:true, v } | { t:'res', id, ok:false, e:{message, code} }
//   <- { t:'evt', type, data }                 (progress and other unsolicited events)

export function createRpcClient(port) {
  let seq = 0;
  const pending = new Map(), listeners = new Map();
  port.addEventListener('message', (ev) => {
    const m = ev.data;
    if (m?.t === 'res') {
      const p = pending.get(m.id); if (!p) return;
      pending.delete(m.id);
      if (m.ok) p.resolve(m.v); else p.reject(Object.assign(new Error(m.e.message), { code: m.e.code }));
    } else if (m?.t === 'evt') {
      for (const fn of listeners.get(m.type) || []) fn(m.data);
    }
  });
  port.addEventListener('error', (ev) => {            // worker failed to load / threw at top level
    for (const p of pending.values()) p.reject(new Error('engine worker error: ' + (ev.message || 'failed to load')));
    pending.clear();
  });
  port.start?.();
  return {
    call(method, params, transfer = []) {
      return new Promise((resolve, reject) => {
        const id = ++seq;
        pending.set(id, { resolve, reject });
        port.postMessage({ t: 'req', id, method, params }, transfer);
      });
    },
    on(type, fn) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type).add(fn);
      return () => listeners.get(type).delete(fn);
    },
  };
}

/** Worker side. handlers: { method(params, ctx) -> value | Promise }, ctx.emit(type, data) */
export function serveRpc(port, handlers) {
  const emit = (type, data, transfer = []) => port.postMessage({ t: 'evt', type, data }, transfer);
  port.addEventListener('message', async (ev) => {
    const m = ev.data;
    if (m?.t !== 'req') return;
    try {
      if (!Object.hasOwn(handlers, m.method)) throw Object.assign(new Error('unknown method ' + m.method), { code: 'ENOMETHOD' });
      const v = await handlers[m.method](m.params, { emit });
      port.postMessage({ t: 'res', id: m.id, ok: true, v });
    } catch (e) {
      port.postMessage({ t: 'res', id: m.id, ok: false, e: { message: String(e?.message || e), code: e?.code } });
    }
  });
  port.start?.();
  return { emit };
}
