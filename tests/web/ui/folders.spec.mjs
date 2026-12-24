// The folder views in the page (views/folders.js, views/folders/_*.js, the tree of views/sidebar.js) against the FakeEngine and
// the sample library: tree, folder view, crumbs, search inside a folder, new folder, dragging, the Move sheet, auto-sort.
// Owner: W4-FOLDERS-UI. (The decisions without a page are in folders.test.mjs.)
import { test, expect } from 'playwright/test';
import { startServer, openApp } from '../lib.mjs';

let srv;
test.beforeAll(async () => { srv = await startServer(); });
test.afterAll(async () => { if (srv) await srv.close(); });

const boot = async (page, fake = {}, size = { width: 1360, height: 860 }) => {
  await page.setViewportSize(size);
  return openApp(page, srv, { fake: { kind: 'mac', ...fake } });
};
const calls = (page, method) => page.evaluate((m) => __siftFake.calls.filter((c) => c.method === m).map((c) => c.args), method);
const get = (page, key) => page.evaluate((k) => { const v = __sift.store.get(k); return v instanceof Set ? [...v] : v; }, key);
const treeRow = (page, name) => page.locator('#view-sidebar .ft-row').filter({ has: page.locator('.ft-name', { hasText: new RegExp(`^${name}$`) }) });
const tile = (page, name) => page.locator('#results-lead .fv-tile').filter({ has: page.locator('.fv-name', { hasText: new RegExp(`^${name}$`) }) });
const crumbs = (page) => page.locator('#view-folders .fb-crumb');
const file = (page, id) => page.locator(`#hit-${id}`);
const toast = (page) => page.locator('#view-toasts .toast');
const mod = (page) => page.evaluate(async () => ((await import(new URL('ui/keys.js', document.baseURI).href)).isMac ? 'Meta' : 'Control'));
/** Drag with the mouse, in steps: the browser starts a drag only after a few moves. */
async function drag(page, from, to, { drop = true } = {}) {
  const a = await from.boundingBox();
  await page.mouse.move(a.x + 60, a.y + a.height / 2);
  await page.mouse.down();
  await page.mouse.move(a.x + 72, a.y + a.height / 2 + 6, { steps: 4 });
  const b = await to.boundingBox();
  await page.mouse.move(b.x + b.width / 2, b.y + b.height / 2, { steps: 8 });
  await page.mouse.move(b.x + b.width / 2 + 2, b.y + b.height / 2, { steps: 2 });
  if (drop) await page.mouse.up();
}

test('sidebar tree: folders with counts, one level at a time; a click shows the folder and marks its row', async ({ page }) => {
  const app = await boot(page);
  const tree = page.locator('#view-sidebar').getByRole('tree', { name: 'Folders' });
  await expect(tree).toBeVisible();
  await expect(treeRow(page, 'u')).toHaveAttribute('aria-expanded', 'true');       // the only added folder is open
  await expect(treeRow(page, 'Documents')).toHaveAttribute('aria-level', '2');
  await expect(treeRow(page, 'Movies').locator('.ft-count')).toHaveText('2');
  await expect(treeRow(page, 'Movies')).not.toHaveAttribute('aria-expanded', /.*/);
  expect((await calls(page, 'browseFolder')).map((a) => a[1])).toEqual(['']);
  await treeRow(page, 'Documents').click();
  await expect(treeRow(page, 'Documents')).toHaveAttribute('aria-current', 'page');
  await expect(page.locator('#view-sidebar .sb-row[aria-current="page"]')).toHaveCount(0);
  await expect(crumbs(page)).toHaveText(['u', 'Documents']);
  await expect(page.locator('#results-list .tile')).toHaveCount(4);
  await expect(page.locator('.qpill')).toContainText(['In Documents']);
  // the arrow opens a level without leaving the page
  await treeRow(page, 'Code').locator('.ft-twist').click();
  await expect(treeRow(page, 'kestrel')).toBeVisible();
  await expect(crumbs(page)).toHaveText(['u', 'Documents']);
  expect(app.errors).toEqual([]);
});

test('tree by keyboard: arrows open, close and move, letters jump, Enter opens the folder, Shift+F10 is its menu', async ({ page }) => {
  const app = await boot(page);
  await expect(treeRow(page, 'Documents')).toBeVisible();
  await treeRow(page, 'u').focus();
  await page.keyboard.press('d');
  await expect(treeRow(page, 'Desktop')).toBeFocused();
  await page.keyboard.press('ArrowDown');
  await expect(treeRow(page, 'Documents')).toBeFocused();
  await page.keyboard.press('ArrowRight');
  await expect(treeRow(page, 'Documents')).toHaveAttribute('aria-expanded', 'true');
  await expect(treeRow(page, 'Documents')).toBeFocused();
  await page.keyboard.press('ArrowRight');
  await expect(treeRow(page, 'Invoices')).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(crumbs(page)).toHaveText(['u', 'Documents', 'Invoices']);
  await expect(treeRow(page, 'Invoices')).toBeFocused();
  await page.keyboard.press('ArrowLeft');
  await expect(treeRow(page, 'Documents')).toBeFocused();
  await page.keyboard.press('ArrowLeft');
  await expect(treeRow(page, 'Invoices')).toHaveCount(0);
  await page.keyboard.press('Shift+F10');
  await expect(page.getByRole('menuitem', { name: 'New folder…' })).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(treeRow(page, 'Documents')).toBeFocused();
  expect(app.errors).toEqual([]);
});

test('folder view: tiles, crumbs, the enclosing folder, back, and the whole folder with everything inside', async ({ page }) => {
  const app = await boot(page);
  await treeRow(page, 'u').click();
  await expect(page.locator('#results-lead .fv-label').first()).toHaveText('9 folders');
  await expect(tile(page, 'Documents')).toContainText('9 files');
  await expect(tile(page, 'Pictures')).toBeVisible();
  await tile(page, 'Pictures').click();
  await expect(crumbs(page)).toHaveText(['u', 'Pictures']);
  await expect(page.locator('#results-lead .fv-none')).toContainText('No files directly in this folder.');
  await page.getByRole('button', { name: 'Show all 2 files inside' }).click();
  await expect(page.locator('#results-list .tile')).toHaveCount(2);
  await expect(page.locator('#view-folders').getByRole('button', { name: 'All inside' })).toHaveAttribute('aria-pressed', 'true');
  await expect(tile(page, '2026')).toHaveCount(0);
  await page.locator('#view-folders').getByRole('button', { name: 'This folder', exact: true }).click();
  await tile(page, '2026').click();
  await expect(crumbs(page)).toHaveText(['u', 'Pictures', '2026']);
  await expect(treeRow(page, '2026')).toHaveAttribute('aria-current', 'page');            // the tree opened the way
  await page.keyboard.press(`${await mod(page)}+ArrowUp`);
  await expect(crumbs(page)).toHaveText(['u', 'Pictures']);
  await crumbs(page).first().click();
  await expect(crumbs(page)).toHaveText(['u']);
  await expect(page.getByRole('button', { name: 'Enclosing folder' })).toBeDisabled();
  await page.goBack();
  await expect(crumbs(page)).toHaveText(['u', 'Pictures']);
  await page.reload();
  await page.waitForFunction(() => globalThis.__sift && globalThis.__sift.ready);
  await expect(crumbs(page)).toHaveText(['u', 'Pictures']);
  expect(app.errors).toEqual([]);
});

test('folder view by keyboard: from the field into the folders, on to the files, and back up', async ({ page }) => {
  const app = await boot(page);
  await treeRow(page, 'u').click();
  await expect(tile(page, 'Archive')).toBeVisible();
  await page.locator('#search-input').focus();
  await page.keyboard.press('ArrowDown');
  await expect(tile(page, '\\.ssh')).toBeFocused();
  await page.keyboard.press('ArrowRight');
  await expect(tile(page, 'Archive')).toBeFocused();
  await page.keyboard.press('ArrowRight');
  await expect(tile(page, 'Code')).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(crumbs(page)).toHaveText(['u', 'Code']);
  await expect(tile(page, 'billing')).toBeFocused();
  await page.keyboard.press(`${await mod(page)}+ArrowUp`);
  await expect(tile(page, 'Code')).toBeFocused();                                          // back on the folder it came from
  await page.keyboard.press('End');
  await page.keyboard.press('ArrowDown');
  await expect.poll(() => get(page, 'previewId')).toBe(17);                                // notes.md, the only file here
  await page.locator('#results-list').press('ArrowUp');
  await expect(page.locator('#results-lead .fv-tile:focus')).toHaveCount(1);
  expect(app.errors).toEqual([]);
});

test('searching inside a folder: the pill keeps it, a crumb widens it, removing the pill searches everywhere', async ({ page }) => {
  const app = await boot(page);
  await treeRow(page, 'Documents').click();
  await expect(page.locator('#results-list .tile')).toHaveCount(4);
  await page.fill('#search-input', 'lighthouse');
  await page.press('#search-input', 'Enter');
  await expect.poll(async () => (await calls(page, 'search')).at(-1)[0]).toBe('in:/Users/u/Documents lighthouse');
  await expect(crumbs(page)).toHaveText(['u', 'Documents']);
  await expect(page.locator('#results-lead')).toBeEmpty();
  await crumbs(page).first().click();
  await expect.poll(() => get(page, 'q')).toBe('in:/Users/u lighthouse');
  await expect(page.locator('#search-input')).toHaveValue('lighthouse');
  await page.locator('.qpill .qpill-x').first().click();
  await expect.poll(() => get(page, 'q')).toBe('lighthouse');
  await expect(page.locator('#view-folders')).toBeHidden();
  expect(app.errors).toEqual([]);
});

test('new folder: named in a popover, shown and focused at once, Undo takes it away', async ({ page }) => {
  const app = await boot(page);
  await treeRow(page, 'Documents').click();
  await expect(tile(page, 'Invoices')).toBeVisible();
  await page.locator('#view-folders').getByRole('button', { name: 'New folder' }).click();
  const field = page.getByRole('textbox', { name: 'Name of the new folder' });
  await expect(field).toBeFocused();
  await expect(page.getByRole('button', { name: 'Create' })).toBeDisabled();
  await field.fill('Letters');
  await field.press('Enter');
  await expect(tile(page, 'Letters')).toBeFocused();
  await expect(tile(page, 'Letters')).toContainText('Empty');
  expect(await calls(page, 'createFolder')).toEqual([[1, 'Documents', 'Letters']]);
  await expect(toast(page)).toContainText('Made the folder “Letters”');
  await toast(page).getByRole('button', { name: 'Undo' }).click();
  await expect(toast(page).filter({ hasText: 'Removed the folder “Letters”' })).toBeVisible();
  await expect(tile(page, 'Letters')).toHaveCount(0);
  // an empty folder says so and offers one too
  await page.evaluate(() => { __siftFake.state.dirs = ['Documents/Void']; });
  await page.evaluate(async () => { const m = await import(new URL('ui/views/preview/_search.js', document.baseURI).href); await m.controller({ store: __sift.store, engine: __sift.engine }).openFolder({ rootId: 1, rel: 'Documents/Void' }); });
  await expect(page.getByRole('heading', { name: 'This folder is empty' })).toBeVisible();
  expect(app.errors).toEqual([]);
});

test('dragging: a drop on a folder moves the picked files at once, with Undo; folders that cannot take them say no', async ({ page }) => {
  const app = await boot(page);
  await treeRow(page, 'Documents').click();
  await expect(file(page, 12)).toBeVisible();
  await page.evaluate(() => __sift.store.set({ selection: new Set([12, 13]) }));
  await drag(page, file(page, 12), tile(page, 'Work'), { drop: false });
  await expect(tile(page, 'Work')).toHaveClass(/is-drop/);
  await page.mouse.up();
  await expect(toast(page)).toContainText('Moved 2 files to Work');
  expect((await calls(page, 'planOrganize'))[0][0]).toEqual({ op: 'move', ids: [13, 12], dest: { rootId: 1, rel: 'Documents/Work' }, template: null });
  await expect(page.locator('.organize-sheet')).toHaveCount(0);
  await expect(file(page, 12)).toHaveCount(0);
  await toast(page).getByRole('button', { name: 'Undo' }).click();
  await expect(file(page, 12)).toBeVisible();
  // onto the folder they are in: nothing happens
  const before = (await calls(page, 'planOrganize')).length;
  await drag(page, file(page, 12), treeRow(page, 'Documents'), { drop: false });
  await expect(treeRow(page, 'Documents')).toHaveClass(/is-nodrop/);
  await page.mouse.up();
  await page.waitForTimeout(200);
  expect((await calls(page, 'planOrganize')).length).toBe(before);
  await expect(page.locator('.is-nodrop, .is-drop')).toHaveCount(0);
  expect(app.errors).toEqual([]);
});

test('dragging onto the tree: a closed folder opens under the files; a plan with something to say opens the preview', async ({ page }) => {
  const app = await boot(page);
  await treeRow(page, 'Desktop').click();
  await expect(file(page, 20)).toBeVisible();
  await expect(treeRow(page, 'Documents')).toHaveAttribute('aria-expanded', 'false');
  await drag(page, file(page, 20), treeRow(page, 'Documents'), { drop: false });
  await expect(treeRow(page, 'Documents')).toHaveAttribute('aria-expanded', 'true', { timeout: 3000 });
  await page.evaluate(() => {
    const plan = __siftFake.planOrganize.bind(__siftFake);
    __siftFake.planOrganize = async (r) => { const p = await plan(r); p.warnings = [{ code: 'names_only', message: 'Some of these files are private.', count: 1 }]; return p; };
  });
  const to = await treeRow(page, 'Work').boundingBox();
  await page.mouse.move(to.x + 60, to.y + 10, { steps: 6 });
  await page.mouse.move(to.x + 63, to.y + 11, { steps: 2 });
  await expect(treeRow(page, 'Work')).toHaveClass(/is-drop/);
  await page.mouse.up();
  await expect(page.locator('.organize-sheet')).toContainText('Some of these files are private.');
  await expect(page.locator('.organize-sheet')).toContainText('To: u / Documents / Work');
  expect(await calls(page, 'applyPlan')).toEqual([]);
  expect(app.errors).toEqual([]);
});

test('Move sheet: suggested folders with a reason, the tree, and a new folder on the way', async ({ page }) => {
  const app = await boot(page, { kind: 'web' });
  await page.fill('#search-input', 'invoice');
  await page.press('#search-input', 'Enter');
  await expect(file(page, 4)).toBeVisible();
  await page.evaluate(async () => { (await import(new URL('ui/actions.js', document.baseURI).href)).move([4]); });
  const sheet = page.locator('.organize-sheet');
  const suggested = sheet.getByRole('group', { name: 'Suggested folders' });
  await expect(suggested.getByRole('button', { name: /^Receipts/ })).toBeVisible();
  await expect(sheet.getByRole('button', { name: 'Preview move' })).toBeDisabled();
  await suggested.getByRole('button', { name: /^Receipts/ }).click();
  await expect(sheet.locator('.move-dest')).toHaveText('To: My files / Documents / Receipts');
  await expect(sheet.getByRole('treeitem', { name: /^Receipts/ })).toHaveAttribute('aria-selected', 'true');
  await sheet.getByRole('button', { name: 'New folder' }).click();
  await sheet.getByRole('textbox', { name: 'Name of the new folder' }).fill('2026');
  await sheet.getByRole('textbox', { name: 'Name of the new folder' }).press('Enter');
  await expect(sheet.locator('.move-dest')).toHaveText('To: My files / Documents / Receipts / 2026');
  await sheet.getByRole('button', { name: 'Preview move' }).click();
  await sheet.getByRole('button', { name: 'Move 1 file' }).click();
  await expect(toast(page)).toContainText('Moved 1 file to 2026');
  expect((await calls(page, 'planOrganize')).at(-1)[0]).toEqual({ op: 'move', ids: [4], dest: { rootId: 1, rel: 'Documents/Receipts/2026' }, template: null });
  expect(app.errors).toEqual([]);
});

test('auto-sort: make a rule, keep it, preview what it moves, and sort', async ({ page }) => {
  const app = await boot(page);
  await page.evaluate(async () => { (await import(new URL('ui/actions.js', document.baseURI).href)).openSheet('rules', {}); });
  const sheet = page.locator('.rules-sheet');
  await expect(sheet.getByRole('button', { name: 'Preview' })).toBeDisabled();
  await sheet.getByRole('button', { name: 'New rule' }).click();
  await expect(sheet.getByRole('button', { name: 'Add rule' })).toBeDisabled();
  await sheet.getByRole('button', { name: 'Archives' }).click();
  await expect(sheet.locator('.sheet-status')).toHaveText('Choose a folder inside, or subfolders by date.');
  await sheet.getByRole('treeitem', { name: /^Archive,/ }).click();
  await expect(sheet.locator('.sheet-status')).toBeEmpty();
  await sheet.getByRole('button', { name: 'Add rule' }).click();
  await expect(sheet.locator('.rule')).toContainText(['u / Archive']);
  const saved = (await calls(page, 'setSettings')).map((a) => a[0]['organize.rules']).filter(Boolean).at(-1);
  expect(saved).toMatchObject([{ name: 'Archives', enabled: true, match: { kinds: ['archives'] }, from: null, dest: { rootId: 1, rel: 'Archive' }, template: null }]);
  expect(await calls(page, 'applyPlan')).toEqual([]);                      // a rule never runs by itself
  // off, it sorts nothing
  await sheet.getByRole('switch').uncheck();
  await expect(sheet.getByRole('button', { name: 'Preview' })).toBeDisabled();
  await sheet.getByRole('switch').check();
  await sheet.getByRole('button', { name: 'Preview' }).click();
  const org = page.locator('.organize-sheet');
  await expect(org.locator('.plan-row')).toHaveCount(1);
  await expect(org.locator('.plan-rule')).toHaveText('Archives');
  await org.getByRole('button', { name: 'Sort 1 file' }).click();
  await expect(toast(page)).toContainText('Sorted 1 file');
  // again: nothing left to do, said in place
  await page.evaluate(async () => { (await import(new URL('ui/actions.js', document.baseURI).href)).openSheet('rules', {}); });
  await sheet.getByRole('button', { name: 'Preview' }).click();
  await expect(sheet.locator('.sheet-status')).toContainText('Nothing to sort');
  await sheet.getByRole('button', { name: 'More for Archives' }).click();
  await page.getByRole('menuitem', { name: 'Delete' }).click();
  await expect(sheet.locator('.rule')).toHaveCount(0);
  await expect(sheet.locator('.rule-starter')).toHaveCount(3);
  // a starter knows the folder such files live in
  await sheet.locator('.rule-starter').first().click();
  await expect(sheet.locator('.move-dest')).toHaveText('To: u / Pictures / 2026 / 08');
  await expect(sheet.locator('.sheet-status')).toBeEmpty();
  await sheet.getByRole('treeitem', { name: /^u,/ }).click();
  await expect(sheet.locator('.sheet-status')).toContainText('Sorts only files that lie loose in “u”');
  expect(app.errors).toEqual([]);
});

test('auto-sort in the browser: with two added folders, "Look in" stays in the added folder of the destination', async ({ page }) => {
  const app = await boot(page, { kind: 'web' });
  await page.evaluate(() => {
    const s = __siftFake.state;
    const one = s.files.find((f) => f.id === 13);
    s.roots.push({ ...s.roots[0], id: 2, name: 'Backup', fileCount: 2 });
    for (const [id, dir] of [[901, 'Old'], [902, 'New']]) s.files.push({ ...one, id, rootId: 2, name: `${dir}.xlsx`, relPath: `${dir}/${dir}.xlsx`, folder: `/Backup/${dir}`, path: `/Backup/${dir}/${dir}.xlsx` });
    __siftFake.emit('roots', JSON.parse(JSON.stringify(s.roots)));
  });
  await page.evaluate(async () => { (await import(new URL('ui/actions.js', document.baseURI).href)).openSheet('rules', {}); });
  const sheet = page.locator('.rules-sheet');
  await sheet.getByRole('button', { name: 'New rule' }).click();
  await sheet.getByRole('button', { name: 'Archives' }).click();
  const from = sheet.locator('.rule-frombox');
  const to = sheet.getByRole('group', { name: 'Move to' });
  const tops = (box) => box.locator('.ft-row.is-root .ft-name');
  await sheet.getByRole('button', { name: 'Choose a folder' }).click();
  await expect(tops(from)).toHaveText(['My files', 'Backup']);
  await to.getByRole('treeitem', { name: /^My files,/ }).click();
  await expect(tops(from)).toHaveText(['My files']);
  await from.getByRole('treeitem', { name: /^Downloads/ }).click();
  await expect(sheet.locator('.rule-from')).toHaveText('My files / Downloads');
  // the other added folder: the picker follows, and what it had picked is gone
  await to.getByRole('treeitem', { name: /^Backup,/ }).click();
  await expect(tops(from)).toHaveText(['Backup']);
  await expect(sheet.locator('.rule-from')).toHaveText('Everywhere in Backup');
  await from.getByRole('treeitem', { name: /^Old/ }).click();
  await to.locator('.ft-row', { hasText: 'Backup' }).locator('.ft-twist').click();
  await to.getByRole('treeitem', { name: /^New/ }).click();
  await expect(sheet.locator('.rule-from')).toHaveText('Backup / Old');                 // still the same added folder: kept
  await sheet.getByRole('button', { name: 'Add rule' }).click();
  await expect(sheet.locator('.rule')).toHaveCount(1);
  const rule = (await calls(page, 'setSettings')).map((a) => a[0]['organize.rules']).filter(Boolean).at(-1)[0];
  expect([rule.from, rule.dest]).toEqual([{ rootId: 2, rel: 'Old' }, { rootId: 2, rel: 'New' }]);
  // a rule across two added folders from elsewhere cannot be saved again
  await page.evaluate(async (r) => { (await import(new URL('ui/actions.js', document.baseURI).href)).openSheet('rules', { edit: { ...r, from: { rootId: 1, rel: 'Downloads' } } }); }, rule);
  await expect(sheet.locator('.sheet-status')).toHaveText('Files can only be sorted within the same added folder.');
  await expect(sheet.getByRole('button', { name: 'Save' })).toBeDisabled();
  expect(app.errors).toEqual([]);
});

test('a folder of the tree that cannot be read says so, and is read again when it is opened or asked to', async ({ page }) => {
  const app = await boot(page);
  await expect(treeRow(page, 'Code')).toBeVisible();
  await page.evaluate(() => {
    const browse = __siftFake.browseFolder.bind(__siftFake);
    globalThis.__asked = 0;
    globalThis.__broken = true;
    __siftFake.browseFolder = async (id, rel) => {
      if (rel === 'Code') { __asked += 1; if (__broken) throw Object.assign(new Error('busy'), { code: 'E_INTERNAL' }); }
      return browse(id, rel);
    };
  });
  const twist = treeRow(page, 'Code').locator('.ft-twist');
  const again = page.locator('#view-sidebar .ft-row.is-failed');
  await twist.click();
  await expect(again).toHaveText('Couldn’t open. Try again');
  await twist.click();
  await expect(again).toHaveCount(0);
  await twist.click();
  await expect(again).toBeVisible();
  expect(await page.evaluate(() => __asked)).toBe(2);
  await page.evaluate(() => { __broken = false; });
  await treeRow(page, 'Code').focus();
  await page.keyboard.press('ArrowDown');
  await expect(again).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(treeRow(page, 'kestrel')).toBeVisible();
  await expect(again).toHaveCount(0);
  await expect(treeRow(page, 'Code')).toBeFocused();
  expect(app.errors).toEqual([]);
});

test('states of an added folder: scanning, permission, not connected; leaving a folder out has Undo', async ({ page }) => {
  const app = await boot(page, { kind: 'web' });
  await treeRow(page, 'My files').click();
  const state = (s) => page.evaluate((v) => { __siftFake.state.roots[0].state = v; __siftFake.emit('roots', JSON.parse(JSON.stringify(__siftFake.state.roots))); }, s);
  const note = page.locator('#view-folders .fb-note');
  await expect(note).toBeHidden();
  await state('scanning');
  await expect(note).toContainText('Finding files…');
  await expect(treeRow(page, 'My files').locator('.ft-glyph')).toBeVisible();
  await state('needs_permission');
  await note.getByRole('button', { name: 'Reconnect' }).click();
  await expect(note).toBeHidden();
  expect((await calls(page, 'reconnectRoot')).length).toBe(1);
  await state('offline');
  await expect(note).toContainText('not connected');
  await state('ok');
  await tile(page, 'Archive').click({ button: 'right' });
  await page.getByRole('menuitem', { name: 'Leave this folder out…' }).click();
  await expect(toast(page)).toContainText('Sift leaves out “Archive”');
  expect((await calls(page, 'setRootSettings')).at(-1)).toEqual([1, { exclude: ['Archive/**'] }]);
  await toast(page).getByRole('button', { name: 'Undo' }).click();
  await expect.poll(async () => (await calls(page, 'setRootSettings')).at(-1)).toEqual([1, { exclude: [] }]);
  expect(app.errors).toEqual([]);
});

/** Every folderFiles of the page takes `ms`; __said collects what the space above the files said meanwhile. */
const slowFiles = (page, ms) => page.evaluate((n) => {
  const ask = __siftFake.folderFiles.bind(__siftFake);
  globalThis.__slow = n;
  __siftFake.folderFiles = async (...a) => { const p = await ask(...a); await new Promise((r) => setTimeout(r, __slow)); return p; };
  globalThis.__said = [];
  const lead = document.getElementById('results-lead');
  new MutationObserver(() => { __said.push(lead.textContent); }).observe(lead, { childList: true, subtree: true, characterData: true });
}, ms);
const said = (page) => page.evaluate(() => __said.splice(0).join('\n'));

test('files that take a while: a loading state, never "This folder is empty" nor the count of the folder before', async ({ page }) => {
  const app = await boot(page);
  const wait = page.locator('#results-lead .fv-wait');
  const rows = page.locator('#results-list .tile');
  const bar = page.locator('#view-folders');
  await treeRow(page, 'Pictures').click();
  await expect(tile(page, '2026')).toBeVisible();
  await expect(page.locator('#results-lead .fv-none')).toBeVisible();
  await slowFiles(page, 900);
  // a folder with only folders in it, then everything inside
  await page.getByRole('button', { name: 'Show all 2 files inside' }).focus();
  await page.keyboard.press('Enter');
  await expect(bar.getByRole('button', { name: 'All inside' })).toBeFocused();              // the button is gone, the way back is here
  await expect(wait).toContainText('Loading 2 files…');
  await expect(page.locator('.res-skel')).toBeHidden();
  await expect(rows).toHaveCount(2);
  await expect(wait).toHaveCount(0);
  expect(await said(page)).not.toContain('This folder is empty');
  // back to the folder itself: its folders are there at once, and that it has no files is known without waiting
  await bar.getByRole('button', { name: 'This folder', exact: true }).click();
  await expect(tile(page, '2026')).toBeVisible();
  await expect(rows).toHaveCount(0);
  await expect(page.locator('#results-lead .fv-none')).toBeVisible();
  expect(await said(page)).not.toContain('Loading');
  // from there to a folder with files and no folders
  await treeRow(page, 'Movies').click();
  await expect(wait).toContainText('Loading 2 files…');
  await expect(rows).toHaveCount(2);
  expect(await said(page)).not.toContain('This folder is empty');
  // the number of files is never that of the folder before (Movies has 2, Documents 4)
  await treeRow(page, 'Documents').click();
  await expect(tile(page, 'Invoices')).toBeVisible();
  await expect(wait).toContainText('Loading 4 files…');
  await expect(page.locator('#results-lead .is-files')).toHaveCount(0);
  await expect(page.locator('#results-lead .is-files')).toHaveText('4 files');
  await expect(rows).toHaveCount(4);
  // the slow answer of a mode that was left does not come through
  await page.evaluate(() => { __slow = 1200; });
  await bar.getByRole('button', { name: 'All inside' }).click();
  await expect(wait).toBeVisible();
  await page.evaluate(() => { __slow = 0; });
  await bar.getByRole('button', { name: 'This folder', exact: true }).click();
  await expect(rows).toHaveCount(4);
  await page.waitForTimeout(1300);
  await expect(rows).toHaveCount(4);                                                        // all inside would be 9
  // an empty folder still says so, once that is known
  await page.evaluate(() => { __slow = 500; __siftFake.state.dirs = ['Documents/Void']; });
  await page.evaluate(async () => { const m = await import(new URL('ui/views/preview/_search.js', document.baseURI).href); m.controller({ store: __sift.store, engine: __sift.engine }).openFolder({ rootId: 1, rel: 'Documents/Void' }); });
  await expect(wait).toBeVisible();
  await expect(page.getByRole('heading', { name: 'This folder is empty' })).toBeVisible();
  expect(app.errors).toEqual([]);
});

test('a phone: the path bar has no room for "This folder" and "All inside", so its menu offers both', async ({ page }) => {
  const app = await boot(page, {}, { width: 390, height: 844 });
  await page.evaluate(async () => { const m = await import(new URL('ui/views/preview/_search.js', document.baseURI).href); await m.controller({ store: __sift.store, engine: __sift.engine }).openFolder({ rootId: 1, rel: 'Documents' }); });
  const rows = page.locator('#results-list .tile');
  const more = page.getByRole('button', { name: 'More for this folder' });
  const item = (name) => page.getByRole('menuitemradio', { name });
  await expect(tile(page, 'Invoices')).toBeVisible();
  await expect(rows).toHaveCount(4);
  await expect(page.locator('#view-folders .fb-deep')).toBeHidden();
  await more.click();
  await expect(item('Files in this folder')).toHaveAttribute('aria-checked', 'true');
  await expect(item('All files inside')).toHaveAttribute('aria-checked', 'false');
  await item('All files inside').click();
  await expect(rows).toHaveCount(9);
  await expect(page.locator('.fv-tile')).toHaveCount(0);
  await more.click();
  await expect(item('All files inside')).toHaveAttribute('aria-checked', 'true');
  await item('Files in this folder').click();
  await expect(tile(page, 'Invoices')).toBeVisible();
  await expect(rows).toHaveCount(4);
  // with room for the control the menu does not repeat it
  await page.setViewportSize({ width: 1360, height: 860 });
  await expect(page.locator('#view-folders .fb-deep')).toBeVisible();
  await more.click();
  await expect(page.getByRole('menuitem', { name: 'New folder…' })).toBeVisible();
  await expect(page.getByRole('menuitemradio')).toHaveCount(0);
  expect(app.errors).toEqual([]);
});

test('auto-sort is an action of the search field too', async ({ page }) => {
  const app = await boot(page);
  await page.fill('#search-input', '>auto');
  await expect(page.locator('#view-suggest [role=option]')).toHaveText(['Auto-sort files into folders']);
  await page.keyboard.press('Enter');
  await expect(page.locator('.rules-sheet')).toBeVisible();
  expect(app.errors).toEqual([]);
});

test('far down among many folders: a new folder and the one just left are shown and focused', async ({ page }) => {
  const app = await boot(page);
  await page.evaluate(() => {
    const one = __siftFake.state.files.find((f) => f.id === 13);
    for (let i = 0; i < 300; i++) { const n = `f${String(i).padStart(3, '0')}`; __siftFake.state.files.push({ ...one, id: 1000 + i, name: `${n}.xlsx`, relPath: `Big/${n}/${n}.xlsx`, folder: `/Users/u/Big/${n}`, path: `/Users/u/Big/${n}/${n}.xlsx` }); }
    __siftFake.emit('library', { added: 300, changed: 0, removed: 0 });
  });
  await expect(treeRow(page, 'Big')).toBeVisible({ timeout: 6000 });
  await treeRow(page, 'Big').click();
  await expect(page.locator('.fv-tile')).toHaveCount(60);
  await page.locator('#view-folders').getByRole('button', { name: 'New folder' }).click();
  const field = page.getByRole('textbox', { name: 'Name of the new folder' });
  await field.fill('zz Letters');
  await field.press('Enter');
  await expect(tile(page, 'zz Letters')).toBeFocused();
  await expect(tile(page, 'zz Letters')).toBeInViewport();
  // in and up again, by the keyboard: a folder with a file and no folders, 200 rows down
  const openIn = (rel) => page.evaluate(async (r) => { const m = await import(new URL('ui/views/preview/_search.js', document.baseURI).href); await m.controller({ store: __sift.store, engine: __sift.engine }).openFolder({ rootId: 1, rel: r }); }, rel);
  await openIn('Big/f250');
  await expect(crumbs(page)).toHaveText(['u', 'Big', 'f250']);
  await page.keyboard.press(`${await mod(page)}+ArrowUp`);
  await expect(tile(page, 'f250')).toBeFocused();
  await expect(tile(page, 'f250')).toBeInViewport();
  await openIn('Big/f200');
  await page.getByRole('button', { name: 'Enclosing folder' }).click();
  await expect(tile(page, 'f200')).toBeFocused();
  expect(app.errors).toEqual([]);
});

test('a folder with very many folders and files stays light', async ({ page }) => {
  const app = await boot(page);
  await page.evaluate(() => {
    const one = __siftFake.state.files.find((f) => f.id === 13);
    const many = [];
    for (let i = 0; i < 3000; i++) { const n = `f${String(i).padStart(4, '0')}`; many.push({ ...one, id: 1000 + i, name: `${n}.xlsx`, relPath: `Big/${n}/${n}.xlsx`, folder: `/Users/u/Big/${n}`, path: `/Users/u/Big/${n}/${n}.xlsx` }); }
    for (let i = 0; i < 5000; i++) { const n = `x${String(i).padStart(5, '0')}.xlsx`; many.push({ ...one, id: 10000 + i, name: n, relPath: `Big/${n}`, folder: '/Users/u/Big', path: `/Users/u/Big/${n}` }); }
    __siftFake.state.files.push(...many);
    __siftFake.emit('library', { added: 8000, changed: 0, removed: 0 });
  });
  await expect(treeRow(page, 'Big')).toBeVisible({ timeout: 6000 });
  await treeRow(page, 'Big').click();
  await expect(page.locator('#results-lead .fv-label').first()).toHaveText('3,000 folders');
  await expect(page.locator('.fv-tile')).toHaveCount(60);
  expect(await page.locator('#results-list [role="option"]').count()).toBeLessThan(80);
  await page.getByRole('button', { name: 'Show all 3,000 folders' }).click();
  await expect(tile(page, 'f0060')).toBeFocused();
  await treeRow(page, 'Big').locator('.ft-twist').click();
  await expect(page.locator('#view-sidebar .ft-row.is-more')).toHaveText('Show 200 more');
  expect(await page.locator('#view-sidebar .ft-row').count()).toBeLessThan(130);
  // the list keeps loading to the end of the folder
  await page.locator('.res-scroll').evaluate((el) => { el.scrollTop = el.scrollHeight; });
  await expect.poll(async () => (await get(page, 'result')).hits.length).toBeGreaterThan(100);
  expect(app.errors).toEqual([]);
});

test('an engine that cannot list folders: no tree, no path bar, folders stay a search', async ({ page }) => {
  await page.setViewportSize({ width: 1360, height: 860 });
  await page.route('**/ui/app.js*', async (route) => {
    const res = await route.fetch();
    route.fulfill({ response: res, body: (await res.text()).replace('const engine = await createEngine(opts.cfg);', 'const engine = await createEngine(opts.cfg); engine.browseFolder = undefined;') });
  });
  const app = await openApp(page, srv, { fake: { kind: 'mac' } });
  await expect(page.locator('#view-sidebar .sb-label')).toHaveText(['Library', 'Collections', 'Tags', 'Saved searches']);
  await expect(page.locator('#view-folders')).toBeHidden();
  await page.fill('#search-input', 'in:Documents');
  await page.press('#search-input', 'Enter');
  await expect(page.locator('#results-list [role="option"]').first()).toBeVisible();
  expect(app.errors).toEqual([]);
});

test('narrow window: the tree is in the drawer, the path bar keeps the last folders', async ({ page }) => {
  const app = await boot(page, {}, { width: 390, height: 800 });
  await page.locator('#sidebar-toggle').click();
  await treeRow(page, 'Code').locator('.ft-twist').click();
  await treeRow(page, 'kestrel').locator('.ft-twist').click();
  await treeRow(page, 'src').click();
  await expect(page.locator('body')).toHaveAttribute('data-sidebar', 'hidden');
  await expect(crumbs(page).last()).toHaveText('src');
  const w = await page.evaluate(() => [document.documentElement.scrollWidth, innerWidth]);
  expect(w[0]).toBeLessThanOrEqual(w[1]);
  await page.locator('.fb-fold').click();
  await page.getByRole('menuitem', { name: 'Code' }).click();
  await expect(crumbs(page).last()).toHaveText('Code');
  expect(app.errors).toEqual([]);
});

test('the menu of an auto-sort rule by keyboard, over its sheet', async ({ page }) => {
  const rule = (id, name) => ({ id, name, enabled: true, match: { kinds: ['photos'] }, from: null, dest: { rootId: 1, rel: 'Pictures' }, template: '{yyyy}' });
  const app = await boot(page, { settings: { 'organize.rules': [rule('a', 'First'), rule('b', 'Second')] } });
  await page.evaluate(async () => { (await import(new URL('ui/actions.js', document.baseURI).href)).openSheet('rules', {}); });
  const sheet = page.locator('.rules-sheet');
  const more = sheet.getByRole('button', { name: 'More for Second' });
  const item = (name) => page.getByRole('menuitem', { name });
  await more.focus();
  await page.keyboard.press('Enter');
  await expect(item('Edit…')).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(item('Edit…')).toHaveCount(0);
  await expect(sheet).toBeVisible();
  await expect(more).toBeFocused();
  await page.keyboard.press('Enter');
  await page.keyboard.press('ArrowDown');
  await expect(item('Move up')).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(sheet.locator('.rule-name')).toHaveText(['Second', 'First']);
  // Tab leaves the menu and goes on in the sheet; the menu goes with the sheet
  await more.focus();
  await page.keyboard.press('Enter');
  await page.keyboard.press('Tab');
  await expect(item('Edit…')).toHaveCount(0);
  expect(await sheet.evaluate((el) => el.contains(document.activeElement))).toBe(true);
  await more.click();
  await expect(item('Edit…')).toBeVisible();
  await page.evaluate(() => __sift.store.set({ sheet: null }));
  await expect(item('Edit…')).toHaveCount(0);
  expect(app.errors).toEqual([]);
});

test('files of a folder that cannot be read: its folders stay, the message is below them and goes with the folder', async ({ page }) => {
  await boot(page);
  const fail = (on) => page.evaluate((x) => { __siftFake.opts.fail = x ? { folderFiles: 'E_INTERNAL' } : null; }, on);
  const error = page.locator('.res-error');
  await fail(true);
  await treeRow(page, 'Documents').click();
  await expect(error.locator('.empty-title')).toHaveText('Couldn’t read the files of this folder');
  await expect(page.locator('.fv-tile')).toHaveCount(5);
  await expect(page.locator('#results-lead .fv-wait')).toHaveCount(0);
  const a = await tile(page, 'Work').boundingBox();
  const b = await error.boundingBox();
  expect(b.y).toBeGreaterThanOrEqual(a.y + a.height);
  await fail(false);
  await tile(page, 'Invoices').click();
  await expect(error).toBeHidden();
  await expect(page.locator('#results-list .tile')).toHaveCount(1);
  // and it comes back by itself when the library changes
  await fail(true);
  await treeRow(page, 'Documents').click();
  await expect(error).toBeVisible();
  await fail(false);
  await page.evaluate(() => __siftFake.emit('library', { added: 0, changed: 1, removed: 0 }));
  await expect(page.locator('#results-list .tile')).toHaveCount(4);
  await expect(error).toBeHidden();
});
