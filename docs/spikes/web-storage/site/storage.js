// Storage durability + "Delete all data" probe.
//  1. persist(): ask the browser not to evict our origin (Chromium decides by engagement/install; Firefox prompts;
//     Safari grants for installed Home-Screen web apps and otherwise applies its 7-day no-interaction eviction rule).
//  2. Fill OPFS (a 20 MB "thumbnail pack"), IndexedDB (a saved directory-handle store) and Cache Storage (model cache).
//  3. deleteAllData(): the function the app's "Delete all data" button should call. It removes every OPFS entry,
//     every IndexedDB database we own, every Cache Storage cache, localStorage, and unregisters service workers.
//     It must run AFTER the SQLite worker has closed its sync access handles (db-worker.js wipe()), or removeEntry
//     fails with NoModificationAllowedError / InvalidStateError.
export async function deleteAllData() {
  const report = {};
  const root = await navigator.storage.getDirectory();
  const names = []; for await (const [name] of root.entries()) names.push(name);
  for (const n of names) await root.removeEntry(n, { recursive: true });
  report.opfsEntriesRemoved = names.length;
  const dbs = indexedDB.databases ? (await indexedDB.databases()).map(d => d.name) : ['sift'];   // databases() exists in all 3 engines today
  await Promise.all(dbs.map(n => new Promise(res => { const r = indexedDB.deleteDatabase(n); r.onsuccess = r.onerror = r.onblocked = () => res(); })));
  report.idbDeleted = dbs;
  const cacheNames = await caches.keys(); await Promise.all(cacheNames.map(n => caches.delete(n))); report.cachesDeleted = cacheNames;
  localStorage.clear(); sessionStorage.clear();
  for (const reg of (await navigator.serviceWorker?.getRegistrations?.()) || []) await reg.unregister();
  return report;
}
const est = async () => { const e = await navigator.storage.estimate(); return { usageMb: +(e.usage / 1e6).toFixed(1), quotaMb: Math.round(e.quota / 1e6) }; };
(async () => {
  const R = { persistedBefore: await navigator.storage.persisted() };
  try { R.persistResult = await navigator.storage.persist(); } catch (e) { R.persistResult = String(e); }
  R.empty = await est();
  // OPFS: thumbnails packed into one file (writing via the async-only API in Chromium/Firefox; Safari needs a worker).
  const root = await navigator.storage.getDirectory();
  const d = await root.getDirectoryHandle('thumbs', { create: true });
  const blob = new Blob([new Uint8Array(20e6).fill(7)]);
  try { const w = await (await d.getFileHandle('pack-000.bin', { create: true })).createWritable(); await w.write(blob); await w.close(); R.opfsWrite = 'createWritable'; }
  catch (e) { R.opfsWrite = 'no main-thread write: ' + e.name; }
  await new Promise(res => { const r = indexedDB.open('sift', 1); r.onupgradeneeded = () => r.result.createObjectStore('handles'); r.onsuccess = () => { const tx = r.result.transaction('handles', 'readwrite'); tx.objectStore('handles').put({ big: new Uint8Array(5e6) }, 'k'); tx.oncomplete = () => { r.result.close(); res(); }; }; });
  const c = await caches.open('sift-models-v1'); await c.put(new Request('./models/dummy.bin'), new Response(new Uint8Array(10e6)));
  R.filled = await est();
  R.deleteAll = await deleteAllData();
  R.afterDelete = await est();
  window.__result = R; document.getElementById('out').textContent = JSON.stringify(R, null, 2);
})().catch(e => { window.__result = { error: String(e) }; });
