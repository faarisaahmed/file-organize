// R16 (docs/SPEC.md §10.5, §16.2): which folders the pinned Chromium refuses to hand to a page. Owner: P07.
//
// The headless shell (Playwright's default Chromium) has no File System Access blocklist at all, and Playwright
// cannot answer showDirectoryPicker() (Page.setInterceptFileChooserDialog aborts FSA pickers with AbortError). The
// full Chromium build in new headless mode (channel 'chromium', or 'chrome' when SIFT_PW_CHANNEL=chrome) does apply
// the blocklist, and a folder dropped on the page (CDP Input.dispatchDragEvent -> getAsFileSystemHandle()) goes
// through the same sensitive-path check as the picker. A refused folder never yields a handle (Chrome's "can't open
// this folder" dialog stays up in headless), so "refused" is measured as "no handle within a few seconds", next to a
// plain temporary folder that resolves at once. Nothing inside any folder is read: only the handle's kind and name.
// Full measured list for Chromium 143.0.7499.4 (Playwright build 1200): docs/progress/P07.md, "R16".
import { test, expect, chromium } from 'playwright/test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';

let srv;
let url;
let context;
let tmp;
test.beforeAll(async () => {
  srv = http.createServer((q, r) => { r.setHeader('content-type', 'text/html'); r.end('<!doctype html><body style="height:400px">drop here</body>'); });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  url = `http://127.0.0.1:${srv.address().port}/`;
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sift-r16-'));
  fs.mkdirSync(path.join(tmp, 'Plain folder'));
  fs.mkdirSync(path.join(tmp, 'profile'));
  context = await chromium.launchPersistentContext(path.join(tmp, 'profile'), {
    channel: process.env.SIFT_PW_CHANNEL || 'chromium', headless: true });
});
test.afterAll(async () => {
  if (context) await context.close();
  if (srv) await new Promise((r) => srv.close(r));
  if (tmp) fs.rmSync(tmp, { recursive: true, force: true });
});

/** Drop `dir` on a fresh page; resolves {kind, name} or {refused: true} when no handle arrives within `ms`. */
async function drop(dir, ms = 4000) {
  const page = await context.newPage();
  try {
    await page.goto(url);
    await page.evaluate(() => {
      window.__r = null;
      document.addEventListener('dragover', (e) => e.preventDefault());
      document.addEventListener('drop', (e) => {
        e.preventDefault();
        const it = [...e.dataTransfer.items].find((i) => i.kind === 'file');
        it.getAsFileSystemHandle().then((h) => { window.__r = h ? { kind: h.kind, name: h.name } : { refused: true }; },
          (err) => { window.__r = { refused: true, error: err.name }; });
      });
    });
    const cdp = await context.newCDPSession(page);
    const data = { items: [], files: [dir], dragOperationsMask: 1 };
    for (const type of ['dragEnter', 'dragOver', 'drop']) await cdp.send('Input.dispatchDragEvent', { type, x: 40, y: 40, data });
    try {
      await page.waitForFunction(() => window.__r, null, { timeout: ms });
      return await page.evaluate(() => window.__r);
    } catch { return { refused: true }; }
  } finally { await page.close().catch(() => {}); }
}

test('R16: the home folder and the file-system root are refused; an ordinary folder is accepted', async () => {
  expect(await drop(path.join(tmp, 'Plain folder'))).toEqual({ kind: 'directory', name: 'Plain folder' });
  expect(await drop(os.homedir())).toMatchObject({ refused: true });
  expect(await drop(path.parse(os.homedir()).root)).toMatchObject({ refused: true });
  if (process.platform === 'darwin') {
    // ~/Library and everything inside it (this includes iCloud Drive, ~/Library/Mobile Documents)
    expect(await drop(path.join(os.homedir(), 'Library'))).toMatchObject({ refused: true });
  }
});
