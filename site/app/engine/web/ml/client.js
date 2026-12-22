// MlClient: runs in the leader; owns the ocr, ml, speech and video workers (docs/SPEC.md §6.7, §7.3, §7.5, §10.2,
// §10.7). Owner: P09; v2: W2-PHOTOS (photo labels and photo search with TinyCLIP).
//
//   ocr(image, {lang:'eng'})            tesseract pool in this worker (1 tesseract worker, 2 when >= 8 cores)
//   photoText(image, {signal, onStart}) ppocr worker (PP-OCRv5, the optional "Better text in photos" helper), same result
//                                       as ocr(); E_UNSUPPORTED unless the model is ready. The image stays the caller's.
//                                       onStart() is called when the picture gets its turn
//   labels(image)                       ml worker (TinyCLIP-39M vision tower, int8): {labels, embedding, model};
//                                       E_UNSUPPORTED unless the model is ready
//   embedText(texts)                    clip-text worker (TinyCLIP text tower): one unit vector per text
//   labelTable()                        the prompts of shared/labels.json embedded once by the text tower, kept in
//                                       memory and in IndexedDB (`sift`/`backup`, so a wipe removes it; key: model id +
//                                       revision + prompts)
//   transcribe(file, info, {signal})    speech worker (Moonshine + Silero VAD; whisper-base for other languages;
//                                       whisper-tiny.en when only that is installed: moonshine.js speechRoute). Audio up to
//                                       limits.webAudioMaxSec (by metadata) is decoded by Web Audio in the page
//                                       (host.call('decodeAudio')); longer audio, or what Web Audio refuses, is
//                                       demuxed + decoded with mediabunny/WebCodecs in the speech worker in pieces.
//                                       WebKit: opus/vorbis/webm are refused (E_CODEC) before any decode.
//   videoText(file, info, opts)         video worker: 1 fps WebCodecs sampling + frame-difference gate; the frames it
//                                       wants read come back here and go through the same tesseract pool
//   frameAt(file, info, t, width)       video worker: one still frame (WebP/JPEG bytes)
//   posterFrame(file, info, width)      video worker: the thumbnail frame (first frame that is not blank)
//   listModels / downloadModels / cancelDownload / removeModel / isReady / on('modelReady'|'models')
// Memory (§7.5): only one model-heavy worker (speech, ml) is alive at a time: entering one waits for the other to
// finish and terminates it. Speech and ml workers end after web.speechIdleKillSec idle; a cancelled transcription
// terminates its worker at once (the model reloads from the cache in ~1-2 s). The clip-text worker is light
// (docs/V2-PLAN.md §5.4): it stays loaded next to either, once something asked for it. Before a worker loads a model, the
// model's cached files are re-hashed (§10.7, §10.9).
//
// Options besides the §6.7 ones (all optional; used by tests): includeUnpublished, idleMs, ocrWorkers, catalog,
// fetch, caches, storage, base, webkit, tableCache ({get, put, clear}), labelsDoc.
import { ERR, SiftError, toSiftError } from '../../contract.js';
import { createRpc } from '../../rpc.js';
import { createModelStore } from './models.js';
import { createOcrPool } from './ocr.js';
import { isWebKit, webkitUnsafe } from './audio.js';
import { ORT_API_URL, PHOTO_MODEL } from './ppocr.js';
import { speechRoute } from './moonshine.js';
import { K } from './limits.js';
import { LABELS_URL } from './paths.js';
import { CLIP_MODEL, CLIP_TAG, DIM, promptRows, promptText, tableKey, TABLE_PREFIX, validTable } from './clip.js';
import { idbDelete, idbGet, idbKeys, idbPut } from '../fs.js';

const TABLE_BATCH = 16;            // prompts per call, so a query can slip in between two batches
const VIDEO_IDLE_MS = 120000;
// Photo text is short work in long queues, and changing the heavy model costs a second or two: it keeps the slot for a
// turn, and through short gaps in its queue, instead of trading places with speech or labels after every picture.
const PHOTO_TURN_MS = 20000;
const PHOTO_GAP_MS = 1000;

const extOf = (name) => { const s = String(name || ''); const i = s.lastIndexOf('.'); return i > 0 ? s.slice(i + 1).toLowerCase() : ''; };

/** The label table in IndexedDB. Every failure (private window, no IndexedDB) just means it is made again. */
function idbTableCache() {
  const STORE = 'backup';
  const mine = async () => (await idbKeys(STORE)).filter((k) => typeof k === 'string' && k.startsWith(TABLE_PREFIX));
  return {
    async get(key) { try { return (await idbGet(STORE, key)) || null; } catch { return null; } },
    async put(key, table) {
      try {
        for (const k of await mine()) if (k !== key) await idbDelete(STORE, k);      // another revision's table
        await idbPut(STORE, key, table);
      } catch { /* not kept */ }
    },
    async clear() { try { for (const k of await mine()) await idbDelete(STORE, k); } catch { /* none */ } },
  };
}

/**
 * @param {{spawnWorker:Function, host?:{call:Function}, modelUrl?:Function, settings?:object}} opts
 */
export function createMlClient(opts = {}) {
  const { spawnWorker, host } = opts;
  const idleMs = opts.idleMs ?? (Number((opts.settings && opts.settings['web.speechIdleKillSec']) || K.web.speechIdleKillSec) * 1000);
  const webkit = opts.webkit ?? isWebKit();
  const listeners = { modelReady: new Set(), models: new Set() };
  const fire = (type, data) => { for (const fn of [...(listeners[type] || [])]) { try { fn(data); } catch { /* listener */ } } };
  let closed = false;

  const store = createModelStore({
    emit: fire, host, fetch: opts.fetch, caches: opts.caches, storage: opts.storage, base: opts.base,
    catalog: opts.catalog, includeUnpublished: opts.includeUnpublished,
  });

  const cores = (globalThis.navigator && navigator.hardwareConcurrency) || 4;
  const ocrPool = createOcrPool({ size: opts.ocrWorkers || (cores >= 8 ? 2 : 1), idleMs });

  // ------------------------------------------------------------------ worker lanes
  function makeLane(name, file, { idle, handlers = null, heavy = false }) {
    const lane = { name, heavy, worker: null, rpc: null, busy: 0, timer: null, loaded: null, spawned: 0 };
    lane.get = () => {
      if (closed) throw new SiftError(ERR.CANCELLED, 'closed');
      if (!lane.worker) {
        if (typeof spawnWorker !== 'function') throw new SiftError(ERR.UNSUPPORTED, 'workers are not available here');
        lane.worker = spawnWorker(new URL(file, import.meta.url).href, { name: `sift-${name}` });
        lane.rpc = createRpc(lane.worker, handlers);
        lane.loaded = null;
        lane.spawned++;
        heavyPeakCheck();
      }
      if (lane.timer) { clearTimeout(lane.timer); lane.timer = null; }
      return lane.rpc;
    };
    lane.call = async (method, params, o) => {
      const rpc = lane.get();
      lane.busy++;
      try { return await rpc.call(method, params, o); } finally {
        lane.busy--;
        if (!lane.busy && lane.worker && idle > 0 && !closed) {
          if (lane.timer) clearTimeout(lane.timer);
          lane.timer = setTimeout(() => { if (!lane.busy) lane.kill(); }, idle);
        }
      }
    };
    lane.kill = () => {
      if (lane.timer) { clearTimeout(lane.timer); lane.timer = null; }
      if (lane.rpc) { try { lane.rpc.close(); } catch { /* closed */ } }
      if (lane.worker) { try { lane.worker.terminate(); } catch { /* gone */ } }
      lane.worker = null; lane.rpc = null; lane.loaded = null;
    };
    return lane;
  }

  const speech = makeLane('speech', './speech-worker.js', { idle: idleMs, heavy: true });
  const ml = makeLane('ml', './labels-worker.js', { idle: idleMs, heavy: true });
  const ppocr = makeLane('ppocr', './ppocr-worker.js', { idle: idleMs, heavy: true });
  const heavyLanes = [speech, ml, ppocr];
  const clipText = makeLane('clip-text', './clip-text-worker.js', { idle: 0 });
  const video = makeLane('video', './video-worker.js', {
    idle: Math.min(idleMs, VIDEO_IDLE_MS),
    handlers: { ocr: async ([bitmap], meta) => ocrPool.recognize(bitmap, { signal: meta.signal }).finally(() => { try { bitmap.close(); } catch { /* closed */ } }) },
  });

  // ------------------------------------------------------------------ one model-heavy worker at a time (§7.5)
  let heavyOwner = null;
  let heavyCount = 0;
  let heavyPeak = 0;
  const heavyWaiters = [];
  function heavyPeakCheck() {
    const alive = heavyLanes.filter((l) => l.worker).length;
    heavyPeak = Math.max(heavyPeak, alive);
  }
  async function enterHeavy(lane) {
    while (heavyOwner && heavyOwner !== lane) await new Promise((r) => heavyWaiters.push(r));
    heavyOwner = lane;
    heavyCount++;
    for (const other of heavyLanes) if (other !== lane && other.worker && !other.busy) other.kill();
  }
  function exitHeavy() {
    heavyCount--;
    if (heavyCount <= 0) { heavyCount = 0; heavyOwner = null; for (const r of heavyWaiters.splice(0)) r(); }
  }

  async function ensureModel(lane, id, extra = []) {
    if (!store.isReady(id)) throw new SiftError(ERR.UNSUPPORTED, `${id} is not installed`, { model: id });
    if (lane.worker && lane.loaded === id) return;
    if (!(await store.verify(id))) throw new SiftError(ERR.UNSUPPORTED, `${id} is not ready (it failed verification, or its runtime is missing)`, { model: id });
    await lane.call('load', [id, ...extra]);
    lane.loaded = id;
  }

  store.onRemoved((id) => {
    if (speech.loaded && speechNeeds.includes(id)) speech.kill();
    if (ml.loaded === id) ml.kill();
    if (ppocr.loaded === id) ppocr.kill();
    if (id === CLIP_MODEL) {
      clipText.kill();
      tableMemo = null;
      tableCache.clear();
    }
  });

  // ------------------------------------------------------------------ photo search: text tower and label table
  const tableCache = opts.tableCache || idbTableCache();
  let tableMemo = null;
  let tablesMade = 0;
  let textLoading = null;            // concurrent callers share one verification + load

  async function embedText(texts, o = {}) {
    await store.ready;
    if (!store.isReady(CLIP_MODEL)) throw new SiftError(ERR.UNSUPPORTED, 'The photo search helper is not installed.', { model: CLIP_MODEL });
    try {
      if (!clipText.worker || clipText.loaded !== CLIP_MODEL) {
        textLoading = textLoading || ensureModel(clipText, CLIP_MODEL).finally(() => { textLoading = null; });
        await textLoading;
      }
      const { dim, vecs } = await clipText.call('embed', [texts], { signal: o.signal });
      return texts.map((_, i) => vecs.subarray(i * dim, (i + 1) * dim));
    } catch (e) { throw toSiftError(e); }
  }

  async function makeTable() {
    let doc = opts.labelsDoc;
    if (!doc) {
      const url = opts.base ? new URL('shared/labels.json', opts.base).href : LABELS_URL;
      const res = await (opts.fetch || globalThis.fetch)(url, { credentials: 'omit' });
      if (!res.ok) throw new SiftError(ERR.INTERNAL, `labels.json: HTTP ${res.status}`);
      doc = await res.json();
    }
    const rows = promptRows(doc);
    const key = tableKey(rows);
    const kept = await tableCache.get(key);
    if (validTable(kept, rows)) return kept;
    const emb = new Float32Array(rows.length * DIM);
    for (let i = 0; i < rows.length; i += TABLE_BATCH) {
      const vecs = await embedText(rows.slice(i, i + TABLE_BATCH).map((x) => promptText(x.prompt)));
      vecs.forEach((v, j) => emb.set(v, (i + j) * DIM));
    }
    tablesMade++;
    const table = { model: CLIP_TAG, dim: DIM, labels: rows.map((x) => x.label), emb };
    await tableCache.put(key, table);
    return table;
  }

  function labelTable() {
    if (!tableMemo) {
      const p = makeTable();
      tableMemo = p;
      p.catch(() => { if (tableMemo === p) tableMemo = null; });
    }
    return tableMemo;
  }

  let speechNeeds = [];              // every model the speech worker has loaded
  /** Load the models of a speechRoute(): Moonshine comes with its VAD, and with whisper-base when that is installed. */
  async function ensureSpeech({ model, needs, detect }) {
    if (speech.worker && speech.loaded === model && String(speechNeeds) === String(needs)) return;
    for (const id of needs) {
      if (!(await store.verify(id))) throw new SiftError(ERR.UNSUPPORTED, `${id} is not ready (it failed verification, or its runtime is missing)`, { model: id });
    }
    await speech.call('load', [model, { detect }]);
    speech.loaded = model;
    speechNeeds = needs;
  }

  async function withAbort(lane, signal, fn) {
    if (signal && signal.aborted) throw new SiftError(ERR.CANCELLED, 'cancelled');
    const onAbort = () => lane.kill();           // hard cancel: instant, frees the WASM heap
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
    try { return await fn(); } catch (e) {
      if (signal && signal.aborted) throw new SiftError(ERR.CANCELLED, 'cancelled');
      throw toSiftError(e);
    } finally { if (signal) signal.removeEventListener('abort', onAbort); }
  }

  // ------------------------------------------------------------------ photo text: one picture at a time, in turns
  const photoJobs = [];
  let photoWake = null;              // a picture arrived (or close()) while the lane holds the slot for the next one
  let photoPumping = false;
  // the helper must also work offline later: its JS runtime is not among the files the model store fetches
  listeners.modelReady.add((id) => {
    if (id === PHOTO_MODEL) Promise.resolve((opts.fetch || globalThis.fetch)(ORT_API_URL, { credentials: 'omit' })).catch(() => {});
  });

  async function pumpPhotos() {
    if (photoPumping) return;
    photoPumping = true;
    while (photoJobs.length && !closed) {
      await enterHeavy(ppocr);
      const until = Date.now() + PHOTO_TURN_MS;
      while (photoJobs.length && !closed) {
        await photoJobs.shift().run();
        if (Date.now() > until && heavyWaiters.length) break;
        if (!photoJobs.length) {
          await new Promise((resolve) => { photoWake = resolve; setTimeout(resolve, PHOTO_GAP_MS); });
          photoWake = null;
        }
      }
      exitHeavy();
      await new Promise((resolve) => setTimeout(resolve));        // whoever waits for the slot goes first
    }
    photoPumping = false;
  }

  function photoText(image, o = {}) {
    const { signal, onStart } = o;
    return new Promise((resolve, reject) => {
      const cancelled = () => new SiftError(ERR.CANCELLED, 'cancelled');
      if (closed || (signal && signal.aborted)) { reject(cancelled()); return; }
      const job = {
        drop() { reject(cancelled()); },
        async run() {
          if (signal) signal.removeEventListener('abort', leave);
          if (onStart) onStart();
          await withAbort(ppocr, signal, async () => {
            await ensureModel(ppocr, PHOTO_MODEL);
            return ppocr.call('read', [image], { signal });       // copied, not transferred: Tesseract may need it too
          }).then(resolve, reject);
        },
      };
      const leave = () => {                                       // gave up while waiting: the running picture goes on
        const i = photoJobs.indexOf(job);
        if (i >= 0) photoJobs.splice(i, 1);
        job.drop();
      };
      if (signal) signal.addEventListener('abort', leave, { once: true });
      photoJobs.push(job);
      if (photoWake) photoWake();
      pumpPhotos();
    });
  }

  return {
    async ocr(image, o = {}) {
      if (o.lang && o.lang !== 'eng') throw new SiftError(ERR.UNSUPPORTED, 'only English OCR is available in the browser');
      if (!image) throw new SiftError(ERR.BAD_REQUEST, 'ocr needs an image');
      return ocrPool.recognize(image, { signal: o.signal });
    },

    async photoText(image, o = {}) {
      await store.ready;
      if (!store.isReady(PHOTO_MODEL)) throw new SiftError(ERR.UNSUPPORTED, 'The photo text helper is not installed.', { model: PHOTO_MODEL });
      if (!image) throw new SiftError(ERR.BAD_REQUEST, 'photoText needs an image');
      return photoText(image, o);
    },

    async labels(image, o = {}) {
      await store.ready;
      if (!store.isReady(CLIP_MODEL)) throw new SiftError(ERR.UNSUPPORTED, 'The photo search helper is not installed.', { model: CLIP_MODEL });
      const table = await labelTable();                 // light: may run while speech holds the heavy slot
      await enterHeavy(ml);
      try {
        return await withAbort(ml, o.signal, async () => {
          await ensureModel(ml, CLIP_MODEL, [table]);
          const r = await ml.call('labels', [image, { top: K.labels.maxPerFile }], { transfer: image && typeof image.close === 'function' ? [image] : [], signal: o.signal });
          return { ...r, model: CLIP_TAG };
        });
      } finally { exitHeavy(); }
    },

    embedText,
    labelTable,

    async transcribe(file, info = {}, o = {}) {
      await store.ready;
      const route = speechRoute((m) => store.isReady(m));
      const { model: id, detect } = route;
      if (!id) throw new SiftError(ERR.UNSUPPORTED, 'The speech helper is not installed.', { model: route.missing });
      const name = (file && file.name) || info.name || '';
      if (webkit && webkitUnsafe({ mime: info.mime || (file && file.type), ext: info.ext || extOf(name) })) {
        throw new SiftError(ERR.CODEC, 'This browser can’t safely decode this audio.');
      }
      const maxSec = o.maxSec ?? 0;
      const duration = Number(info.duration);
      await enterHeavy(speech);
      try {
        return await withAbort(speech, o.signal, async () => {
          await ensureSpeech(route);
          if (webkit) {
            // WebKit: read the codec from the container (demux only) before anything decodes it
            const p = await speech.call('probe', [file], { signal: o.signal });
            if (!p.hasAudio) return { text: '', segments: [], language: 'und', noAudio: true };
            if (/opus|vorbis/i.test(String(p.codec))) throw new SiftError(ERR.CODEC, 'This browser can’t safely decode this audio.');
          }
          let pcm = null;
          if (host && Number.isFinite(duration) && duration > 0 && duration <= K.limits.webAudioMaxSec) {
            try {
              const a = await host.call('decodeAudio', { file, maxSeconds: K.limits.webAudioMaxSec });
              if (a && a.samples instanceof Float32Array) pcm = a.samples;
            } catch (e) {
              pcm = null;                                   // Web Audio refused it: try mediabunny below
            }
          }
          let r;
          if (pcm) {
            r = await speech.call('transcribePcm', [pcm, { model: id, detect, maxSec }], { transfer: [pcm.buffer], signal: o.signal });
          } else {
            r = await speech.call('transcribeFile', [file, { model: id, detect, maxSec }], { signal: o.signal });
          }
          return { text: r.text || '', segments: r.segments || [], language: r.language || 'und', ...(r.noAudio ? { noAudio: true } : {}) };
        });
      } finally { exitHeavy(); }
    },

    async videoText(file, info = {}, o = {}) {
      return withAbort(video, o.signal, () => video.call('videoText', [file, {
        maxSamples: o.maxSamples || K.limits.videoMaxSamples, maxOcr: o.maxOcr || K.limits.videoMaxOcr, interval: o.interval || 1,
      }], { signal: o.signal }));
    },

    async frameAt(file, info, t, width) {
      try { return await video.call('frameAt', [file, Number(t) || 0, Number(width) || 640]); } catch { return null; }
    },

    /** The video's thumbnail frame: the first frame that is not blank (video-worker posterFrame). Never rejects. */
    async posterFrame(file, info, width) {
      try { return await video.call('posterFrame', [file, Number(width) || 256]); } catch { return null; }
    },

    listModels() { return store.list(); },
    async downloadModels(ids, o = {}) { return store.download(ids, o); },
    /** Validate + quota-check, then download in the background: resolves {done} (handlers/models.js). */
    async startDownload(ids, o = {}) { return store.start(ids, o); },
    async cancelDownload(id) { return store.cancel(id); },
    async removeModel(id) { return store.remove(id); },
    isReady(id) { return store.isReady(id); },
    /** Resolves once the catalogue is loaded and installed models were re-verified. */
    ready() { return store.ready; },
    on(type, fn) {
      if (!listeners[type]) throw new SiftError(ERR.BAD_REQUEST, `unknown ml event ${type}`);
      listeners[type].add(fn);
      return () => listeners[type].delete(fn);
    },
    /** Test/diagnostic view of the workers (never sent over RPC). */
    _debug() {
      return {
        speech: { alive: Boolean(speech.worker), loaded: speech.loaded, spawned: speech.spawned },
        ml: { alive: Boolean(ml.worker), loaded: ml.loaded, spawned: ml.spawned },
        ppocr: { alive: Boolean(ppocr.worker), loaded: ppocr.loaded, spawned: ppocr.spawned },
        clipText: { alive: Boolean(clipText.worker), loaded: clipText.loaded, spawned: clipText.spawned }, tablesMade,
        video: { alive: Boolean(video.worker), spawned: video.spawned },
        ocr: ocrPool.stats(), heavyPeak,
      };
    },
    close() {
      closed = true;
      for (const l of [...heavyLanes, clipText, video]) l.kill();
      for (const job of photoJobs.splice(0)) job.drop();
      if (photoWake) photoWake();
      ocrPool.close();
      store.close();
      for (const r of heavyWaiters.splice(0)) r();
    },
  };
}
