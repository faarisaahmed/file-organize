// Helpers of the Windows specs. Owner: WINDOWS.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright/test';

export const HERE = path.dirname(fileURLToPath(import.meta.url));
export const isWin = process.platform === 'win32';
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
