// ExtractClient (P08; pools and lanes: W2-SPEED): runs in the leader; owns the extract workers with a watchdog
// (docs/SPEC.md §6.7, §7.3, §10.2).
// Lifted from docs/spikes/web-formats/site/js/client.js (watchdog + blob bootstrap; "hung call rejected at 1.5 s, worker
// restarted, next call OK" in all three browsers) and moved onto engine/rpc.js + worker-boot.js spawnWorker.
//
//   const x = createExtractClient({spawnWorker, count, limits, interactive})
//   x.extract(file, info, opts?)              -> ExtractedJS; never rejects except E_CANCELLED / E_TIMEOUT
//   x.meta(file, info, opts?)                 -> {kind, mime, lang, ext, fields, metaText, cues, error} (the meta stage)
//   x.renderThumb(file, info, size)           -> {mime, bytes} | null
//   x.renderPage(file, info, page, width)     -> {mime, bytes} | null
//   x.decodeImage(file, info, maxSide)        -> ImageBitmap | null    (EXIF-rotated; null if > limits.webImageMaxPixels)
//   x.imageSize(file, info)                   -> {width, height} | null (header only, no decode)
//   x.sha256(blob, opts?)                     -> hex   full SHA-256, streamed (WebAssembly) in the hash worker
//   x.quickHashes(blobs, opts?)               -> (32 hex chars | null)[] | null   core/sha256 quickHash of each blob
//   x.resize(count)                           bulk workers from now on (busy ones above it end after their job)
//   x.forTask({pause, resume})                the same methods for one stage run: waiting for a worker does not use up
//                                             the task's time budget, and its page renders (OCR of scanned PDFs) are bulk work
//   x.close()
// limits: the leader's K.limits. Every spawned worker gets them first (rpc 'configure'), so limits.webImageMaxPixels,
// maxChars, zip/part caps etc. come from the leader; the worker's own constants.json only fills keys not sent.
// opts (extract/meta only, an addition to §6.7): {signal?: AbortSignal, timeoutMs?: number}. An aborted signal removes a
// queued job or kills the worker running it (a parser stuck in a loop cannot be interrupted any other way).
//
// Lanes (v2, docs/V2-PLAN.md §6): `bulk` (`count` workers: extract, meta, decodeImage), `render` (one worker, only for
// thumbnails, page renders and imageSize asked for by the page, so they never wait behind a slow document; without
// `interactive: true` they share the bulk workers) and `hash` (one worker: sha256, quickHashes). A worker starts when its
// lane first has work.
//
// Scheduling: each worker runs ONE job at a time, so the watchdog can terminate a hung worker without failing
// innocent calls. Jobs wait in a priority queue per lane: interactive renders (thumbnails, page renders, image
// size/decode) first, then meta, then extract - but after two meta jobs in a row a waiting extract job goes next: without
// that, no text at all became searchable until the metadata of the whole library was read (25,000 files: 13 minutes).
// Watchdog per call (from dispatch, not queueing): when it fires the worker is
// terminated, the call settles (E_TIMEOUT for extract/meta, null for renders) and a fresh worker is started for the
// next job. Workers are also recycled after `maxJobsPerWorker` jobs (bounded leaks, like the Mac's io worker after
// 500 files) and stopped after `idleKillMs` without work (render.idleKillSec).
import { createRpc } from '../../rpc.js';
import { ERR, SiftError } from '../../contract.js';

const WORKER_URL = new URL('./worker.js', import.meta.url).href;
const PRIORITY = { renderThumb: 0, renderPage: 0, imageSize: 0, decodeImage: 0, meta: 1, extract: 2, quickHashes: 0, sha256: 1 };
const LANE = { renderThumb: 'render', renderPage: 'render', imageSize: 'render', sha256: 'hash', quickHashes: 'hash' };
const MAX_BULK = 4;
const META_RUN = 2;                 // meta jobs in a row while an extract job waits

const blankExtracted = (error, method = 'error') => ({ text: '', embeddedTitle: '', metaText: '', symbols: '', symbolDefs: [],
  pages: [], cues: [], needsOcr: false, ocrPages: [], fields: {}, truncated: false, method, error });

/**
 * @param {{spawnWorker:Function, count?:number, interactive?:boolean, limits?:object, timeouts?:object, workerUrl?:string,
 *   maxJobsPerWorker?:number, idleKillMs?:number}} opts
 */
export function createExtractClient({ spawnWorker, count = 1, limits = {}, timeouts = {}, workerUrl = WORKER_URL,
  maxJobsPerWorker = 500, idleKillMs = 300000, interactive = false } = {}) {
  if (typeof spawnWorker !== 'function') throw new SiftError(ERR.BAD_REQUEST, 'createExtractClient needs spawnWorker');
  const bulkSize = (n) => Math.max(1, Math.min(MAX_BULK, Math.floor(Number(n)) || 1));
  const T = {
    extract: 30000, meta: 30000, renderThumb: 20000, renderPage: 30000, decodeImage: 30000, imageSize: 10000,
    sha256: 60000, quickHashes: 60000, ...timeouts,
  };
  // lane -> {name, size, workers: Set<{lane, w, rpc, busy, jobs, idle}>, queue: jobs waiting}
  const makeLane = (name, size) => ({ name, size, workers: new Set(), queue: [], metaRun: 0 });
  const lanes = { bulk: makeLane('bulk', bulkSize(count)), render: makeLane('render', 1), hash: makeLane('hash', 1) };
  const everyLane = Object.values(lanes);
  const laneFor = (method, background) => {
    const l = LANE[method] || 'bulk';
    return lanes[l === 'render' && (!interactive || background) ? 'bulk' : l];
  };
  let seq = 0, closed = false;
  const stats = { spawned: 0, killed: 0, timeouts: 0, crashes: 0, recycled: 0 };
  const sendLimits = {};
  for (const [k, v] of Object.entries(limits || {})) if (typeof v === 'number' && Number.isFinite(v) && v > 0) sendLimits[k] = v;

  function spawn(lane) {
    const w = spawnWorker(workerUrl, { name: lane.name === 'bulk' ? 'sift-extract' : `sift-extract-${lane.name}` });
    const rpc = createRpc(w, null);
    // first message to the worker: handled before any job (messages are served in order)
    if (Object.keys(sendLimits).length) rpc.call('configure', [sendLimits]).catch(() => {});
    const slot = { lane, w, rpc, busy: null, jobs: 0, idle: null };
    stats.spawned++;
    lane.workers.add(slot);
    return slot;
  }

  function kill(slot) {
    if (!slot.lane.workers.delete(slot)) return;
    clearTimeout(slot.idle);
    try { slot.rpc.close(); } catch { /* closed */ }
    try { slot.w.terminate(); } catch { /* gone */ }
    stats.killed++;
  }

  function settle(job, kind, value) {
    job.dispatched();                 // cancelled or failed while it waited: the task's clock runs again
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
    // a hash that did not finish is an error (the stage reports or retries it), never an empty answer
    if (job.method === 'sha256') return settle(job, 'err', new SiftError(code || ERR.INTERNAL, message || 'hashing failed'));
    return settle(job, 'ok', null);
  }

  /** The first job of the sorted queue, except that a waiting extract job goes after META_RUN meta jobs in a row. */
  function next(lane) {
    const { queue } = lane;
    const first = queue[0].method;
    if (first === 'meta' && lane.metaRun >= META_RUN) {
      const i = queue.findIndex((j) => j.method === 'extract' && !j.done);
      if (i > 0) { lane.metaRun = 0; return queue.splice(i, 1)[0]; }
    }
    lane.metaRun = first === 'meta' ? lane.metaRun + 1 : first === 'extract' ? 0 : lane.metaRun;
    return queue.shift();
  }

  function pump(lane) {
    if (closed) return;
    const { queue, workers } = lane;
    queue.sort((a, b) => a.prio - b.prio || a.seq - b.seq);
    while (queue.length) {
      let slot = null;
      for (const s of workers) if (!s.busy) { slot = s; break; }
      if (!slot && workers.size < lane.size) slot = spawn(lane);
      if (!slot) return;
      const job = next(lane);
      if (job.done) continue;
      run(slot, job);
    }
  }

  function run(slot, job) {
    clearTimeout(slot.idle);
    slot.busy = job;
    slot.jobs++;
    job.slot = slot;
    job.dispatched();
    job.timer = setTimeout(() => {
      stats.timeouts++;
      kill(slot);
      failure(job, ERR.TIMEOUT, `${job.method} exceeded ${job.timeoutMs} ms - extract worker restarted`);
      pump(slot.lane);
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
      const lane = slot.lane;
      if (!lane.workers.has(slot) || slot.busy !== job) { pump(lane); return; }
      slot.busy = null;
      if (slot.jobs >= maxJobsPerWorker) { stats.recycled++; kill(slot); }
      else if (lane.workers.size > lane.size) kill(slot);
      else if (idleKillMs > 0) slot.idle = setTimeout(() => { if (!slot.busy) kill(slot); }, idleKillMs);
      pump(lane);
    });
  }

  function submit(method, params, opts = {}) {
    if (closed) return Promise.reject(new SiftError(ERR.CANCELLED, 'extract client closed'));
    const signal = opts.signal || null;
    if (signal && signal.aborted) return Promise.reject(new SiftError(ERR.CANCELLED, 'cancelled'));
    const lane = laneFor(method, opts.background);
    return new Promise((resolve, reject) => {
      let waiting = Boolean(opts.clock);
      if (waiting) opts.clock.pause();
      const job = { method, dispatched() { if (waiting) { waiting = false; opts.clock.resume(); } }, params, prio: PRIORITY[method] ?? 1, seq: ++seq, resolve, reject, done: false, signal,
        timeoutMs: Math.max(100, Number(opts.timeoutMs) || T[method] || 30000), slot: null, timer: null, onAbort: null };
      if (signal) {
        job.onAbort = () => {
          if (job.done) return;
          const i = lane.queue.indexOf(job);
          if (i >= 0) lane.queue.splice(i, 1);
          else if (job.slot && job.slot.busy === job) { kill(job.slot); }
          failure(job, ERR.CANCELLED, 'cancelled');
          pump(lane);
        };
        signal.addEventListener('abort', job.onAbort, { once: true });
      }
      lane.queue.push(job);
      pump(lane);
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

  const api = {
    extract(file, info, opts) { return submit('extract', [file, infoOf(file, info)], opts); },
    meta(file, info, opts) { return submit('meta', [file, infoOf(file, info)], opts); },
    renderThumb(file, info, size, opts) { return submit('renderThumb', [file, infoOf(file, info), Number(size) || 256], opts); },
    renderPage(file, info, page, width, opts) { return submit('renderPage', [file, infoOf(file, info), Number(page) || 1, Number(width) || 1200], opts); },
    decodeImage(file, info, maxSide, opts) { return submit('decodeImage', [file, infoOf(file, info), Number(maxSide) || 4096], opts); },
    imageSize(file, info, opts) { return submit('imageSize', [file, infoOf(file, info)], opts); },
    sha256(blob, opts) { return submit('sha256', [blob], opts); },
    quickHashes(blobs, opts) { return submit('quickHashes', [blobs], opts); },
    resize(n) {
      const lane = lanes.bulk;
      lane.size = bulkSize(n);
      for (const s of [...lane.workers]) if (lane.workers.size > lane.size && !s.busy) kill(s);
      pump(lane);
    },
    forTask(clock) {
      const at = { extract: 2, meta: 2, renderThumb: 3, renderPage: 4, decodeImage: 3, imageSize: 2, sha256: 1, quickHashes: 1 };   // opts position
      const out = {};
      for (const [k, i] of Object.entries(at)) {
        out[k] = (...args) => { const a = args.slice(0, i); while (a.length < i) a.push(undefined); return api[k](...a, { ...(args[i] || {}), clock, background: true }); };
      }
      return out;
    },
    /** diagnostics (tests, Activity): live workers, queue length and lifetime counters; `lanes` = the same per lane */
    stats() {
      const of = (l) => ({ size: l.size, workers: l.workers.size, busy: [...l.workers].filter((s) => s.busy).length, queued: l.queue.length });
      const per = Object.fromEntries(everyLane.map((l) => [l.name, of(l)]));
      const sum = (k) => everyLane.reduce((n, l) => n + per[l.name][k], 0);
      return { workers: sum('workers'), busy: sum('busy'), queued: sum('queued'), ...stats, lanes: per };
    },
    close() {
      if (closed) return;
      for (const lane of everyLane) {
        for (const job of lane.queue.splice(0)) failure(job, ERR.CANCELLED, 'extract client closed');
        for (const s of [...lane.workers]) { if (s.busy) failure(s.busy, ERR.CANCELLED, 'extract client closed'); kill(s); }
      }
      closed = true;
    },
  };
  return api;
}
