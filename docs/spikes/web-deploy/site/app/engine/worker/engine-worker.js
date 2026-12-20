// The browser engine itself (toy): runs in a dedicated module worker.
// NOTE: import maps do not apply inside workers - every import here is a relative path.
import { serveRpc } from '../rpc.js';
import { tokenize } from '../../vendor/tinylib/index.js';

const LANG = { py: 'Python', js: 'JavaScript', mjs: 'JavaScript', ts: 'TypeScript', rs: 'Rust', go: 'Go', c: 'C', swift: 'Swift', sh: 'Shell' };
const files = new Map();        // id -> { id, name, file, lang, text, tokens }
const jobs = new Map();         // jobId -> AbortController
let wasmAdd = null, nextId = 1, nextJob = 1;

// Sibling .wasm addressed through import.meta.url; instantiateStreaming needs Content-Type
// application/wasm (GitHub Pages sends it) and CSP script-src 'wasm-unsafe-eval'.
async function loadWasm() {
  const { instance } = await WebAssembly.instantiateStreaming(fetch(new URL('./add.wasm', import.meta.url)));
  wasmAdd = instance.exports.add;
}

// Two threads sharing memory: only possible when the page is cross-origin isolated.
async function threadsWork() {
  if (typeof SharedArrayBuffer === 'undefined') return false;
  const sab = new SharedArrayBuffer(4), view = new Int32Array(sab);
  const src = 'onmessage = (e) => { const v = new Int32Array(e.data); Atomics.add(v, 0, 41); Atomics.notify(v, 0); postMessage(1); }';
  const w = new Worker(URL.createObjectURL(new Blob([src], { type: 'text/javascript' })));   // needs worker-src blob:
  try {
    await new Promise((resolve, reject) => { w.onmessage = resolve; w.onerror = reject; w.postMessage(sab); });
    return Atomics.add(view, 0, 1) === 41;
  } catch { return false; } finally { w.terminate(); }
}

const { emit } = serveRpc(self, {
  async init() {
    await loadWasm();
    return {
      threads: await threadsWork(),
      ocrImages: true, ocrVideoFrames: typeof VideoDecoder === 'function', transcribeAudio: true,   // toy: the real engine probes its models
      thumbnailsInWorker: typeof OffscreenCanvas === 'function',
    };
  },

  addFiles({ files: list }) {
    for (const file of list) { const id = 'f' + nextId++; files.set(id, { id, name: file.name, file }); }
    emit('library', { count: files.size });
    return { added: list.length };
  },

  // Long job: returns immediately, reports through 'job' events, cancellable.
  startJob({ kind, params }) {
    const id = 'j' + nextJob++, ctl = new AbortController();
    jobs.set(id, ctl);
    (async () => {
      const todo = [...files.values()], total = todo.length;
      let done = 0;
      try {
        for (const f of todo) {
          // Cancellation is cooperative: a worker only sees the cancel message when it yields, so
          // every unit of work awaits something. (Non-yielding WASM such as a Whisper pass must run
          // in its own sub-worker that cancelJob() terminates.)
          await new Promise((r) => setTimeout(r, params?.delayMs ?? 0));
          if (ctl.signal.aborted) return emit('job', { id, kind, state: 'cancelled', done, total });
          const ext = f.name.split('.').pop().toLowerCase();
          f.lang = LANG[ext];
          f.text = f.file.type.startsWith('image/') ? '' : await f.file.text();
          f.tokens = new Set(tokenize(f.name + ' ' + f.text));
          done = wasmAdd(done, 1);                                   // the counter really runs in WebAssembly
          emit('job', { id, kind, state: 'running', done, total, label: f.name });
        }
        emit('job', { id, kind, state: 'done', done, total });
      } catch (err) {
        emit('job', { id, kind, state: 'error', done, total, error: String(err?.message || err) });
      } finally { jobs.delete(id); }
    })();
    return { jobId: id };
  },

  cancelJob({ jobId }) { jobs.get(jobId)?.abort(); },

  search({ q, limit = 50 }) {
    const terms = tokenize(q);
    const hits = [...files.values()].filter((f) => f.tokens && terms.every((t) => [...f.tokens].some((k) => k.startsWith(t))))
      .map((f) => ({ id: f.id, name: f.name, lang: f.lang, snippet: (f.text || '').slice(0, 80) }));
    return { total: hits.length, hits: hits.slice(0, limit) };
  },

  // Returns a Blob; the main thread turns it into an object URL (blob: must be allowed in img-src).
  async thumbnail({ id, size }) {
    const f = files.get(id);
    if (!f) throw Object.assign(new Error('no such file'), { code: 'ENOENT' });
    const canvas = new OffscreenCanvas(size, size), ctx = canvas.getContext('2d');
    if (f.file.type.startsWith('image/')) {
      const bmp = await createImageBitmap(f.file);
      const s = Math.max(size / bmp.width, size / bmp.height);
      ctx.drawImage(bmp, (size - bmp.width * s) / 2, (size - bmp.height * s) / 2, bmp.width * s, bmp.height * s);
      bmp.close();
    } else {
      ctx.fillStyle = '#2563eb'; ctx.fillRect(0, 0, size, size);
      ctx.fillStyle = '#fff'; ctx.font = `${size / 4}px sans-serif`; ctx.textAlign = 'center';
      ctx.fillText((f.lang || f.name.split('.').pop()).slice(0, 5), size / 2, size / 1.7);
    }
    return canvas.convertToBlob({ type: 'image/png' });
  },

  // probeUrl is a TEST-ONLY hook: the network-audit test passes a "canary" origin to prove that
  // code running in this worker cannot reach another origin. Never pass a real third-party URL.
  async selfTest({ probeUrl } = {}) {
    let outbound;
    if (probeUrl) outbound = await fetch(probeUrl, { mode: 'no-cors' }).then(() => 'SENT', (e) => 'blocked');
    return { wasm: wasmAdd(2, 3), threads: await threadsWork(), isolated: self.crossOriginIsolated === true, files: files.size, outbound };
  },
});
