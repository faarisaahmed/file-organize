// W2-FIRSTRUN, was P12 (docs/V2-PLAN.md §3.5.12, docs/SPEC.md §3.8): the Welcome sheet's folder step. Mac: folder
// tiles incl. Pictures/Movies, the helper switch → downloadModels(['bundle']), drop → droppedPaths. Browser: computed
// download size, Choose a folder, drop, restore from a backup file, the snapshot path. The steps after the folder,
// the sample link and the feature switches: v2-firstrun.spec.mjs.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test, expect } from 'playwright/test';
import { startServer, open, calls, onPlatform } from './sheets-util.mjs';

let srv;
test.beforeAll(async () => { srv = await startServer(); });
test.afterAll(async () => { await srv.close(); });

/** Record the full RootSource of every addRoot call (the fake only logs `source`). */
async function spyAddRoot(page) {
  await page.evaluate(() => {
    const e = __siftFake;
    const orig = e.addRoot.bind(e);
    globalThis.__added = [];
    e.addRoot = async (src) => {
      __added.push({ source: src.source, path: src.path || null, name: src.name || null, files: src.files ? src.files.length : null,
        rels: src.files ? src.files.map((f) => f.webkitRelativePath || f.name) : null });
      return orig(src);
    };
  });
}
const sheet = (page) => page.locator('.welcome-sheet');
const HELPER = /Also understand what's said in recordings and videos/;
/** The last step says what is happening and closes into Home (by itself, or with this button). */
async function finish(page, names) {
  const w = sheet(page);
  await expect(w.getByRole('heading', { name: "Here's what Sift is doing" })).toBeVisible();
  await expect(w).toContainText(`Finding files in ${names}`);
  await w.getByRole('button', { name: 'Start searching' }).click();
  await expect(w).toHaveCount(0);
}

test('Mac Welcome: folders incl. Pictures and Movies, Music unticked, speech bundle, Start adds each folder', async ({ page }) => {
  const app = await open(page, srv, { kind: 'mac', empty: true });
  await spyAddRoot(page);
  const w = sheet(page);
  await expect(w.getByRole('heading', { name: /Find any file by what's in it/ })).toBeVisible();
  const grid = w.getByRole('group', { name: 'Folders to search' });
  for (const n of ['Desktop', 'Documents', 'Downloads', 'Pictures', 'Movies']) await expect(grid.getByRole('checkbox', { name: n })).toBeChecked();
  await expect(grid.getByRole('checkbox', { name: 'Music' })).not.toBeChecked();
  // the speech offer shows the computed bundle size and host
  const speech = w.getByRole('checkbox', { name: HELPER });
  await expect(speech).toBeChecked();
  await expect(w).toContainText('Downloads in the background from huggingface.co · 148 MB · nothing is uploaded');
  await grid.getByRole('checkbox', { name: 'Downloads' }).uncheck();
  // Add another folder… → pickFolders → a new ticked tile
  await grid.getByRole('button', { name: 'Add another folder…' }).click();
  await expect(grid.getByRole('checkbox', { name: 'Projects' })).toBeChecked();
  await w.getByRole('button', { name: 'Start' }).click();
  await finish(page, '5 folders');
  const added = await page.evaluate(() => __added);
  expect(added.map((a) => a.path)).toEqual(['~/Desktop', '~/Documents', '~/Pictures', '~/Movies', '/Users/u/Projects']);
  expect((await calls(page, 'downloadModels')).map((c) => c.args)).toEqual([[['bundle']]]);
  expect(app.errors).toEqual([]);
});

test('Mac Welcome: unticking speech downloads nothing; a refused folder lets you continue', async ({ page }) => {
  await open(page, srv, { kind: 'mac', empty: true });
  await page.evaluate(() => {
    const e = __siftFake; const orig = e.addRoot.bind(e);
    e.addRoot = async (src) => { if (/Movies/.test(src.path)) throw e._err('E_INTERNAL', 'nope'); return orig(src); };
  });
  const w = sheet(page);
  await w.getByRole('checkbox', { name: HELPER }).uncheck();
  await w.getByRole('button', { name: 'Start' }).click();
  await expect(w.locator('.sheet-status')).toContainText('Movies');
  await expect(w.getByRole('button', { name: 'Continue' })).toBeVisible();
  await w.getByRole('button', { name: 'Continue' }).click();
  await finish(page, '4 folders');
  expect(await calls(page, 'downloadModels')).toEqual([]);
});

test('Mac Welcome: a drop asks the shell for the paths (droppedPaths) and adds them', async ({ page }) => {
  await open(page, srv, { kind: 'mac', empty: true });
  await spyAddRoot(page);
  await sheet(page).evaluate((box) => {
    const dt = new DataTransfer();
    dt.items.add(new File(['x'], 'ignored.txt'));
    box.dispatchEvent(new DragEvent('dragover', { dataTransfer: dt, bubbles: true, cancelable: true }));
    box.dispatchEvent(new DragEvent('drop', { dataTransfer: dt, bubbles: true, cancelable: true }));
  });
  await expect.poll(async () => (await calls(page, 'droppedPaths')).length).toBe(1);
  await expect.poll(() => page.evaluate(() => __added.map((a) => a.path))).toEqual(['/Users/u/Dropped']);
  await expect(sheet(page).locator('[data-folder="Dropped"]')).toHaveClass(/is-added/);
});

test('browser Welcome: download size from the models, Choose a folder, and restore from a backup', async ({ page }) => {
  await onPlatform(page, 'macOS');
  const app = await open(page, srv, { kind: 'web', empty: true });
  await spyAddRoot(page);
  const w = sheet(page);
  // the speech bundle: whisper-tiny.en 65 MB (tesseract-eng is already ready, mobileclip is not in the bundle)
  await expect(w).toContainText('Downloads in the background from this site · 65 MB · nothing is uploaded');
  await expect(w.getByRole('link', { name: /get the Mac app/ })).toHaveAttribute('href', '../#mac');
  // restore tags from a backup file
  const backup = { format: 'sift-userdata', version: 1, files: [{ relPath: 'Pictures/IMG_4821.JPG', tags: ['dog'] }, { relPath: 'Nope/x.txt', tags: ['a'] }] };
  await w.locator('input[type="file"][accept*="json"]').setInputFiles({ name: 'Sift backup.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(backup)) });
  await expect(w.locator('.sheet-status')).toContainText('Kept the tags for 2 files. They appear when you add their folder.');
  expect((await calls(page, 'importUserData'))[0].args).toEqual(['sift-userdata']);
  // a file that is not JSON
  await w.locator('input[type="file"][accept*="json"]').setInputFiles({ name: 'junk.json', mimeType: 'application/json', buffer: Buffer.from('not json') });
  await expect(w.locator('.sheet-status')).toContainText('This is not a Sift backup file.');
  // Choose a folder → pickFolders inside the click → addRoot → downloadModels([the speech model])
  await w.getByRole('button', { name: 'Choose a folder' }).click();
  await finish(page, 'Projects');
  expect((await calls(page, 'pickFolders')).length).toBe(1);
  expect(await page.evaluate(() => __added.map((a) => a.name))).toEqual(['Projects']);
  expect((await calls(page, 'downloadModels')).map((c) => c.args)).toEqual([[['whisper-tiny.en']]]);
  expect(app.errors).toEqual([]);
});

test('browser Welcome: the size updates when a model is already downloaded, and hides when nothing is left', async ({ page }) => {
  await open(page, srv, { kind: 'web', empty: true, models: [
    { id: 'whisper-tiny.en', label: 'Speech (English)', purpose: 'p', bytes: 43534389, downloadBytes: 65000000, host: 'this site', licence: 'MIT', bundle: true, state: 'absent' },
    { id: 'tesseract-eng', label: 'Text in images', purpose: 'p', bytes: 4113088, downloadBytes: 9000000, host: 'this site', licence: 'Apache-2.0', bundle: true, state: 'absent' },
  ] });
  const w = sheet(page);
  await expect(w).toContainText('74 MB');
  await page.evaluate(() => __sift.engine.emit('models', { id: 'whisper-tiny.en', label: 'Speech (English)', purpose: 'p', bytes: 43534389, downloadBytes: 0, host: 'this site', licence: 'MIT', bundle: true, state: 'ready' }));
  await expect(w).toContainText('9 MB');
  await page.evaluate(() => __sift.engine.emit('models', { id: 'tesseract-eng', label: 'Text in images', purpose: 'p', bytes: 4113088, downloadBytes: 0, host: 'this site', licence: 'Apache-2.0', bundle: true, state: 'ready' }));
  await expect(w.getByRole('checkbox')).toHaveCount(0);
});

test('browser Welcome: dropped files become a snapshot source', async ({ page }) => {
  await open(page, srv, { kind: 'web', empty: true });
  await spyAddRoot(page);
  await sheet(page).evaluate((box) => {
    const dt = new DataTransfer();
    dt.items.add(new File(['hello'], 'notes.txt', { type: 'text/plain' }));
    dt.items.add(new File(['hi'], 'todo.md', { type: 'text/markdown' }));
    box.dispatchEvent(new DragEvent('drop', { dataTransfer: dt, bubbles: true, cancelable: true }));
  });
  await expect.poll(() => page.evaluate(() => __added.length)).toBe(1);
  const a = await page.evaluate(() => __added[0]);
  expect(a.source).toBe('files');
  expect(a.files).toBe(2);
  expect(a.rels.sort()).toEqual(['notes.txt', 'todo.md']);
  await finish(page, 'Dropped files');
});

test('Safari-style browser Welcome: snapshot folders through the directory input, with the notes', async ({ page }) => {
  await open(page, srv, { kind: 'web', empty: true, caps: { directoryPicker: false, snapshotRoots: true, organize: false, watchFolders: false } });
  await spyAddRoot(page);
  const w = sheet(page);
  await expect(w.locator('.welcome-note').first()).toBeVisible();
  const input = w.locator('input[type="file"][webkitdirectory]');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'p12-welcome-'));
  fs.mkdirSync(path.join(dir, 'Taxes'));
  fs.writeFileSync(path.join(dir, 'Taxes', 'a.txt'), 'a');
  fs.writeFileSync(path.join(dir, 'Taxes', 'b.txt'), 'b');
  await input.setInputFiles(path.join(dir, 'Taxes'));
  fs.rmSync(dir, { recursive: true, force: true });
  await expect.poll(() => page.evaluate(() => __added.length)).toBe(1);
  const a = await page.evaluate(() => __added[0]);
  expect(a).toMatchObject({ source: 'files', name: 'Taxes', files: 2 });
  expect(a.rels.sort()).toEqual(['Taxes/a.txt', 'Taxes/b.txt']);
  expect((await calls(page, 'pickFolders')).length).toBe(0);
});

test('Mac Welcome: a folder that is already a source is "already included" (same_root), never an error', async ({ page }) => {
  const app = await open(page, srv, { kind: 'mac', empty: true });
  await spyAddRoot(page);
  const w = sheet(page);
  const grid = w.getByRole('group', { name: 'Folders to search' });
  // a picked folder that is a standard folder by its full path is listed (no string comparison with "~/…")
  await page.evaluate(() => { __siftFake.pickFolders = async () => [{ source: 'path', path: '/Users/u/Documents' }]; });
  await grid.getByRole('button', { name: 'Add another folder…' }).click();
  await expect(grid.locator('[data-folder="Documents"]')).toHaveCount(2);
  await w.getByRole('checkbox', { name: HELPER }).uncheck();
  await w.getByRole('button', { name: 'Start' }).click();
  await finish(page, '5 folders');
  // "~/Documents" was expanded by the engine, so the picked full path came back same_root and was skipped quietly
  expect(await page.evaluate(() => __added.map((a) => a.path))).toEqual(['~/Desktop', '~/Documents', '~/Downloads', '~/Pictures', '~/Movies', '/Users/u/Documents']);
  expect(await page.evaluate(() => __siftFake.state.roots.map((r) => r.path))).toEqual(
    ['/Users/u/Desktop', '/Users/u/Documents', '/Users/u/Downloads', '/Users/u/Pictures', '/Users/u/Movies']);
  expect(app.errors).toEqual([]);
});

test('Mac Welcome: only already-added folders → success toast "… already included", no error state', async ({ page }) => {
  await open(page, srv, { kind: 'mac', empty: true });
  await page.evaluate(() => { __siftFake.state.roots.push({ id: 7, kind: 'path', name: 'Pictures', path: '/Users/u/Pictures', state: 'ok', settings: { exclude: [], namesOnly: [] } }); });
  const w = sheet(page);
  const grid = w.getByRole('group', { name: 'Folders to search' });
  for (const n of ['Desktop', 'Documents', 'Downloads', 'Movies']) await grid.getByRole('checkbox', { name: n }).uncheck();
  await w.getByRole('checkbox', { name: HELPER }).uncheck();
  await w.getByRole('button', { name: 'Start' }).click();
  await expect(w).toHaveCount(0);
  await expect(page.locator('.toast').last()).toContainText('Pictures is already included.');
});

test('Mac Welcome: dropping a folder that is already a source marks it "Already included"', async ({ page }) => {
  await open(page, srv, { kind: 'mac', empty: true });
  await page.evaluate(() => { __siftFake.state.roots.push({ id: 7, kind: 'path', name: 'Dropped', path: '/Users/u/Dropped', state: 'ok', settings: { exclude: [], namesOnly: [] } }); });
  await sheet(page).evaluate((box) => {
    const dt = new DataTransfer();
    dt.items.add(new File(['x'], 'ignored.txt'));
    box.dispatchEvent(new DragEvent('drop', { dataTransfer: dt, bubbles: true, cancelable: true }));
  });
  const tile = sheet(page).locator('[data-folder="Dropped"]');
  await expect(tile).toHaveClass(/is-included/);
  await expect(tile).toContainText('Already included');
  await expect(sheet(page).locator('.sheet-status')).toHaveText('Dropped is already included.');
  await expect(sheet(page).locator('.sheet-status')).not.toHaveClass(/is-error/);
});

test('browser Welcome: §3.9 "folder blocked" when the picker refuses a system folder, with Choose a folder', async ({ page }) => {
  await onPlatform(page, 'macOS');
  const app = await open(page, srv, { kind: 'web', empty: true });
  await spyAddRoot(page);
  await page.evaluate(() => {
    const e = __siftFake;
    const orig = e.pickFolders.bind(e);
    let n = 0;
    // what host.js pickFolders throws for a SecurityError / NotAllowedError from showDirectoryPicker
    e.pickFolders = async () => {
      n += 1;
      if (n === 1) { e.calls.push({ method: 'pickFolders', args: [] }); throw e._err('E_PERMISSION', "The browser won't share that folder. Pick a folder inside it, or use the Mac app.", { reason: 'refused' }); }
      if (n === 2) { e.calls.push({ method: 'pickFolders', args: [] }); throw e._err('E_PERMISSION', 'refused', { reason: 'refused', name: 'Documents' }); }
      return orig();
    };
  });
  const w = sheet(page);
  await w.getByRole('button', { name: 'Choose a folder' }).click();
  const status = w.locator('.sheet-status');
  await expect(status).toContainText("Chrome doesn't let websites open that folder. Pick a folder inside it, or use the Mac app for whole-Mac search.");
  await expect(status).toHaveClass(/is-error/);
  // the folder's name when the engine knows it
  await status.getByRole('button', { name: 'Choose a folder' }).click();
  await expect(status).toContainText("Chrome doesn't let websites open your whole Documents folder. Pick a folder inside it, or use the Mac app for whole-Mac search.");
  // [Choose a folder] picks again (inside the click) and continues normally
  await status.getByRole('button', { name: 'Choose a folder' }).click();
  await finish(page, 'Projects');
  expect((await calls(page, 'pickFolders')).length).toBe(3);
  expect(await page.evaluate(() => __added.map((a) => a.name))).toEqual(['Projects']);
  expect(app.errors).toEqual([]);
});
