// WebEngine: the browser engine's page-side facade (docs/SPEC.md §6.2, §10.1-§10.6). Owner: P07.
//
// Spawns the leader worker (blob bootstrap), serves the host calls it needs from the page (host.js), and adds what
// only the page can do: pickers and permission prompts inside the user's click, "Open copy", blob URLs for
// thumbnails/pages/frames/originals, the single-tab screen (tabs.js), page lifecycle (pagehide -> orderly stop,
// focus -> rescan, battery), the update event (boot.js) and the page half of the wipe. WEB_UNSUPPORTED methods
// reject with E_UNSUPPORTED here without a request. Every method is async (contract test).
import { ERR, EVENTS, RPC_METHODS, SiftError, WEB_UNSUPPORTED, toSiftError } from '../contract.js';
import { createRpc } from '../rpc.js';
import { spawnWorker } from './worker-boot.js';
import { hostHandlers, pickFolders as pagePickFolders, pickWithInput, requestPermission, pickBackupFile, handleMissing } from './host.js';
import { hideTabScreen, showTabScreen } from './tabs.js';
import { wipePageSide } from './storage.js';
import { idbGet, idbPut } from './fs.js';
import { thumbVariant } from './render.js';

const STEAL_KEY = 'sift.steal';
// §7.2: id of the last leader session whose page went away normally (written in pagehide, which a crashed tab never
// runs). The next leader start compares it with the stored session id to tell a tab close from a crash.
export const CLOSED_SESSION_KEY = 'sift.closedSession';

function lsGet(k) { try { return globalThis.localStorage ? localStorage.getItem(k) : null; } catch { return null; } }
function lsSet(k, v) { try { if (globalThis.localStorage) localStorage.setItem(k, v); return true; } catch { return false; } }
const OPEN_IN_TAB_IMAGE = new Set(['image/jpeg', 'image/png', 'image/gif', 'image/webp', 'image/avif', 'image/bmp', 'image/x-icon', 'image/vnd.microsoft.icon']);
const EXT_TYPE = { jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', gif: 'image/gif', webp: 'image/webp', avif: 'image/avif',
  bmp: 'image/bmp', ico: 'image/x-icon', pdf: 'application/pdf', txt: 'text/plain', mp3: 'audio/mpeg', m4a: 'audio/mp4', aac: 'audio/aac',
  wav: 'audio/wav', flac: 'audio/flac', ogg: 'audio/ogg', opus: 'audio/ogg', mp4: 'video/mp4', m4v: 'video/mp4', mov: 'video/quicktime',
  webm: 'video/webm' };

/**
 * The "Open copy" rule (§3.13): images except SVG, audio, video, PDF and plain text open in a tab from a blob with
 * that explicit type; everything else downloads as application/octet-stream and is never navigated to.
 * @returns {{mode:'tab'|'download', type:string}}
 */
export function openRule({ ext, kind, mime }) {
  const e = String(ext || '').toLowerCase();
  let t = String(mime || '').toLowerCase().split(';')[0].trim();
  if (!t || t === 'application/octet-stream') t = EXT_TYPE[e] || '';
  if (t === 'image/svg+xml' || e === 'svg' || e === 'svgz') return { mode: 'download', type: 'application/octet-stream' };
  if (OPEN_IN_TAB_IMAGE.has(t)) return { mode: 'tab', type: t };
  if ((t.startsWith('audio/') || t.startsWith('video/')) && /^[a-z]+\/[a-z0-9.+-]+$/.test(t)) return { mode: 'tab', type: t };
  if (t === 'application/pdf') return { mode: 'tab', type: 'application/pdf' };
  if (t === 'text/plain' || (e === 'txt' && (kind === 'text' || !kind))) return { mode: 'tab', type: 'text/plain;charset=utf-8' };
  return { mode: 'download', type: 'application/octet-stream' };
}

export class WebEngine {
  /** @param {{base?:string, steal?:boolean}} [opts] */
  constructor(opts = {}) {
    this.kind = 'web';
    this.base = opts.base || new URL('../../', import.meta.url).href;
    this.info = null;
    this.capabilities = null;
    this._urls = new Set();
    this._local = new Map();         // page-emitted events (update, capabilities)
    this._planRoots = new Map();     // planId -> [{rootId, handle}]
    this._violations = 0;
    this._closed = false;
    this._batchApplying = false;
    this._session = null;            // this tab's leader session id once ready (§7.2 close marker)
    this._worker = spawnWorker(new URL('./leader.js', import.meta.url).href, { name: 'sift-leader' });
    this._rpc = createRpc(this._worker, hostHandlers());
    this._ready = new Promise((res, rej) => { this._readyRes = res; this._readyRej = rej; });
    this._ready.catch(() => {});
    this._rpc.on('_tab', (m) => this._onTab(m || {}));
    this._workerCaps = null;         // the leader's last capability flags (engineInfo reply or `capabilities` event)
    this._rpc.on('capabilities', (d) => this._onCapabilities(d || {}));
    this._rpc.on('batch', (b) => { this._batchApplying = Boolean(b && b.state === 'applying'); });
    this._lifecycle();
    this._boot(opts);
  }

  // ------------------------------------------------------------------ boot / tab
  _cfg(steal) {
    const g = globalThis;
    const test = g.__SIFT_TEST__ && typeof g.__SIFT_TEST__ === 'object' ? g.__SIFT_TEST__ : null;
    const host = g.location ? String(g.location.hostname) : '';
    return {
      steal: Boolean(steal),
      swControlled: Boolean(g.navigator && navigator.serviceWorker && navigator.serviceWorker.controller) || Boolean(test && test.swControlled),
      sharedOrigin: host.endsWith('.github.io'),
      test,
      vfs: test && test.vfs ? String(test.vfs) : undefined,
      closedSession: lsGet(CLOSED_SESSION_KEY),
    };
  }

  async _boot(opts) {
    let steal = Boolean(opts.steal);
    try { if (globalThis.sessionStorage && sessionStorage.getItem(STEAL_KEY)) { steal = true; sessionStorage.removeItem(STEAL_KEY); } } catch { /* storage blocked */ }
    try {
      const r = await this._rpc.call('_boot', [this._cfg(steal)]);
      this._onTab(r || {});
    } catch (e) {
      this._readyRej(toSiftError(e));
    }
  }

  _onTab(m) {
    const s = m.state;
    if (s === 'ready') { if (m.session) this._session = String(m.session); hideTabScreen(); this._readyRes(); return; }
    if (s === 'busy') { showTabScreen('busy', { onAction: () => this._steal() }); return; }
    if (s === 'retry_failed') { showTabScreen('retry_failed', { onAction: () => this._steal() }); return; }
    if (s === 'lost') {
      this._session = null;          // the leader already stopped in order; nothing left to mark
      showTabScreen('lost', { onAction: () => {
        try { sessionStorage.setItem(STEAL_KEY, '1'); } catch { /* storage blocked */ }
        location.reload();
      } });
      return;
    }
    if (s === 'failed') {
      const err = new SiftError((m.error && m.error.code) || ERR.INTERNAL, (m.error && m.error.message) || 'Sift could not open its storage', (m.error && m.error.details) || {});
      // a startup error (index I/O error, storage full, ...): say so and offer a retry; the index is left as it was
      showTabScreen('failed', { detail: err.message, onAction: () => location.reload() });
      this._readyRej(err);
    }
  }

  async _steal() {
    showTabScreen('starting');
    const r = await this._rpc.call('_steal', []);
    this._onTab(r || {});
  }

  _lifecycle() {
    const g = globalThis;
    if (!g.addEventListener || !g.document) return;
    g.addEventListener('pagehide', () => {
      // a normal close: mark this session closed first (synchronous, survives the tab), then ask the leader for the
      // orderly stop, which a closing tab usually kills before it commits (§7.2, docs/progress/P07.md SPEC-GAP 22)
      if (this._session && !this._closed) lsSet(CLOSED_SESSION_KEY, this._session);
      this._rpc.call('_pagehide', []).catch(() => {});
      // a reload with a verified update waiting applies it (SPEC-GAP "update apply")
      import('../../boot.js').then((b) => { if (!this._batchApplying) b.applyUpdate(); }).catch(() => {});
    });
    g.addEventListener('pageshow', (e) => { if (e.persisted) location.reload(); });
    const focus = () => { if (document.visibilityState === 'visible') this._rpc.call('_focus', []).catch(() => {}); };
    g.addEventListener('focus', focus);
    document.addEventListener('visibilitychange', focus);
    document.addEventListener('securitypolicyviolation', () => { this._violations++; });
    if (typeof navigator.getBattery === 'function') {
      navigator.getBattery().then((b) => {
        const send = () => this._rpc.call('_battery', [{ charging: b.charging, level: b.level }]).catch(() => {});
        b.addEventListener('levelchange', send);
        b.addEventListener('chargingchange', send);
        this._ready.then(send, () => {});
      }).catch(() => {});
    }
    import('../../boot.js').then((b) => {
      b.onUpdate((u) => this._emitLocal('update', { version: (u && u.version) || '' }));
    }).catch(() => {});
  }

  _emitLocal(type, data) {
    for (const fn of [...(this._local.get(type) || [])]) { try { fn(data); } catch (e) { setTimeout(() => { throw e; }); } }
  }

  async _call(method, args) {
    if (WEB_UNSUPPORTED.includes(method)) throw new SiftError(ERR.UNSUPPORTED, `${method} is not available in the browser`);
    if (this._closed) throw new SiftError(ERR.CANCELLED, 'engine closed');
    try { return await this._rpc.call(method, args); } catch (e) { throw toSiftError(e); }
  }

  async _blobUrl(out) {
    if (!out || !out.bytes) return null;
    const url = URL.createObjectURL(new Blob([out.bytes], { type: out.mime || 'application/octet-stream' }));
    this._urls.add(url);
    return url;
  }

  // ------------------------------------------------------------------ engine interface (page parts)
  async engineInfo() {
    await this._ready;
    const info = await this._call('engineInfo', []);
    this._workerCaps = info.capabilities;
    const commit = info.commit || (await this._commit());
    return { ...info, commit, capabilities: this._mergeCaps() };      // merged last: a `capabilities` event may have come
  }

  /** The leader's flags plus the ones only the window knows. */
  _mergeCaps() {
    const g = globalThis;
    const fsa = typeof g.showDirectoryPicker === 'function';
    return { ...this._workerCaps, directoryPicker: fsa, persistentFolderAccess: fsa, watchFolders: fsa,
      organize: fsa, renameFiles: fsa, moveFiles: fsa, siftTrash: fsa,
      // §6.5: snapshot roots are the fallback when FS Access is missing (Safari/Firefox); Chromium uses live folders
      snapshotRoots: !fsa,
      offline: Boolean(g.navigator && navigator.serviceWorker && navigator.serviceWorker.controller),
      autoBackupFile: typeof g.showSaveFilePicker === 'function' };
  }

  /** The leader's flags changed after start (a search provider turned on): update info/capabilities, then tell the page. */
  _onCapabilities(d) {
    if (!d.capabilities) return;
    this._workerCaps = d.capabilities;
    const caps = this._mergeCaps();
    if (this.info) this.info = { ...this.info, capabilities: caps };
    if (this.capabilities) this.capabilities = Object.freeze({ ...caps });
    this._emitLocal('capabilities', { capabilities: caps });
  }

  /** The build's git commit: the service worker serves version `<commit8>-<hash>` (tools/build-site.mjs); '' on the
   * dev server (no precache manifest) or without a controller. */
  async _commit() {
    try {
      const b = await import('../../boot.js');
      const sw = await b.swInfo();
      const c = String((sw && sw.version) || '').split('-')[0];
      return /^[0-9a-f]{7,40}$/.test(c) ? c : '';
    } catch { return ''; }
  }

  async pickFolders() { return pagePickFolders(); }

  async reconnectRoot(rootId, src) {
    let source = src || null;
    if (!source) {
      let handle = null;
      try { handle = await idbGet('handles', Number(rootId)); } catch { handle = null; }
      if (handle) {
        const p = await requestPermission(handle, 'read');
        if (p === 'missing' || (p === 'granted' && (await handleMissing(handle)))) {
          // NotFoundError on the root handle (§7.6; a deleted folder still reports 'granted'): re-pick the folder
          const picked = await pagePickFolders();
          if (!picked.length) return this._call('reconnectRoot', [rootId]);
          source = picked[0];
        }
      } else if (typeof globalThis.showDirectoryPicker !== 'function') {
        const picked = await pickWithInput({ directory: true });
        if (picked.length) source = { source: 'files', files: picked[0].files };
      }
    }
    return this._call('reconnectRoot', source ? [rootId, source] : [rootId]);
  }

  async planOrganize(req) {
    const plan = await this._call('planOrganize', [req]);
    await this._rememberPlan(plan);
    return plan;
  }

  /**
   * Remember a plan's root and its handle so applyPlan can ask for readwrite inside the click. The plan's own
   * `rootId` (P10 SPEC-GAP 2) comes first: a restore from _Sift Trash after eviction has items without file ids.
   */
  async _rememberPlan(plan) {
    if (!plan || !plan.planId) return;
    try {
      let roots;
      if (plan.rootId != null) roots = [plan.rootId];
      else {
        const ids = (plan.items ? plan.items.map((i) => i.id) : []).filter((x) => x != null);
        roots = ids.length ? await this._call('_rootIdsOf', [ids]) : [];
      }
      const entries = [];
      for (const rootId of roots) entries.push({ rootId, handle: await idbGet('handles', Number(rootId)).catch(() => null) });
      this._planRoots.set(plan.planId, entries);
    } catch { /* best effort */ }
  }

  /** Ask for readwrite on these roots (inside the user's click); a refusal is E_PERMISSION readwrite_denied. */
  async _askReadwrite(entries) {
    for (const { rootId, handle } of entries) {
      if (!handle) continue;
      const p = await requestPermission(handle, 'readwrite');
      if (p !== 'granted') throw new SiftError(ERR.PERMISSION, 'Sift needs permission to change files in this folder.', { reason: 'readwrite_denied', rootId });
    }
  }

  async _rootEntries(rootIds) {
    const out = [];
    for (const rootId of rootIds) {
      if (rootId == null || !Number.isInteger(Number(rootId))) continue;
      out.push({ rootId: Number(rootId), handle: await idbGet('handles', Number(rootId)).catch(() => null) });
    }
    return out;
  }

  async applyPlan(planId, planHash) {
    await this._askReadwrite(this._planRoots.get(planId) || []);
    return this._call('applyPlan', [planId, planHash]);
  }

  /** createFolder(rootId, rel, name) writes to the folder: readwrite is asked for here, inside the click. */
  async createFolder(rootId, rel, name) {
    await this._askReadwrite(await this._rootEntries([rootId]));
    return this._call('createFolder', [rootId, rel ?? '', name]);
  }

  /** emptySiftTrash(rootId) deletes inside the folder: readwrite is asked for here, inside the click. */
  async emptySiftTrash(rootId) {
    await this._askReadwrite(await this._rootEntries([rootId]));
    return this._call('emptySiftTrash', [rootId]);
  }

  /**
   * recoverBatch(batchId, action): 'leave' writes the batch's journal file and moves stranded temp names back, and an
   * interrupted batch is resolved on disk first, so readwrite on the batch's root is asked for inside the click. A
   * returned plan (undo / finish) is remembered for applyPlan like planOrganize's.
   */
  async recoverBatch(batchId, action) {
    let rootId = null;
    if (typeof batchId === 'string' && batchId) { try { rootId = await this._call('_batchRoot', [batchId]); } catch { rootId = null; } }
    if (rootId != null) await this._askReadwrite(await this._rootEntries([rootId]));
    const out = await this._call('recoverBatch', [batchId, action]);
    if (out && out.planId) await this._rememberPlan(out);
    return out;
  }

  async open(id) {
    let o;
    try { o = await this._call('_original', [id]); } catch (e) { throw toSiftError(e); }
    const rule = openRule(o);
    const blob = new Blob([o.file], { type: rule.type });
    const url = URL.createObjectURL(blob);
    let opened = false;
    let downloaded = false;
    if (rule.mode === 'tab') {
      const w = globalThis.open(url, '_blank', 'noopener');
      opened = true;
      if (w === null) { /* noopener returns null; popup blockers also do: nothing else to do */ }
      setTimeout(() => URL.revokeObjectURL(url), 60000);
    } else {
      const a = document.createElement('a');
      a.href = url;
      a.download = o.name || 'file';
      a.rel = 'noopener';
      a.hidden = true;
      document.body.appendChild(a);
      a.click();
      a.remove();
      downloaded = true;
      setTimeout(() => URL.revokeObjectURL(url), 60000);
    }
    this._call('markOpened', [id]).catch(() => {});
    return { opened, revealed: false, downloaded };
  }

  async mediaUrl(id) {
    try {
      const o = await this._call('_original', [id]);
      if (!o || !o.file || o.sensitivity) return null;
      const rule = openRule(o);
      const url = URL.createObjectURL(new Blob([o.file], { type: rule.type }));
      this._urls.add(url);
      return url;
    } catch { return null; }
  }

  /** The first `max` bytes of the original (Uint8Array), or null when it is not available. The page's policy (connect-src) lets no
   * script read a blob: URL, so this goes past mediaUrl(). */
  async mediaBytes(id, max) {
    try {
      const o = await this._call('_original', [id]);
      return o && o.file && !o.sensitivity ? new Uint8Array(await o.file.slice(0, max).arrayBuffer()) : null;
    } catch { return null; }
  }

  async thumbnailUrl(id, opts = {}) {
    try { return await this._blobUrl(await this._call('_render', [id, thumbVariant(opts && opts.size)])); } catch { return null; }
  }

  async frameUrl(id, t) {
    const ms = Math.max(0, Math.round(Number(t || 0) * 1000));
    try { return await this._blobUrl(await this._call('_render', [id, `f${ms}`])); } catch { return null; }
  }

  async pageUrl(id, page, opts = {}) {
    const w = Math.max(64, Math.min(2400, Math.round(Number((opts && opts.width) || 1200))));
    const n = Math.max(1, Math.trunc(Number(page) || 1));
    try { return await this._blobUrl(await this._call('_render', [id, `p${n}w${w}`])); } catch { return null; }
  }

  async releaseUrl(url) { if (this._urls.delete(url)) URL.revokeObjectURL(url); }

  async setSettings(patch) {
    if (patch && patch['backup.autoExport'] === true && typeof globalThis.showSaveFilePicker === 'function') {
      // §10.8: pick the backup file once, inside this click
      let h = null;
      try { h = await idbGet('backup', 'file'); } catch { h = null; }
      if (!h) {
        h = await pickBackupFile();
        if (!h) throw new SiftError(ERR.CANCELLED, 'No backup file was chosen.');
        await idbPut('backup', 'file', h);
      } else {
        const p = await requestPermission(h, 'readwrite');
        if (p !== 'granted') throw new SiftError(ERR.PERMISSION, 'Sift needs your OK to write the backup file.');
      }
    }
    return this._call('setSettings', [patch]);
  }

  async privacyReport() {
    const r = await this._call('privacyReport', []);
    const g = globalThis;
    const meta = g.document && document.querySelector('meta[http-equiv="Content-Security-Policy"]');
    r.guard = { ...r.guard, engine: 'web', csp: Boolean(meta), violations: this._violations,
      sw: Boolean(g.navigator && navigator.serviceWorker && navigator.serviceWorker.controller),
      crossOriginIsolated: g.crossOriginIsolated === true };
    return r;
  }

  async exportIndex() {
    const out = await this._call('exportIndex', []);
    const url = URL.createObjectURL(new Blob([out.bytes], { type: 'application/vnd.sqlite3' }));
    this._urls.add(url);
    return { blobUrl: url, name: out.name };
  }

  async wipeAll(confirm) {
    await this._call('wipeAll', [confirm]);
    try { this._rpc.close(); this._worker.terminate(); } catch { /* gone */ }
    this._closed = true;
    this._session = null;            // nothing of Sift's may be written after the wipe (no close marker on reload)
    await wipePageSide({ scope: new URL('./', this.base).href });
    location.reload();
  }

  on(type, fn) {
    if (!EVENTS.includes(type)) throw new SiftError(ERR.BAD_REQUEST, `unknown event ${type}`);
    // `capabilities` reaches the page through _onCapabilities (with the window's own flags), never raw
    const offRpc = type === 'capabilities' ? () => {} : this._rpc.on(type, fn);
    if (!this._local.has(type)) this._local.set(type, new Set());
    this._local.get(type).add(fn);
    return () => { offRpc(); this._local.get(type).delete(fn); };
  }

  async close() {
    this._closed = true;
    for (const u of this._urls) URL.revokeObjectURL(u);
    this._urls.clear();
    try { await this._rpc.call('_pagehide', []); } catch { /* gone */ }
    this._rpc.close();
    this._worker.terminate();
  }
}

for (const name of RPC_METHODS) {
  if (Object.prototype.hasOwnProperty.call(WebEngine.prototype, name)) continue;
  Object.defineProperty(WebEngine.prototype, name, {
    value: async function rpcMethod(...args) { return this._call(name, args); },
    writable: true, configurable: true,
  });
}
