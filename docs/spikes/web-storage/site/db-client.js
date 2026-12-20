// Page-side handle on the database worker: a tiny promise RPC.  const db = await openDb(); await db.call('search', {...})
export function openDb(options = {}, onEvent = () => {}) {
  const worker = new Worker(new URL('./db-worker.js', import.meta.url), { type: 'module' });   // module worker, same origin
  let seq = 0; const pending = new Map();
  worker.onmessage = ({ data }) => {
    if (data.event) return onEvent(data, pending.get(data.id));
    const p = pending.get(data.id); if (!p) return; pending.delete(data.id);
    data.ok ? p.resolve(data.result) : p.reject(Object.assign(new Error(data.error), { workerStack: data.stack }));
  };
  const call = (op, args, transfer = []) => new Promise((resolve, reject) => { const id = ++seq; pending.set(id, { resolve, reject }); worker.postMessage({ id, op, args }, transfer); });
  return new Promise((resolve, reject) => {
    worker.onerror = e => reject(new Error('db worker failed to start: ' + (e.message || e.type)));
    call('open', options).then(info => resolve({ info, call, worker, terminate: () => worker.terminate() }), reject);
  });
}
