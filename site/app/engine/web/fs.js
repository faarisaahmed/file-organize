// Browser file access, scan and reconcile (docs/SPEC.md §7.6, §7.7, §10.5). Owner: P07.
// Lifted from docs/spikes/web-storage/site/fs.js (scan with bounded getFile() concurrency, diff by size+mtime,
// handles in IndexedDB) and extended with the v1 rules:
//   - Chromium: FileSystemDirectoryHandle roots (read access), stored in IndexedDB `sift` / `handles` (key = root id);
//     permission `prompt`/`denied` or NotFoundError on the root handle -> root `needs_permission` (never deletion).
//   - Safari/Firefox: snapshot roots from <input webkitdirectory> / drops; File objects live only in this page
//     session (kept here, keyed by root id); after a reload tasks wait as `needs_redrop`; a re-drop diffs by
//     (relPath, size, lastModified) and requeues them.
//   - exclusions through core/exclusions.js; bundles are one row and never walked; scan stops at web.maxFiles.
//   - moves: gone + new paths in the same pass are paired by (size, quick_hash) among rows already known gone;
//     the pair keeps its files.id. Unlistable subfolders keep their rows. Mass-missing guard: > massShare and
//     > massMin of a root's files vanished -> `needs_attention`, nothing marked until rescan({acceptMissing}).
//   - overlapping handles (§7.6): inside an existing root -> E_CONFLICT inside_root, the same folder -> same_root,
//     a parent of existing roots absorbs them (ids kept, paths rewritten).
import { ERR, SiftError } from '../contract.js';
import { classify as classifyType } from '../core/filetypes.js';
import { quickHash } from '../core/sha256.js';
import { baseName } from './writer.js';
import { childHandle } from './names.js';
import { isWindows, isCloudFolderName, WIN_MAX_PATH } from './platform.js';

export const IDB_NAME = 'sift';
export const IDB_STORES = Object.freeze(['handles', 'backup']);
const SCAN_CONCURRENCY = 32;
const CHUNK = 200;

// ------------------------------------------------------------------ IndexedDB (handles, backup file handle)
function idbOpen() {
  return new Promise((resolve, reject) => {
    const r = indexedDB.open(IDB_NAME, 1);
    r.onupgradeneeded = () => { for (const s of IDB_STORES) if (!r.result.objectStoreNames.contains(s)) r.result.createObjectStore(s); };
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error);
    r.onblocked = () => reject(new Error('indexedDB blocked'));
  });
}
async function idbTx(store, mode, fn) {
  const d = await idbOpen();
  try {
    return await new Promise((resolve, reject) => {
      const tx = d.transaction(store, mode);
      let out;
      const req = fn(tx.objectStore(store));
      if (req) req.onsuccess = () => { out = req.result; };
      tx.oncomplete = () => resolve(out);
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error);
    });
  } finally { d.close(); }
}
export const idbGet = (store, key) => idbTx(store, 'readonly', (s) => s.get(key));
export const idbPut = (store, key, v) => idbTx(store, 'readwrite', (s) => s.put(v, key));
export const idbDelete = (store, key) => idbTx(store, 'readwrite', (s) => s.delete(key));
export const idbKeys = (store) => idbTx(store, 'readonly', (s) => s.getAllKeys());

// ------------------------------------------------------------------ helpers
const nfc = (s) => String(s).normalize('NFC');
const sec = (ms) => Math.round(Number(ms) || 0) / 1000;

/** Relative path of a File from an input/drop: explicit path, else webkitRelativePath minus its first component. */
export function relPathOf(file, explicit) {
  if (explicit) return nfc(String(explicit).replace(/^\/+/, ''));
  const w = file && file.webkitRelativePath;
  if (w && w.includes('/')) return nfc(w.slice(w.indexOf('/') + 1));
  return nfc((file && file.name) || 'file');
}

/** The folder name a webkitdirectory selection came from. */
export function snapshotName(files, fallback) {
  const w = files && files[0] && files[0].webkitRelativePath;
  if (w && w.includes('/')) return w.slice(0, w.indexOf('/'));
  return fallback || 'Dropped files';
}

function permErr(e, what) {
  const n = e && e.name;
  if (n === 'NotFoundError') return new SiftError(ERR.NOT_FOUND, `${what} was moved or deleted`, { reason: 'missing' });
  if (n === 'NotAllowedError' || n === 'SecurityError') return new SiftError(ERR.PERMISSION, 'Reconnect the folder to read its files.', { reason: 'needs_permission' });
  if (n === 'NotReadableError') return new SiftError(ERR.IO, "couldn't open");
  if (e instanceof SiftError) return e;
  return new SiftError(ERR.IO, String((e && e.message) || e));
}

async function dirAt(root, relDir) {
  let d = root;
  for (const part of String(relDir || '').split('/').filter(Boolean)) d = await childHandle(d, part, 'directory');
  return d;
}

/** What a folder lists, as one string, plus a few files of it (to compare size and date). '' for an empty folder. */
async function listing(dir) {
  const names = [];
  const some = [];
  for await (const [n, h] of dir.entries()) {
    names.push(`${h.kind === 'directory' ? 'd' : 'f'}${n}`);
    if (h.kind === 'file' && some.length < 3) some.push(h);
  }
  const dates = await Promise.all(some.map((h) => h.getFile().then((f) => `${h.name}|${f.size}|${f.lastModified}`, () => h.name)));
  return names.length ? `${names.sort().join('/')}//${dates.sort().join('/')}` : '';
}

const LOOP_CHECKS = 4;

/**
 * Windows: is this folder a link (junction) back to a folder above it? The browser follows links and does not tell, so a
 * folder linked to its own parent goes on for as long as a path may be, and its files would be found again each time.
 * It is a link when it lists the same as an ancestor and so does every further step along the same way down: a real copy
 * of a folder inside itself ends after one or two.
 * @param {{sig:string, name:string}[]} above the open folders from the root down, each with its listing
 */
async function linksUp(dir, sig, name, above) {
  if (!sig) return false;
  for (let i = above.length - 1; i >= 0; i--) {
    if (above[i].sig !== sig) continue;
    const way = [...above.slice(i + 1).map((a) => a.name), name];
    let at = dir;
    let n = 0;
    for (let same = true; same && n < LOOP_CHECKS; n += same ? 1 : 0) {
      for (const part of way) {
        const next = await childHandle(at, part, 'directory').catch(() => null);
        if (next) { at = next; continue; }
        // listed but not to be opened: the path got too long for Windows, which only a loop does this regularly
        const names = await listing(at).catch(() => null);
        if (names === null || names.split('/').includes(`d${part}`)) return true;
        same = false;
        break;
      }
      if (same) same = (await listing(at).catch(() => sig)) === sig;
    }
    if (n === LOOP_CHECKS) return true;
  }
  return false;
}

/**
 * Walk a directory handle. Returns {files:[{rel, size, mtime, sens, bundle}], failedDirs:[rel], truncated, links:[rel]}
 * (links: with `followsLinks`, folders that lead back to a folder above them; they are left out).
 * @param {{classify:Function, isBundle:Function, settings:object, sensitive:boolean, maxFiles:number,
 *   onProgress?:(n:number)=>void, signal?:AbortSignal, followsLinks?:boolean}} o
 */
export async function walkHandle(root, o) {
  const files = [];
  const failedDirs = [];
  const links = [];
  const above = [];                                     // open folders from the root down (followsLinks only)
  const pending = new Set();
  let truncated = false;
  const stop = () => truncated || (o.signal && o.signal.aborted);
  async function add(rec, getFile) {
    // no slot left (web.maxFiles, minus the files other roots hold): the walk is truncated, this file is not added
    if (files.length >= o.maxFiles) { truncated = true; return; }
    files.push(rec);
    if (o.onProgress && files.length % 250 === 0) o.onProgress(files.length);
    if (!getFile) return;
    const p = getFile().then((f) => { rec.size = f.size; rec.mtime = sec(f.lastModified); }, (e) => { rec.error = e && e.name; })
      .finally(() => pending.delete(p));
    pending.add(p);
    if (pending.size >= SCAN_CONCURRENCY) await Promise.race(pending);
  }
  async function walk(dir, prefix, own = '') {
    let it;
    try {
      if (o.followsLinks) {
        const sig = await listing(dir);
        if (await linksUp(dir, sig, own, above)) { links.push(prefix.replace(/\/$/, '')); return; }
        above.push({ sig, name: own });
      }
      it = dir.entries();
      for await (const [rawName, h] of it) {
        if (stop()) return;
        const name = nfc(rawName);
        const rel = prefix + name;
        if (h.kind === 'directory') {
          const c = o.classify(rel, true, o.settings, o.sensitive);
          if (c === 'skip') continue;
          if (o.isBundle(name)) { await add({ rel, size: 0, mtime: 0, sens: c === 'names_only' ? 1 : 0, bundle: true }, null); continue; }
          const depth = above.length;
          await walk(h, rel + '/', name);
          above.length = depth;
        } else {
          const c = o.classify(rel, false, o.settings, o.sensitive);
          if (c === 'skip') continue;
          await add({ rel, size: 0, mtime: 0, sens: c === 'names_only' ? 1 : 0 }, () => h.getFile());
        }
      }
    } catch (e) {
      if (prefix === '') throw e;                       // the root itself: the caller decides (needs_permission)
      failedDirs.push(prefix.replace(/\/$/, ''));       // §7.6: rows under an unlistable folder keep their state
    }
  }
  await walk(root, '');
  await Promise.all(pending);
  return { files: files.filter((f) => !f.error || f.bundle), failedDirs, truncated, links, unreadable: files.filter((f) => f.error && !f.bundle).map((f) => f.rel) };
}

/** Snapshot entries from File objects (no reads). */
export function walkFiles(files, paths, o) {
  const out = [];
  const seen = new Set();
  let truncated = false;
  for (let i = 0; i < files.length; i++) {
    const f = files[i];
    const rel = relPathOf(f, paths && paths[i]);
    if (!rel || seen.has(rel)) continue;
    const parts = rel.split('/');
    let skip = false;
    for (let k = 1; k < parts.length; k++) {
      if (o.classify(parts.slice(0, k).join('/'), true, o.settings, o.sensitive) === 'skip') { skip = true; break; }
    }
    if (skip) continue;
    const c = o.classify(rel, false, o.settings, o.sensitive);
    if (c === 'skip') continue;
    if (out.length >= o.maxFiles) { truncated = true; break; }   // no slot left: not added
    seen.add(rel);
    out.push({ rel, size: f.size, mtime: sec(f.lastModified), sens: c === 'names_only' ? 1 : 0, file: f });
  }
  return { files: out, failedDirs: [], truncated, unreadable: [] };
}

/**
 * Pure diff of a scan against the index rows of one root (§7.6).
 * known: [{id, rel_path, size, mtime, quick_hash, status, sensitivity}]; found: [{rel, size, mtime, sens}].
 * Returns {added, changed, sensChanged, reappeared, gone, unchanged}. Rows under failedDirs (unlistable folders) and
 * rows whose file was listed but could not be read (`unreadable`, e.g. NotReadableError on a locked file) keep their
 * state: they are neither gone nor changed.
 */
export function diffScan(known, found, failedDirs = [], unreadable = []) {
  const byRel = new Map(known.map((k) => [k.rel_path, k]));
  const seen = new Set();
  const added = [];
  const changed = [];
  const sensChanged = [];
  const reappeared = [];
  let unchanged = 0;
  for (const f of found) {
    seen.add(f.rel);
    const k = byRel.get(f.rel);
    if (!k) { added.push(f); continue; }
    if (k.status === 'trashed') { continue; }
    if (k.status === 'missing' || k.status === 'offline') reappeared.push({ row: k, f });
    if (Number(k.sensitivity) !== Number(f.sens)) sensChanged.push({ row: k, f });
    if (Number(k.size) !== Number(f.size) || Math.abs(Number(k.mtime) - Number(f.mtime)) > 0.0015) changed.push({ row: k, f });
    else unchanged++;
  }
  const under = (rel) => failedDirs.some((d) => rel === d || rel.startsWith(d + '/'));
  const keep = new Set(unreadable);
  const gone = known.filter((k) => !seen.has(k.rel_path) && k.status === 'ok' && !under(k.rel_path) && !keep.has(k.rel_path));
  return { added, changed, sensChanged, reappeared, gone, unchanged };
}

/**
 * @param {{db:object, writer:object, repo:object, deps:object, shared:object, settings:()=>object, emit:Function,
 *   now?:()=>number, notice?:(n:object)=>void, onScanDone?:(rootId:number)=>void, onFilesChanged?:(ids:number[])=>void,
 *   onRootsChanged?:()=>void, onRootRemoved?:(rootId:number)=>void, scheduler?:object}} o
 */
export function createFs(o) {
  const { db, writer, repo, deps, shared } = o;
  const now = o.now || (() => Date.now() / 1000);
  const idb = o.idb || { get: idbGet, put: idbPut, delete: idbDelete };   // injectable for tests
  const K = shared.constants;
  const handles = new Map();          // rootId -> FileSystemDirectoryHandle
  const snapshots = new Map();        // rootId -> Map<rel, File>
  // rootId -> {vanished, reason}; persisted in the internal setting 'roots.attention' so Root.attention survives a
  // reload until the user answers (§3.9, §7.6)
  const attention = new Map();
  try {
    const saved = repo.getSetting(db, 'roots.attention', null);
    if (saved && typeof saved === 'object') {
      for (const [k, v] of Object.entries(saved)) {
        const id = Number(k);
        const row = db.get('SELECT state FROM roots WHERE id = ?', [id]);
        if (row && row.state === 'needs_attention' && v && typeof v === 'object') attention.set(id, { vanished: Number(v.vanished) || 0, reason: String(v.reason || 'many_vanished') });
      }
    }
  } catch { /* fresh index */ }
  const persistAttention = (d) => repo.setSetting(d, 'roots.attention', Object.fromEntries(attention));
  const scanning = new Map();         // rootId -> {found}
  const queue = new Map();            // rootId -> {acceptMissing} pending rescans
  const observers = new Map();
  const holds = new Map();            // rootId -> count: an organize batch is changing this root, scans wait (hold())
  let running = null;
  let closed = false;
  // quick-hash backfill cursor: rows it cannot hash now (locked, size changed, ...) are passed over, so they never
  // hold back the rows after them; it starts over when it reaches the end or the set of live roots changes
  const qh = { cursor: 0, rootsKey: null };

  const windows = o.windows ?? isWindows();
  const sensitiveDefaults = () => o.settings()['privacy.sensitiveDefaults'] !== false;

  function rootSettings(row) {
    let s = {};
    try { s = JSON.parse(row.settings || '{}') || {}; } catch { s = {}; }
    return { exclude: Array.isArray(s.exclude) ? s.exclude : [], namesOnly: Array.isArray(s.namesOnly) ? s.namesOnly : [] };
  }

  /** The settings core/exclusions.js goes by. */
  const rules = (row) => ({ ...rootSettings(row), ...(windows ? { windows: true } : {}) });

  /** A folder of online storage (OneDrive, Dropbox ...) starts with names only: reading a file that is only online would
   *  download it, and the browser cannot tell which ones are. The banner offers to read them all the same. */
  const startSettings = (name) => (windows && isCloudFolderName(name) ? JSON.stringify({ exclude: [], namesOnly: ['*'] }) : null);
  const cloudId = (rootId) => `cloud_folder:${rootId}`;
  function cloudNotice(rootId, name) {
    if (!o.notice) return;
    o.notice({ id: cloudId(rootId), level: 'warn', code: 'cloud_folder', data: { rootId },
      message: `Sift finds the files in ${name} by name only. To search inside them it has to read them, and Windows then downloads the ones that are only online.`,
      actions: [{ label: 'Read them too', method: 'setRootSettings', args: [rootId, { namesOnly: [] }] }] });
  }
  const readsAll = (s) => !s.namesOnly.includes('*');

  function toRoot(row) {
    return { id: row.id, kind: row.kind, name: row.name, path: null, state: row.state, fileCount: row.file_count,
      lastScanAt: row.last_scan_at ?? null, snapshotAt: row.snapshot_at ?? null, removable: Boolean(row.removable),
      volumeName: row.volume_name ?? null, attention: attention.get(row.id) || null, settings: rootSettings(row) };
  }

  function listRoots() {
    return db.all('SELECT * FROM roots ORDER BY id').map(toRoot);
  }

  function rootRow(id) {
    const r = db.get('SELECT * FROM roots WHERE id = ?', [Number(id)]);
    if (!r) throw new SiftError(ERR.NOT_FOUND, 'no such folder', { rootId: id });
    return r;
  }

  function rootsChanged() {
    qh.rootsKey = null;                 // the quick-hash backfill starts over on the new set of roots
    if (o.onRootsChanged) o.onRootsChanged();
    try { o.emit('roots', listRoots()); } catch { /* closed */ }
  }

  async function setState(id, state) {
    await writer.submit((d) => d.run('UPDATE roots SET state = ? WHERE id = ?', [state, id]), { urgent: true });
    rootsChanged();
  }

  function uniqueName(base) {
    const names = new Set(db.all('SELECT name FROM roots').map((r) => r.name.toLowerCase()));
    const b = nfc(base || 'Folder').replace(/\//g, '-') || 'Folder';
    if (!names.has(b.toLowerCase())) return b;
    for (let i = 2; ; i++) if (!names.has(`${b} ${i}`.toLowerCase())) return `${b} ${i}`;
  }

  async function getRootHandle(rootId) {
    if (handles.has(rootId)) return handles.get(rootId);
    let h = null;
    try { h = await idb.get('handles', rootId); } catch { h = null; }
    if (h) handles.set(rootId, h);
    return h || null;
  }

  async function permission(h, mode = 'read') {
    if (!h || typeof h.queryPermission !== 'function') return 'granted';
    try { return await h.queryPermission({ mode }); } catch { return 'prompt'; }
  }

  /** Probe a handle root: 'ok' | 'needs_permission' (prompt/denied or NotFoundError on the root itself). */
  async function probe(rootId) {
    const h = await getRootHandle(rootId);
    if (!h) return 'needs_permission';
    if ((await permission(h)) !== 'granted') return 'needs_permission';
    try { const it = h.keys(); await it.next(); if (it.return) await it.return(); } catch (e) {
      return 'needs_permission';
    }
    return 'ok';
  }

  function isSnapshotLive(rootId) { return snapshots.has(Number(rootId)); }

  /** The original File of a file row (handle walk or the live snapshot map). */
  async function getFile(row) {
    const rootId = row.root_id;
    const kind = row.root_kind || (db.get('SELECT kind FROM roots WHERE id = ?', [rootId]) || {}).kind;
    if (kind === 'snapshot') {
      const m = snapshots.get(rootId);
      const f = m && m.get(row.rel_path);
      if (!f) throw new SiftError(ERR.OFFLINE, 'Drop the folder again to open this file.', { reason: 'needs_redrop' });
      return f;
    }
    const h = await getRootHandle(rootId);
    if (!h) throw new SiftError(ERR.PERMISSION, 'Reconnect the folder to read its files.', { reason: 'needs_permission' });
    const rel = row.rel_path;
    const i = rel.lastIndexOf('/');
    try {
      const dir = await dirAt(h, i >= 0 ? rel.slice(0, i) : '');
      const fh = await childHandle(dir, i >= 0 ? rel.slice(i + 1) : rel, 'file');
      return await fh.getFile();
    } catch (e) { throw permErr(e, row.name || 'This file'); }
  }

  /** Move-destination tree (§6.2 listFolders): sub-folders of rel, minus exclusions and _Sift Trash. */
  async function listDir(rootId, rel = '') {
    const row = rootRow(rootId);
    if (row.kind !== 'handle') {
      const prefix = rel ? rel + '/' : '';
      const names = new Set();
      for (const r of db.all("SELECT DISTINCT rel_path FROM files WHERE root_id = ? AND rel_path LIKE ? ESCAPE '\\' AND status <> 'trashed'",
        [row.id, prefix.replace(/[\\%_]/g, (c) => '\\' + c) + '%'])) {
        const rest = r.rel_path.slice(prefix.length);
        const j = rest.indexOf('/');
        if (j > 0) names.add(rest.slice(0, j));
      }
      return [...names].sort((a, b) => a.localeCompare(b)).map((name) => ({ name, rel: prefix + name }));
    }
    const h = await getRootHandle(row.id);
    if (!h) throw new SiftError(ERR.PERMISSION, 'Reconnect the folder first.', { reason: 'needs_permission' });
    let dir;
    try { dir = await dirAt(h, rel); } catch (e) { throw permErr(e, 'That folder'); }
    const out = [];
    const settings = rules(row);
    try {
      for await (const [rawName, child] of dir.entries()) {
        if (child.kind !== 'directory') continue;
        const name = nfc(rawName);
        const r = rel ? `${rel}/${name}` : name;
        if (deps.classify(r, true, settings, sensitiveDefaults()) === 'skip' || deps.isBundle(name)) continue;
        out.push({ name, rel: r });
      }
    } catch (e) { throw permErr(e, 'That folder'); }
    return out.sort((a, b) => a.name.localeCompare(b.name));
  }

  // ------------------------------------------------------------------ roots
  async function checkOverlap(handle) {
    const absorb = [];
    for (const r of db.all("SELECT id, name FROM roots WHERE kind = 'handle' ORDER BY id")) {
      const ex = await getRootHandle(r.id);
      if (!ex) continue;
      try { if (await ex.isSameEntry(handle)) throw new SiftError(ERR.CONFLICT, `Already added as ${r.name}`, { reason: 'same_root', rootId: r.id, name: r.name }); }
      catch (e) { if (e instanceof SiftError) throw e; }
      let inside = null;
      try { inside = await ex.resolve(handle); } catch { inside = null; }
      if (inside) throw new SiftError(ERR.CONFLICT, `Already included in ${r.name}`, { reason: 'inside_root', rootId: r.id, name: r.name });
      let parentOf = null;
      try { parentOf = await handle.resolve(ex); } catch { parentOf = null; }
      if (parentOf && parentOf.length) absorb.push({ rootId: r.id, prefix: parentOf.map(nfc).join('/') });
    }
    return absorb;
  }

  /** addRoot(src) -> Root (§6.2). */
  async function addRoot(src) {
    if (!src || typeof src !== 'object') throw new SiftError(ERR.BAD_REQUEST, 'addRoot needs a RootSource');
    const t = now();
    if (src.source === 'handle') {
      const h = src.handle;
      if (!h || h.kind !== 'directory') throw new SiftError(ERR.BAD_REQUEST, 'not a folder handle');
      const absorb = await checkOverlap(h);
      const name = uniqueName(h.name);
      const start = startSettings(h.name);
      const id = await writer.submit((d) => {
        const rid = d.run("INSERT INTO roots(kind, path, name, state, added_at) VALUES ('handle', NULL, ?, 'scanning', ?)", [name, t]).lastId;
        if (start) d.run('UPDATE roots SET settings = ? WHERE id = ?', [start, rid]);
        return rid;
      }, { urgent: true });
      await idb.put('handles', id, h);
      handles.set(id, h);
      if (absorb.length) await absorbRoots(id, name, absorb);
      if (start) cloudNotice(id, name);
      await firstRootSideEffects();
      watch(id, h);
      rootsChanged();
      scheduleScan(id, {});
      return toRoot(rootRow(id));
    }
    if (src.source === 'files') {
      const files = Array.from(src.files || []);
      const name = uniqueName(src.name || snapshotName(files, `Dropped files ${new Date(t * 1000).toISOString().slice(0, 10)}`));
      const id = await writer.submit((d) => d.run("INSERT INTO roots(kind, path, name, state, added_at, snapshot_at) VALUES ('snapshot', NULL, ?, 'scanning', ?, ?)", [name, t, t]).lastId, { urgent: true });
      setSnapshot(id, files, src.paths);
      await firstRootSideEffects();
      rootsChanged();
      scheduleScan(id, {});
      return toRoot(rootRow(id));
    }
    if (src.source === 'path') throw new SiftError(ERR.UNSUPPORTED, 'folder paths are a Mac feature');
    throw new SiftError(ERR.BAD_REQUEST, `unknown source ${src.source}`);
  }

  async function firstRootSideEffects() {
    if (o.onFirstRoot) { try { await o.onFirstRoot(); } catch { /* best effort */ } }
  }

  function setSnapshot(rootId, files, paths) {
    const m = new Map();
    files.forEach((f, i) => m.set(relPathOf(f, paths && paths[i]), f));
    snapshots.set(rootId, m);
    snapshots.get(rootId).__list = { files, paths };
  }

  async function absorbRoots(newId, newName, absorb) {
    for (const { rootId, prefix } of absorb) {
      const rows = db.all('SELECT id, rel_path FROM files WHERE root_id = ?', [rootId]);
      for (let i = 0; i < rows.length; i += CHUNK) {
        const part = rows.slice(i, i + CHUNK);
        await writer.submit((d) => {
          for (const r of part) {
            const rel = `${prefix}/${r.rel_path}`;
            repo.moveFileRow(d, r.id, newId, rel, `/${newName}/${rel}`, d.value('SELECT status FROM files WHERE id = ?', [r.id]) || 'ok');
          }
        }, { weight: part.length });
      }
      await writer.submit((d) => d.run('DELETE FROM roots WHERE id = ?', [rootId]), { urgent: true });
      handles.delete(rootId);
      unwatch(rootId);
      try { await idb.delete('handles', rootId); } catch { /* gone */ }
    }
  }

  async function removeRoot(rootId) {
    const row = rootRow(rootId);
    queue.delete(row.id);
    const ids = db.all('SELECT id FROM files WHERE root_id = ?', [row.id]).map((r) => r.id);
    if (o.scheduler) o.scheduler.cancelFiles(ids);
    attention.delete(row.id);
    await writer.submit((d) => {
      repo.deleteFiles(d, ids);
      d.run('DELETE FROM roots WHERE id = ?', [row.id]);
      persistAttention(d);
    }, { urgent: true, weight: Math.max(1, ids.length / 10) });
    if (o.onFilesChanged) o.onFilesChanged(ids, 'removed');
    handles.delete(row.id);
    snapshots.delete(row.id);
    unwatch(row.id);
    try { await idb.delete('handles', row.id); } catch { /* gone */ }
    rootsChanged();
    if (o.onRootRemoved) { try { o.onRootRemoved(row.id); } catch { /* best effort */ } }
  }

  /** reconnectRoot(rootId, src?) (§6.2): new handle (NotFoundError recovery), re-dropped files, or a re-check. */
  async function reconnectRoot(rootId, src) {
    const row = rootRow(rootId);
    if (src && src.source === 'files') {
      if (row.kind !== 'snapshot') throw new SiftError(ERR.BAD_REQUEST, 'only snapshot folders take dropped files');
      setSnapshot(row.id, Array.from(src.files || []), src.paths);
      await setState(row.id, 'scanning');
      await scanNow(row.id, {});
      if (o.scheduler) await o.scheduler.requeueRedrop(row.id);
      return toRoot(rootRow(row.id));
    }
    if (src && src.source === 'handle') {
      if (row.kind !== 'handle') throw new SiftError(ERR.BAD_REQUEST, 'not a live folder');
      await idb.put('handles', row.id, src.handle);
      handles.set(row.id, src.handle);
      watch(row.id, src.handle);
    }
    if (row.kind === 'handle') {
      const st = await probe(row.id);
      if (st !== 'ok') { await setState(row.id, 'needs_permission'); return toRoot(rootRow(row.id)); }
      await setState(row.id, 'scanning');
      scheduleScan(row.id, {});
    }
    return toRoot(rootRow(row.id));
  }

  async function setRootSettings(rootId, s) {
    const row = rootRow(rootId);
    const cur = rootSettings(row);
    const clean = (v) => {
      if (v == null) return undefined;
      if (!Array.isArray(v) || v.some((x) => typeof x !== 'string' || !x.trim() || x.length > 300) || v.length > 200) {
        throw new SiftError(ERR.BAD_REQUEST, 'exclude / namesOnly must be lists of folder patterns');
      }
      return v.map((x) => nfc(x.trim()));
    };
    const next = { exclude: clean(s && s.exclude) ?? cur.exclude, namesOnly: clean(s && s.namesOnly) ?? cur.namesOnly };
    await writer.submit((d) => d.run('UPDATE roots SET settings = ? WHERE id = ?', [JSON.stringify(next), row.id]), { urgent: true });
    if (readsAll(next) && o.clearNotice) o.clearNotice(cloudId(row.id));
    rootsChanged();
    scheduleScan(row.id, {});              // re-evaluates exclusions
    return toRoot(rootRow(row.id));
  }

  // ------------------------------------------------------------------ scan / reconcile
  function scheduleScan(rootId, opts) {
    const prev = queue.get(rootId) || {};
    queue.set(rootId, { acceptMissing: Boolean(prev.acceptMissing || (opts && opts.acceptMissing)) });
    pump();
  }

  function pump() {
    if (running || closed) return;
    let next = null;
    for (const entry of queue) if (!holds.has(entry[0])) { next = entry; break; }   // held roots wait for release
    if (!next) return;
    const [rootId, opts] = next;
    queue.delete(rootId);
    running = scanNow(rootId, opts).catch(() => {}).finally(() => { running = null; pump(); });
  }

  const rootExists = (id) => { try { return Boolean(db.get('SELECT 1 AS x FROM roots WHERE id = ?', [id])); } catch { return false; } };
  const runnableQueued = () => [...queue.keys()].some((id) => !holds.has(id));

  /** Wait until no scan is running and none is queued (scans of held roots wait for their release, not counted). */
  async function idle() {
    while (running || runnableQueued()) { await (running || Promise.resolve()); await new Promise((r) => setTimeout(r, 0)); }
  }

  /**
   * Hold scans of a root while an organize batch changes it (§11.6): a walk taken mid-batch would see moved files in
   * neither place and mark them missing. Scans asked for meanwhile (FileSystemObserver events on Sift's own moves
   * and journal writes, focus, a rescan) wait, and one rescan is queued at the release. A scan already walking when
   * the hold starts discards its walk (see scanNow) and is queued again. Returns release() (idempotent).
   */
  function hold(rootId) {
    const id = Number(rootId);
    holds.set(id, (holds.get(id) || 0) + 1);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const n = (holds.get(id) || 1) - 1;
      if (n > 0) { holds.set(id, n); return; }
      holds.delete(id);
      if (!closed && rootExists(id)) scheduleScan(id, {});    // one rescan after the batch (dedupes queued ones)
    };
  }

  async function rescan(rootId, opts = {}) {
    const ids = rootId == null ? db.all('SELECT id FROM roots ORDER BY id').map((r) => r.id) : [rootRow(rootId).id];
    for (const id of ids) {
      if (opts && opts.acceptMissing) attention.delete(id);
      scheduleScan(id, opts || {});
    }
  }

  async function scanNow(rootId, opts) {
    let row;
    try { row = rootRow(rootId); } catch { return; }
    const maxFiles = Number(K.web.maxFiles);
    const warnFiles = Number(K.web.warnFiles);
    const others = db.value("SELECT count(*) FROM files WHERE root_id <> ? AND status IN ('ok', 'offline')", [row.id]) || 0;
    const settings = rules(row);
    const walkOpts = { classify: deps.classify, isBundle: deps.isBundle, settings, followsLinks: windows, sensitive: sensitiveDefaults(),
      maxFiles: Math.max(0, maxFiles - others), onProgress: (n) => { scanning.set(row.id, { found: n }); progress(); } };
    let res;
    scanning.set(row.id, { found: 0 });
    progress();
    try {
      if (row.kind === 'handle') {
        const st = await probe(row.id);
        if (st !== 'ok') { await setState(row.id, 'needs_permission'); return; }
        if (row.state !== 'scanning') await setState(row.id, 'scanning');
        try { res = await walkHandle(await getRootHandle(row.id), walkOpts); } catch (e) {
          await setState(row.id, 'needs_permission');   // NotFoundError on the root handle: reconnect, never deletion
          return;
        }
      } else if (row.kind === 'snapshot') {
        const m = snapshots.get(row.id);
        if (!m) { await setState(row.id, 'ok'); return; }   // nothing to diff until a re-drop
        if (row.state !== 'scanning') await setState(row.id, 'scanning');
        res = walkFiles(m.__list.files, m.__list.paths, walkOpts);
      } else return;
      if (holds.has(row.id)) {
        // an organize batch started while this walk ran: its listing is mid-batch, never diff it; scan again after
        scheduleScan(row.id, opts || {});
        await setState(row.id, row.state === 'scanning' ? 'ok' : row.state).catch(() => {});
        return;
      }
      await reconcile(row, res, opts || {});
      if (res.truncated) {
        o.notice && o.notice({ id: 'too_many_files', level: 'warn', code: 'too_many_files',
          message: `Sift stopped at ${maxFiles.toLocaleString('en-US')} files. Pick a smaller folder${windows ? '' : ' or use the Mac app'}.`, data: { rootId: row.id, maxFiles } });
      }
      if (windows && row.kind === 'handle') foldersNotice(row, res.failedDirs);
      const total = others + res.files.length;
      if (total >= warnFiles && !res.truncated) {
        o.notice && o.notice({ id: 'large_folder', level: 'info', code: 'large_folder',
          message: `${total.toLocaleString('en-US')} files: this may get slow in a browser.${windows ? '' : ' The Mac app handles 200k+.'}`, data: { files: total } });
      }
    } finally {
      scanning.delete(row.id);
      progress();
    }
    if (o.onScanDone) { try { await o.onScanDone(row.id); } catch { /* best effort */ } }
  }

  /** Windows: folders the browser could not open are said, not left out in silence (too deep, or protected). */
  function foldersNotice(row, failed) {
    const id = `folders_unread:${row.id}`;
    if (!failed.length) { if (o.clearNotice) o.clearNotice(id); return; }
    if (!o.notice) return;
    const first = failed[0].split('/').slice(-1)[0];
    const n = failed.length;
    o.notice({ id, level: 'warn', code: 'folders_unread', data: { rootId: row.id, folders: failed.slice(0, 20) },
      message: `Sift could not open ${n === 1 ? `the folder \u201c${first}\u201d` : `${n.toLocaleString('en-US')} folders`} in ${row.name}. Windows protects some folders, and a browser cannot use a path of more than ${WIN_MAX_PATH} characters. A folder that is too deep can be added on its own.` });
  }

  let progressTimer = null;
  function progress() {
    if (progressTimer) return;
    progressTimer = setTimeout(() => { progressTimer = null; if (o.scheduler) o.scheduler.changed(); }, 250);
  }

  function rowRecord(row, f, rootName) {
    const name = baseName(f.rel);
    const t = classifyType(name, null, shared);
    return { root_id: row.id, rel_path: f.rel, path: `/${rootName}/${f.rel}`, name, ext: t.ext,
      kind: f.bundle ? (t.kind === 'other' ? 'app' : t.kind) : t.kind, mime: t.mime, lang: t.lang,
      size: f.size || 0, mtime: f.mtime || 0, sensitivity: f.sens, status: 'ok', missing_since: null };
  }

  async function reconcile(row, res, opts) {
    const t = now();
    const known = db.all('SELECT id, rel_path, size, mtime, quick_hash, status, sensitivity FROM files WHERE root_id = ?', [row.id]);
    const diff = diffScan(known, res.files, res.failedDirs, res.unreadable || []);
    const prio = Number(K.priorities.metaText);
    const changedIds = [];
    // 1. moves: pair new paths with gone rows by (size, quick_hash) among rows already known gone
    const goneBySize = new Map();
    // (a truncated walk did not see every file, so a "gone" row may just lie past web.maxFiles: no pairing then)
    for (const g of res.truncated ? [] : diff.gone) if (g.quick_hash && g.size > 0) {
      if (!goneBySize.has(g.size)) goneBySize.set(g.size, []);
      goneBySize.get(g.size).push(g);
    }
    const moves = [];
    const added = [];
    for (const f of diff.added) {
      const cands = goneBySize.get(f.size);
      if (cands && cands.length && !f.bundle && readsAll(rootSettings(row))) {
        let qh = null;
        try { qh = await quickHash(f.file || (await fileForRel(row, f.rel))); } catch { qh = null; }
        f.quick_hash = qh;
        const i = qh ? cands.findIndex((g) => g.quick_hash === qh) : -1;
        if (i >= 0) { moves.push({ g: cands[i], f }); cands.splice(i, 1); continue; }
      }
      added.push(f);
    }
    const movedIds = new Set(moves.map((m) => m.g.id));
    // rows now excluded by the (possibly edited) rules are deleted, not "vanished"
    const rs = rules(row);
    const skippedIds = new Set(known.filter((k) => k.status !== 'trashed' && !movedIds.has(k.id) &&
      deps.classify(k.rel_path, false, rs, sensitiveDefaults()) === 'skip').map((k) => k.id));
    const vanished = diff.gone.filter((g) => !movedIds.has(g.id) && !skippedIds.has(g.id));
    // 2. mass-missing guard
    const okCount = known.filter((k) => k.status === 'ok').length;
    const share = Number(K.missing.massShare);
    const massMin = Number(K.missing.massMin);
    // a walk truncated at web.maxFiles did not see every file: nothing is known to have vanished (and nothing is marked)
    const mass = !res.truncated && vanished.length > share * okCount && vanished.length > massMin;
    let state = 'ok';
    if (mass && !opts.acceptMissing) { state = 'needs_attention'; attention.set(row.id, { vanished: vanished.length, reason: 'many_vanished' }); }
    else attention.delete(row.id);

    for (const m of moves) {
      await writer.submit((d) => {
        repo.moveFileRow(d, m.g.id, row.id, m.f.rel, `/${row.name}/${m.f.rel}`);
        d.run('UPDATE files SET mtime = ? WHERE id = ?', [m.f.mtime, m.g.id]);
      });
    }
    // 3. new files: rows + meta (names-only: no content tasks); hash for size collisions
    for (let i = 0; i < added.length; i += CHUNK) {
      const part = added.slice(i, i + CHUNK);
      await writer.submit((d) => {
        for (const f of part) {
          const rec = rowRecord(row, f, row.name);
          if (f.quick_hash) rec.quick_hash = f.quick_hash;
          const id = repo.upsertFile(d, rec);
          if (!f.sens && !f.bundle) repo.enqueue(d, id, { meta: prio });
          if (!f.sens && !f.bundle) repo.enqueueHashes(d, id);
        }
      }, { weight: part.length });
    }
    // 4. changed files: same size + quick_hash -> mtime only; else content changed -> tasks reset
    for (const { row: k, f } of diff.changed) {
      if (k.status === 'trashed') continue;
      let qh = null;
      if (!f.bundle && !f.sens) { try { qh = await quickHash(f.file || (await fileForRel(row, f.rel))); } catch { qh = null; } }
      const same = qh && k.quick_hash && qh === k.quick_hash && Number(k.size) === Number(f.size);
      await writer.submit((d) => {
        if (same) { d.run("UPDATE files SET mtime = ?, status = 'ok', missing_since = NULL WHERE id = ?", [f.mtime, k.id]); repo.setFlags(d, k.id); return; }
        repo.upsertFile(d, { root_id: row.id, rel_path: f.rel, size: f.size, mtime: f.mtime, quick_hash: qh, content_hash: null, status: 'ok', missing_since: null });
        d.run("DELETE FROM tasks WHERE file_id = ? AND stage <> 'meta'", [k.id]);
        if (!f.sens) { repo.enqueue(d, k.id, { meta: prio }, null, { reset: true }); repo.enqueueHashes(d, k.id); }
      });
      if (!same) changedIds.push(k.id);
    }
    // 5. names-only rule changes (exclusion settings edited)
    for (const { row: k, f } of diff.sensChanged) {
      await writer.submit((d) => {
        d.run('UPDATE files SET sensitivity = ? WHERE id = ?', [f.sens, k.id]);
        if (f.sens) {
          d.run("UPDATE doc_text SET symbols = '', meta = '', content = '', ocr = '', transcript = '' WHERE file_id = ?", [k.id]);
          d.run('DELETE FROM segments WHERE file_id = ?', [k.id]);
          d.run('DELETE FROM tasks WHERE file_id = ?', [k.id]);
          repo.setFlags(d, k.id);
        } else { repo.enqueue(d, k.id, { meta: prio }, null, { reset: true }); repo.enqueueHashes(d, k.id); }
      });
      changedIds.push(k.id);
    }
    // 6. reappeared rows
    const back = diff.reappeared.filter((x) => !diff.changed.some((c) => c.row.id === x.row.id)).map((x) => x.row.id);
    if (back.length) {
      await writer.submit((d) => { for (const id of back) { d.run("UPDATE files SET status = 'ok', missing_since = NULL WHERE id = ?", [id]); repo.setFlags(d, id); } });
    }
    // 7. rows excluded by the rules: never indexed -> deleted
    if (skippedIds.size) await writer.submit((d) => repo.deleteFiles(d, [...skippedIds]), { weight: skippedIds.size });
    // 8. missing (guarded)
    const missing = vanished.map((g) => g.id);
    const marked = state !== 'needs_attention' && !res.truncated ? missing.length : 0;
    if (marked) {
      await writer.submit((d) => repo.markMissing(d, missing, t), { weight: missing.length });
    }
    await writer.submit((d) => {
      const n = d.value("SELECT count(*) FROM files WHERE root_id = ? AND status IN ('ok', 'offline')", [row.id]) || 0;
      d.run('UPDATE roots SET state = ?, last_scan_at = ?, file_count = ? WHERE id = ?', [state, t, n, row.id]);
      persistAttention(d);
      repo.addActivity(d, 'scan_done', null, { rootId: row.id, added: added.length, changed: diff.changed.length, missing: marked, moved: moves.length });
    }, { urgent: true });
    if (changedIds.length && o.onFilesChanged) o.onFilesChanged(changedIds, 'content');
    rootsChanged();
    return { added: added.length, changed: changedIds.length, moved: moves.length, missing: marked, attention: state === 'needs_attention' };
  }

  async function fileForRel(row, rel) {
    return getFile({ root_id: row.id, root_kind: row.kind, rel_path: rel, name: baseName(rel) });
  }

  // ------------------------------------------------------------------ watching (Chromium)
  function watch(rootId, handle) {
    unwatch(rootId);
    const Obs = globalThis.FileSystemObserver;
    if (typeof Obs !== 'function' || !handle) return;
    try {
      let t = null;
      const obs = new Obs(() => { clearTimeout(t); t = setTimeout(() => scheduleScan(rootId, {}), 3000); });
      obs.observe(handle, { recursive: true }).catch(() => {});
      observers.set(rootId, obs);
    } catch { /* not supported for this handle */ }
  }
  function unwatch(rootId) {
    const obs = observers.get(rootId);
    if (obs) { try { obs.disconnect(); } catch { /* gone */ } observers.delete(rootId); }
  }

  /** Tab focus (§7.6): rescan live roots not scanned for web.rescanMinIntervalSec. */
  function onFocus() {
    const min = Number(K.web.rescanMinIntervalSec);
    const t = now();
    for (const r of db.all("SELECT id, last_scan_at, state FROM roots WHERE kind = 'handle'")) {
      if (r.state === 'scanning') continue;
      if (r.last_scan_at == null || t - r.last_scan_at >= min) scheduleScan(r.id, {});
    }
  }

  /** Leader start (§7.8): probe every handle root, rescan the readable ones; snapshot roots wait for a re-drop. */
  async function startup() {
    for (const r of db.all('SELECT id, kind, state FROM roots ORDER BY id')) {
      if (r.kind === 'handle') {
        const st = await probe(r.id);
        if (st !== 'ok') { if (r.state !== 'needs_permission') await setState(r.id, 'needs_permission'); continue; }
        watch(r.id, await getRootHandle(r.id));
        scheduleScan(r.id, {});
      } else if (r.kind === 'snapshot' && r.state === 'scanning') {
        await setState(r.id, 'ok');
      }
    }
    rootsChanged();
  }

  /**
   * quick_hash for rows that have none (new rows are inserted without reading them; §7.6 move pairing needs the
   * quick_hash of rows that later disappear). Names-only files are never read. Returns the number written.
   */
  async function backfillQuickHashes(limit = 100) {
    if (closed) return 0;
    // roots readable in this session: handle roots in state ok, snapshot roots whose File objects are live
    const live = db.all("SELECT id, kind FROM roots WHERE state = 'ok' ORDER BY id")
      .filter((r) => r.kind === 'handle' || (r.kind === 'snapshot' && isSnapshotLive(r.id))).map((r) => r.id);
    const key = live.join(',');
    if (key !== qh.rootsKey) { qh.rootsKey = key; qh.cursor = 0; }
    if (!live.length) return 0;
    const rows = db.all("SELECT f.id, f.root_id, f.rel_path, f.name, f.size, f.mtime, r.kind AS root_kind FROM files f " +
      "JOIN roots r ON r.id = f.root_id WHERE f.id > ? AND f.quick_hash IS NULL AND f.status = 'ok' AND f.sensitivity = 0 AND f.size > 0 " +
      `AND f.root_id IN (${live.map(() => '?').join(', ')}) ORDER BY f.id LIMIT ?`, [qh.cursor, ...live, limit]);
    // fewer rows than asked: this pass reached the end; the next call starts over from the first id
    const wrapped = rows.length < limit;
    const out = [];
    for (const r of rows) {
      if (closed) break;
      qh.cursor = r.id;
      try {
        const f = await getFile(r);
        if (f.size !== r.size) continue;
        out.push({ id: r.id, qh: await quickHash(f), size: r.size, mtime: r.mtime });
      } catch { /* unreadable now: passed over until the cursor comes round again; the next scan decides */ }
    }
    if (wrapped) qh.cursor = 0;
    if (!out.length) return 0;
    await writer.submit((d) => {
      for (const x of out) d.run('UPDATE files SET quick_hash = ? WHERE id = ? AND size = ? AND mtime = ? AND quick_hash IS NULL', [x.qh, x.id, x.size, x.mtime]);
    }, { weight: out.length });
    return out.length;
  }

  function close() {
    closed = true;
    queue.clear();
    for (const id of [...observers.keys()]) unwatch(id);
  }

  return { getRootHandle, getFile, listDir, isSnapshotLive, addRoot, removeRoot, reconnectRoot, rescan, setRootSettings,
    listRoots, toRoot, rootRow, probe, startup, onFocus, idle, hold, close, reconcile, backfillQuickHashes,
    scanning: () => [...scanning.entries()].map(([rootId, s]) => ({ rootId, found: s.found })) };
}
