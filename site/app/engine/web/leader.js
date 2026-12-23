// Leader worker (docs/SPEC.md §6.7, §7.2, §7.8, §10.2, §10.4). Owner: P07.
//
// Runs only in the tab that holds the Web Lock 'sift-db-leader'. Boot (the page calls `_boot(cfg)` first):
//   1. lock: ifAvailable (or steal when the page asks) -> else the page shows "Sift is open in another tab".
//   2. sqlite-wasm + opfs-sahpool: index.db / journal.db / thumbs.db (db.js), retries 250 ms -> 2 s for 10 s.
//   3. writer, scheduler (crash accounting, §7.2), fs (probe + rescan roots), search, render, user data.
//   4. organize recovery hook (handlers/organize.js `start(ctx)` when P10 exports one), maintenance loop.
// The merged handler table (core + organize + models; duplicates throw) answers the page; methods prefixed `_` are
// internal page <-> leader calls of WebEngine (not part of the engine interface).
//
// v2 (W1-ENGINE, docs/V2-PLAN.md §5.2, §7.5, §7.6):
//   - search providers (providers/index.js): init(ctx) after boot (a failing one stays off), warm() 2 s after boot when
//     idle if its primary model is installed (and when that model becomes ready), onLibrary(ids) with every library
//     change, close() on shutdown; their capabilities are merged into engineInfo().capabilities (engineInfo waits for
//     their init, bounded; a later change goes out as a 'capabilities' event via ctx.capabilitiesChanged()).
//   - declared models: listModels, status().models and `models` events carry only the catalogue models a real stage or
//     provider declares (legacy ones only while installed), each with its declared role; a model declared only by
//     stubs (`stub: true`: W1's semantic provider and embed stage) is neither listed nor fetched.
//   - `auto` models (the potion meaning table) download in the background once a folder exists (after the first root,
//     or at start when roots exist), once per session; nothing is fetched before the first folder.
//   - W2-SPEED (docs/V2-PLAN.md §5.4, §6): index page cache from the memory and an index over the names (tuneIndex);
//     worker pools from cores and memory (scheduler.js poolSizes), a step smaller after a session that crashed (settings 'engine.poolShrink'); page thumbnails in a worker of their own; big files
//     and quick hashes hashed in the hash worker; typing pauses the heavy lanes; no `queue` events while hidden.
//   - once the catalogue has loaded (non-empty), stages whose declared primary model it lacks report
//     'unavailable:<stage>' (scheduler.modelsOffered()).
//   - a real embed stage is backfilled at start for files that have no embed row (repo.backfillEmbed).
//   - B1: a `settings` event follows the write of ui.firstRunAt.
import { createRpc, withTransfer } from '../rpc.js';
import { CAPABILITY_FLAGS, ERR, NO_CAPABILITIES, SiftError, toSiftError } from '../contract.js';
import { handlers as coreHandlers } from './handlers/core.js';
import * as organizeModule from './handlers/organize.js';
import { handlers as folderHandlers } from './handlers/folders.js';
import { handlers as modelHandlers } from './handlers/models.js';
import { STAGES } from './stages/index.js';
import { PROVIDERS } from './providers/index.js';
import { autoModelIds, declaredModels, listDeclared, primaryModelOf } from './ml/models.js';
import { spawnWorker } from './worker-boot.js';
import { createExtractClient } from './extract/client.js';
import { createMlClient } from './ml/client.js';
import { openDatabases } from './db.js';
import { createRepo, createWriter } from './writer.js';
import { createScheduler, poolSizes } from './scheduler.js';
import { createFs } from './fs.js';
import { createSearch } from './search.js';
import { createRender } from './render.js';
import { refreshTitles } from './retitle.js';
import { createUserData, readSettings, storageEstimate, wipeWorkerSide } from './storage.js';
import { createTabLock } from './tabs.js';
import { derive, bestDate } from '../core/derive.js';
import { nameText, pathText } from '../core/identifiers.js';
import { nameKey } from '../core/naming.js';
import { classify, isBundle } from '../core/exclusions.js';
import { suggestTags, catNames } from '../core/categories.js';
import * as searchFlow from '../core/search_flow.js';

export const VERSION = '0.1.0';
/** engineInfo() waits at most this long for the providers' init() (their capabilities are part of the answer). */
export const PROVIDER_INIT_WAIT_MS = 3000;                   // = package.json version (tests/web/engine/services.spec.mjs)
/** How often the leader asks the page whether it is visible (the page itself reports only its return). */
const VISIBLE_POLL_MS = 3000;
const APP_BASE = new URL('../../', import.meta.url).href;

/** Merge handler tables; a duplicate name throws (§6.7). */
export function mergeHandlers(...tables) {
  const out = {};
  for (const t of tables) {
    for (const [k, fn] of Object.entries(t)) {
      if (Object.prototype.hasOwnProperty.call(out, k)) throw new Error(`duplicate handler ${k}`);
      out[k] = fn;
    }
  }
  return out;
}

export const HANDLERS = mergeHandlers(coreHandlers, organizeModule.handlers, folderHandlers, modelHandlers);

/**
 * Capabilities the worker can see (§6.5; the page adds the window-only ones, web-engine.js).
 * A flag is true when the feature exists on this platform, whatever the model or service-worker state: without a SW
 * controller the ML lanes wait (§10.6) and Activity shows "reload to enable" on those rows (§3.9), so the rows must
 * stay visible. snapshotRoots is decided by the page (true only without FS Access); webgpu is never used in v1.
 */
export function workerCaps(providers = []) {
  const caps = { ...NO_CAPABILITIES };
  caps.fileInput = true;
  caps.snapshotRoots = false;
  caps.ocrImages = true;
  caps.imageLabels = true;
  caps.transcribeAudio = true;
  caps.pdfPageRender = true;
  caps.frameExtraction = true;                       // §6.5: true in every browser column
  caps.videoText = typeof globalThis.VideoDecoder === 'function';
  caps.threads = globalThis.crossOriginIsolated === true;
  caps.webgpu = false;
  caps.jobsSurviveReload = true;
  caps.exportIndex = true;
  caps.serviceWorker = true;
  const out = Object.fromEntries(CAPABILITY_FLAGS.map((f) => [f, Boolean(caps[f])]));
  return mergeProviderCaps(out, providers);
}

/**
 * Provider capabilities (semanticSearch, imageSearch) OR-ed into `caps`. A flag the contract does not know yet is
 * added only when true, so the key set stays CAPABILITY_FLAGS with stub providers.
 */
export function mergeProviderCaps(caps, providers = []) {
  for (const p of providers || []) {
    for (const [k, v] of Object.entries((p && p.capabilities) || {})) {
      if (k in caps) caps[k] = caps[k] || v === true;
      else if (v === true) caps[k] = true;
    }
  }
  return caps;
}

/**
 * Leader notices (§6.1 status().notices, `notice` event). A dismissed notice stays quiet while its condition lasts:
 * raise() for a dismissed id neither lists nor emits it. clear(id) (the condition went away) forgets the dismissal,
 * so the notice comes back if the condition recurs.
 */
export function createNotices(emit) {
  const list = new Map();
  const dismissed = new Set();
  return {
    raise(n) {
      const v = { level: 'info', ...n, id: n.id || n.code, at: Date.now() / 1000 };
      if (dismissed.has(v.id)) return v;
      const prev = list.get(v.id);
      list.set(v.id, v);
      if (!prev || prev.message !== v.message) emit('notice', v);
      return v;
    },
    clear(id) { list.delete(id); dismissed.delete(id); },
    dismiss(id) { list.delete(id); dismissed.add(id); },
    list() { return [...list.values()]; },
  };
}

/**
 * A read-only view of the leader's current settings for clients created once at boot (the MlClient): every property
 * read goes to `get()`, so later reassignments of the settings cache (setSettings, user-data import) reach them.
 * @param {()=>object} get
 */
export function liveSettings(get) {
  const cur = () => get() || {};
  return new Proxy({}, {
    get: (_, k) => cur()[k],
    has: (_, k) => k in cur(),
    ownKeys: () => Reflect.ownKeys(cur()),
    getOwnPropertyDescriptor: (_, k) => (k in cur() ? { value: cur()[k], enumerable: true, configurable: true, writable: false } : undefined),
    set: () => false,
    defineProperty: () => false,
    deleteProperty: () => false,
  });
}

// Model ids a stage may block on, and the installed models that satisfy them: any speech model makes speech runnable
// (ml/moonshine.js speechRoute picks which one runs). Rows blocked before v2 still wait for 'whisper-tiny.en'. A row
// waits for 'silero-vad' when Moonshine is there without it: a Whisper needs no VAD, so it satisfies that too.
const SPEECH_MODELS = Object.freeze(['moonshine-base', 'whisper-base', 'whisper-tiny.en']);
export const MODEL_SUBSTITUTES = Object.freeze({
  'moonshine-base': SPEECH_MODELS, 'whisper-tiny.en': SPEECH_MODELS,
  'silero-vad': Object.freeze(['silero-vad', 'whisper-base', 'whisper-tiny.en']),
});

/** isModelReady(id) over ml.isReady with MODEL_SUBSTITUTES (a throwing or missing client counts as not ready). */
export function modelReadiness(ml) {
  const ready = (id) => { try { return Boolean(ml && ml.isReady(id)); } catch { return false; } };
  return (id) => (MODEL_SUBSTITUTES[id] || [id]).some(ready);
}

/** The blocked ids (`needs_model:<id>`) that model `id` becoming ready releases: itself plus every id it stands in for. */
export function modelsReleasedBy(id) {
  const out = [id];
  for (const [need, subs] of Object.entries(MODEL_SUBSTITUTES)) if (need !== id && subs.includes(id)) out.push(need);
  return out;
}

/**
 * What a settings change must do at once (§6.10.2), so nothing waits for a reload:
 *   privacy.sensitiveDefaults  -> rescan every root (names-only rules re-evaluated; rows that become private lose
 *                                 their extracted text, rows that stop being private are read again)
 *   queue.paused/pausedUntil   -> scheduler.pause({until}) / resume()
 *   reading.videoTextAuto on   -> video tasks that ended skipped 'disabled' are queued again
 *   backup.autoExport off      -> the backup_permission notice goes away
 * @param {{fs?:object, scheduler?:object, writer?:object, repo?:object, stages?:object[], notices?:object}} env
 * @returns {Promise<void>}
 */
export async function applySettingsChange(env, out, before = {}) {
  const jobs = [];
  const changed = (k) => JSON.stringify(out[k]) !== JSON.stringify(before[k]);
  if (changed('privacy.sensitiveDefaults') && env.fs) jobs.push(Promise.resolve().then(() => env.fs.rescan(null)));
  if ((changed('queue.paused') || changed('queue.pausedUntil')) && env.scheduler) {
    if (out['queue.paused'] === true) jobs.push(env.scheduler.pause({ until: out['queue.pausedUntil'] ?? null }));
    else if (changed('queue.paused')) jobs.push(env.scheduler.resume());
  }
  if (before['reading.videoTextAuto'] === false && out['reading.videoTextAuto'] === true && env.writer && env.repo) {
    const vs = (env.stages || []).find((x) => x.name === 'video');
    const prio = vs ? Number(vs.priority) : 5;
    jobs.push(env.writer.submit((d) => {
      const ids = d.all("SELECT t.file_id FROM tasks t JOIN files f ON f.id = t.file_id WHERE t.stage = 'video' AND t.state = 4 " +
        "AND t.error = 'disabled' AND f.status = 'ok' ORDER BY t.file_id").map((r) => r.file_id);
      for (const id of ids) env.repo.enqueue(d, id, { video: prio }, null, { reset: true });
      return ids.length;
    }, { urgent: true }).then((n) => { if (n && env.scheduler) { env.scheduler.changed(); env.scheduler.wake(0); } }));
  }
  if (changed('backup.autoExport') && out['backup.autoExport'] !== true && env.notices) env.notices.clear('backup_permission');
  await Promise.all(jobs);
}

/**
 * A root was removed: notices it caused go away. too_many_files / large_folder stay only while the remaining files
 * still reach web.maxFiles / web.warnFiles; any other notice whose data.rootId is that root is cleared.
 */
export function clearRootNotices(env, rootId) {
  const K = env.constants || {};
  let total = 0;
  try { total = env.db.value("SELECT count(*) FROM files WHERE status IN ('ok', 'offline')") || 0; } catch { total = 0; }
  if (total < Number((K.web && K.web.maxFiles) ?? 100000)) env.notices.clear('too_many_files');
  if (total < Number((K.web && K.web.warnFiles) ?? 20000)) env.notices.clear('large_folder');
  for (const n of env.notices.list()) {
    if (n.id === 'too_many_files' || n.id === 'large_folder') continue;
    if (n.data && Number(n.data.rootId) === Number(rootId)) env.notices.clear(n.id);
  }
}

const SHRINK_KEY = 'engine.poolShrink';
const MAX_SHRINK = 2;

/**
 * The next pool shrink level (docs/V2-PLAN.md §6): one step smaller after a session that crashed while reading
 * (`crash_recovered`), one step back up after a session in which nothing did.
 * @param {number} level the stored level @param {{suspects:number, failed:number}} rec scheduler.recover()'s answer
 */
export function nextShrink(level, rec) {
  const n = Math.max(0, Math.min(MAX_SHRINK, Math.trunc(Number(level) || 0)));
  if (rec.failed > 0) return Math.min(MAX_SHRINK, n + 1);
  return rec.suspects > 0 ? n : Math.max(0, n - 1);
}

/** Page cache of the index (MB). A read that misses it goes to OPFS, which costs far more than on a disk with a system cache. */
export function indexCacheMb({ memoryGb, shrink = 0 } = {}) {
  const mem = Number(memoryGb) > 0 ? Number(memoryGb) : 4;
  return shrink > 0 || mem < 4 ? 32 : mem < 8 ? 64 : 96;
}

/**
 * Fit the index connection to this machine. The names tier answers one- and two-letter searches by reading every
 * doc_text.name; without an index that also reads the table's pages with all the text (25,000 files: seconds from
 * OPFS, twice per key). With this one SQLite reads the names alone. The index follows every write by itself.
 */
export function tuneIndex(db, machine) {
  db.exec(`PRAGMA cache_size=-${indexCacheMb(machine) * 1024}`);
  if (!db.readonly) { try { db.exec('CREATE INDEX IF NOT EXISTS doc_text_name ON doc_text(name)'); } catch { /* storage full: slower, not wrong */ } }
}

/**
 * quick_hash for files that have none, hashed in the extract client's hash worker (fs.backfillQuickHashes does the same
 * on this thread; the leader uses it only when the client cannot hash). Files that cannot be read now, or whose size is
 * no longer the indexed one, are passed over until the cursor comes round again. Names-only files are never read.
 * @param {{db:object, fs:object, writer:object, extract:object, stopped?:()=>boolean}} o
 * @returns {(limit?:number)=>Promise<number>} hashes written
 */
export function createQuickHashBackfill({ db, fs, writer, extract, stopped = () => false }) {
  let cursor = 0;
  let rootsKey = null;
  return async function backfill(limit = 100) {
    const live = db.all("SELECT id, kind FROM roots WHERE state = 'ok' ORDER BY id")
      .filter((r) => r.kind === 'handle' || (r.kind === 'snapshot' && fs.isSnapshotLive(r.id))).map((r) => r.id);
    if (live.join(',') !== rootsKey) { rootsKey = live.join(','); cursor = 0; }
    if (!live.length) return 0;
    const rows = db.all('SELECT f.id, f.root_id, f.rel_path, f.name, f.size, f.mtime, r.kind AS root_kind FROM files f ' +
      "JOIN roots r ON r.id = f.root_id WHERE f.id > ? AND f.quick_hash IS NULL AND f.status = 'ok' AND f.sensitivity = 0 AND f.size > 0 " +
      `AND f.root_id IN (${live.map(() => '?').join(', ')}) ORDER BY f.id LIMIT ?`, [cursor, ...live, limit]);
    const last = rows.length ? rows[rows.length - 1].id : 0;
    const got = [];
    for (const r of rows) {
      if (stopped()) return 0;
      try { const f = await fs.getFile(r); if (f.size === r.size) got.push({ r, f }); } catch { /* unreadable now */ }
    }
    const hashes = got.length ? await extract.quickHashes(got.map((x) => x.f)) : [];
    if (stopped()) return 0;
    cursor = rows.length < limit ? 0 : last;
    const out = hashes ? got.map((x, i) => ({ r: x.r, qh: hashes[i] })).filter((x) => x.qh) : [];
    if (!out.length) return 0;
    await writer.submit((d) => {
      for (const { r, qh } of out) d.run('UPDATE files SET quick_hash = ? WHERE id = ? AND size = ? AND mtime = ? AND quick_hash IS NULL', [qh, r.id, r.size, r.mtime]);
    }, { weight: out.length });
    return out.length;
  };
}

async function loadShared() {
  const get = async (n) => {
    const res = await fetch(new URL(`shared/${n}.json`, APP_BASE).href, { cache: 'no-cache' });
    if (!res.ok) throw new SiftError(ERR.INTERNAL, `cannot load ${n}.json`);
    return res.json();
  };
  const [constants, filetypes, languages, labels] = await Promise.all(['constants', 'filetypes', 'languages', 'labels'].map(get));
  return { constants, filetypes, languages, labels };
}

function deepMerge(a, b) {
  if (!b || typeof b !== 'object' || Array.isArray(b)) return b;
  const out = { ...(a && typeof a === 'object' ? a : {}) };
  for (const [k, v] of Object.entries(b)) out[k] = deepMerge(out[k], v);
  return out;
}

function sameOriginModule(u) {
  try {
    const url = new URL(String(u), APP_BASE);
    return url.origin === new URL(APP_BASE).origin ? url.href : null;
  } catch { return null; }
}

/**
 * Start a leader on `port` (the worker global scope in production).
 * @param {{port:object}} o
 */
export function startLeader({ port }) {
  let state = 'idle';               // idle | busy | opening | ready | retry_failed | lost | stopped | failed
  let readyResolve;
  let readyReject;
  let ready = new Promise((res, rej) => { readyResolve = res; readyReject = rej; });
  ready.catch(() => {});
  let cfg = {};
  let ctx = null;
  let dbs = null;
  let services = null;
  let bootError = null;
  let sessionId = null;             // §7.2: id of this leader session (null when read-only: nothing to recover)
  let providersInit = null;         // settles when every provider's init() has (v2, W1-ENGINE)
  let lastCaps = null;              // JSON of the worker capabilities last reported (capabilitiesChanged)
  const timers = new Set();

  let server = null;
  const emit = (type, data, transfer) => { try { if (server) server.emit(type, data, transfer); } catch { /* closed */ } };
  const tab = (s, extra = {}) => { state = s; emit('_tab', { state: s, ...extra }); };
  const lock = createTabLock({ onLost: () => onLost() });
  const host = { call: (method, params, opts) => server.call(method, [params], opts || {}) };

  // ------------------------------------------------------------------ notices
  const notices = createNotices(emit);

  function every(ms, fn) {
    const t = setInterval(() => { try { fn(); } catch { /* next tick */ } }, ms);
    timers.add(t);
    return t;
  }

  // ------------------------------------------------------------------ boot
  async function boot(steal) {
    if (state === 'opening' || state === 'ready') return ready;
    tab('opening');
    let got;
    try { got = await lock.acquire({ steal }); } catch (e) { got = false; }
    if (!got) { tab('busy'); return { state: 'busy' }; }
    const K = cfg.shared ? cfg.shared.constants : null;
    try {
      dbs = await openDatabases({ retrySec: (K && K.web && K.web.lockStealRetrySec) || 10, vfs: cfg.vfs });
    } catch (e) {
      if (e && e.poolBusy) { tab('retry_failed'); return { state: 'retry_failed' }; }
      bootError = toSiftError(e);
      tab('failed', { error: bootError.toJSON() });
      readyReject(bootError);
      throw bootError;
    }
    try {
      await buildServices();
    } catch (e) {
      bootError = toSiftError(e);
      tab('failed', { error: bootError.toJSON() });
      readyReject(bootError);
      throw bootError;
    }
    tab('ready', { session: sessionId });
    readyResolve();
    return { state: 'ready', session: sessionId };
  }

  async function loadTestHooks() {
    // Test-only injection (Playwright): same-origin modules replace stages/clients/search_flow. Never used in
    // production (WebEngine passes cfg.test only when the page set window.__SIFT_TEST__).
    const t = cfg.test || {};
    const out = {};
    for (const k of ['stages', 'extract', 'ml', 'flow', 'organize', 'providers']) {
      const href = t[k] && sameOriginModule(t[k]);
      if (href) out[k] = await import(href);
    }
    return out;
  }

  async function buildServices() {
    let shared = cfg.shared || (await loadShared());
    if (cfg.test && cfg.test.constants) shared = { ...shared, constants: deepMerge(shared.constants, cfg.test.constants) };
    const K = shared.constants;
    const hooks = await loadTestHooks();
    const stages = hooks.stages ? hooks.stages.STAGES : STAGES;
    const providerList = hooks.providers ? hooks.providers.PROVIDERS : PROVIDERS;
    const flow = hooks.flow || searchFlow;
    const now = () => Date.now() / 1000;
    const db = dbs.index;
    const deps = { derive, bestDate, nameText, pathText, nameKey, classify, isBundle };
    let userdata = null;
    let render = null;
    let scheduler = null;
    let fs = null;

    // worker pools (docs/V2-PLAN.md §6): sized for this machine, smaller for a while after a session that crashed
    const machine = { cores: navigator.hardwareConcurrency, memoryGb: navigator.deviceMemory };
    let shrink = 0;
    try { shrink = Number(JSON.parse(db.value('SELECT value FROM settings WHERE key = ?', [SHRINK_KEY]) ?? '0')) || 0; } catch { shrink = 0; }
    const pools = poolSizes({ ...machine, shrink });
    if (dbs.readonly) db.readonly = true;
    tuneIndex(db, { ...machine, shrink });
    // test clients get the same options, so the specs see what the real ones are given
    const extract = (hooks.extract ? hooks.extract.createExtractClient : createExtractClient)({
      spawnWorker, count: pools.extract, interactive: true, limits: K.limits });
    const modelUrl = (id) => new URL(`models/${encodeURIComponent(id)}/`, APP_BASE).href;
    let settingsCache = readSettings(db);
    // the MlClient lives as long as the leader: it gets a live view, not the settings object of this moment
    const mlSettings = liveSettings(() => settingsCache);
    const ml = (hooks.ml ? hooks.ml.createMlClient : createMlClient)({ spawnWorker, host, modelUrl, settings: mlSettings, ocrWorkers: pools.ocr });
    const isModelReady = modelReadiness(ml);
    // §7.6: the models this engine offers are the ones its stages and providers declare. A stub (`stub: true`: W1's
    // semantic provider and embed stage) declares a model that nothing would use yet: it is neither listed (Helpers and
    // Welcome would offer a Download that does nothing) nor fetched automatically, until W2 drops the flag.
    const realStages = stages.filter((s) => s && !s.stub);
    const realProviders = providerList.filter((p) => p && !p.stub);
    // stages declare their stand-ins themselves (substitutes would turn the legacy whisper-tiny.en into an offered one)
    const declared = declaredModels(realStages, realProviders, {});
    const autoDeclared = declaredModels(realStages, realProviders, {});
    // ml.ready() resolved with a catalogue that actually loaded (a non-empty list): only then does a model missing from
    // listModels() mean "not offered" (a failed catalogue fetch must not mark every stage unavailable for the session)
    let catalogKnown = false;
    const rawModels = () => { try { return ml.listModels() || []; } catch { return []; } };
    const isModelOffered = (id) => (catalogKnown ? rawModels().some((m) => m.id === id) : null);
    // what handlers (listModels, status().models) see: declared models only, with their declared role
    const mlView = { ...ml, listModels: () => listDeclared(rawModels(), declared) };

    const repo = createRepo({
      deps, shared, now, stages, isModelReady, isModelOffered,
      isRootLive: (rootId) => (fs ? fs.isSnapshotLive(rootId) : false),
      onUserData: () => { if (userdata) userdata.touched(); },
      onDeleted: (ids) => { if (render) render.invalidate(ids); },
    });

    // library event (debounced 1 s) from the writer's commits
    let libTimer = null;
    const library = () => {
      if (libTimer) return;
      libTimer = setTimeout(() => {
        libTimer = null;
        const c = repo.takeChanges();
        noteDocs(c.docs);
        const n = c.added.length + c.changed.length + c.removed.length;
        if (!n) return;
        const ev = { added: c.added.length, changed: c.changed.length, removed: c.removed.length };
        const all = [...c.added, ...c.changed, ...c.removed];
        if (all.length <= 200) ev.ids = all;
        emit('library', ev);
        providersOnLibrary(all);
      }, 1000);
    };

    let searchSvc = null;
    const writer = createWriter({ db, constants: K, shouldYield: () => Boolean(searchSvc && searchSvc.pending() > 0),
      onCommit: () => { library(); if (scheduler) scheduler.changed(); } });

    const ctxFor = (file, task, signal, clock) => ({
      // §6.7 stage ctx, plus `limits` (constants.limits; read by stages/hash.js for hashMaxBytesWeb)
      getFile: () => fs.getFile(file), extract: clock && typeof extract.forTask === 'function' ? extract.forTask(clock) : extract, ml, host, settings: settingsCache, signal, limits: K.limits,
      rootSettings: () => fs.settingsOf(file.root_id),
      modelUrl: (id) => (isModelReady(id) ? modelUrl(id) : null),
      // this run is the task's last try (a failure now is final): stages may then keep a partial result (ocr pages)
      lastAttempt: Number((task && task.attempts) || 0) + 1 >= Number((K.retry && K.retry.maxAttempts) ?? 3),
    });

    scheduler = createScheduler({ db, writer, repo, stages, ctxFor, emit, now, constants: K, isModelReady, isModelOffered, concurrency: pools,
      isRootLive: (id) => fs.isSnapshotLive(id), swControlled: cfg.swControlled !== false,
      scanning: () => (fs ? fs.scanning() : []), onSettings: () => { settingsCache = readSettings(db); emit('settings', settingsCache); },
      onTaskDone: (fileId, stageName, outcome) => {
        if (outcome === 'done' && (stageName === 'meta' || stageName === 'text')) render && render.invalidate([fileId]);
      } });

    fs = createFs({ db, writer, repo, deps, shared, now, emit, scheduler,
      settings: () => settingsCache,
      notice: (n) => notices.raise(n),
      clearNotice: (id) => notices.clear(id),
      onRootRemoved: (rootId) => clearRootNotices({ db, constants: K, notices }, rootId),
      onFilesChanged: (ids) => { render.invalidate(ids); },
      onScanDone: async () => { await userdata.retryPending(); },
      onFirstRoot: async () => {
        // §10.8: persist() on the first root (window-only: the page does it); ui.firstRunAt once
        host.call('persist', {}).catch(() => {});
        if (readSettings(db)['ui.firstRunAt'] == null) {
          await writer.submit((d) => repo.setSetting(d, 'ui.firstRunAt', now()), { urgent: true });
          // B1: the page learns about firstRunAt at once (Home shows the first-run examples)
          settingsCache = readSettings(db);
          emit('settings', settingsCache);
        }
        autoDownload();
      } });

    searchSvc = createSearch({ db, flow, shared, writer, now, settings: () => settingsCache, categories: { suggestTags, catNames },
      providers: () => providerStates.filter((x) => x.ok).map((x) => x.p) });
    render = createRender({ thumbs: dbs.thumbs, db, fs, extract, ml, waitSec: K.render.waitSec, now });
    userdata = createUserData({ db, journal: dbs.journal, writer, repo, constants: K, now, emit,
      notice: (n) => notices.raise(n),
      clearNotice: (id) => notices.clear(id),
      // settings applied from an imported or restored document (still-default keys only)
      onSettings: (s) => {
        const before = settingsCache;
        settingsCache = s;
        emit('settings', s);
        applySettingsChange({ fs, scheduler, writer, repo, stages, notices }, s, before).catch(() => {});
      } });

    ml.on && ml.on('modelReady', (id) => {
      for (const m of modelsReleasedBy(id)) scheduler.modelReady(m).catch(() => {});
      for (const x of providerStates) if (x.ok && primaryModelOf(x.p) === id) warmProvider(x);
    });
    ml.on && ml.on('models', (s) => {
      // only offered models reach the page; a legacy one also when it just went away (so Helpers drops it)
      const listed = listDeclared([s], declared)[0] || ((declared.get(s.id) === 'legacy' || s.role === 'legacy') ? { ...s, role: 'legacy' } : null);
      if (listed) emit('models', listed);
    });

    // ------------------------------------------------------------ auto models (§5.2)
    const autoTried = new Set();
    function autoDownload() {
      if (!catalogKnown || dbs.readonly) return;
      let roots = 0;
      try { roots = db.value('SELECT count(*) FROM roots') || 0; } catch { roots = 0; }
      if (!roots) return;                                     // nothing is fetched before the first folder
      const ids = autoModelIds(rawModels(), autoDeclared).filter((id) => !autoTried.has(id));
      if (!ids.length) return;
      for (const id of ids) autoTried.add(id);
      const start = typeof ml.startDownload === 'function' ? ml.startDownload(ids).then((r) => r.done) : ml.downloadModels(ids);
      Promise.resolve(start).catch(() => { /* reported through models events; tried again next session */ });
    }

    // ------------------------------------------------------------ providers (§7.5)
    const providerStates = providerList.map((p) => ({ p, ok: false, warmed: false }));
    function providersOnLibrary(ids) {
      if (!ids || !ids.length) return;
      for (const x of providerStates) {
        if (!x.ok || typeof x.p.onLibrary !== 'function') continue;
        try { x.p.onLibrary(ids.slice()); } catch { /* a provider's problem stays its own */ }
      }
    }
    function warmProvider(x) {
      if (!x.ok || typeof x.p.warm !== 'function') return;
      const id = primaryModelOf(x.p);
      if (id && !isModelReady(id)) return;
      x.warmed = true;
      Promise.resolve().then(() => x.p.warm()).catch(() => {});
    }

    // start-up notices from the database layer
    for (const n of dbs.notices) {
      if (n === 'private_window') notices.raise({ code: 'private_window', level: 'warn', message: "Private window: Sift can't keep anything after you close this tab." });
      if (n === 'storage_unavailable') {
        notices.raise({ code: 'storage_unavailable', level: 'error', data: dbs.storageError || null,
          message: dbs.storageError && dbs.storageError.code === 'E_QUOTA'
            ? "This browser's storage for Sift is full, so Sift can't keep anything after you close this tab. Free some space, then reload."
            : "Sift can't use this browser's storage, so it can't keep anything after you close this tab." });
      }
      if (n === 'readonly_index') notices.raise({ code: 'readonly_index', level: 'error', message: 'This index was made by a newer version of Sift.' });
      if (n === 'index_rebuilt') notices.raise({ code: 'index_rebuilt', level: 'warn', message: 'Sift rebuilt its index. Your tags were kept.' });
    }

    ctx = {
      db, journal: dbs.journal, thumbs: dbs.thumbs, writer, scheduler, fs, shared, emit, extract, ml: mlView, host, now,
      declared: () => declared, providers: () => providerStates.filter((x) => x.ok).map((x) => x.p),
      get settings() { return settingsCache; },
      repo, search: searchSvc, render, userdata, notices, readonly: dbs.readonly, stages,
      info: () => engineInfo(),
      storage: () => storageEstimate(),
      privacy: () => privacyReport(),
      wipe: () => wipe(),
      exportIndexFile: () => exportIndexFile(),
      availability: (row) => availability(row),
      onSettings: (s, before) => {
        settingsCache = s;
        if (s['backup.autoExport']) userdata.scheduleBackup();
        applySettingsChange({ fs, scheduler, writer, repo, stages, notices }, s, before || {}).catch(() => {});
      },
      // setSettings({'backup.autoExport': true}): write the backup file now (clears backup_permission on success)
      backupNow: () => userdata.writeBackup(),
    };
    services = { stages, K, providerStates,
      quickHashes: typeof extract.quickHashes === 'function'
        ? createQuickHashBackfill({ db, fs, writer, extract, stopped: () => state === 'stopped' || state === 'lost' })
        : (n) => fs.backfillQuickHashes(n) };

    // §7.2 crash accounting, then roots, then the scheduler
    if (!dbs.readonly) {
      // cfg.closedSession: the session the page saw close normally (pagehide marker, web-engine.js)
      const rec = scheduler.recover({ closedSession: cfg.closedSession || null });
      sessionId = rec.session;
      if (rec.failed) notices.raise({ code: 'crash_recovered', level: 'warn', message: `Sift stopped reading ${rec.failed} file${rec.failed === 1 ? '' : 's'} that crashed the tab.` });
      const next = nextShrink(shrink, rec);
      if (next !== shrink) {
        repo.setSetting(db, SHRINK_KEY, next);
        const sizes = poolSizes({ ...machine, shrink: next });
        scheduler.setConcurrency(sizes);                    // the OCR pool starts a worker per running OCR task, so its lane size rules
        if (typeof extract.resize === 'function') extract.resize(sizes.extract);
      }
      if (dbs.rebuilt) await userdata.restoreAfterRebuild().catch(() => {});
      versionReruns();
    }
    // organize recovery (§11.8): P10 may export start(ctx)
    if (typeof organizeModule.start === 'function') { try { await organizeModule.start(ctx); } catch { /* reported by P10 */ } }
    fs.startup().catch(() => {});
    if (!dbs.readonly) scheduler.start();
    every(60000, () => { storageTick(); });
    every(30000, () => { maintenance(); });
    every(3000, () => { quickHashTick(); });
    every(VISIBLE_POLL_MS, () => { visibleTick(); });
    storageTick();

    // providers: init in the background (a failing one stays off), warm 2 s later when idle
    // Capabilities: a provider settles its `capabilities` by the time init() resolves; engineInfo() (read once by the
    // page at start) waits for every init, at most PROVIDER_INIT_WAIT_MS. A provider whose flags change later calls
    // ctx.capabilitiesChanged(): the leader then emits a 'capabilities' event ({capabilities}) when the merged flags
    // differ; WebEngine updates engine.capabilities and the app re-applies them.
    const pctx = { db, repo, writer, spawnWorker, ml, settings: mlSettings, emit, constants: K,
      models: { list: () => mlView.listModels(), isReady: (id) => isModelReady(id), url: (id) => (isModelReady(id) ? modelUrl(id) : null) },
      capabilitiesChanged: () => capabilitiesChanged() };
    providersInit = Promise.all(providerStates.map((x) => Promise.resolve()
      .then(() => (typeof x.p.init === 'function' ? x.p.init(pctx) : null))
      .then(() => { x.ok = true; }, () => { x.ok = false; })))
      .then(() => { lastCaps = JSON.stringify(engineCaps()); });
    if (!dbs.readonly) backfillStages().catch(() => {});
    refreshTitles(ctx).catch(() => {});                       // titles stored by older rules, once, in the background
    let warmTries = 0;
    const warmLater = () => {
      const t = setTimeout(() => {
        timers.delete(t);
        if (state !== 'ready' || !ctx) return;
        const busy = searchSvc.pending() > 0 || writer.pending() > 100;
        if (busy && ++warmTries < 10) { warmLater(); return; }
        for (const x of providerStates) if (!x.warmed) warmProvider(x);
      }, warmTries ? 1000 : 2000);
      timers.add(t);
    };
    warmLater();

    // the catalogue: unavailable stages, then auto models
    const mlReady = typeof ml.ready === 'function' ? ml.ready() : null;
    if (mlReady && typeof mlReady.then === 'function') {
      mlReady.then(() => {
        if (state === 'stopped' || state === 'lost') return;
        if (!rawModels().length) return;                  // the catalogue did not load: nothing is known missing
        catalogKnown = true;
        if (!dbs.readonly) scheduler.modelsOffered().catch(() => {});
        autoDownload();
      }, () => {});
    }
  }

  // ------------------------------------------------------------------ helpers over ctx
  const engineCaps = () => workerCaps(services ? services.providerStates.filter((x) => x.ok).map((x) => x.p) : []);

  async function engineInfo() {
    // provider capabilities are part of the answer: wait (bounded) for their init()
    if (providersInit) {
      let to = null;
      await Promise.race([providersInit, new Promise((r) => { to = setTimeout(r, PROVIDER_INIT_WAIT_MS); })]);
      clearTimeout(to);
    }
    const K = ctx ? ctx.shared.constants : (cfg.shared && cfg.shared.constants);
    return { engine: 'web', version: VERSION, commit: cfg.commit || '',
      capabilities: engineCaps(),
      limits: { maxFiles: (K && K.web.maxFiles) || 100000, rankCap: (K && K.search.rankCap) || 20000 } };
  }

  /** A provider's flags changed after init: emit 'capabilities' when the merged worker capabilities differ. */
  function capabilitiesChanged() {
    if (!ctx || state === 'stopped' || state === 'lost') return;
    const caps = engineCaps();
    const key = JSON.stringify(caps);
    if (key === lastCaps) return;
    lastCaps = key;
    emit('capabilities', { capabilities: caps });
  }

  /**
   * v2 backfill: a real (non-stub) embed stage also covers files indexed before it existed. Every file that is there,
   * not private and has no embed row gets one (repo.enqueueEmbed), in batches between other writer work.
   */
  async function backfillStages() {
    const s = services.stages.find((x) => x && x.name === 'embed');
    if (!s || s.stub) return;
    for (let guard = 0; guard < 10000 && ctx && state !== 'stopped' && state !== 'lost'; guard++) {
      const n = await ctx.writer.submit((d) => ctx.repo.backfillEmbed(d, 500));
      if (!n) return;
      await new Promise((r) => setTimeout(r, 50));
    }
  }

  function availability(row) {
    if (row.status === 'missing') return { available: false, reason: 'missing' };
    if (row.status === 'trashed') return { available: false, reason: 'trashed' };
    if (row.root_kind === 'snapshot' && !ctx.fs.isSnapshotLive(row.root_id)) return { available: false, reason: 'needs_redrop' };
    if (row.root_state === 'needs_permission') return { available: false, reason: 'needs_permission' };
    return { available: true, reason: null };
  }

  let lastStorage = null;
  async function storageTick() {
    const s = await storageEstimate();
    if (!lastStorage || lastStorage.persisted !== s.persisted || Math.abs(lastStorage.usage - s.usage) > 1e6 || lastStorage.quota !== s.quota) emit('storage', s);
    lastStorage = s;
    if (s.quota > 0 && s.usage / s.quota > 0.8) notices.raise({ code: 'storage_full', level: 'warn', message: 'Browser storage is almost full.' });
    else notices.clear('storage_full');
  }

  /** §7.2: done rows of a bumped stage version re-queue at P7 (once per start). */
  function versionReruns() {
    const v = services.K.stageVersions || {};
    ctx.db.tx(() => {
      for (const [stage, ver] of Object.entries(v)) {
        // done rows, and rows a stub skipped as 'not ready' (stages/embed.js until W2-MEANING), run again
        ctx.db.run("UPDATE tasks SET state = 0, priority = 7, attempts = 0, not_before = 0, error = NULL WHERE stage = ? " +
          "AND (state = 2 OR (state = 4 AND error = 'not ready')) AND version < ?", [stage, Number(ver)]);
      }
    });
  }

  let qhBusy = false;
  async function quickHashTick() {
    if (!ctx || ctx.readonly || state !== 'ready' || qhBusy || ctx.writer.pending() > 50) return;
    qhBusy = true;
    try { await services.quickHashes(200); } catch { /* next tick */ } finally { qhBusy = false; }
  }

  /** Is the page in the background? Then no `queue` events (nobody sees them). `_focus` reports its return at once. */
  let visibleAsked = false;
  function visibleTick() {
    if (!ctx || visibleAsked) return;
    visibleAsked = true;
    host.call('visible', {}).then((v) => { if (ctx) ctx.scheduler.setVisible(v !== false); }, () => {}).finally(() => { visibleAsked = false; });
  }

  // §7.8 step 4. Changed documents are counted from the writer (repo.takeChanges().docs: every doc_text write of a
  // stage result or setDoc), not from count(doc_text), which the scan fixes before extraction updates the rows.
  let docsSinceVocab = 0;
  let docsSinceOptimize = 0;
  let lastVocab = Date.now();
  let lastOptimize = 0;
  function noteDocs(n) {
    if (!(n > 0)) return;
    docsSinceVocab += n;
    docsSinceOptimize += n;
  }
  async function maintenance() {
    if (!ctx || ctx.readonly || state !== 'ready') return;
    const K = services.K;
    const t = ctx.now();
    await ctx.writer.submit((d) => {
      ctx.repo.pruneActivity(d, 2000);
      const purge = d.all("SELECT id FROM files WHERE status = 'missing' AND missing_since < ?", [t - Number(K.missing.purgeDays) * 86400]).map((r) => r.id);
      if (purge.length) ctx.repo.deleteFiles(d, purge);
    }).catch(() => {});
    const idle = ctx.writer.pending() === 0 && ctx.writer.userIdle();
    const M = (K.web && K.web.maintenance) || {};
    const vocabDocs = Number(M.vocabDocs ?? 2000);
    const vocabIdleMs = Number(M.vocabIdleSec ?? 600) * 1000;
    // vocab rebuild after >= 2,000 changed docs, or when idle with changes 10 min after the last rebuild
    if (docsSinceVocab >= vocabDocs || (docsSinceVocab > 0 && idle && Date.now() - lastVocab >= vocabIdleMs)) {
      const taken = docsSinceVocab;
      const ok = await ctx.writer.submit((d) => {
        d.exec('DELETE FROM vocab');
        d.exec("INSERT INTO vocab(term, docs) SELECT term, doc FROM fts_docs_vocab WHERE length(term) >= 3 AND doc >= 2 AND term NOT GLOB '*[0-9]*' ORDER BY doc DESC");
        d.exec("INSERT INTO vocab_tri(vocab_tri) VALUES('rebuild')");
        return true;
      }, { weight: 1000 }).catch(() => false);
      if (ok) { docsSinceVocab = Math.max(0, docsSinceVocab - taken); lastVocab = Date.now(); }
    }
    // FTS optimize when idle after a large batch (at most once an hour in the browser)
    const optDocs = Number(M.optimizeDocs ?? 2000);
    const optEveryMs = Number(M.optimizeEverySec ?? 3600) * 1000;
    if (idle && docsSinceOptimize >= optDocs && Date.now() - lastOptimize >= optEveryMs) {
      const taken = docsSinceOptimize;
      const ok = await ctx.writer.submit((d) => { d.exec("INSERT INTO fts_docs(fts_docs) VALUES('optimize')"); return true; }, { weight: 1000 }).catch(() => false);
      if (ok) { docsSinceOptimize = Math.max(0, docsSinceOptimize - taken); lastOptimize = Date.now(); }
    }
  }

  async function privacyReport() {
    const s = await storageEstimate();
    return {
      locations: [
        { label: 'Index, journal and thumbnails (this browser, OPFS /sift)', path: 'OPFS /sift/pool', bytes: s.usage },
        { label: 'Folder permissions (IndexedDB "sift")', path: 'IndexedDB sift', bytes: 0 },
        { label: 'App files and downloaded models (Cache Storage "sift-*")', path: 'Cache Storage sift-*', bytes: 0 },
      ],
      network: { allowedHosts: [], log: [] },
      guard: { engine: 'web', csp: true, sw: cfg.swControlled !== false, crossOriginIsolated: globalThis.crossOriginIsolated === true,
        violations: 0, sharedOrigin: Boolean(cfg.sharedOrigin) },
    };
  }

  async function exportIndexFile() {
    await ctx.writer.flush();
    const bytes = dbs.exportIndex();
    const name = `Sift index ${new Date().toISOString().slice(0, 10)}.sqlite3`;
    return withTransfer({ bytes, name }, [bytes.buffer]);
  }

  async function wipe() {
    state = 'stopped';
    try { ctx.scheduler.stop(); } catch { /* stopped */ }
    try { ctx.userdata.close(); } catch { /* closed */ }
    try { ctx.writer.close(); } catch { /* closed */ }
    try { ctx.fs.close(); } catch { /* closed */ }
    try { ctx.extract.close(); } catch { /* closed */ }
    try { ctx.ml.close(); } catch { /* closed */ }
    closeProviders();
    for (const t of timers) clearInterval(t);
    await wipeWorkerSide({ close: () => dbs.close({ pause: false }), pool: dbs.pool });
    lock.release();
  }

  // ------------------------------------------------------------------ stop paths
  function closeProviders() {
    const list = services && services.providerStates ? services.providerStates : [];
    for (const x of list) {
      if (!x.ok) continue;
      x.ok = false;
      try { Promise.resolve(typeof x.p.close === 'function' ? x.p.close() : null).catch(() => {}); } catch { /* closed */ }
    }
  }

  function shutdown({ orderly }) {
    for (const t of timers) clearInterval(t);
    timers.clear();
    if (ctx) {
      if (orderly) {
        try { ctx.scheduler.stop(); } catch { /* stopped */ }
        try { if (ctx.userdata.snapshotPending) ctx.userdata.writeSnapshot(); } catch { /* best effort */ }
      }
      try { ctx.userdata.close(); } catch { /* closed */ }
      try { ctx.writer.close(); } catch { /* closed */ }
      try { ctx.fs.close(); } catch { /* closed */ }
      try { ctx.extract.close(); } catch { /* closed */ }
      try { ctx.ml.close(); } catch { /* closed */ }
      closeProviders();
    }
    try { if (dbs) dbs.close(); } catch { /* closed */ }
    dbs = null;
  }

  function onLost() {
    // another tab stole the lock (§10.4): orderly stop, release the sync access handles, show the screen
    if (state === 'lost') return;
    shutdown({ orderly: true });
    ctx = null;
    tab('lost');
    readyReject(new SiftError(ERR.CONFLICT, 'Sift is open in another tab.', { reason: 'other_tab' }));
    ready = Promise.reject(new SiftError(ERR.CONFLICT, 'Sift is open in another tab.', { reason: 'other_tab' }));
    ready.catch(() => {});
  }

  // ------------------------------------------------------------------ handler table
  const table = {};
  const gate = async () => {
    if (state === 'lost') throw new SiftError(ERR.CONFLICT, 'Sift is open in another tab.', { reason: 'other_tab' });
    if (state === 'stopped') throw new SiftError(ERR.CANCELLED, 'Sift is closing');
    await ready;
    if (!ctx) throw new SiftError(ERR.CONFLICT, 'Sift is open in another tab.', { reason: 'other_tab' });
  };
  for (const [name, fn] of Object.entries(HANDLERS)) {
    table[name] = async (params, meta) => {
      await gate();
      // the user is typing: OCR, labels, speech and video start nothing new for 2 s (docs/V2-PLAN.md §5.4)
      if (name === 'search' && params && params[1] && params[1].mode === 'typing') ctx.scheduler.noteTyping();
      return fn(ctx, ...(params || []));
    };
  }
  Object.assign(table, {
    _boot: async ([c]) => {
      cfg = c || {};
      if (cfg.shared == null) cfg.shared = null;
      return boot(Boolean(cfg.steal));
    },
    _steal: async () => {
      if (state === 'retry_failed') {
        // still holding the lock: retry opening the pool
        state = 'idle';
        return boot(false);
      }
      return boot(true);
    },
    _state: async () => ({ state }),
    _pagehide: async () => { if (state === 'ready') { state = 'stopped'; shutdown({ orderly: true }); lock.release(); } },
    _focus: async () => { await gate(); ctx.scheduler.setVisible(true); ctx.fs.onFocus(); },
    _battery: async ([b]) => { if (ctx) ctx.scheduler.setBattery(b || {}); },
    _original: async ([id]) => {
      await gate();
      const row = ctx.repo.fileRow(ctx.db, Number(id));
      const file = await ctx.fs.getFile(row);
      return { file, name: row.name, ext: row.ext, kind: row.kind, mime: row.mime, sensitivity: row.sensitivity };
    },
    _render: async ([id, variant]) => {
      await gate();
      const out = await ctx.render.render(Number(id), String(variant));
      if (!out) return null;
      const bytes = out.bytes.slice();
      return withTransfer({ mime: out.mime, bytes }, [bytes.buffer]);
    },
    _rootIdsOf: async ([list]) => {
      await gate();
      const ids = (list || []).map(Number).filter(Number.isInteger);
      if (!ids.length) return [];
      return ctx.db.all(`SELECT DISTINCT root_id FROM files WHERE id IN (${ids.map(() => '?').join(', ')})`, ids).map((r) => r.root_id);
    },
    _batchRoot: async ([batchId]) => {
      // read-only: the root of an organize batch, so the page can ask for readwrite on it inside the click
      await gate();
      const r = ctx.journal.get('SELECT root_id FROM batches WHERE id = ?', [String(batchId)]);
      return r && r.root_id != null ? r.root_id : null;
    },
    _flush: async () => { await gate(); await ctx.writer.flush(); if (ctx.userdata.snapshotPending) await ctx.userdata.flushSnapshot(); await ctx.fs.idle(); await ctx.writer.flush(); },
    _maintain: async () => { await gate(); const n = await services.quickHashes(1000); await maintenance(); return { quickHashes: n }; },
    _snapshot: async () => { await gate(); return ctx.userdata.flushSnapshot(); },
    _writeBackup: async () => { await gate(); return ctx.userdata.writeBackup(); },
    _query: async ([sql, params]) => {
      // test/debug only: read-only SQL (query_only for the statement)
      await gate();
      if (!cfg.test) throw new SiftError(ERR.NOT_FOUND, 'unknown method _query');
      if (!/^\s*(SELECT|WITH|PRAGMA\s+\w+\s*$)/i.test(String(sql))) throw new SiftError(ERR.BAD_REQUEST, '_query is read-only');
      return ctx.db.all(String(sql), params || []);
    },
    _pools: async () => {
      // test/debug only: the pool sizes in use, as each part reports them
      await gate();
      if (!cfg.test) throw new SiftError(ERR.NOT_FOUND, 'unknown method _pools');
      return { cores: navigator.hardwareConcurrency, memoryGb: navigator.deviceMemory ?? null, lanes: ctx.scheduler.concurrency,
        extract: typeof ctx.extract.stats === 'function' ? ctx.extract.stats().lanes : null };
    },
    _mlDebug: async () => {
      // test/debug only: which model workers ran, and heavyPeak (vision and speech alive together would make it 2)
      await gate();
      if (!cfg.test) throw new SiftError(ERR.NOT_FOUND, 'unknown method _mlDebug');
      return typeof ctx.ml._debug === 'function' ? ctx.ml._debug() : null;
    },
  });

  server = createRpc(port, table);
  return { server, get state() { return state; }, get ctx() { return ctx; } };
}

// auto-start inside the leader worker
if (typeof WorkerGlobalScope !== 'undefined' && globalThis instanceof WorkerGlobalScope && typeof globalThis.postMessage === 'function') {
  startLeader({ port: globalThis });
}
