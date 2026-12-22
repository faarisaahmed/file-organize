// Helpers of the Windows specs. Owner: WINDOWS.
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium, expect } from 'playwright/test';

export const HERE = path.dirname(fileURLToPath(import.meta.url));
export const isWin = process.platform === 'win32';
/** Lets Node use a path of more than 259 characters. */
export const LONG = isWin ? '\\\\?\\' : '';
/** The full browser (new headless): the headless shell has neither the folder blocklist nor install support. */
export const FULL = process.env.SIFT_PW_CHANNEL || 'chromium';

/** Temporary folders. The system one is inside AppData, which the browser refuses to hand out. */
export function tempDir(prefix) {
  return fs.mkdtempSync(path.join(process.env.RUNNER_TEMP || os.tmpdir(), prefix));
}

export function powershell(script, args = []) {
  const file = path.join(HERE, script);
  const r = spawnSync('pwsh', ['-NoProfile', '-NonInteractive', '-File', file, ...args], { encoding: 'utf8' });
  return { code: r.status, out: r.stdout || '', err: r.stderr || String(r.error || '') };
}

/** An empty page on localhost and a browser with its own profile. */
export async function plainPage(profile, { args = [], channel = FULL } = {}) {
  const srv = http.createServer((q, r) => { r.setHeader('content-type', 'text/html'); r.end('<!doctype html><body style="height:400px">drop here</body>'); });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const context = await chromium.launchPersistentContext(profile, { channel, headless: true, args });
  return { context, url: `http://127.0.0.1:${srv.address().port}/`,
    async close() { await context.close().catch(() => {}); await new Promise((r) => srv.close(r)); } };
}

/** Drop `dir` on the page: a live directory handle in window.__dropped, or false when the browser refuses the folder. */
export async function dropFolder(page, dir, ms = 5000) {
  await page.evaluate(() => {
    window.__dropped = null;
    if (window.__dropReady) return;
    window.__dropReady = true;
    document.addEventListener('dragover', (e) => e.preventDefault());
    document.addEventListener('drop', (e) => {
      e.preventDefault();
      const it = [...e.dataTransfer.items].find((i) => i.kind === 'file');
      it.getAsFileSystemHandle().then((h) => { window.__dropped = h; }, () => {});
    });
  });
  const cdp = await page.context().newCDPSession(page);
  const data = { items: [], files: [dir], dragOperationsMask: 1 };
  for (const type of ['dragEnter', 'dragOver', 'drop']) await cdp.send('Input.dispatchDragEvent', { type, x: 40, y: 40, data });
  await cdp.detach();
  try { await page.waitForFunction(() => window.__dropped, null, { timeout: ms }); return true; } catch { return false; }
}

/** Keep a file open in another program (PowerShell). share: 'None' (locked) | 'Read' (others may read, not move). */
export async function openElsewhere(file, share = 'Read') {
  const p = spawn('pwsh', ['-NoProfile', '-Command', `$f=[IO.File]::Open('${file.replace(/'/g, "''")}','Open','ReadWrite','${share}'); 'open'; Start-Sleep 600`]);
  await new Promise((res, rej) => { p.stdout.once('data', res); p.once('exit', (c) => rej(new Error(`could not open ${file}: exit ${c}`))); });
  return { close: () => new Promise((res) => { p.once('exit', res); p.kill(); }) };
}

/** {rel: text} of every file below dir, Sift's own journal copies left out. Links are not followed. */
export function tree(dir, prefix = '') {
  const out = {};
  for (const e of fs.readdirSync(LONG + path.join(dir, prefix), { withFileTypes: true })) {
    const rel = prefix ? `${prefix}\\${e.name}` : e.name;
    if (rel === '_Sift Trash\\journal') continue;
    if (e.isDirectory()) Object.assign(out, tree(dir, rel));
    else if (e.isFile()) out[rel.replaceAll('\\', '/')] = fs.readFileSync(LONG + path.join(dir, rel), 'utf8');
  }
  return out;
}

/** The app with its real engine, ready. */
export async function openSift(page, srv) {
  await page.addInitScript(() => { window.__SIFT_TEST__ = {}; });
  await page.goto(srv.appUrl);
  await page.waitForFunction(() => globalThis.__sift && globalThis.__sift.ready === true && globalThis.__sift.engine.info, null, { timeout: 90000 });
}

/** Drop a folder of the disk on the app and add it to Sift; waits for the scan. Resolves the root. */
export async function addFolder(page, dir) {
  await page.evaluate(() => {
    window.__dropped = null;
    if (window.__dropReady) return;
    window.__dropReady = true;
    window.addEventListener('dragover', (e) => { e.preventDefault(); e.stopImmediatePropagation(); }, true);
    window.addEventListener('drop', (e) => {
      e.preventDefault(); e.stopImmediatePropagation();
      [...e.dataTransfer.items].find((i) => i.kind === 'file').getAsFileSystemHandle().then((h) => { window.__dropped = h; }, () => {});
    }, true);
  });
  const cdp = await page.context().newCDPSession(page);
  const data = { items: [], files: [dir], dragOperationsMask: 1 };
  for (const type of ['dragEnter', 'dragOver', 'drop']) await cdp.send('Input.dispatchDragEvent', { type, x: 300, y: 300, data });
  await cdp.detach();
  await page.waitForFunction(() => window.__dropped, null, { timeout: 15000 });
  const root = await page.evaluate(() => __sift.engine.addRoot({ source: 'handle', handle: window.__dropped }));
  await scanned(page, root.id);
  return root;
}

export async function scanned(page, rootId) {
  await expect.poll(() => page.evaluate(async (id) => {
    const s = await __sift.engine.status();
    const r = s.roots.find((x) => x.id === id);
    return r && r.state === 'ok' && r.lastScanAt && !(s.queue.scanning || []).length ? 'ok' : r && r.state;
  }, rootId), { timeout: 90000 }).toBe('ok');
}

/** Rows of the index (test hook of the engine, read only). */
export const query = (page, sql, args = []) => page.evaluate(([s, a]) => __sift.engine._call('_query', [s, a]), [sql, args]);
export const relPaths = async (page) => (await query(page, "SELECT rel_path FROM files WHERE status = 'ok' ORDER BY rel_path")).map((r) => r.rel_path);
export const idOf = async (page, rel) => (await query(page, 'SELECT id FROM files WHERE rel_path = ?', [rel]))[0]?.id;

/** Plan, apply, wait for the end. */
export const organize = (page, req) => page.evaluate(async (r) => {
  const e = __sift.engine;
  const plan = await e.planOrganize(r);
  if (!plan.totals.count) return { plan };
  const end = new Promise((done) => { const off = e.on('batch', (b) => { if (['done', 'partial', 'failed'].includes(b.state)) { if (off) off(); done(b); } }); });
  const { batchId } = await e.applyPlan(plan.planId, plan.planHash);
  return { plan, batchId, end: await end };
}, req);

export const SHOTS = path.join(HERE, '../../test-results/windows-screens', process.env.SIFT_PW_CHANNEL || 'chromium');
export async function shot(page, name) {
  fs.mkdirSync(SHOTS, { recursive: true });
  await page.waitForTimeout(500);                       // sheets slide in
  await page.screenshot({ path: path.join(SHOTS, `${name}.png`) });
}
export function desktopShot(name) {
  fs.mkdirSync(SHOTS, { recursive: true });
  return powershell('desktop.ps1', ['shot', path.join(SHOTS, `${name}.png`)]);
}
