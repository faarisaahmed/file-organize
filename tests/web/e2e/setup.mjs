// Shared setup for the browser end-to-end test and the screenshots (docs/SPEC.md §14.4, §14.7). Owner: P13 (browser).
//
// setupSite() builds the real site with tools/build-site.mjs into a temp dir (the same dist/ the Pages workflow
// publishes) and adds, test-only:
//   app/models/<id>/<name>      model files from the local model cache (node_modules/.cache/sift-models/<sha256>,
//                               filled by `node tools/build-site.mjs --models`), so the in-app downloader fetches them from this origin exactly as
//                               from GitHub Pages
// and serves it with tools/dev-server.mjs (startServer from tests/web/lib.mjs). Nothing here reaches the network.
// The fixture library of tools/make_fixtures.py is copied (with its fixed file dates; symlinks skipped: no browser API
// exposes them) to a temp folder named "Sift fixtures" (fxDir), never served: the page gets it from a folder drop,
// the file chooser, or an OPFS copy.
//
// In the page:
//   fillOpfsFolder(page, name)  copies the fixture files into an OPFS folder and makes window.showDirectoryPicker
//                               answer that folder's handle (the test shim of §14.4: File System Access, read only)
//   waitIdle(page, ms)          polls engine.status() until no task is queued, running or blocked and no model is
//                               downloading
//   runQuery(page, q)           engine.search() of the real engine
import { execFileSync } from 'node:child_process';
import { copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, utimesSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startServer } from '../lib.mjs';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
export const MODEL_CACHE = path.join(ROOT, 'node_modules/.cache/sift-models');
export const CATALOG = JSON.parse(readFileSync(path.join(ROOT, 'site/app/shared/models-web.json'), 'utf8'));

/** The generated fixture folder (generated with tools/make_fixtures.py when missing; SIFT_FIXTURES overrides). */
export function fixturesDir() {
  const env = process.env.SIFT_FIXTURES;
  if (env && existsSync(path.join(env, 'manifest.json'))) return env;
  const dir = path.join(ROOT, 'tests/_generated/fixtures');
  if (!existsSync(path.join(dir, 'manifest.json'))) {
    const py = existsSync(path.join(ROOT, '.venv/bin/python')) ? path.join(ROOT, '.venv/bin/python') : 'python3';
    execFileSync(py, [path.join(ROOT, 'tools/make_fixtures.py'), '--out', dir], { cwd: ROOT, stdio: 'pipe' });
  }
  return dir;
}

export function manifest() {
  return JSON.parse(readFileSync(path.join(fixturesDir(), 'manifest.json'), 'utf8'));
}

function cachedModelFile(f) {
  const p = path.join(MODEL_CACHE, String(f.sha256));
  if (f.sha256 && existsSync(p)) return p;
  return null;
}

export function modelAvailable(id) {
  const m = CATALOG.models.find((x) => x.id === id);
  return Boolean(m) && m.files.every((f) => f.sha256 && cachedModelFile(f));
}

/** Regular files under dir (relative POSIX paths); symlinks and dotfiles of the generator's own are kept as-is. */
function walk(dir, base = '') {
  const out = [];
  for (const e of readdirSync(path.join(dir, base)).sort()) {
    const rel = base ? `${base}/${e}` : e;
    const st = lstatSync(path.join(dir, rel));
    if (st.isSymbolicLink()) continue;
    if (st.isDirectory()) out.push(...walk(dir, rel));
    else if (st.isFile() && rel !== 'manifest.json') out.push(rel);
  }
  return out;
}

/**
 * Build + serve. @param {{models?:string[]}} [o] models to place on the server (default: every cached one).
 * @returns {Promise<{srv, dist, fxDir:string, files:{rel:string,size:number,lastModified:number}[], models:string[], close()}>}
 */
export async function setupSite(o = {}) {
  const dist = mkdtempSync(path.join(os.tmpdir(), 'sift-e2e-dist-'));
  execFileSync(process.execPath, [path.join(ROOT, 'tools/build-site.mjs'), '--out', dist, '--unpublished'], { cwd: ROOT, stdio: 'pipe' });
  const src = fixturesDir();
  const fxTmp = mkdtempSync(path.join(os.tmpdir(), 'sift-e2e-fx-'));
  const fxDir = path.join(fxTmp, 'Sift fixtures');
  const files = [];
  for (const rel of walk(src)) {
    const dst = path.join(fxDir, rel);
    mkdirSync(path.dirname(dst), { recursive: true });
    copyFileSync(src + '/' + rel, dst);
    const st = statSync(path.join(src, rel));
    utimesSync(dst, st.atime, st.mtime);     // the generator's fixed dates (File.lastModified in the snapshot path)
    files.push({ rel, size: st.size, lastModified: Math.round(st.mtimeMs) });
  }
  const models = (o.models || CATALOG.models.map((m) => m.id)).filter(modelAvailable);
  for (const id of models) {
    const m = CATALOG.models.find((x) => x.id === id);
    for (const f of m.files) {
      const dst = path.join(dist, 'app/models', id, f.name);
      mkdirSync(path.dirname(dst), { recursive: true });
      copyFileSync(cachedModelFile(f), dst);
    }
  }
  const srv = await startServer({ root: dist });
  return {
    srv, dist, fxDir, files, models,
    async close() {
      try { await srv.close(); } catch { /* closed */ }
      rmSync(dist, { recursive: true, force: true });
      rmSync(fxTmp, { recursive: true, force: true });
    },
  };
}

/**
 * Record every request of the browser context (pages, dedicated workers, the service worker) and abort any that
 * is not same-origin. `external()` lists them (data:/blob: are local).
 */
export async function guardNetwork(context, origin) {
  const all = [];
  const external = [];
  const note = (url, from) => {
    all.push({ url, from });
    if (!/^(data|blob|about|chrome-extension):/.test(url) && !url.startsWith(origin + '/')) external.push({ url, from });
  };
  context.on('request', (r) => note(r.url(), r.frame ? 'page' : 'other'));
  context.on('serviceworker', (w) => w.on('request', (r) => note(r.url(), 'sw')));
  await context.route((url) => !String(url).startsWith(origin + '/'), (route) => {
    note(route.request().url(), 'route');
    return route.abort('blockedbyclient');
  });
  return { all, external: () => external.slice(), count: () => all.length };
}

/** Console errors and uncaught page errors. */
export function collectErrors(page) {
  const errors = [];
  page.on('pageerror', (e) => errors.push('pageerror: ' + (e && e.message)));
  page.on('console', (m) => { if (m.type() === 'error') errors.push('console: ' + m.text()); });
  return errors;
}

/** Open the real app (service worker, cross-origin isolated) and wait for the UI. */
export async function openRealApp(page, srv, { query = '', timeout = 60000 } = {}) {
  await page.goto(srv.appUrl + (query ? `?${query}` : ''));
  await page.waitForFunction(() => globalThis.__sift && globalThis.__sift.ready === true && globalThis.__sift.engine
    && globalThis.__sift.engine.info, null, { timeout });
}

/**
 * Copy the fixture files into OPFS `/<name>` and point window.showDirectoryPicker at it. The bytes are passed from
 * Node (the static server refuses dotfiles such as private/.env, like GitHub Pages).
 */
export async function fillOpfsFolder(page, name, files, fxDir) {
  await page.evaluate(async (nm) => {
    const root = await navigator.storage.getDirectory();
    try { await root.removeEntry(nm, { recursive: true }); } catch { /* none */ }
    const top = await root.getDirectoryHandle(nm, { create: true });
    window.__e2eFolder = top;
    window.showDirectoryPicker = async () => top;
  }, name);
  let bytes = 0;
  for (const f of files) {
    const b64 = readFileSync(path.join(fxDir, f.rel)).toString('base64');
    bytes += await page.evaluate(async ([rel, data]) => {
      const parts = rel.split('/');
      let dir = window.__e2eFolder;
      for (const p of parts.slice(0, -1)) dir = await dir.getDirectoryHandle(p, { create: true });
      const bin = Uint8Array.from(atob(data), (c) => c.charCodeAt(0));
      const fh = await dir.getFileHandle(parts[parts.length - 1], { create: true });
      const w = await fh.createWritable();
      await w.write(bin);
      await w.close();
      return bin.byteLength;
    }, [f.rel, b64]);
  }
  return { files: files.length, bytes };
}

/** Snapshot of the engine's queue/model state (for logs and the idle check). */
export async function engineState(page) {
  return page.evaluate(async () => {
    const e = globalThis.__sift.engine;
    const s = await e.status();
    const q = s.queue || {};
    let queued = 0; let running = 0; let blocked = 0; let failed = 0; let done = 0;
    for (const l of Object.values(q.stages || q.lanes || {})) {
      queued += l.queued || 0; running += l.running || 0; blocked += l.blocked || 0; failed += l.failed || 0; done += l.done || 0;
    }
    const models = (s.models || []).map((m) => ({ id: m.id, state: m.state, error: m.error || null }));
    return {
      queued, running, blocked, failed, done, paused: q.paused, pauseReason: q.pauseReason,
      scanning: (q.scanning || []).length, blockedByReason: q.blockedByReason || {}, failedByReason: q.failedByReason || {},
      stages: q.stages || {}, coverage: q.coverage || {}, models,
      roots: (s.roots || []).map((r) => ({ id: r.id, name: r.name, state: r.state, fileCount: r.fileCount, kind: r.kind })),
    };
  });
}

/** Wait until nothing is queued/running/blocked and no model is moving. Returns the final state. */
export async function waitIdle(page, { timeoutMs = 15 * 60000, log = () => {} } = {}) {
  const t0 = Date.now();
  let last = '';
  let stableSince = 0;
  for (;;) {
    const s = await engineState(page);
    const moving = s.models.some((m) => ['downloading', 'verifying', 'preparing'].includes(m.state));
    // tasks blocked on a model this site does not serve (not listed, or absent and not moving) wait forever by design
    const live = new Set(s.models.filter((m) => m.state !== 'absent').map((m) => m.id));
    const forever = Object.entries(s.blockedByReason || {})
      .filter(([reason]) => reason.startsWith('needs_model:') && !live.has(reason.slice('needs_model:'.length)))
      .reduce((n, [, c]) => n + c, 0);
    const waiting = s.blocked - forever;
    const idle = s.queued === 0 && s.running === 0 && waiting === 0 && s.scanning === 0 && !moving && s.roots.length > 0
      && s.roots.every((r) => r.state === 'ok');
    const line = `queued ${s.queued} running ${s.running} blocked ${s.blocked} failed ${s.failed} done ${s.done} `
      + `models ${s.models.map((m) => `${m.id}:${m.state}`).join(',')} ${JSON.stringify(s.blockedByReason)}`;
    if (line !== last) { log(`[${((Date.now() - t0) / 1000).toFixed(0)}s] ${line}`); last = line; }
    if (idle) {
      if (!stableSince) stableSince = Date.now();
      if (Date.now() - stableSince > 1500) return { ...s, ms: Date.now() - t0 };
    } else stableSince = 0;
    if (Date.now() - t0 > timeoutMs) {
      log(`timed out; unfinished tasks: ${JSON.stringify(await pendingTasks(page))}`);
      return { ...s, ms: Date.now() - t0, timedOut: true };
    }
    await page.waitForTimeout(500);
  }
}

/** engine.search(q) → compact hits. */
export async function runQuery(page, q, opts = {}) {
  return page.evaluate(async ([query, o]) => {
    const t0 = performance.now();
    const r = await globalThis.__sift.engine.search(query, { limit: 20, ...o });
    return {
      q: r.q, total: r.total, tier: r.tier, ms: Math.round(performance.now() - t0),
      hits: r.hits.map((h) => ({ id: h.id, relPath: h.relPath, kind: h.kind, lang: h.lang, smartTitle: h.smartTitle, reason: h.reason, score: h.score })),
    };
  }, [q, opts]);
}

/** Unfinished tasks (test hook `_query`, read only; needs window.__SIFT_TEST__ = {} before boot). */
export async function pendingTasks(page) {
  return page.evaluate(async () => {
    try {
      return await globalThis.__sift.engine._call('_query', ["SELECT f.rel_path AS file, t.stage, t.state, t.attempts, t.priority, " +
        "t.not_before, t.error, t.args FROM tasks t JOIN files f ON f.id = t.file_id WHERE t.state NOT IN (2, 4) ORDER BY t.state, t.priority"]);
    } catch (e) { return [{ error: String(e && e.message) }]; }
  });
}

/** Read an internal debug snapshot of a file (FileDetail + text columns) for failure messages. */
export async function fileDebug(page, relPath) {
  return page.evaluate(async (rel) => {
    const e = globalThis.__sift.engine;
    const r = await e.search(`name:"${rel.split('/').pop()}"`, { limit: 5 });
    const hit = r.hits.find((h) => h.relPath === rel);
    if (!hit) return { relPath: rel, missing: true };
    const d = await e.getFile(hit.id);
    const text = {};
    for (const col of ['content', 'ocr', 'transcript']) {
      try { const t = await e.getText(hit.id, { col, limit: 400 }); text[col] = t.text; } catch (x) { text[col] = `(${x.code || x.message})`; }
    }
    return { relPath: rel, kind: d.kind, lang: d.lang, error: d.error, stages: d.stages, textStats: d.textStats, labels: d.labels, text };
  }, relPath);
}
