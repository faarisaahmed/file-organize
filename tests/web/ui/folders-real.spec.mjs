// The folder views on the real engines, through the page and down to the files: open the tree, drop a file on a folder, undo,
// make a folder, sort with a rule, undo. Owner: W4-FOLDERS-UI. (The cases against the FakeEngine are in folders.spec.mjs.)
//   - browser engine: the real app over an OPFS folder (runs with the other specs)
//   - Mac engine: tests/e2e/test_mac_folders.py starts the headless app over a folder on the disk and runs this file with
//     SIFT_MAC_PAGE={port, cookie, dir}
import fs from 'node:fs';
import path from 'node:path';
import { test, expect, devices } from 'playwright/test';
import { startServer, openApp, collectErrors, requestLog } from '../lib.mjs';

const MAC = process.env.SIFT_MAC_PAGE ? JSON.parse(process.env.SIFT_MAC_PAGE) : null;
const NAME = 'Cabinet';
// test_mac_folders.py writes the same tree
const TREE = { 'Inbox/letter.txt': 'Dear harbour master', 'Inbox/notes.txt': 'Notes about the lighthouse', 'Inbox/list.txt': 'rope, paint, lamp', 'Inbox/tool.py': 'print("lamp")\n',
  'Papers/old.txt': 'An old paper' };

// Playwright's desktop Chrome says it is on Windows, where the browser cannot keep a moved file's date: every drop then opens the
// preview with that warning. A Mac moves at once.
test.use({ userAgent: devices['Desktop Chrome'].userAgent.replace(/\([^)]*\)/, '(Macintosh; Intel Mac OS X 10_15_7)') });

/** @param disk () -> every file of the folder {path: text} and `dirs`, read past the engine */
async function flow(page, disk) {
  const treeRow = (name) => page.locator('#view-sidebar .ft-row').filter({ has: page.locator('.ft-name', { hasText: new RegExp(`^${name}$`) }) });
  const row = (name) => page.locator('#results-list [data-id]').filter({ hasText: name });
  const tile = (name) => page.locator('#results-lead .fv-tile').filter({ has: page.locator('.fv-name', { hasText: new RegExp(`^${name}$`) }) });
  const toast = (text) => page.locator('#view-toasts .toast').filter({ hasText: text });
  const files = async () => Object.keys((await disk()).files).sort();
  const kinds = () => page.evaluate(() => { const f = __sift.store.get('facets'); return f && Object.fromEntries(f.kinds.map((k) => [k.value, k.count])); });
  const start = Object.keys(TREE).sort();
  expect(await files()).toEqual(start);

  // the tree, one folder, its files and the counts of the filter buttons
  await expect(treeRow(NAME)).toBeVisible();
  if (await treeRow(NAME).getAttribute('aria-expanded') !== 'true') await treeRow(NAME).locator('.ft-twist').click();
  await treeRow('Inbox').click();
  await expect(page.locator('#view-folders .fb-crumb')).toHaveText([NAME, 'Inbox']);
  await expect(page.locator('#results-list [data-id]')).toHaveCount(4);
  await expect.poll(kinds).toEqual({ documents: 3, code: 1 });

  // drop a file on a folder of the tree: moved on the disk, gone from the list, the counts follow
  await row('letter.txt').hover();                       // waits until it stands still
  const a = await row('letter.txt').boundingBox();
  await page.mouse.move(a.x + 60, a.y + a.height / 2);
  await page.mouse.down();
  await page.mouse.move(a.x + 72, a.y + a.height / 2 + 6, { steps: 4 });
  const b = await treeRow('Papers').boundingBox();
  await page.mouse.move(b.x + b.width / 2, b.y + b.height / 2, { steps: 8 });
  await page.mouse.move(b.x + b.width / 2 + 2, b.y + b.height / 2, { steps: 2 });
  await expect(treeRow('Papers')).toHaveClass(/is-drop/);
  await page.mouse.up();
  await expect(toast('Moved 1 file to Papers')).toBeVisible({ timeout: 20000 });
  expect(await files()).toEqual(['Inbox/list.txt', 'Inbox/notes.txt', 'Inbox/tool.py', 'Papers/letter.txt', 'Papers/old.txt']);
  expect((await disk()).files['Papers/letter.txt']).toBe(TREE['Inbox/letter.txt']);
  await expect(row('letter.txt')).toHaveCount(0);
  await expect.poll(kinds).toEqual({ documents: 2, code: 1 });
  await expect(treeRow('Papers').locator('.ft-count')).toHaveText('2');
  await toast('Moved 1 file to Papers').getByRole('button', { name: 'Undo' }).click();
  await expect(row('letter.txt')).toBeVisible({ timeout: 20000 });
  await expect.poll(files).toEqual(start);
  await expect.poll(kinds).toEqual({ documents: 3, code: 1 });

  // a new folder next to it
  await page.locator('#view-folders .fb-crumb').first().click();
  await expect(tile('Inbox')).toBeVisible();
  await page.locator('#view-folders').getByRole('button', { name: 'New folder' }).click();
  await page.getByRole('textbox', { name: 'Name of the new folder' }).fill('Sorted');
  await page.keyboard.press('Enter');
  await expect(tile('Sorted')).toBeFocused({ timeout: 20000 });
  expect((await disk()).dirs).toContain('Sorted');

  // a rule: documents into Sorted; previewed, run, undone
  await page.evaluate(async () => { (await import(new URL('ui/actions.js', document.baseURI).href)).openSheet('rules', {}); });
  const sheet = page.locator('.rules-sheet');
  await sheet.getByRole('button', { name: 'New rule' }).click();
  await sheet.getByRole('button', { name: 'Documents', exact: true }).click();
  await sheet.getByRole('group', { name: 'Move to' }).getByRole('treeitem', { name: /^Sorted/ }).click();
  await sheet.getByRole('button', { name: 'Add rule' }).click();
  await sheet.getByRole('button', { name: 'Preview' }).click();
  const org = page.locator('.organize-sheet');
  await expect(org.locator('.plan-row')).toHaveCount(4, { timeout: 20000 });
  expect(await files()).toEqual(start);                                                     // a preview changes nothing
  await org.getByRole('button', { name: 'Sort 4 files' }).click();
  await expect(toast('Sorted 4 files')).toBeVisible({ timeout: 20000 });
  expect(await files()).toEqual(['Inbox/tool.py', 'Sorted/letter.txt', 'Sorted/list.txt', 'Sorted/notes.txt', 'Sorted/old.txt']);
  await toast('Sorted 4 files').getByRole('button', { name: 'Undo' }).click();
  await expect.poll(files, { timeout: 20000 }).toEqual(start);
  expect((await disk()).files).toEqual(TREE);
}

test('browser engine: a drop, a new folder and auto-sort change the files, and Undo puts them back', async ({ page }) => {
  test.skip(Boolean(MAC), 'the run for the Mac engine');
  test.setTimeout(120000);
  const srv = await startServer();
  try {
    const app = await openApp(page, srv, { engine: 'web' });
    await page.evaluate(async ([name, tree]) => {
      const root = await navigator.storage.getDirectory();
      const top = await root.getDirectoryHandle(name, { create: true });
      for (const [rel, text] of Object.entries(tree)) {
        const parts = rel.split('/');
        let dir = top;
        for (const p of parts.slice(0, -1)) dir = await dir.getDirectoryHandle(p, { create: true });
        const w = await (await dir.getFileHandle(parts.at(-1), { create: true })).createWritable();
        await w.write(text);
        await w.close();
      }
      await __sift.engine.addRoot({ source: 'handle', handle: top });
      __sift.store.set({ sheet: null });
    }, [NAME, TREE]);
    await page.waitForFunction(async (n) => { const s = await __sift.engine.status(); return s.roots[0] && s.roots[0].state === 'ok' && s.roots[0].fileCount === n; }, Object.keys(TREE).length, { timeout: 60000 });
    await page.evaluate(() => __sift.store.set({ sheet: null }));
    await flow(page, () => page.evaluate(async (name) => {
      const files = {}; const dirs = [];
      const walk = async (dir, at) => {
        for await (const [n, h] of dir.entries()) {
          if (n === '_Sift Trash') continue;                                                // Sift's own journal copies
          if (h.kind === 'directory') { dirs.push(at + n); await walk(h, `${at}${n}/`); } else files[at + n] = await (await h.getFile()).text();
        }
      };
      await walk(await (await navigator.storage.getDirectory()).getDirectoryHandle(name), '');
      return { files, dirs };
    }, NAME));
    expect(app.errors).toEqual([]);
    expect(app.requests.external()).toEqual([]);
  } finally { await srv.close(); }
});

test('Mac engine: a drop, a new folder and auto-sort change the files, and Undo puts them back', async ({ page, context }) => {
  test.skip(!MAC, 'needs the Mac app: tests/e2e/test_mac_folders.py');
  test.setTimeout(120000);
  const origin = `http://127.0.0.1:${MAC.port}`;
  const [name, value] = MAC.cookie.split('=');
  await context.addCookies([{ name, value, domain: '127.0.0.1', path: '/', httpOnly: true, sameSite: 'Strict' }]);
  const errors = collectErrors(page);
  const requests = requestLog(page, origin);
  await page.goto(`${origin}/`);
  await page.waitForFunction(() => globalThis.__sift && globalThis.__sift.ready === true, null, { timeout: 30000 });
  await page.evaluate(() => __sift.store.set({ sheet: null }));
  await flow(page, () => {
    const files = {}; const dirs = [];
    const walk = (at) => {
      for (const e of fs.readdirSync(path.join(MAC.dir, at), { withFileTypes: true })) {
        const rel = at ? `${at}/${e.name}` : e.name;
        if (e.isDirectory()) { dirs.push(rel); walk(rel); } else if (e.name !== '.DS_Store') files[rel] = fs.readFileSync(path.join(MAC.dir, rel), 'utf8');
      }
    };
    walk('');
    return { files, dirs };
  });
  expect(errors).toEqual([]);
  expect(requests.external()).toEqual([]);
});

test('standard folders on the Mac app: listed without being read, added with one click, right counts', async ({ page, context }) => {
  test.skip(!MAC || !MAC.home, 'needs the Mac app: tests/e2e/test_mac_folders.py');
  test.setTimeout(90000);
  const origin = `http://127.0.0.1:${MAC.port}`;
  const [name, value] = MAC.cookie.split('=');
  await context.addCookies([{ name, value, domain: '127.0.0.1', path: '/', httpOnly: true, sameSite: 'Strict' }]);
  const errors = collectErrors(page);
  await page.goto(`${origin}/`);
  await page.waitForFunction(() => globalThis.__sift && globalThis.__sift.ready === true, null, { timeout: 30000 });
  await page.evaluate(() => __sift.store.set({ sheet: null }));
  const row = (n) => page.locator('#view-sidebar .ft-row').filter({ has: page.locator('.ft-name', { hasText: new RegExp(`^${n}$`) }) });
  const names = page.locator('#view-sidebar .ft-row .ft-name');
  const roots = () => page.evaluate(async () => (await __sift.engine.status()).roots.map((r) => r.name));
  await expect(names).toHaveText(['More folders']);
  await row('More folders').click();
  await expect(names).toHaveText(['More folders', 'Desktop', 'Documents', 'Downloads', 'Pictures', 'Movies', 'Music']);
  expect(await roots()).toEqual([]);
  await row('Documents').click();
  await page.locator('.add-place').getByRole('button', { name: 'Add' }).click();
  await expect(page.locator('#view-folders .fb-crumb')).toHaveText(['Documents'], { timeout: 20000 });
  expect(await roots()).toEqual(['Documents']);
  await expect(row('Documents').locator('.ft-count')).toHaveText('2', { timeout: 30000 });
  await expect(row('Letters')).toHaveAttribute('aria-level', '2');                         // the only added folder opens by itself
  // a folder that is not there (no Music in this home): the panel says so
  await row('Music').click();
  await page.locator('.add-place').getByRole('button', { name: 'Add' }).click();
  await expect(page.locator('.add-place .pop-status.is-error')).not.toBeEmpty({ timeout: 20000 });
  await page.keyboard.press('Escape');
  // the whole home folder takes Documents in: its row is the subfolder now, and the others have theirs
  await page.evaluate((path) => __sift.engine.addRoot({ source: 'path', path }), MAC.home);
  await expect(names.first()).toHaveText('Desktop', { timeout: 30000 });
  await expect(row('Documents').locator('.ft-count')).toHaveText('2', { timeout: 30000 });
  await row('Documents').click();
  await expect(page.locator('#view-folders .fb-crumb').last()).toHaveText('Documents');
  await expect(page.locator('#view-folders .fb-crumb')).toHaveCount(2);
  await expect(row('Documents')).toHaveCount(1);
  expect(errors).toEqual(['console: Failed to load resource: the server responded with a status of 404 (Not Found)']);      // the browser's own line about the missing Music
});
