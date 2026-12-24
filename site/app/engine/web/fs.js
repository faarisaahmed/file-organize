// Browser file access, scan and reconcile (docs/SPEC.md §7.6, §7.7, §10.5). Owner: P07.
// Lifted from docs/spikes/web-storage/site/fs.js (scan with bounded getFile() concurrency, diff by size+mtime,
// handles in IndexedDB) and extended with the v1 rules:
//   - Chromium: FileSystemDirectoryHandle roots (read access), stored in IndexedDB `sift` / `handles` (key = root id);
//     permission `prompt`/`denied` or NotFoundError on the root handle -> root `needs_permission` (never deletion).
//   - Safari/Firefox: snapshot roots from <input webkitdirectory> / drops; File objects live only in this page
//     session (kept here, keyed by root id); after a reload tasks wait as `needs_redrop`; a re-drop diffs by
//     (relPath, size, lastModified) and requeues them.
//   - exclusions through core/exclusions.js ScanFilter (as RootFilter: ignore files, virtualenvs, build folders; walk: scan.js); bundles
//     are one row and never walked; scan stops at web.maxFiles; more than scan.confirmFiles new files wait for the user's OK
//     (`needs_attention`, reason 'large_folder': scanPreview + acceptLarge); rootSkipSummary = what was skipped and why.
//   - moves: gone + new paths in the same pass are paired by (size, quick_hash) among rows already known gone;
//     the pair keeps its files.id. Unlistable subfolders keep their rows. Mass-missing guard: > massShare and
//     > massMin of a root's files vanished -> `needs_attention`, nothing marked until rescan({acceptMissing}). The same
//     share taken out by ignore files for the first time (`settled` in 'roots.scans') asks too: reason 'many_ignored'.
//   - overlapping handles (§7.6): inside an existing root -> E_CONFLICT inside_root, the same folder -> same_root,
//     a parent of existing roots absorbs them (ids kept, paths rewritten; their settings go on for their folder only).
import { ERR, SiftError } from '../contract.js';
import { classify as classifyType } from '../core/filetypes.js';
import { isIncluded } from '../core/exclusions.js';
import { quickHash } from '../core/sha256.js';
import { baseName, relFolder } from './writer.js';
import { childHandle } from './names.js';
import { organizePending } from './organize/executor.js';
import { RootFilter, SkipCounter, feedFolders, readable, relPathOf, walkFiles, walkHandle } from './scan.js';
import { isWindows, isCloudFolderName, WIN_MAX_PATH } from './platform.js';

export { relPathOf, walkFiles, walkHandle };

export const IDB_NAME = 'sift';
export const IDB_STORES = Object.freeze(['handles', 'backup']);
const HASH_CONCURRENCY = 8;
const GIT_READ = /^(?:(.+)\/)?\.git(\/HEAD|\/info\/exclude)?$/;     // [repository folder, file the scan reads]
const CHUNK = 200;
const COUNT_MAX_MS = 10000;
const MAX_EXCLUDES = 5000;            // the large-folder question lists every top-level folder: all may be unticked
const MAX_GLOBS = 500;
const MAX_GLOB_LEN = 4096;           // a whole relative path
// ignore files that were not written for Sift: the first time they would empty much of an index, the user is asked
const ASKED_REASONS = new Set(['gitignore', 'git-exclude', 'ignorefile']);
const NO_SKIPS = Object.freeze({ files: 0, folders: 0, uncounted: 0 });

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

/** fn over list, n at a time. */
async function pool(list, n, fn) {
  let i = 0;
  await Promise.all(Array.from({ length: Math.min(n, list.length) }, async () => { while (i < list.length) await fn(list[i++]); }));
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
  const confirmFiles = Number((K.scan && K.scan.confirmFiles) ?? 50000);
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
        if (row && row.state === 'needs_attention' && v && typeof v === 'object') attention.set(id, v.reason === 'large_folder' || v.reason === 'many_ignored' ? { reason: v.reason, files: Number(v.files) || 0 }
          : { vanished: Number(v.vanished) || 0, reason: String(v.reason || 'many_vanished') });
      }
    }
  } catch { /* fresh index */ }
  const persistAttention = (d) => repo.setSetting(d, 'roots.attention', Object.fromEntries(attention));
  // rootId -> the last scan: {scannedAt, tookMs, tally, filter, counter, summary, preview}. The last two are kept in the
  // internal setting 'roots.scans', so the review and a pending large-folder question survive a reload.
  const scans = new Map();
  for (const [k, v] of Object.entries(repo.getSetting(db, 'roots.scans', null) || {})) {
    if (v && v.summary && v.preview) scans.set(Number(k), v);
  }
  const persistScans = (d) => repo.setSetting(d, 'roots.scans', Object.fromEntries([...scans].map(([id, x]) => [id,
    { scannedAt: x.scannedAt, summary: x.summary, preview: x.preview, settled: Boolean(x.settled) }])));
  const langs = new Map();            // extension -> language, for the projects' language mix
  const langOf = (name) => {
    const i = name.lastIndexOf('.');
    if (i <= 0) return classifyType(name, null, shared).lang;
    const e = name.slice(i);
    if (!langs.has(e)) langs.set(e, classifyType(`x${e}`, null, shared).lang);
    return langs.get(e);
  };
  const scanning = new Map();         // rootId -> {found, tally}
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

  function storedSettings(row) {
    try { return JSON.parse(row.settings || '{}') || {}; } catch { return {}; }
  }

  /** The folder's rules (contract RootSettings). */
  function rootSettings(row) {
    const s = storedSettings(row);
    const list = (v) => (Array.isArray(v) ? v : []);
    return { exclude: list(s.exclude), namesOnly: list(s.namesOnly), include: list(s.include), respectGitignore: s.respectGitignore !== false };
  }

  /** Internal: sub-folders that were roots of their own with respectGitignore off (scan.js RootFilter). */
  function ignoreOff(row) {
    const s = storedSettings(row);
    return s.respectGitignore !== false && Array.isArray(s.gitignoreOff) ? s.gitignoreOff : [];
  }
  const settingsDoc = (s, off, accept) => JSON.stringify({ ...s, ...(off.length && s.respectGitignore ? { gitignoreOff: off } : {}), ...(accept ? { acceptLarge: true } : {}) });

  const filterOf = (row) => new RootFilter({ ...rootSettings(row), gitignoreOff: ignoreOff(row), ...(windows ? { windows: true } : {}) }, sensitiveDefaults(), { rootName: row.name, noReads: windows });

  /** The user agreed to index this folder however large it is. */
  const acceptedLarge = (row) => storedSettings(row).acceptLarge === true;
  const isLargePending = (id) => (attention.get(id) || {}).reason === 'large_folder';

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
      volumeName: row.volume_name ?? null, attention: attention.get(row.id) || null, settings: rootSettings(row),
      skipped: scans.has(row.id) ? scans.get(row.id).summary.skipped : null };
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

  /** Probe a handle root: 'ok' | 'needs_permission' (prompt/denied or NotFoundError on the root itself). */
  async function probe(rootId) {
    return (await readable(await getRootHandle(rootId))) ? 'ok' : 'needs_permission';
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

  /** The code projects the last scan found in a folder (contract CodeProject); null before the first one. */
  const projects = (rootId) => { const s = scans.get(Number(rootId)); return s ? s.summary.projects || [] : null; };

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
    // the scan's rules, read from the disk for this folder; the virtualenvs in it (known by what they hold) from the last scan
    const filter = filterOf(row);
    await feedFolders(h, filter, rel);
    const last = (scans.get(row.id) || {}).filter;
    const skipped = (r) => filter.classify(r, true)[0] === 'skip' || Boolean(last && last.marked.has(r) && !isIncluded(r, rootSettings(row)));
    try {
      for await (const [rawName, child] of dir.entries()) {
        if (child.kind !== 'directory') continue;
        const name = nfc(rawName);
        const r = rel ? `${rel}/${name}` : name;
        if (skipped(r) || deps.isBundle(name)) continue;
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

  /** What an absorbed folder was told goes on for that folder only ("index it however large" does not). */
  async function carrySettings(newId, absorb) {
    const out = { ...rootSettings(rootRow(newId)) };   // (names only, for a folder of online storage)
    const off = [];
    for (const { rootId, prefix } of absorb) {
      const row = rootRow(rootId);
      const old = rootSettings(row);
      off.push(...(old.respectGitignore ? ignoreOff(row).map((p) => `${prefix}/${p}`) : [prefix]));
      for (const k of ['exclude', 'namesOnly', 'include']) {
        for (const glob of old[k]) {
          const g = glob.replace(/^\/+|\/+$/g, '');
          const one = g.includes('/') || (k === 'include' && glob.trim().startsWith('/'));   // '/data' as an include is one path
          out[k].push(one ? `${prefix}/${g}` : `${prefix}/**/${g}`);
        }
      }
    }
    await writer.submit((d) => d.run('UPDATE roots SET settings = ? WHERE id = ?', [settingsDoc(out, off, false), newId]), { urgent: true });
  }

  async function absorbRoots(newId, newName, absorb) {
    await carrySettings(newId, absorb);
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
      queue.delete(rootId);
      attention.delete(rootId);
      scans.delete(rootId);
      await writer.submit((d) => { d.run('DELETE FROM roots WHERE id = ?', [rootId]); persistAttention(d); persistScans(d); }, { urgent: true });
      handles.delete(rootId);
      unwatch(rootId);
      if (o.clearNotice) o.clearNotice(cloudId(rootId));
      try { await idb.delete('handles', rootId); } catch { /* gone */ }
    }
  }

  async function removeRoot(rootId) {
    const row = rootRow(rootId);
    queue.delete(row.id);
    const ids = db.all('SELECT id FROM files WHERE root_id = ?', [row.id]).map((r) => r.id);
    if (o.scheduler) o.scheduler.cancelFiles(ids);
    attention.delete(row.id);
    scans.delete(row.id);
    await writer.submit((d) => {
      repo.deleteFiles(d, ids);
      d.run('DELETE FROM roots WHERE id = ?', [row.id]);
      persistAttention(d);
      persistScans(d);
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

  /** s: any of exclude, namesOnly, include (globs), respectGitignore, acceptLarge (contract RootSettings). */
  async function setRootSettings(rootId, s) {
    const row = rootRow(rootId);
    const cur = rootSettings(row);
    const patch = s || {};
    const clean = (k) => {
      const v = patch[k];
      if (v == null) return cur[k];
      if (!Array.isArray(v) || v.some((x) => typeof x !== 'string' || !x.trim() || x.length > MAX_GLOB_LEN)
        || v.length > (k === 'exclude' ? MAX_EXCLUDES : MAX_GLOBS)) {
        throw new SiftError(ERR.BAD_REQUEST, 'exclude / namesOnly / include must be lists of folder patterns');
      }
      return v.map(nfc);                 // not trimmed: a folder name may start or end with a space
    };
    for (const k of ['respectGitignore', 'acceptLarge']) {
      if (patch[k] != null && typeof patch[k] !== 'boolean') throw new SiftError(ERR.BAD_REQUEST, `${k} must be true or false`);
    }
    const next = { exclude: clean('exclude'), namesOnly: clean('namesOnly'), include: clean('include'),
      respectGitignore: patch.respectGitignore ?? cur.respectGitignore };
    const accept = patch.acceptLarge ?? acceptedLarge(row);
    const answered = accept && isLargePending(row.id);
    if (answered) attention.delete(row.id);
    // files the text stage left out as generated, now asked for by name: read them after all. And the other way round:
    // files no longer asked for by name are looked at again (generated ones lose their text)
    const textRows = (where) => db.all("SELECT f.id, f.rel_path FROM tasks t JOIN files f ON f.id = t.file_id WHERE f.root_id = ? " +
      `AND f.sensitivity = 0 AND t.stage = 'text' AND ${where}`, [row.id]);
    const again = next.include.length ? textRows("t.state = 4 AND t.error IN ('generated', 'longline')")
      .filter((f) => isIncluded(f.rel_path, next)) : [];
    if (cur.include.some((g) => !next.include.includes(g))) {
      again.push(...textRows("t.state = 2 AND f.kind IN ('code', 'text')").filter((f) => isIncluded(f.rel_path, cur) && !isIncluded(f.rel_path, next)));
    }
    await writer.submit((d) => {
      // (a new respectGitignore answers for the whole folder)
      d.run('UPDATE roots SET settings = ? WHERE id = ?', [settingsDoc(next, next.respectGitignore === cur.respectGitignore ? ignoreOff(row) : [], accept), row.id]);
      if (answered) d.run("UPDATE roots SET state = 'scanning' WHERE id = ?", [row.id]);
      persistAttention(d);
      for (const f of again) repo.enqueue(d, f.id, { text: Number(K.priorities.metaText) }, null, { reset: true });
    }, { urgent: true });
    if (readsAll(next) && o.clearNotice) o.clearNotice(cloudId(row.id));
    rootsChanged();
    scheduleScan(row.id, {});              // re-evaluates exclusions
    return toRoot(rootRow(row.id));
  }

  // ------------------------------------------------------------------ scan / reconcile
  function scheduleScan(rootId, opts) {
    const prev = queue.get(rootId) || {};
    const either = (k) => Boolean(prev[k] || (opts && opts[k]));
    queue.set(rootId, { acceptMissing: either('acceptMissing'), acceptIgnored: either('acceptIgnored') });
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
      if (opts && opts.acceptLarge && rootId != null) { await setRootSettings(id, { acceptLarge: true }); continue; }
      // the answer is to the question that is open: files that vanished meanwhile are asked about on their own
      const ignored = Boolean(opts && opts.acceptMissing) && (attention.get(id) || {}).reason === 'many_ignored';
      if (opts && opts.acceptMissing && !isLargePending(id)) attention.delete(id);
      scheduleScan(id, ignored ? { acceptIgnored: true } : opts || {});
    }
  }

  async function scanNow(rootId, opts) {
    let row;
    try { row = rootRow(rootId); } catch { return; }
    const maxFiles = Number(K.web.maxFiles);
    const warnFiles = Number(K.web.warnFiles);
    const others = db.value("SELECT count(*) FROM files WHERE root_id <> ? AND status IN ('ok', 'offline')", [row.id]) || 0;
    // only files the index does not have count for the large-folder question (contract.js Root.attention)
    const accepted = acceptedLarge(row);
    const known = accepted ? null : new Set(db.all("SELECT rel_path FROM files WHERE root_id = ? AND status IN ('ok', 'offline')", [row.id]).map((r) => r.rel_path));
    const walkOpts = { filter: filterOf(row), langOf, followsLinks: windows,
      maxFiles: Math.max(0, maxFiles - others), confirmOver: accepted ? Infinity : confirmFiles, known,
      onProgress: (n, tally) => { scanning.set(row.id, { found: n, tally }); progress(); } };
    const started = Date.now();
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
        res = await walkFiles(m.__list.files, m.__list.paths, walkOpts);
      } else return;
      if (holds.has(row.id)) {
        // an organize batch started while this walk ran: its listing is mid-batch, never diff it; scan again after
        scheduleScan(row.id, opts || {});
        await setState(row.id, row.state === 'scanning' ? 'ok' : row.state).catch(() => {});
        return;
      }
      if (!rootExists(row.id)) return;                      // removed while the walk ran
      noteScan(row, res, Date.now() - started);
      res.room = walkOpts.maxFiles;
      if (res.confirm) {
        // far more files than anyone picks on purpose: show what is in there, index nothing before the OK
        attention.set(row.id, { reason: 'large_folder', files: res.total });
        await writer.submit((d) => { d.run("UPDATE roots SET state = 'needs_attention' WHERE id = ?", [row.id]); persistAttention(d); persistScans(d); }, { urgent: true });
        rootsChanged();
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

  /** Remember what the walk kept and skipped (files inside skipped folders: counts of the scan before, if any). */
  function noteScan(row, res, tookMs) {
    const prev = scans.get(row.id);
    if (prev && prev.tally) res.tally.adoptCounts(prev.tally);
    const h = row.kind === 'handle' ? handles.get(row.id) : null;
    scans.set(row.id, { settled: Boolean(prev && prev.settled), scannedAt: now(), endedAt: Date.now(), tookMs, tally: res.tally, filter: res.filter,
      counter: h ? new SkipCounter(h, res.tally, { followsLinks: windows }) : null, counting: null, summary: res.tally.summary(res.filter), preview: res.tally.preview(res.filter) });
  }

  /** Count files in skipped folders for `ms`; s.stuck: what is left cannot be counted now. */
  async function countSkipped(row, s, ms) {
    s.counting ||= s.counter.run(ms).then((ok) => { s.stuck = !ok || !s.counter.more; }).finally(() => { s.counting = null; });
    await s.counting;
    s.summary = s.tally.summary(s.filter);
    s.preview.skipped = s.summary.skipped;
    const left = s.summary.skipped.uncounted;
    if ((!left || s.stuck) && s.savedLeft !== left && !closed && scans.get(row.id) === s) {
      s.savedLeft = left;
      await writer.submit((d) => persistScans(d));
      rootsChanged();
    }
  }

  /** Walk again only to know what is skipped (no file is read, nothing is indexed): the stored report has no counter. */
  async function listAgain(row, s) {
    const h = await getRootHandle(row.id);
    s.stuck = !(await readable(h));
    if (s.stuck) return;
    let res;
    try { res = await walkHandle(h, { filter: filterOf(row), langOf, followsLinks: windows, maxFiles: Infinity, confirmOver: 0 }); } catch { s.stuck = true; return; }
    if (closed || scans.get(row.id) !== s) return;           // a scan came first
    Object.assign(s, { tally: res.tally, filter: res.filter, counter: new SkipCounter(h, res.tally, { followsLinks: windows }),
      summary: res.tally.summary(res.filter), preview: res.tally.preview(res.filter) });
  }

  /** rootSkipSummary(rootId, {countMs}) -> SkipSummary (contract.js). */
  async function rootSkipSummary(rootId, opts = {}) {
    const row = rootRow(rootId);
    const ms = Math.max(0, Math.min(COUNT_MAX_MS, Number(opts && opts.countMs) || 0));
    if (ms && scans.has(row.id) && scans.get(row.id).summary.skipped.uncounted) {
      const waiting = scanning.has(row.id) || queue.has(row.id);
      const pause = (n) => new Promise((r) => { setTimeout(r, n); });
      const s = scans.get(row.id);
      if (s.counter) await countSkipped(row, s, ms);
      else if (waiting) await pause(Math.min(ms, 250));      // the scan that is coming brings a counter
      else {
        // from before a reload, and nothing scans it now (an open large-folder question): list it again, index nothing
        s.listing ||= listAgain(row, s).finally(() => { s.listing = null; });
        await Promise.race([s.listing, pause(ms)]);
      }
    }
    const s = scans.get(row.id);
    return { rootId: row.id, scannedAt: s ? s.scannedAt : null, respectGitignore: rootSettings(row).respectGitignore,
      included: { files: 0, namesOnly: 0 }, skipped: { ...NO_SKIPS }, byReason: [], topSkipped: [], topIncluded: [], projects: [],
      ...(s ? s.summary : {}), canCount: !(s && s.stuck && s.summary.skipped.uncounted) };
  }

  /** scanPreview(rootId) -> ScanPreview (contract.js). */
  function scanPreview(rootId) {
    const row = rootRow(rootId);
    const s = scans.get(row.id);
    const others = db.value("SELECT count(*) FROM files WHERE root_id <> ? AND status IN ('ok', 'offline')", [row.id]) || 0;
    return { rootId: row.id, needsConfirm: isLargePending(row.id), scannedAt: s ? s.scannedAt : null, threshold: confirmFiles,
      maxFiles: Math.max(0, Number(K.web.maxFiles) - others), files: 0, looseFiles: 0, skipped: { ...NO_SKIPS }, folders: [],
      ...(s ? s.preview : {}) };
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
    const reread = new Set();                // rows whose content changed (not only the time): their text is read again
    // rows now excluded by the (possibly edited) rules and ignore files are deleted, not "vanished". The walk's filter
    // is exact only where it listed the folders; elsewhere (a removed folder) just the rules that need no listing count
    const filter = res.filter || filterOf(row);
    const found = new Set(res.files.map((f) => f.rel));
    const okCount = known.filter((k) => k.status === 'ok').length;
    const share = Number(K.missing.massShare);
    const massMin = Number(K.missing.massMin);
    const skippedIds = new Set();
    const ignored = [];
    for (const k of known) {
      const why = k.status === 'trashed' || found.has(k.rel_path) ? null : filter.skipReason(k.rel_path, false);
      if (why) skippedIds.add(k.id);
      if (k.status === 'ok' && ASKED_REASONS.has(why)) ignored.push(k.id);
    }
    // the first time ignore files would take a large part of the index out, those rows stay until the user answers
    const last = scans.get(row.id);
    const kept = new Set(last && !last.settled && !opts.acceptIgnored && ignored.length > share * okCount && ignored.length > massMin ? ignored : []);
    for (const id of kept) skippedIds.delete(id);
    if (last && !kept.size) last.settled = true;
    // 1. moves: pair new paths with gone rows by (size, quick_hash) among rows already known gone
    const goneBySize = new Map();
    // (a truncated walk did not see every file, so a "gone" row may just lie past web.maxFiles: no pairing then)
    for (const g of res.truncated ? [] : diff.gone) if (g.quick_hash && g.size > 0 && !skippedIds.has(g.id) && !kept.has(g.id)) {
      if (!goneBySize.has(g.size)) goneBySize.set(g.size, []);
      goneBySize.get(g.size).push(g);
    }
    const moves = [];
    let added = [];
    for (const f of diff.added) {
      const cands = goneBySize.get(f.size);
      if (cands && cands.length && !f.bundle && !(windows && filter.namesAll(f.rel))) {
        let qh = null;
        try { qh = await quickHash(f.file || (await fileForRel(row, f.rel))); } catch { qh = null; }
        f.quick_hash = qh;
        const i = qh ? cands.findIndex((g) => g.quick_hash === qh) : -1;
        if (i >= 0) { moves.push({ g: cands[i], f }); cands.splice(i, 1); continue; }
      }
      added.push(f);
    }
    // a file moved onto a path that has a row already: a gone row of the same size, content and time (no inode here). When
    // the file of that path was gone before, the moved file's row takes the path over; when it was there until now, the
    // path keeps its row (a save by rename looks the same) and gets the tags of the file that came, whose row goes. As on the Mac
    // (reconcile.py _moved_onto).
    const adopted = [];
    const gave = new Set();                  // rows whose path was taken over
    for (const c of diff.changed) {
      const { row: k, f } = c;
      const cands = k.status === 'trashed' || f.bundle || f.sens ? [] : (goneBySize.get(f.size) || []).filter((g) => Math.abs(Number(g.mtime) - Number(f.mtime)) <= 0.0015);
      if (!cands.length) continue;
      let qh = null;
      try { qh = await quickHash(f.file || (await fileForRel(row, f.rel))); } catch { continue; }
      const g = qh === k.quick_hash && Number(k.size) === Number(f.size) ? null : cands.find((x) => x.quick_hash === qh);
      if (!g) continue;
      const all = goneBySize.get(f.size);
      all.splice(all.indexOf(g), 1);
      if (k.status === 'missing') { moves.push({ g, f, old: k.id }); gave.add(k.id); } else adopted.push({ g, k });
    }
    if (gave.size) for (const what of ['changed', 'sensChanged', 'reappeared']) diff[what] = diff[what].filter((c) => !gave.has(c.row.id));
    const movedIds = new Set([...moves, ...adopted].map((m) => m.g.id));
    const vanished = diff.gone.filter((g) => !movedIds.has(g.id) && !skippedIds.has(g.id) && !kept.has(g.id));
    // 2. mass-missing guard
    // a truncated walk may see other files than the one before it: the rows it did not see stay, so they count too
    if (res.truncated && res.room != null) added = added.slice(0, Math.max(0, res.room - (okCount - skippedIds.size)));
    // a walk truncated at web.maxFiles did not see every file: nothing is known to have vanished (and nothing is marked)
    const mass = !res.truncated && !opts.acceptMissing && vanished.length > share * okCount && vanished.length > massMin;
    let state = 'ok';
    if (kept.size) { state = 'needs_attention'; attention.set(row.id, { reason: 'many_ignored', files: kept.size }); }   // one question at a time
    else if (mass) { state = 'needs_attention'; attention.set(row.id, { vanished: vanished.length, reason: 'many_vanished' }); }
    else attention.delete(row.id);

    const inChunks = async (list, fn) => {
      for (let i = 0; i < list.length; i += CHUNK) {
        const part = list.slice(i, i + CHUNK);
        await writer.submit((d) => { for (const x of part) fn(d, x); }, { weight: part.length });
      }
    };
    await inChunks(moves, (d, m) => {
      if (m.old != null) { organizePending({ repo, now }, d, m.old, null, null); repo.deleteFiles(d, [m.old]); }
      repo.moveFileRow(d, m.g.id, row.id, m.f.rel, `/${row.name}/${m.f.rel}`);
      d.run('UPDATE files SET mtime = ? WHERE id = ?', [m.f.mtime, m.g.id]);
    });
    await inChunks(adopted, (d, { g, k }) => { repo.addUserData(d, g.id, k.id); repo.deleteFiles(d, [g.id]); });
    // 3. new files: rows + meta (names-only: no content tasks); hash for size collisions
    const sizes = new Map();
    for (let i = 0; i < added.length; i += CHUNK) {
      const part = added.slice(i, i + CHUNK);
      await writer.submit((d) => {
        for (const f of part) {
          const rec = rowRecord(row, f, row.name);
          if (f.quick_hash) rec.quick_hash = f.quick_hash;
          const id = repo.upsertFile(d, rec);
          if (f.sens || f.bundle) continue;
          repo.enqueue(d, id, { meta: prio });
          if (f.size > 0) sizes.set(f.size, id);
        }
      }, { weight: part.length });
    }
    // hashes for size collisions: one enqueueHashes() per size covers every file of that size. A scan that was cut short
    // before this point (the root is still 'scanning' at the next start) left rows without: then every size of the root
    if (row.state === 'scanning' && known.length) {
      for (const r of db.all("SELECT size, max(id) AS id FROM files WHERE root_id = ? AND status = 'ok' AND sensitivity = 0 AND size > 0 GROUP BY size", [row.id])) sizes.set(r.size, r.id);
    }
    await inChunks([...sizes.values()], (d, id) => repo.enqueueHashes(d, id));
    // 4. changed files: same size + quick_hash -> mtime only; else content changed -> tasks reset
    const changed = diff.changed.filter((c) => c.row.status !== 'trashed');
    for (let i = 0; i < changed.length; i += CHUNK) {
      const part = changed.slice(i, i + CHUNK);
      await pool(part.filter(({ f }) => !f.bundle && !f.sens), HASH_CONCURRENCY, async (c) => {
        try { c.qh = await quickHash(c.f.file || (await fileForRel(row, c.f.rel))); } catch { c.qh = null; }
      });
      await writer.submit((d) => {
        for (const { row: k, f, qh = null } of part) {
          if (qh && k.quick_hash && qh === k.quick_hash && Number(k.size) === Number(f.size)) {
            d.run("UPDATE files SET mtime = ?, status = 'ok', missing_since = NULL WHERE id = ?", [f.mtime, k.id]);
            repo.setFlags(d, k.id);
            continue;
          }
          repo.upsertFile(d, { root_id: row.id, rel_path: f.rel, size: f.size, mtime: f.mtime, quick_hash: qh, content_hash: null, status: 'ok', missing_since: null });
          d.run("DELETE FROM tasks WHERE file_id = ? AND stage <> 'meta'", [k.id]);
          reread.add(k.id);
          if (!f.sens) { repo.enqueue(d, k.id, { meta: prio }, null, { reset: true }); repo.enqueueHashes(d, k.id); }
          changedIds.push(k.id);
        }
      }, { weight: part.length });
    }
    // 5. names-only rule changes (exclusion settings edited). A file kept private for its content (§7.7) matches no rule:
    // it was read (files under a rule have no tasks) and stays so until its content changes; a new time alone is not that
    const byContent = (k) => Number(k.sensitivity) === 1 && !reread.has(k.id)
      && Boolean(db.get('SELECT 1 AS x FROM tasks WHERE file_id = ? AND state = 2', [k.id]));
    await inChunks(diff.sensChanged.filter(({ row: k, f }) => f.sens || !byContent(k)), (d, { row: k, f }) => {
      d.run('UPDATE files SET sensitivity = ? WHERE id = ?', [f.sens, k.id]);
      if (f.sens) {
        d.run("UPDATE doc_text SET symbols = '', meta = '', content = '', ocr = '', transcript = '' WHERE file_id = ?", [k.id]);
        d.run('DELETE FROM segments WHERE file_id = ?', [k.id]);
        d.run('DELETE FROM tasks WHERE file_id = ?', [k.id]);
        repo.setFlags(d, k.id);
      } else { repo.enqueue(d, k.id, { meta: prio }, null, { reset: true }); repo.enqueueHashes(d, k.id); }
      changedIds.push(k.id);
    });
    // 6. reappeared rows
    const changedRows = new Set(diff.changed.map((c) => c.row.id));
    const back = diff.reappeared.filter((x) => !changedRows.has(x.row.id)).map((x) => x.row.id);
    if (back.length) {
      await writer.submit((d) => { for (const id of back) { d.run("UPDATE files SET status = 'ok', missing_since = NULL WHERE id = ?", [id]); repo.setFlags(d, id); } });
    }
    // 7. rows excluded by the rules: never indexed -> deleted; tags and stars wait in import.pending, so including the
    // folder again brings them back
    const dropped = [...skippedIds];
    for (let i = 0; i < dropped.length; i += CHUNK) {
      const part = dropped.slice(i, i + CHUNK);
      await writer.submit((d) => {
        for (const f of d.all('SELECT id, rel_path FROM files f WHERE id IN (' + part.map(() => '?').join(', ') + ') AND (favorite = 1 ' +
          'OR EXISTS (SELECT 1 FROM file_tags t WHERE t.file_id = f.id))', part)) organizePending({ repo, now }, d, f.id, row.name, f.rel_path);
        repo.deleteFiles(d, part);
      }, { weight: part.length });
    }
    // 8. missing (guarded)
    const missing = vanished.map((g) => g.id);
    const marked = !mass && !res.truncated ? missing.length : 0;
    if (marked) {
      await writer.submit((d) => repo.markMissing(d, missing, t), { weight: missing.length });
    }
    await writer.submit((d) => {
      const n = d.value("SELECT count(*) FROM files WHERE root_id = ? AND status IN ('ok', 'offline')", [row.id]) || 0;
      d.run('UPDATE roots SET state = ?, last_scan_at = ?, file_count = ? WHERE id = ?', [state, t, n, row.id]);
      persistAttention(d);
      persistScans(d);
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
      const obs = new Obs((records) => {
        const s = scans.get(rootId);
        if (isLargePending(rootId) || (s && s.filter && records && records.length && records.every((r) => isNoise(s.filter, r)))) return;
        clearTimeout(t);
        // a big folder is not walked back to back while a build runs in it: at most a fifth of the time goes to scans
        t = setTimeout(() => scheduleScan(rootId, {}), Math.max(3000, s && s.tookMs ? s.endedAt + 4 * s.tookMs - Date.now() : 0));
      });
      obs.observe(handle, { recursive: true }).catch(() => {});
      observers.set(rootId, obs);
    } catch { /* not supported for this handle */ }
  }
  /** A FileSystemObserver record about something the scan skips anyway (node_modules, target/, most of .git ...). */
  function isNoise(filter, r) {
    if (!['appeared', 'disappeared', 'modified', 'moved'].includes(r.type)) return false;
    const skip = (parts) => {
      if (!Array.isArray(parts) || !parts.length) return false;
      const rel = parts.map(nfc).join('/');
      // the branch and the exclude file of a repository the scan walks are read by it, like the .git folder itself
      const git = GIT_READ.exec(rel);
      if (git && (git[2] || r.type !== 'modified') && (!git[1] || filter.classify(git[1], true)[0] !== 'skip')) return false;
      return filter.classify(rel, false)[0] === 'skip';
    };
    return skip(r.relativePathComponents) && (r.type !== 'moved' || skip(r.relativePathMovedFrom));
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
      if (r.state === 'scanning' || isLargePending(r.id)) continue;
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
        if (!isLargePending(r.id)) scheduleScan(r.id, {});    // still waiting for the user's answer: the preview is stored
      } else if (r.kind === 'snapshot' && (r.state === 'scanning' || isLargePending(r.id))) {
        attention.delete(r.id);                               // its files are gone with the page: asked again on the re-drop
        await setState(r.id, 'ok');
      }
    }
    rootsChanged();
  }

  /**
   * quick_hash for rows that have none (new rows are inserted without reading them; §7.6 move pairing needs the
   * quick_hash of rows that later disappear). Files under a names-only rule are never read; one kept private
   * for its content was read already, and needs the hash so that a new time alone does not reopen it. Returns the number written.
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
      "JOIN roots r ON r.id = f.root_id WHERE f.id > ? AND f.quick_hash IS NULL AND f.status = 'ok' AND f.size > 0 AND (f.sensitivity = 0 " +
      "OR (f.sensitivity = 1 AND EXISTS (SELECT 1 FROM tasks t WHERE t.file_id = f.id AND t.state = 2))) " +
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

  return { getRootHandle, getFile, listDir, projects, isSnapshotLive, addRoot, removeRoot, reconnectRoot, rescan, setRootSettings,
    listRoots, toRoot, rootRow, probe, startup, onFocus, idle, hold, close, reconcile, backfillQuickHashes,
    rootSkipSummary, scanPreview, settingsOf: (rootId) => rootSettings(rootRow(rootId)),
    scanning: () => [...scanning.entries()].map(([rootId, s]) => ({ rootId, found: s.found, ...(s.tally ? { skipped: s.tally.skipped(),
      byReason: Object.fromEntries(s.tally.byReason().map(({ reason, ...n }) => [reason, n])) } : {}) })) };
}
