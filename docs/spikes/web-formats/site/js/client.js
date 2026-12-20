// client.js - main-thread side of the format worker: promise RPC + a WATCHDOG.
// A parser bug or a hostile file can pin the worker in an endless loop; nothing inside the worker can interrupt that.
// So every call has a hard timeout: when it fires we terminate() the worker, fail the calls that were in flight
// (the indexer records "timed out" for that file and moves on) and lazily start a fresh worker for the next call.
//
// inheritCsp: a worker started from a network URL gets its policy from ITS OWN response headers - which GitHub Pages
// cannot send - so the page's <meta> CSP does not apply inside it (measured, FINDINGS.md).  A worker started from a
// blob: URL inherits the creator's policy.  So we start a one-line blob module that imports the real worker by absolute URL.
// Needs `worker-src 'self' blob:` in the page policy; import.meta.url inside the real worker is still its http(s) URL.
export function createEngineClient(workerUrl, { hardTimeoutMs = 60000, inheritCsp = true } = {}) {
  const bootstrap = inheritCsp ? URL.createObjectURL(new Blob([`import ${JSON.stringify(String(workerUrl))};`], { type: 'text/javascript' })) : null;
  let worker = null, seq = 0, restarts = 0;
  const pending = new Map();
  function spawn() {
    worker = new Worker(bootstrap || workerUrl, { type: 'module' });
    worker.onmessage = ({ data }) => {
      const p = pending.get(data.id);
      if (!p) return;
      if (data.progress) { p.onProgress?.(...data.progress); return; }
      clearTimeout(p.timer); pending.delete(data.id);
      data.ok ? p.resolve(data.result) : p.reject(new Error(data.error));
    };
    worker.onerror = (e) => kill('worker crashed: ' + (e.message || 'error'));
  }
  function kill(reason) {
    if (worker) worker.terminate();
    worker = null; restarts++;
    for (const [, p] of pending) { clearTimeout(p.timer); p.reject(new Error(reason)); }
    pending.clear();
  }
  function call(op, args = [], { timeoutMs = hardTimeoutMs, onProgress } = {}) {
    if (!worker) spawn();
    const id = ++seq;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => kill(`timeout: ${op} exceeded ${timeoutMs} ms - worker restarted`), timeoutMs);
      pending.set(id, { resolve, reject, timer, onProgress });
      worker.postMessage({ id, op, args });
    });
  }
  return {
    call,
    init: () => call('init'),
    detect: (file, name) => call('detect', [file, name]),
    extract: (file, opt = {}, callOpt) => call('extract', [file, opt], callOpt),
    thumbnail: (file, det, size = 256, key) => call('thumbnail', [file, det, size, key]),
    renderPdfPage: (file, page = 1, width = 1024) => call('renderPdfPage', [file, page, width]),
    highlight: (code, hl, opt) => call('highlight', [code, hl, opt]),
    get restarts() { return restarts; },
    terminate: () => kill('terminated'),
  };
}
