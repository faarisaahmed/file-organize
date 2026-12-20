// Copy user-picked File objects into OPFS from a Worker using createSyncAccessHandle().
// Why a worker: Safari has no FileSystemFileHandle.createWritable() on the main thread, and sync access
// handles (worker-only) are the one OPFS write path that Chromium, Firefox and Safari all support.
// Used by the no-File-System-Access fallback (<input webkitdirectory> / drag-and-drop): those File objects
// die with the page, so content we want to preview or re-index later must be copied into OPFS.
// Message in:  { files: [{ path: 'a/b/c.txt', file: File }], dir: 'sift-files' }
// Message out: { files, bytes, ms } or { error }
const dirCache = new Map();
async function dirFor(root, parts) {                // cache directory handles: getDirectoryHandle per file is the slow part
  let d = root, key = '';
  for (const p of parts) { key += '/' + p; let c = dirCache.get(key); if (!c) { c = await d.getDirectoryHandle(p, { create: true }); dirCache.set(key, c); } d = c; }
  return d;
}
onmessage = async ({ data: { files, dir = 'sift-files' } }) => {
  const t0 = performance.now(); let bytes = 0;
  try {
    const root = await (await navigator.storage.getDirectory()).getDirectoryHandle(dir, { create: true });
    for (const { path, file } of files) {
      const parts = path.split('/'); const name = parts.pop();
      const fh = await (await dirFor(root, parts)).getFileHandle(name, { create: true });
      const h = await fh.createSyncAccessHandle();
      try {
        h.truncate(0);
        // stream in 1 MB slices so a multi-GB video never has to sit in memory at once
        for (let off = 0; off < file.size; off += 1 << 20) {
          const buf = new Uint8Array(await file.slice(off, off + (1 << 20)).arrayBuffer());
          h.write(buf, { at: off });
        }
        h.flush();
      } finally { h.close(); }
      bytes += file.size;
    }
    postMessage({ files: files.length, bytes, ms: Math.round(performance.now() - t0) });
  } catch (e) { postMessage({ error: String(e), afterBytes: bytes }); }
};
