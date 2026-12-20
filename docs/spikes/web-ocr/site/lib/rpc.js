// Minimal promise RPC over a Worker: call(op, fields, transferables)
export function rpc(worker) {
  let seq = 0; const pending = new Map();
  worker.onmessage = ({ data }) => { const p = pending.get(data.id); if (!p) return; pending.delete(data.id); data.err ? p.reject(new Error(data.err)) : p.resolve(data.ok); };
  worker.onerror = e => { for (const p of pending.values()) p.reject(new Error('worker error: ' + (e.message || e))); pending.clear(); };
  return (op, fields = {}, transfer = []) => new Promise((resolve, reject) => { const id = ++seq; pending.set(id, { resolve, reject }); worker.postMessage({ id, op, ...fields }, transfer); });
}
