// ExtractClient (P08): runs in the leader; owns 1-2 extract workers with a watchdog (docs/SPEC.md §6.7, §7.3, §10.2).
// Lifted from docs/spikes/web-formats/site/js/client.js (watchdog + blob bootstrap; "hung call rejected at 1.5 s, worker
// restarted, next call OK" in all three browsers) and moved onto engine/rpc.js + worker-boot.js spawnWorker.
//
//   const x = createExtractClient({spawnWorker, count, limits})
//   x.extract(file, info, opts?)              -> ExtractedJS; never rejects except E_CANCELLED / E_TIMEOUT
//   x.meta(file, info, opts?)                 -> {kind, mime, lang, ext, fields, metaText, cues, error} (the meta stage)
//   x.renderThumb(file, info, size)           -> {mime, bytes} | null
//   x.renderPage(file, info, page, width)     -> {mime, bytes} | null
//   x.decodeImage(file, info, maxSide)        -> ImageBitmap | null    (EXIF-rotated; null if > limits.webImageMaxPixels)
//   x.imageSize(file, info)                   -> {width, height} | null (header only, no decode)
//   x.close()
// limits: the leader's K.limits. Every spawned worker gets them first (rpc 'configure'), so limits.webImageMaxPixels,
// maxChars, zip/part caps etc. come from the leader; the worker's own constants.json only fills keys not sent.
// opts (extract/meta only, an addition to §6.7): {signal?: AbortSignal, timeoutMs?: number}. An aborted signal removes a
// queued job or kills the worker running it (a parser stuck in a loop cannot be interrupted any other way).
//
// Scheduling: each worker runs ONE job at a time, so the watchdog can terminate a hung worker without failing
// innocent calls. Jobs wait in a priority queue: interactive renders (thumbnails, page renders, image size/decode)
// first, then meta, then extract. Watchdog per call (from dispatch, not queueing): when it fires the worker is
// terminated, the call settles (E_TIMEOUT for extract/meta, null for renders) and a fresh worker is started for the
// next job. Workers are also recycled after `maxJobsPerWorker` jobs (bounded leaks, like the Mac's io worker after
// 500 files) and stopped after `idleKillMs` without work (render.idleKillSec).
import { createRpc } from '../../rpc.js';
import { ERR, SiftError } from '../../contract.js';

const WORKER_URL = new URL('./worker.js', import.meta.url).href;
const PRIORITY = { renderThumb: 0, renderPage: 0, imageSize: 0, decodeImage: 0, meta: 1, extract: 2 };

const blankExtracted = (error, method = 'error') => ({ text: '', embeddedTitle: '', metaText: '', symbols: '', symbolDefs: [],
  pages: [], cues: [], needsOcr: false, ocrPages: [], fields: {}, truncated: false, method, error });

/**
 * @param {{spawnWorker:Function, count?:number, limits?:object, timeouts?:object, workerUrl?:string,
 *   maxJobsPerWorker?:number, idleKillMs?:number}} opts
 */
export function createExtractClient({ spawnWorker, count = 1, limits = {}, timeouts = {}, workerUrl = WORKER_URL,
  maxJobsPerWorker = 500, idleKillMs = 300000 } = {}) {
  if (typeof spawnWorker !== 'function') throw new SiftError(ERR.BAD_REQUEST, 'createExtractClient needs spawnWorker');
  const size = Math.max(1, Math.min(4, Number(count) || 1));
  const T = {
    extract: 30000, meta: 30000, renderThumb: 20000, renderPage: 30000, decodeImage: 30000, imageSize: 10000,
    ...timeouts,
  };
  const workers = new Set();        // {w, rpc, busy, jobs, idle}
  const queue = [];                 // jobs waiting
  let seq = 0, closed = false;
  const stats = { spawned: 0, killed: 0, timeouts: 0, crashes: 0, recycled: 0 };
  const sendLimits = {};
  for (const [k, v] of Object.entries(limits || {})) if (typeof v === 'number' && Number.isFinite(v) && v > 0) sendLimits[k] = v;

  function spawn() {
    const w = spawnWorker(workerUrl, { name: 'sift-extract' });
    const rpc = createRpc(w, null);
    // first message to the worker: handled before any job (messages are served in order)
    if (Object.keys(sendLimits).length) rpc.call('configure', [sendLimits]).catch(() => {});
    const slot = { w, rpc, busy: null, jobs: 0, idle: null };
    stats.spawned++;
    workers.add(slot);
    return slot;
  }

  function kill(slot) {
    if (!workers.has(slot)) return;
    workers.delete(slot);
    clearTimeout(slot.idle);
    try { slot.rpc.close(); } catch { /* closed */ }
    try { slot.w.terminate(); } catch { /* gone */ }
    stats.killed++;
  }

  function settle(job, kind, value) {
    if (job.done) return;
    job.done = true;
    clearTimeout(job.timer);
    if (job.signal && job.onAbort) job.signal.removeEventListener('abort', job.onAbort);
    if (kind === 'ok') job.resolve(value); else job.reject(value);
  }

  /** what a failed call resolves/rejects with, per method */
  function failure(job, code, message) {
    if (code === ERR.CANCELLED) return settle(job, 'err', new SiftError(ERR.CANCELLED, message || 'cancelled'));
    if (job.method === 'extract') {
      if (code === ERR.TIMEOUT) return settle(job, 'err', new SiftError(ERR.TIMEOUT, message || 'took too long'));
      return settle(job, 'ok', blankExtracted(code));
    }
    if (job.method === 'meta') {
      if (code === ERR.TIMEOUT) return settle(job, 'err', new SiftError(ERR.TIMEOUT, message || 'took too long'));
      return settle(job, 'ok', { kind: null, mime: null, lang: null, ext: null, fields: {}, metaText: '', cues: [], error: code });
    }
    return settle(job, 'ok', null);
  }

  function pump() {
    if (closed) return;
    queue.sort((a, b) => a.prio - b.prio || a.seq - b.seq);
    while (queue.length) {
      let slot = null;
      for (const s of workers) if (!s.busy) { slot = s; break; }
      if (!slot && workers.size < size) slot = spawn();
      if (!slot) return;
      const job = queue.shift();
      if (job.done) continue;
      run(slot, job);
    }
  }

  function run(slot, job) {
    clearTimeout(slot.idle);
    slot.busy = job;
    slot.jobs++;
    job.slot = slot;
    job.timer = setTimeout(() => {
      stats.timeouts++;
      kill(slot);
      failure(job, ERR.TIMEOUT, `${job.method} exceeded ${job.timeoutMs} ms - extract worker restarted`);
      pump();
    }, job.timeoutMs);
    slot.rpc.call(job.method, job.params).then((v) => {
      settle(job, 'ok', v);
    }, (e) => {
      if (job.done) return;
      const code = e && e.code;
      if (code === ERR.INTERNAL && /worker error/.test(String(e.message || ''))) {
        // the worker crashed (uncaught error, out of memory) or failed to load: never reuse it
        // (a module that failed to load reports no message: E_INTERNAL, retried; anything else is the file's fault)
        stats.crashes++;
        kill(slot);
        return failure(job, /failed to load$/.test(String(e.message)) ? ERR.INTERNAL : ERR.CORRUPT, e.message);
      }
      if (code === ERR.CANCELLED) return failure(job, ERR.CANCELLED, e.message);
      failure(job, job.method === 'extract' || job.method === 'meta' ? ERR.INTERNAL : code, e && e.message);
    }).finally(() => {
      if (!workers.has(slot) || slot.busy !== job) { pump(); return; }
      slot.busy = null;
      if (slot.jobs >= maxJobsPerWorker) { stats.recycled++; kill(slot); }
      else if (idleKillMs > 0) slot.idle = setTimeout(() => { if (!slot.busy) kill(slot); }, idleKillMs);
      pump();
    });
  }

  function submit(method, params, opts = {}) {
    if (closed) return Promise.reject(new SiftError(ERR.CANCELLED, 'extract client closed'));
    const signal = opts.signal || null;
    if (signal && signal.aborted) return Promise.reject(new SiftError(ERR.CANCELLED, 'cancelled'));
    return new Promise((resolve, reject) => {
      const job = { method, params, prio: PRIORITY[method] ?? 1, seq: ++seq, resolve, reject, done: false, signal,
        timeoutMs: Math.max(100, Number(opts.timeoutMs) || T[method] || 30000), slot: null, timer: null, onAbort: null };
      if (signal) {
        job.onAbort = () => {
          if (job.done) return;
          const i = queue.indexOf(job);
          if (i >= 0) queue.splice(i, 1);
          else if (job.slot && job.slot.busy === job) { kill(job.slot); }
          failure(job, ERR.CANCELLED, 'cancelled');
          pump();
        };
        signal.addEventListener('abort', job.onAbort, { once: true });
      }
      queue.push(job);
      pump();
    });
  }

  const infoOf = (file, info) => {
    const out = {
      name: (info && info.name) || (file && file.name) || '', ext: (info && info.ext) || '', kind: (info && info.kind) || '',
      size: Number((info && info.size) ?? (file && file.size) ?? 0), mime: (info && info.mime) || null,
    };
    // identity of the file in the index (the PDF render cache must never hand one file's pages to another)
    if (info && info.id != null) out.id = info.id;
    if (info && info.rootId != null) out.rootId = info.rootId;
    if (info && info.rel != null) out.rel = String(info.rel);
    return out;
  };

  return {
    extract(file, info, opts) { return submit('extract', [file, infoOf(file, info)], opts); },
    meta(file, info, opts) { return submit('meta', [file, infoOf(file, info)], opts); },
    renderThumb(file, info, size, opts) { return submit('renderThumb', [file, infoOf(file, info), Number(size) || 256], opts); },
    renderPage(file, info, page, width, opts) { return submit('renderPage', [file, infoOf(file, info), Number(page) || 1, Number(width) || 1200], opts); },
    decodeImage(file, info, maxSide, opts) { return submit('decodeImage', [file, infoOf(file, info), Number(maxSide) || 4096], opts); },
    imageSize(file, info, opts) { return submit('imageSize', [file, infoOf(file, info)], opts); },
    /** diagnostics (tests, Activity): live workers, queue length and lifetime counters */
    stats() { return { workers: workers.size, busy: [...workers].filter((s) => s.busy).length, queued: queue.length, ...stats }; },
    close() {
      if (closed) return;
      for (const job of queue.splice(0)) failure(job, ERR.CANCELLED, 'extract client closed');
      for (const s of [...workers]) { if (s.busy) failure(s.busy, ERR.CANCELLED, 'extract client closed'); kill(s); }
      closed = true;
    },
  };
}
