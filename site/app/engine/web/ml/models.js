// The browser model fetcher and state machine (docs/SPEC.md §6.1 ModelState, §10.7, §10.9). Owner: P09; v2: W1-ENGINE.
//
// v2 (docs/V2-PLAN.md §5.2, §7.6): ModelState carries `feature`, `auto` and `role`; a model without an .onnx file
// (catalogue `needsRuntime: false`, the potion table) downloads and verifies without the ML runtime. The leader lists
// only the models a stage or provider declares (declaredModels / listDeclared below, used by handlers/models.js) and
// fetches the `auto` ones in the background after the first folder (autoModelIds).
//
// Runs in the leader worker. Downloads happen only on an explicit downloadModels(ids): for every file
//   fetch('./models/<id>/<name>', {headers: {'X-Sift-Model-Download': '1'}})   (the only request the service worker
//   lets past to the network), stream it while hashing (SHA-256 + size against models-web.json), cache.put it into
//   `sift-models-v1` under its own URL (the SW key: origin + path); a mismatch is discarded with E_HASH_MISMATCH.
// The lazy ML runtime (vendor/transformers/: ORT wasm, its .mjs loader, transformers.min.js) is fetched in the same
// flow, so the shown size is the true total and it works offline later; the service worker verifies each file
// against the precache manifest and caches it.
// Every session re-verifies installed models before reporting them ready (other pages of this shared origin could
// have replaced the cached files, §10.9); a mismatch deletes the model's files and the model becomes `absent`.
// verify(id) re-hashes on demand: the client calls it before each worker load.
// A model is ready only while its runtime is there too: verification also checks that every runtime URL is cached and
// fetches the missing ones (the service worker verifies and caches them). When that fails (offline after an update
// dropped the runtime) the model is `failed` E_DOWNLOAD with its files kept, so Helpers offers the download again
// (which fetches only the runtime) and the stages wait as needs_model instead of failing.
//
// States: absent → downloading → verifying → (preparing) → ready; failed {error: E_*, received}. Cancel → absent.
import { ERR, SiftError, toSiftError } from '../../contract.js';
import { createSha256, toHex } from '../../core/sha256.js';
import { loadCatalog } from './catalog.js';
import { DOWNLOAD_HEADER, MODELS_CACHE, ORT_WASM_URL, ORT_MJS_URL, TRANSFORMERS_URL, APP_BASE_URL, modelFileUrl } from './paths.js';

const PROGRESS_MS = 250;            // models events: progress at most 4/s (§6.3)

async function sha256Hex(buf) {
  const subtle = globalThis.crypto && globalThis.crypto.subtle;
  if (subtle) {
    try { return toHex(new Uint8Array(await subtle.digest('SHA-256', buf))); } catch { /* fall back */ }
  }
  return createSha256().update(new Uint8Array(buf)).hex();
}

const abortError = () => new SiftError(ERR.CANCELLED, 'cancelled');

/**
 * @param {{emit?:(type:'models'|'modelReady', data:any)=>void, host?:{call:Function}, fetch?:Function,
 *   caches?:CacheStorage, storage?:StorageManager, catalog?:object[], includeUnpublished?:boolean|'probe',
 *   base?:string, runtimeUrls?:string[], now?:()=>number}} o
 */
export function createModelStore(o = {}) {
  const fetchFn = o.fetch || ((...a) => globalThis.fetch(...a));
  const cachesApi = o.caches || globalThis.caches;
  const storage = o.storage || (globalThis.navigator && navigator.storage);
  const emit = o.emit || (() => {});
  const base = o.base || APP_BASE_URL;
  const now = o.now || (() => Date.now());
  const runtimeUrls = o.runtimeUrls || [ORT_WASM_URL, ORT_MJS_URL, TRANSFORMERS_URL];   // all lazy in the precache
  const unpublished = o.includeUnpublished === undefined ? 'probe' : o.includeUnpublished;
  const models = new Map();        // id -> record
  const runtime = new Map();       // url -> {bytes, cached}
  const listeners = new Set();
  let closed = false;

  const fileUrl = (m, f) => modelFileUrl(m.entry.id, f.name, base);
  const openCache = async () => (cachesApi ? cachesApi.open(MODELS_CACHE) : null);

  const needsRuntime = (m) => m.entry.needsRuntime !== false;

  function stateOf(m) {
    const missing = m.entry.files.reduce((n, f) => n + (m.cached.has(f.name) ? 0 : f.bytes), 0);
    let rt = 0;
    if (needsRuntime(m)) for (const r of runtime.values()) if (!r.cached) rt += r.bytes;
    const s = {
      id: m.entry.id, label: m.entry.label, purpose: m.entry.purpose, bytes: m.entry.bytes,
      downloadBytes: m.state === 'ready' ? 0 : missing + rt, host: m.entry.host, licence: m.entry.licence,
      bundle: m.entry.bundle, state: m.state,
      feature: m.entry.feature || null, auto: m.entry.auto === true, role: m.entry.role || 'optional',
    };
    if (m.received != null && m.state !== 'ready' && m.state !== 'absent') s.received = m.received;
    if (m.error) s.error = m.error;
    return s;
  }

  function publish(m, force = true) {
    if (closed) return;
    const t = now();
    if (!force && t - m.lastEmit < PROGRESS_MS) return;
    m.lastEmit = t;
    emit('models', stateOf(m));
  }

  function set(m, state, extra = {}) {
    m.state = state;
    if ('received' in extra) m.received = extra.received;
    if ('error' in extra) m.error = extra.error;
    publish(m, true);
  }

  /** Is the runtime file at url in Cache Storage now (the service worker's shell cache)? Updates runtime.get(url). */
  async function runtimeCached(url) {
    const r = runtime.get(url);
    let hit = false;
    try { hit = Boolean(cachesApi && (await cachesApi.match(url))); } catch { hit = false; }
    if (r) r.cached = hit || r.fetched === true;
    return hit;
  }

  /** Fetch one runtime file through the service worker (it verifies it against the precache manifest and caches it). */
  async function fetchRuntimeFile(url, r, { signal, onBytes = () => {} } = {}) {
    let res;
    try { res = await fetchFn(url, { credentials: 'omit', signal }); } catch (e) {
      if (signal && signal.aborted) throw abortError();
      throw new SiftError(ERR.DOWNLOAD, 'The download stopped: connection lost.');
    }
    if (!res.ok) throw new SiftError(ERR.DOWNLOAD, `HTTP ${res.status}`, { status: res.status });
    let n = 0;
    await readBody(res, { signal, onBytes: (len) => { n += len; onBytes(len); } }).catch((e) => {
      onBytes(-n);
      if (signal && signal.aborted) throw abortError();
      throw e instanceof SiftError ? e : new SiftError(ERR.DOWNLOAD, 'The download stopped: connection lost.');
    });
    r.cached = true;
    r.fetched = true;            // served whole in this session (a dev server without a precache never caches it)
  }

  /** Every runtime URL cached (or fetched whole in this session); fetches the missing ones. Throws E_DOWNLOAD. */
  async function ensureRuntime(signal) {
    for (const [url, r] of runtime) {
      if (await runtimeCached(url)) continue;
      if (r.fetched) continue;
      await fetchRuntimeFile(url, r, { signal });
    }
  }

  async function verifyFile(cache, url, f) {
    const res = cache && (await cache.match(url));
    if (!res) return false;
    const buf = await res.arrayBuffer();
    return buf.byteLength === f.bytes && (await sha256Hex(buf)) === f.sha256;
  }

  async function dropFiles(m) {
    const cache = await openCache();
    if (cache) for (const f of m.entry.files) { try { await cache.delete(fileUrl(m, f)); } catch { /* gone */ } }
    m.cached.clear();
    m.verified = false;
  }

  /** Re-hash every cached file of m; false (and the model deleted → absent) on any mismatch. */
  async function verifyInstalled(m, { report = true } = {}) {
    const prev = m.state;
    if (report) set(m, 'verifying', { error: null });
    const cache = await openCache();
    let ok = Boolean(cache) && m.entry.complete;
    for (const f of m.entry.files) {
      if (!ok) break;
      ok = await verifyFile(cache, fileUrl(m, f), f).catch(() => false);
    }
    if (!ok) {
      await dropFiles(m);
      set(m, 'absent', { received: null, error: null });
      return false;
    }
    try { if (needsRuntime(m)) await ensureRuntime(); } catch (e) {
      // the model files are fine, the runtime they need is gone and cannot be fetched now: not ready, files kept
      m.verified = false;
      set(m, 'failed', { received: null, error: toSiftError(e).code });
      return false;
    }
    m.verified = true;
    if (prev !== 'ready' || report) {
      set(m, 'ready', { received: null, error: null });
      if (prev !== 'ready') emit('modelReady', m.entry.id);
    }
    return true;
  }

  async function probeServed(m) {
    try {
      const res = await fetchFn(fileUrl(m, m.entry.files[0]), { method: 'HEAD', cache: 'no-store', credentials: 'omit' });
      return res.ok;
    } catch { return false; }
  }

  async function initRuntime() {
    let manifest = null;
    try {
      const res = await fetchFn(new URL('vendor/manifest.json', base).href, { credentials: 'omit' });
      if (res.ok) manifest = await res.json();
    } catch { manifest = null; }
    for (const url of runtimeUrls) {
      const rel = url.startsWith(base + 'vendor/') ? url.slice((base + 'vendor/').length) : null;
      const entry = manifest && rel && (manifest.files || []).find((f) => f.file === rel);
      let cached = false;
      try { cached = Boolean(cachesApi && (await cachesApi.match(url))); } catch { cached = false; }
      runtime.set(url, { bytes: entry ? Number(entry.bytes) || 0 : 0, cached });
    }
  }

  async function init() {
    let entries = o.catalog || null;
    if (!entries) {
      try { entries = await loadCatalog(new URL('shared/models-web.json', base).href, fetchFn); } catch { entries = []; }
    }
    await initRuntime().catch(() => {});
    const cache = await openCache().catch(() => null);
    for (const e of entries) {
      const m = { entry: e, state: 'absent', received: null, error: null, visible: e.publish, cached: new Set(),
        verified: false, ac: null, job: null, queued: false, lastEmit: 0 };
      models.set(e.id, m);
      if (cache) {
        for (const f of e.files) {
          try { if (await cache.match(fileUrl(m, f))) m.cached.add(f.name); } catch { /* none */ }
        }
      }
      if (!m.visible) m.visible = m.cached.size > 0 || unpublished === true || (unpublished === 'probe' && (await probeServed(m)));
    }
    for (const m of models.values()) {
      if (!m.visible || !m.entry.complete || m.cached.size !== m.entry.files.length) continue;
      await verifyInstalled(m).catch(() => {});
    }
    // status() may have run before the catalogue loaded (listModels() was []): announce every listed model once
    for (const m of models.values()) if (m.visible && m.state === 'absent') publish(m, true);
  }

  const ready = init();

  function expand(ids) {
    if (!Array.isArray(ids) || !ids.length) throw new SiftError(ERR.BAD_REQUEST, 'downloadModels needs model ids');
    const out = [];
    for (const id of ids) {
      if (id === 'bundle') {
        for (const m of models.values()) if (m.visible && m.entry.bundle && !out.includes(m)) out.push(m);
        continue;
      }
      const m = typeof id === 'string' ? models.get(id) : null;
      if (!m || !m.visible) throw new SiftError(ERR.BAD_REQUEST, `unknown model ${String(id)}`, { id });
      if (!out.includes(m)) out.push(m);
    }
    for (const m of out) {
      if (!m.entry.complete) throw new SiftError(ERR.UNSUPPORTED, `${m.entry.label} is not published`, { id: m.entry.id });
    }
    return out;
  }

  function missingBytes(m) {
    return m.entry.files.reduce((n, f) => n + (m.cached.has(f.name) ? 0 : f.bytes), 0);
  }

  async function checkQuota(need) {
    if (!storage || typeof storage.estimate !== 'function' || !(need > 0)) return;
    let est = null;
    try { est = await storage.estimate(); } catch { return; }
    if (!est || !est.quota) return;
    const free = Number(est.quota) - Number(est.usage || 0);
    if (free < need * 1.1) throw new SiftError(ERR.QUOTA, 'There is not enough free space for this download.', { need, free });
  }

  async function readBody(res, { onBytes, signal, limit }) {
    if (!res.body || typeof res.body.getReader !== 'function') {
      const u8 = new Uint8Array(await res.arrayBuffer());
      onBytes(u8.length, u8);
      return;
    }
    const reader = res.body.getReader();
    let n = 0;
    try {
      for (;;) {
        if (signal && signal.aborted) throw abortError();
        const { done, value } = await reader.read();
        if (done) break;
        n += value.length;
        if (limit && n > limit) throw new SiftError(ERR.HASH_MISMATCH, 'larger than the pinned size');
        onBytes(value.length, value);
      }
    } catch (e) {
      try { await reader.cancel(); } catch { /* closed */ }
      throw e;
    }
  }

  async function fetchFile(m, f, cache, signal) {
    const url = fileUrl(m, f);
    let res;
    try {
      res = await fetchFn(url, { headers: { [DOWNLOAD_HEADER]: '1' }, cache: 'no-store', credentials: 'omit', signal });
    } catch (e) {
      if (signal && signal.aborted) throw abortError();
      throw new SiftError(ERR.DOWNLOAD, 'The download stopped: connection lost.', { received: m.received });
    }
    if (!res.ok) throw new SiftError(ERR.DOWNLOAD, `HTTP ${res.status}`, { received: m.received, status: res.status });
    const h = createSha256();
    const chunks = [];
    let n = 0;
    try {
      await readBody(res, {
        signal, limit: f.bytes,
        onBytes: (len, chunk) => { h.update(chunk); chunks.push(chunk); n += len; m.received += len; publish(m, false); },
      });
    } catch (e) {
      m.received -= n;
      if (signal && signal.aborted) throw abortError();
      if (e instanceof SiftError) throw e;
      throw new SiftError(ERR.DOWNLOAD, 'The download stopped: connection lost.', { received: m.received });
    }
    if (n !== f.bytes || h.hex() !== f.sha256) {
      m.received -= n;
      throw new SiftError(ERR.HASH_MISMATCH, "The download didn't match the expected file, so it was discarded.", { file: f.name });
    }
    const type = /\.json$/.test(f.name) ? 'application/json' : 'application/octet-stream';
    try {
      await cache.put(url, new Response(new Blob(chunks, { type }), { headers: { 'Content-Type': type, 'Content-Length': String(n) } }));
    } catch (e) {
      m.received -= n;
      if (e && e.name === 'QuotaExceededError') throw new SiftError(ERR.QUOTA, 'There is not enough free space for this download.');
      throw new SiftError(ERR.DOWNLOAD, String((e && e.message) || e));
    }
    m.cached.add(f.name);
  }

  async function fetchRuntime(m, signal) {
    for (const [url, r] of runtime) {
      if (await runtimeCached(url)) continue;          // the cached flag of init can be stale (an update dropped it)
      if (r.fetched) continue;
      await fetchRuntimeFile(url, r, { signal, onBytes: (len) => { m.received += len; publish(m, false); } });
      for (const other of models.values()) if (other !== m && other.visible && other.state !== 'ready' && needsRuntime(other)) publish(other, true);
    }
  }

  async function downloadOne(m, outer) {
    if (m.state === 'ready' && m.verified) return;
    if (m.job) return m.job;
    const ac = new AbortController();
    const onOuter = () => ac.abort();
    if (outer) { if (outer.aborted) ac.abort(); else outer.addEventListener('abort', onOuter, { once: true }); }
    m.ac = ac;
    m.job = (async () => {
      set(m, 'downloading', { received: 0, error: null });
      try {
        const cache = await openCache();
        if (!cache) throw new SiftError(ERR.UNSUPPORTED, 'This browser has no Cache Storage here (private window?).');
        for (const f of m.entry.files) {
          if (ac.signal.aborted) throw abortError();
          if (m.cached.has(f.name)) {
            if (await verifyFile(cache, fileUrl(m, f), f).catch(() => false)) { m.received += f.bytes; publish(m, false); continue; }
            try { await cache.delete(fileUrl(m, f)); } catch { /* gone */ }
            m.cached.delete(f.name);
          }
          await fetchFile(m, f, cache, ac.signal);
        }
        if (needsRuntime(m)) await fetchRuntime(m, ac.signal);
        set(m, 'verifying');
        for (const f of m.entry.files) {
          if (!(await cache.match(fileUrl(m, f)))) throw new SiftError(ERR.DOWNLOAD, `${f.name} vanished from the cache`);
        }
        if (o.prepare) { set(m, 'preparing'); await o.prepare(m.entry.id, ac.signal); }
        m.verified = true;
        set(m, 'ready', { received: null, error: null });
        emit('modelReady', m.entry.id);
      } catch (e) {
        const err = ac.signal.aborted ? abortError() : toSiftError(e);
        if (err.code === ERR.CANCELLED) set(m, 'absent', { received: null, error: null });
        else set(m, 'failed', { error: err.code, received: m.received || null });
        throw err;
      } finally {
        if (outer) outer.removeEventListener('abort', onOuter);
        m.ac = null;
        m.job = null;
      }
    })();
    return m.job;
  }

  return {
    ready,
    /** ModelState[] of every listed model (sync; empty until the catalogue loaded). */
    list() { return [...models.values()].filter((m) => m.visible).map(stateOf); },
    get(id) { const m = models.get(id); return m && m.visible ? stateOf(m) : null; },
    isReady(id) { const m = models.get(id); return Boolean(m && m.state === 'ready' && m.verified); },
    /** Validate ids and space, then start; resolves {done} once the download is under way. */
    async start(ids, opts = {}) {
      await ready;
      const list = expand(ids).filter((m) => !(m.state === 'ready' && m.verified));
      if (!list.length) return { done: Promise.resolve() };
      let rt = 0;
      if (list.some(needsRuntime)) for (const r of runtime.values()) if (!r.cached) rt += r.bytes;
      await checkQuota(list.reduce((n, m) => n + missingBytes(m), 0) + rt);
      if (o.host && typeof o.host.call === 'function') o.host.call('persist', {}).catch(() => {});   // §10.7: persist first
      for (const m of list) if (!m.job) { m.queued = true; set(m, 'downloading', { received: 0, error: null }); }
      const done = (async () => {
        let first = null;
        for (const m of list) {
          if (!m.job && !m.queued) continue;                 // cancelled while waiting for its turn
          m.queued = false;
          try { await downloadOne(m, opts.signal); } catch (e) { first = first || e; if (opts.signal && opts.signal.aborted) break; }
        }
        if (first) throw first;
      })();
      return { done };
    },
    async download(ids, opts = {}) { const { done } = await this.start(ids, opts); return done; },
    async cancel(id) {
      await ready;
      const m = models.get(id);
      if (!m) throw new SiftError(ERR.BAD_REQUEST, `unknown model ${String(id)}`, { id });
      if (m.ac) m.ac.abort();
      else if (m.queued || m.state === 'downloading') { m.queued = false; set(m, 'absent', { received: null, error: null }); }
    },
    async remove(id) {
      await ready;
      const m = models.get(id);
      if (!m) throw new SiftError(ERR.BAD_REQUEST, `unknown model ${String(id)}`, { id });
      if (m.ac) { m.ac.abort(); try { await m.job; } catch { /* cancelled */ } }
      await dropFiles(m);
      set(m, 'absent', { received: null, error: null });
      for (const fn of listeners) { try { fn(id); } catch { /* listener */ } }
    },
    /** Re-hash an installed model and check its runtime now (before a worker loads it). False → not ready any more
     * (deleted and absent, or `failed` because the runtime is missing and could not be fetched). */
    async verify(id) {
      await ready;
      const m = models.get(id);
      if (!m || m.state !== 'ready') return false;
      return verifyInstalled(m, { report: false });
    },
    onRemoved(fn) { listeners.add(fn); return () => listeners.delete(fn); },
    close() { closed = true; for (const m of models.values()) if (m.ac) m.ac.abort(); },
  };
}

// ------------------------------------------------------------------ declared models (docs/V2-PLAN.md §7.6)
const ROLE_RANK = Object.freeze({ primary: 3, optional: 2, legacy: 1 });

/**
 * id -> role of every model a stage or provider declares. A stage's `models: [{id, role}]` wins; a stage without one
 * declares its v1 `needsModel` as primary. `substitutes` ({need: [ids]}, leader MODEL_SUBSTITUTES) adds the models that
 * stand in for a declared one as optional (whisper-base for whisper-tiny.en). The strongest role wins.
 * @param {object[]} stages
 * @param {object[]} [providers]
 * @param {Object<string,string[]>} [substitutes]
 * @returns {Map<string,string>}
 */
export function declaredModels(stages = [], providers = [], substitutes = {}) {
  const out = new Map();
  const add = (id, role) => {
    if (typeof id !== 'string' || !id) return;
    const r = ROLE_RANK[role] ? role : 'optional';
    if (!out.has(id) || ROLE_RANK[r] > ROLE_RANK[out.get(id)]) out.set(id, r);
  };
  for (const x of [...(stages || []), ...(providers || [])]) {
    if (!x) continue;
    if (Array.isArray(x.models)) for (const m of x.models) add(m && m.id, m && m.role);
    else if (x.needsModel) add(x.needsModel, 'primary');
  }
  for (const [need, subs] of Object.entries(substitutes || {})) {
    if (!out.has(need)) continue;
    for (const id of subs || []) if (id !== need) add(id, 'optional');
  }
  return out;
}

/** The primary model a stage blocks on (its declared primary, else its v1 needsModel), or null. */
export function primaryModelOf(stage) {
  if (!stage) return null;
  if (Array.isArray(stage.models)) {
    const p = stage.models.find((m) => m && m.role === 'primary');
    if (p) return p.id;
  }
  return stage.needsModel || null;
}

/**
 * ModelState[] -> the listed ones (§7.6): declared models with their declared role; a model nobody declares is
 * listed only when models-web.json calls it legacy and it is installed (any state but absent).
 * @param {object[]} list  ModelState[] of the model store
 * @param {Map<string,string>} declared
 */
export function listDeclared(list, declared) {
  const out = [];
  for (const s of list || []) {
    if (!s) continue;
    const role = declared.get(s.id) || null;
    if (role === 'legacy' || (!role && s.role === 'legacy')) {
      if (s.state === 'absent') continue;
      out.push({ ...s, role: 'legacy' });
    } else if (role) out.push({ ...s, role });
  }
  return out;
}

/** Ids of listed `auto` models that are not installed or moving (absent, or failed and retryable). */
export function autoModelIds(list, declared) {
  return listDeclared(list, declared)
    .filter((s) => s.auto === true && s.role !== 'legacy' && (s.state === 'absent' || s.state === 'failed'))
    .map((s) => s.id);
}
