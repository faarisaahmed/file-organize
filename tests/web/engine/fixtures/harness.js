// P07 test harness page (served by Playwright routes at /file-organize/app/__p07__/): the real WebEngine without the
// UI. window.__p07.start(testCfg) builds the engine; specs drive it through page.evaluate.
const base = new URL('../', location.href).href;
const mod = (p) => import(new URL(p, base).href);
window.__p07 = {
  base, mod,
  events: [],
  async start(testCfg = {}, opts = {}) {
    globalThis.__SIFT_TEST__ = testCfg;
    const { WebEngine } = await mod('engine/web/web-engine.js');
    const e = new WebEngine({ base, ...opts });
    window.__p07.engine = e;
    for (const t of ['queue', 'library', 'roots', 'notice', 'settings', 'storage', 'update', 'models', 'batch']) {
      e.on(t, (d) => window.__p07.events.push({ type: t, data: d }));
    }
    return e;
  },
  async info() { const e = window.__p07.engine; e.info = await e.engineInfo(); return e.info; },
  /** OPFS fixture tree: {'a.txt': 'text', 'sub/b.md': 'x'} under /p07/<name>; returns the directory handle. */
  async tree(name, files, { clear = true } = {}) {
    const root = await navigator.storage.getDirectory();
    const top = await root.getDirectoryHandle('p07', { create: true });
    if (clear) { try { await top.removeEntry(name, { recursive: true }); } catch { /* none */ } }
    const dir = await top.getDirectoryHandle(name, { create: true });
    for (const [rel, body] of Object.entries(files)) await window.__p07.write(dir, rel, body);
    return dir;
  },
  async write(dir, rel, body) {
    const parts = rel.split('/');
    let d = dir;
    for (const p of parts.slice(0, -1)) d = await d.getDirectoryHandle(p, { create: true });
    const fh = await d.getFileHandle(parts[parts.length - 1], { create: true });
    const w = await fh.createWritable();
    await w.write(body);
    await w.close();
    return fh;
  },
  async remove(dir, rel) {
    const parts = rel.split('/');
    let d = dir;
    for (const p of parts.slice(0, -1)) d = await d.getDirectoryHandle(p);
    await d.removeEntry(parts[parts.length - 1], { recursive: true });
  },
  async dirAt(path) {
    let d = await navigator.storage.getDirectory();
    for (const p of path.split('/').filter(Boolean)) d = await d.getDirectoryHandle(p);
    return d;
  },
  q(sql, params) { return window.__p07.engine._rpc.call('_query', [sql, params || []]); },
  flush() { return window.__p07.engine._rpc.call('_flush', []); },
  maintain() { return window.__p07.engine._rpc.call('_maintain', []); },
};
window.__p07ready = true;
