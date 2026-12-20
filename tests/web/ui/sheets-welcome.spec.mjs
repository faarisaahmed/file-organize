// P12 (docs/SPEC.md §3.8, §14.1): the Welcome sheet. Mac: folder tiles incl. Pictures/Movies, the speech checkbox
// → downloadModels(['bundle']), drop → droppedPaths. Browser: computed download size, Choose a folder, drop,
// restore from a backup file, the snapshot path.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test, expect } from 'playwright/test';
import { startServer, open, calls } from './sheets-util.mjs';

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

test('Mac Welcome: folders incl. Pictures and Movies, Music unticked, speech bundle, Start adds each folder', async ({ page }) => {
  const app = await open(page, srv, { kind: 'mac', empty: true });
  await spyAddRoot(page);
  const w = sheet(page);
  await expect(w.getByRole('heading', { name: /Make your files searchable/ })).toBeVisible();
  const grid = w.getByRole('group', { name: 'Folders to search' });
  for (const n of ['Desktop', 'Documents', 'Downloads', 'Pictures', 'Movies']) await expect(grid.getByRole('checkbox', { name: n })).toBeChecked();
  await expect(grid.getByRole('checkbox', { name: 'Music' })).not.toBeChecked();
  // the speech offer shows the computed bundle size and host
  const speech = w.getByRole('checkbox', { name: /Also turn speech into searchable text/ });
  await expect(speech).toBeChecked();
  await expect(w).toContainText('148 MB from huggingface.co');
  await grid.getByRole('checkbox', { name: 'Downloads' }).uncheck();
  // Add another folder… → pickFolders → a new ticked tile
  await grid.getByRole('button', { name: 'Add another folder…' }).click();
  await expect(grid.getByRole('checkbox', { name: 'Projects' })).toBeChecked();
  await w.getByRole('button', { name: 'Start' }).click();
  await expect(w).toHaveCount(0);
  const added = await page.evaluate(() => __added);
  expect(added.map((a) => a.path)).toEqual(['~/Desktop', '~/Documents', '~/Pictures', '~/Movies', '/Users/u/Projects']);
  expect((await calls(page, 'downloadModels')).map((c) => c.args)).toEqual([[['bundle']]]);
  await expect(page.locator('.toast').last()).toContainText('Finding files in 5 folders');
  expect(app.errors).toEqual([]);
});

test('Mac Welcome: unticking speech downloads nothing; a refused folder lets you continue', async ({ page }) => {
  await open(page, srv, { kind: 'mac', empty: true });
  await page.evaluate(() => {
    const e = __siftFake; const orig = e.addRoot.bind(e);
    e.addRoot = async (src) => { if (/Movies/.test(src.path)) throw e._err('E_INTERNAL', 'nope'); return orig(src); };
  });
  const w = sheet(page);
  await w.getByRole('checkbox', { name: /Also turn speech/ }).uncheck();
  await w.getByRole('button', { name: 'Start' }).click();
  await expect(w.locator('.sheet-status')).toContainText('Movies');
  await expect(w.getByRole('button', { name: 'Continue' })).toBeVisible();
  await w.getByRole('button', { name: 'Continue' }).click();
  await expect(w).toHaveCount(0);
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
  const app = await open(page, srv, { kind: 'web', empty: true });
  await spyAddRoot(page);
  const w = sheet(page);
  // the speech bundle: whisper-tiny.en 65 MB (tesseract-eng is already ready, mobileclip is not in the bundle)
  await expect(w).toContainText('One-time download, 65 MB from this site');
  await expect(w.getByRole('link', { name: /get the Mac app/ })).toHaveAttribute('href', '../#mac');
  // restore tags from a backup file
  const backup = { format: 'sift-userdata', version: 1, files: [{ relPath: 'Pictures/IMG_4821.JPG', tags: ['dog'] }, { relPath: 'Nope/x.txt', tags: ['a'] }] };
  await w.locator('input[type="file"][accept*="json"]').setInputFiles({ name: 'Sift backup.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(backup)) });
  await expect(w.locator('.sheet-status')).toContainText('Kept the tags for 2 files. They appear when you add their folder.');
  expect((await calls(page, 'importUserData'))[0].args).toEqual(['sift-userdata']);
  // a file that is not JSON
  await w.locator('input[type="file"][accept*="json"]').setInputFiles({ name: 'junk.json', mimeType: 'application/json', buffer: Buffer.from('not json') });
  await expect(w.locator('.sheet-status')).toContainText('This is not a Sift backup file.');
  // Choose a folder → pickFolders inside the click → addRoot → downloadModels(['bundle'])
  await w.getByRole('button', { name: 'Choose a folder' }).click();
  await expect(w).toHaveCount(0);
  expect((await calls(page, 'pickFolders')).length).toBe(1);
  expect(await page.evaluate(() => __added.map((a) => a.name))).toEqual(['Projects']);
  expect((await calls(page, 'downloadModels')).map((c) => c.args)).toEqual([[['bundle']]]);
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
  await expect(w.getByRole('checkbox', { name: /Also turn speech/ })).toHaveCount(0);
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
