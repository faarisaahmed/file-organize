// Sift browser engine: file access layer (spike - written to be lifted).
// Three ways to get at the user's files, best first:
//   A. File System Access API  (Chromium desktop): showDirectoryPicker() / drag-drop getAsFileSystemHandle()
//        -> a FileSystemDirectoryHandle we can re-scan, persist in IndexedDB, and (with readwrite) organize.
//   B. <input type=file webkitdirectory>  (all desktop browsers; Android Chrome; not iOS Safari)
//   C. drag-drop webkitGetAsEntry()       (all desktop browsers)
//        -> a one-off, READ-ONLY snapshot of File objects. Nothing survives a reload.

// ---------------------------------------------------------------- A. handles
export const hasFsAccess = typeof self.showDirectoryPicker === 'function';

// Recursive scan. Yields nothing; fills `out` with { path, name, size, mtime, handle } and returns counts.
// getFile() is one IPC per file, so run them with bounded concurrency. `skip` prunes folders (e.g. the trash).
export async function scanHandle(root, { meta = true, concurrency = 32, skip = n => n === '_Sift Trash' || n === 'node_modules' || n === '.git', onProgress } = {}) {
  const out = []; let dirs = 0; const pending = new Set();
  async function walk(dir, prefix) {
    dirs++;
    for await (const [name, h] of dir.entries()) {
      if (h.kind === 'directory') { if (!skip(name)) await walk(h, prefix + name + '/'); continue; }
      const rec = { path: prefix + name, name, handle: h, parent: dir };
      out.push(rec);
      if (meta) {
        const p = h.getFile().then(f => { rec.size = f.size; rec.mtime = f.lastModified; rec.type = f.type; }, e => { rec.error = e.name; }).finally(() => pending.delete(p));
        pending.add(p);
        if (pending.size >= concurrency) await Promise.race(pending);
      }
      if (onProgress && out.length % 1000 === 0) onProgress(out.length);
    }
  }
  await walk(root, '');
  await Promise.all(pending);
  return { files: out, dirs };
}
// Change detection on revisit: compare against what the index knows (path -> [size, mtime]).
export function diffScan(known, files) {
  const seen = new Set(), added = [], changed = [];
  for (const f of files) { seen.add(f.path); const k = known.get(f.path); if (!k) added.push(f.path); else if (k[0] !== f.size || k[1] !== f.mtime) changed.push(f.path); }
  const removed = []; for (const p of known.keys()) if (!seen.has(p)) removed.push(p);
  return { added, changed, removed };
}

// Persist handles between visits. Handles are structured-cloneable -> IndexedDB (NOT localStorage, NOT SQLite).
const idb = () => new Promise((res, rej) => { const r = indexedDB.open('sift-handles', 1); r.onupgradeneeded = () => r.result.createObjectStore('roots'); r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });
export async function saveRoot(key, handle) { const d = await idb(); await new Promise((res, rej) => { const t = d.transaction('roots', 'readwrite'); t.objectStore('roots').put(handle, key); t.oncomplete = res; t.onerror = () => rej(t.error); }); d.close(); }
export async function loadRoot(key) { const d = await idb(); const v = await new Promise((res, rej) => { const r = d.transaction('roots').objectStore('roots').get(key); r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); }); d.close(); return v; }
// On the next visit the stored handle is usually back to 'prompt': call this from a click handler.
export async function ensurePermission(handle, mode = 'read') {
  if (await handle.queryPermission({ mode }) === 'granted') return 'granted';
  return handle.requestPermission({ mode });            // needs a user gesture; shows the browser's own prompt
}

// ---------------------------------------------------------------- organize (needs mode: 'readwrite')
async function dirFor(root, relDir, create) {
  let d = root; for (const part of relDir.split('/').filter(Boolean)) d = await d.getDirectoryHandle(part, { create }); return d;
}
const split = p => { const i = p.lastIndexOf('/'); return [i < 0 ? '' : p.slice(0, i), p.slice(i + 1)]; };
async function exists(dir, name) { try { await dir.getFileHandle(name); return true; } catch (e) { if (e.name === 'NotFoundError') return false; if (e.name === 'TypeMismatchError') return true; throw e; } }
async function freeName(dir, name) {            // never overwrite: "a.txt" -> "a (2).txt"
  if (!await exists(dir, name)) return name;
  const dot = name.lastIndexOf('.'), stem = dot > 0 ? name.slice(0, dot) : name, ext = dot > 0 ? name.slice(dot) : '';
  for (let i = 2; ; i++) { const n = `${stem} (${i})${ext}`; if (!await exists(dir, n)) return n; }
}
// Move/rename ONE FILE inside the granted root. Returns the new relative path and which method was used.
// FileSystemFileHandle.move() is atomic where the browser supports it for local files; the fallback is
// copy -> verify size -> delete, which is not atomic and loses the modification time.
export async function moveFile(root, fromPath, toPath, { forceCopy = false } = {}) {
  const [fromDir, fromName] = split(fromPath), [toDir, wantName] = split(toPath);
  const src = await dirFor(root, fromDir, false), dst = await dirFor(root, toDir, true);
  const h = await src.getFileHandle(fromName);
  const name = await freeName(dst, wantName);
  let method = 'move()';
  try {
    if (forceCopy || typeof h.move !== 'function') throw new Error('no move()');
    if (await src.isSameEntry(dst)) await h.move(name); else await h.move(dst, name);
  } catch (e) {
    method = 'copy+delete (' + (e.name || '') + ' ' + e.message + ')';
    const file = await h.getFile();
    const w = await (await dst.getFileHandle(name, { create: true })).createWritable();
    await file.stream().pipeTo(w);                                   // streams; closes the writable
    const copied = await (await dst.getFileHandle(name)).getFile();
    if (copied.size !== file.size) { await dst.removeEntry(name); throw new Error('copy verification failed'); }
    await src.removeEntry(fromName);
  }
  return { path: (toDir ? toDir + '/' : '') + name, method };
}
// "Delete" = move into a visible trash folder inside the root, keeping the relative path, so the user can
// always get the file back with Finder/Explorer even if Sift's own data is gone. Returns an undo record.
export const TRASH = '_Sift Trash';
export async function trashFile(root, path, batchId = new Date().toISOString().replace(/[:.]/g, '-')) {
  const r = await moveFile(root, path, `${TRASH}/${batchId}/${path}`);
  return { op: 'trash', from: path, to: r.path, method: r.method };
}
export async function undo(root, rec) { return moveFile(root, rec.to, rec.from); }
// Really free the space (only ever called from an explicit "Empty trash" confirmation).
export async function emptyTrash(root) { try { await root.removeEntry(TRASH, { recursive: true }); return true; } catch (e) { if (e.name === 'NotFoundError') return false; throw e; } }

// ---------------------------------------------------------------- B/C. fallbacks (read-only snapshots)
// <input type=file webkitdirectory multiple>: File objects with webkitRelativePath.
export function filesFromInput(input) {
  return Array.from(input.files, f => ({ path: f.webkitRelativePath || f.name, name: f.name, size: f.size, mtime: f.lastModified, file: f }));
}
// Drag-drop: prefer real handles (Chromium), else the legacy Entry API (Firefox/Safari).
export async function fromDrop(dataTransfer) {
  const items = Array.from(dataTransfer.items).filter(i => i.kind === 'file');
  if (items[0] && 'getAsFileSystemHandle' in items[0]) return { kind: 'handles', handles: await Promise.all(items.map(i => i.getAsFileSystemHandle())) };
  const entries = items.map(i => i.webkitGetAsEntry()).filter(Boolean);       // must be read synchronously in the event
  const out = [];
  const readAll = dir => new Promise((res, rej) => { const rd = dir.createReader(), all = []; const next = () => rd.readEntries(b => b.length ? (all.push(...b), next()) : res(all), rej); next(); });  // readEntries returns <=100 at a time
  async function walk(e, prefix) {
    if (e.isFile) { const f = await new Promise((res, rej) => e.file(res, rej)); out.push({ path: prefix + e.name, name: e.name, size: f.size, mtime: f.lastModified, file: f }); }
    else for (const c of await readAll(e)) await walk(c, prefix + e.name + '/');
  }
  for (const e of entries) await walk(e, '');
  return { kind: 'files', files: out };
}
// Without handles the File objects die with the page, so anything we want to preview later (or re-index)
// has to be COPIED into OPFS. Returns bytes written.
export async function copyIntoOpfs(files, dirName = 'sift-files') {
  const root = await (await navigator.storage.getDirectory()).getDirectoryHandle(dirName, { create: true });
  let bytes = 0;
  for (const f of files) {
    let d = root; const parts = f.path.split('/'); const name = parts.pop();
    for (const p of parts) d = await d.getDirectoryHandle(p, { create: true });
    const w = await (await d.getFileHandle(name, { create: true })).createWritable();     // Safari has NO createWritable(): use opfs-copy-worker.js (sync access handles in a worker) - it works in all 3 engines
    await w.write(f.file); await w.close(); bytes += f.size;
  }
  return bytes;
}
