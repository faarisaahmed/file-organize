// The Folders section of the sidebar as a start for browsing (views/folders/_places.js, _tree.js, views/sidebar.js): standard
// folders, "More folders", adding one with a question first, hiding rows, keys and names for a screen reader, the menu, and the
// shortened Collections. Against the FakeEngine. (Which rows there are: places.test.mjs.) Owner: PLACES.
import { test, expect } from 'playwright/test';
import { startServer, openApp } from '../lib.mjs';

let srv;
test.beforeAll(async () => { srv = await startServer(); });
test.afterAll(async () => { if (srv) await srv.close(); });

const ALL = ['Desktop', 'Documents', 'Downloads', 'Pictures', 'Movies', 'Music'];
const boot = async (page, fake = {}, size = { width: 1360, height: 900 }) => {
  await page.setViewportSize(size);
  return openApp(page, srv, { fake: { kind: 'mac', places: true, ...fake } });
};
const calls = (page, method) => page.evaluate((m) => __siftFake.calls.filter((c) => c.method === m).map((c) => c.args), method);
const side = (page) => page.locator('#view-sidebar');
const tree = (page) => side(page).getByRole('tree', { name: 'Folders' });
const names = (page) => side(page).locator('.ft-row .ft-name');
const row = (page, name) => side(page).locator('.ft-row').filter({ has: page.locator('.ft-name', { hasText: new RegExp(`^${name}$`) }) });
const icon = (r) => r.locator('.ft-icon use').getAttribute('href');
const panel = (page) => page.locator('.popover.add-place');
const crumbs = (page) => page.locator('#view-folders .fb-crumb');
const lastSetting = async (page, key) => (await calls(page, 'setSettings')).map((a) => a[0][key]).filter(Boolean).at(-1);

test('all six are added: Finder\'s order, own icons, counts; Folders stands under Home and Recents', async ({ page }) => {
  const app = await boot(page, { added: ['Music', 'Code', ...ALL.filter((n) => n !== 'Music').reverse()] });
  await expect(names(page)).toHaveText([...ALL, 'Code']);
  await expect(side(page).locator('.sb-label')).toHaveText(['Folders', 'Library', 'Collections', 'Tags', 'Saved searches']);
  for (const [n, i] of [['Desktop', 'desktop'], ['Documents', 'documents'], ['Downloads', 'downloads'], ['Pictures', 'pictures'], ['Movies', 'movies'], ['Music', 'music'], ['Code', 'folder']]) expect(await icon(row(page, n))).toBe(`#i-${i}`);
  await expect(row(page, 'Movies').locator('.ft-count')).toHaveText('2');
  await row(page, 'Documents').click();
  await expect(crumbs(page)).toHaveText(['Documents']);
  await expect(row(page, 'Documents')).toHaveAttribute('aria-current', 'page');
  await row(page, 'Documents').locator('.ft-twist').click();
  await expect(row(page, 'Invoices')).toHaveAttribute('aria-level', '2');
  // the icons of all sections stand in one line
  const xs = await side(page).evaluate((el) => [...el.querySelectorAll('.sb-scroll .sb-row:not(.is-sub) > .icon, .ft-row.is-root > .ft-icon')].map((i) => Math.round(i.getBoundingClientRect().left)));
  expect([...new Set(xs)]).toHaveLength(1);
  expect(app.errors).toEqual([]);
});

test('two that are not added are quiet rows in their place; a click asks first and reads nothing', async ({ page }) => {
  const app = await boot(page, { added: ['Desktop', 'Documents', 'Downloads', 'Pictures'] });
  await expect(names(page)).toHaveText(ALL);
  const movies = row(page, 'Movies');
  await expect(movies).toHaveClass(/is-off/);
  await expect(movies).toHaveAttribute('aria-label', 'Movies, not in Sift yet');
  await expect(movies).toHaveAttribute('aria-haspopup', 'dialog');
  await expect(movies).not.toHaveAttribute('aria-expanded', /.*/);
  await expect(movies.locator('.ft-count')).toHaveCount(0);
  const before = await page.evaluate(() => __siftFake.calls.length);
  await movies.click();
  await expect(panel(page)).toContainText('Add Movies to Sift?');
  await expect(panel(page)).toContainText('macOS may ask you to allow it.');
  await page.keyboard.press('Escape');
  await expect(panel(page)).toHaveCount(0);
  await expect(movies).toBeFocused();
  await page.keyboard.press('Enter');
  await panel(page).getByRole('button', { name: 'Cancel' }).click();
  await expect(panel(page)).toHaveCount(0);
  const asked = await page.evaluate((n) => __siftFake.calls.slice(n).map((c) => c.method), before);
  expect(asked.filter((m) => ['addRoot', 'browseFolder', 'folderFiles', 'listFolders', 'scanPreview'].includes(m))).toEqual([]);
  // Add: the usual way, and the folder opens
  await movies.click();
  await expect(panel(page).getByRole('button', { name: 'Add' })).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(panel(page)).toHaveCount(0);
  await expect(crumbs(page)).toHaveText(['Movies']);
  expect(await calls(page, 'addRoot')).toHaveLength(1);
  await expect(names(page)).toHaveText(ALL);
  await expect(row(page, 'Movies')).not.toHaveClass(/is-off/);
  await expect(row(page, 'Movies')).toHaveAttribute('aria-current', 'page');
  expect(app.errors).toEqual([]);
});

test('nothing or little is added: the missing ones wait under one row, More folders', async ({ page }) => {
  const app = await boot(page, { added: ['Documents'] });
  await expect(names(page)).toContainText(['Documents']);
  const more = row(page, 'More folders');
  await expect(more).toHaveAttribute('aria-expanded', 'false');
  await expect(row(page, 'Desktop')).toHaveCount(0);
  await more.click();
  await expect(more).toHaveAttribute('aria-expanded', 'true');
  await expect(row(page, 'Desktop')).toHaveAttribute('aria-level', '2');
  await expect(side(page).locator('.ft-row.is-off .ft-name')).toHaveText(['Desktop', 'Downloads', 'Pictures', 'Movies', 'Music']);
  expect(await lastSetting(page, 'ui.sidebarCollapsed')).toEqual(['more-open']);
  // the row moves up to its place and keeps the way there
  await row(page, 'Desktop').click();
  await panel(page).getByRole('button', { name: 'Add' }).click();
  await expect(names(page).first()).toHaveText('Desktop');
  await expect(row(page, 'Desktop')).toHaveAttribute('aria-level', '1');
  await expect(crumbs(page)).toHaveText(['Desktop']);
  expect(app.errors).toEqual([]);
});

test('first start: no folder is read and the section is one row', async ({ page }) => {
  const app = await boot(page, { empty: true });
  await page.evaluate(() => __sift.store.set({ sheet: null }));
  await expect(names(page)).toHaveText(['More folders']);
  await row(page, 'More folders').click();
  await expect(names(page)).toHaveText(['More folders', ...ALL]);
  expect(await calls(page, 'browseFolder')).toEqual([]);
  expect(app.errors).toEqual([]);
});

for (const late of [false, true]) {
  test(`the first folder that is added opens in the tree, its row ${late ? 'after' : 'before'} the folder is on screen`, async ({ page }) => {
    const app = await boot(page, { empty: true });
    await page.evaluate((wait) => {
      __sift.store.set({ sheet: null });
      const e = __siftFake;
      const browse = e.browseFolder.bind(e);
      e.browseFolder = async (id, rel) => ({ ...(await browse(id, rel)), ...(rel ? {} : { total: 2, folders: [{ name: 'Letters', rel: 'Letters', total: 1, hasFolders: false }] }) });
      const emit = e.emit.bind(e);
      if (wait) e.emit = (type, v) => { if (type === 'roots') setTimeout(emit, 1000, type, v); else emit(type, v); };
    }, late);
    await row(page, 'More folders').click();
    await row(page, 'Documents').click();
    await panel(page).getByRole('button', { name: 'Add' }).click();
    await expect(crumbs(page)).toHaveText(['Documents']);
    await expect(row(page, 'Documents')).toHaveAttribute('aria-expanded', 'true');
    await expect(row(page, 'Letters')).toHaveAttribute('aria-level', '2');
    await expect(row(page, 'Documents')).toHaveAttribute('aria-current', 'page');
    expect(app.errors).toEqual([]);
  });
}

test('the home folder is added: a standard folder opens its subfolder and is listed once', async ({ page }) => {
  const app = await boot(page);
  await expect(names(page)).toHaveText([...ALL, 'u']);
  await expect(row(page, 'Documents').locator('.ft-count')).toHaveText('9');               // read from the added folder around it
  await expect(side(page).locator('.ft-row.is-off')).toHaveCount(0);
  await row(page, 'u').locator('.ft-twist').click();
  await expect(row(page, 'Code')).toHaveAttribute('aria-level', '2');
  await expect(row(page, 'Documents')).toHaveCount(1);
  await expect(row(page, 'Documents')).toHaveAttribute('aria-level', '1');
  await row(page, 'Pictures').click();
  await expect(crumbs(page)).toHaveText(['u', 'Pictures']);
  await expect(row(page, 'Pictures')).toHaveAttribute('aria-current', 'page');
  await page.locator('#results-lead .fv-tile').first().click();
  await expect(crumbs(page)).toHaveText(['u', 'Pictures', '2026']);
  await expect(row(page, '2026')).toHaveAttribute('aria-current', 'page');                 // the tree opened the way below Pictures
  await expect(row(page, 'Pictures')).toHaveAttribute('aria-expanded', 'true');
  expect(app.errors).toEqual([]);
});

test('hide a row and bring it back; the folder stays in Sift', async ({ page }) => {
  const app = await boot(page, { added: [...ALL, 'Code'] });
  await row(page, 'Code').click({ button: 'right' });
  await page.getByRole('menuitem', { name: 'Hide from sidebar' }).click();
  await expect(names(page)).toHaveText([...ALL, 'More folders']);
  await expect(row(page, 'More folders')).toBeFocused();
  expect(await lastSetting(page, 'ui.sidebarHidden')).toEqual(['folder:/Users/u/Code']);
  expect(await calls(page, 'removeRoot')).toEqual([]);
  expect(await page.evaluate(() => __sift.store.get('roots').length)).toBe(7);
  await page.locator('#view-toasts .toast').filter({ hasText: '“Code” is under More folders now. It stays in Sift.' }).getByRole('button', { name: 'Undo' }).click();
  await expect(names(page)).toHaveText([...ALL, 'Code']);
  // a standard folder by keyboard, then back from More folders
  await row(page, 'Music').focus();
  await page.keyboard.press('Shift+F10');
  await page.getByRole('menuitem', { name: 'Hide from sidebar' }).click();
  await expect(names(page)).toHaveText([...ALL.slice(0, 5), 'Code', 'More folders']);
  await page.keyboard.press('ArrowRight');
  await page.keyboard.press('ArrowRight');
  await expect(row(page, 'Music')).toBeFocused();
  await expect(row(page, 'Music')).toHaveAttribute('aria-level', '2');
  await page.keyboard.press('Enter');
  await expect(crumbs(page)).toHaveText(['Music']);                                        // still opens
  await page.keyboard.press('ArrowLeft');
  if (!(await row(page, 'More folders').evaluate((el) => el === document.activeElement))) await page.keyboard.press('ArrowLeft');
  await expect(row(page, 'More folders')).toBeFocused();
  await row(page, 'Music').click({ button: 'right' });
  await page.getByRole('menuitem', { name: 'Show in sidebar' }).click();
  await expect(names(page)).toHaveText([...ALL, 'Code']);
  await expect(row(page, 'Music')).toBeFocused();
  expect(await calls(page, 'setSettings').then((l) => l.at(-1)[0])).toEqual({ 'ui.sidebarHidden': [] });
  expect(app.errors).toEqual([]);
});

test('what was hidden is hidden after a start, and a subfolder that is hidden goes back to its place in the tree', async ({ page }) => {
  const app = await boot(page, { settings: { 'ui.sidebarHidden': ['place:music', 'place:movies'] } });
  await expect(names(page)).toHaveText(['Desktop', 'Documents', 'Downloads', 'Pictures', 'u', 'More folders']);
  await row(page, 'u').locator('.ft-twist').click();
  await expect(row(page, 'Music')).toHaveAttribute('aria-level', '2');
  await row(page, 'More folders').click();
  await expect(row(page, 'Music')).toHaveCount(2);
  await row(page, 'Music').last().click();
  await expect(crumbs(page)).toHaveText(['u', 'Music']);
  await expect(side(page).locator('.ft-row[aria-current="page"]')).toHaveCount(1);
  expect(app.errors).toEqual([]);
});

test('keys and roles: one tree, one stop for Tab, arrows and letters go through every kind of row', async ({ page }) => {
  const app = await boot(page, { added: ['Documents', 'Pictures'] });
  await expect(tree(page)).toBeVisible();
  await expect(tree(page).locator('[tabindex="0"]')).toHaveCount(1);
  await row(page, 'Documents').focus();
  await page.keyboard.press('ArrowDown');
  await expect(row(page, 'Pictures')).toBeFocused();
  await page.keyboard.press('End');
  await expect(row(page, 'More folders')).toBeFocused();
  await expect(row(page, 'More folders')).toHaveAttribute('aria-setsize', '3');
  await page.keyboard.press('ArrowRight');
  await expect(row(page, 'More folders')).toHaveAttribute('aria-expanded', 'true');
  await page.keyboard.press('m');
  await expect(row(page, 'Movies')).toBeFocused();
  await expect(row(page, 'Movies')).toHaveAttribute('aria-posinset', '3');
  await page.keyboard.press('Space');
  await expect(panel(page)).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(row(page, 'Movies')).toBeFocused();
  await page.keyboard.press('Shift+F10');
  await expect(page.locator('.cm-menu').getByRole('menuitem')).toHaveText(['Add to Sift…']);
  await page.keyboard.press('Escape');
  await expect(row(page, 'Movies')).toBeFocused();
  await expect(row(page, 'Movies')).not.toHaveAttribute('aria-expanded', /.*/);
  await page.keyboard.press('ArrowLeft');
  await expect(row(page, 'More folders')).toBeFocused();
  await page.keyboard.press('ArrowLeft');
  await expect(row(page, 'Movies')).toHaveCount(0);
  expect(app.errors).toEqual([]);
});

test('Show in Finder for a folder; an open folder keeps its arrow while its menu is open', async ({ page }) => {
  const app = await boot(page, { added: ALL });
  await row(page, 'Documents').locator('.ft-twist').click();
  await expect(row(page, 'Invoices')).toBeVisible();
  await row(page, 'Documents').click({ button: 'right' });
  await expect(row(page, 'Documents')).toHaveAttribute('aria-expanded', 'true');
  await page.keyboard.press('Escape');
  await expect(row(page, 'Documents')).toHaveAttribute('aria-expanded', 'true');
  await row(page, 'Invoices').click({ button: 'right' });
  await expect(page.getByRole('menuitem', { name: 'Hide from sidebar' })).toHaveCount(0);      // only the rows of the first level
  await page.getByRole('menuitem', { name: 'Show in Finder' }).click();
  expect(await calls(page, 'reveal')).toEqual([[{ rootId: 2, rel: 'Invoices' }]]);
  expect(app.errors).toEqual([]);
});

test('files are dropped on a standard folder, never on one that is not in Sift', async ({ page }) => {
  const app = await boot(page, { added: ['Desktop', 'Documents', 'Downloads', 'Pictures'] });
  await row(page, 'Desktop').click();
  const file = page.locator('#hit-20');
  await file.hover();
  const a = await file.boundingBox();
  await page.mouse.move(a.x + 60, a.y + a.height / 2);
  await page.mouse.down();
  await page.mouse.move(a.x + 72, a.y + a.height / 2 + 6, { steps: 4 });
  const to = async (name) => { const b = await row(page, name).boundingBox(); await page.mouse.move(b.x + b.width / 2, b.y + b.height / 2, { steps: 6 }); await page.mouse.move(b.x + b.width / 2 + 2, b.y + b.height / 2); };
  await to('Movies');
  await expect(side(page).locator('.is-drop')).toHaveCount(0);
  await to('Documents');
  await expect(row(page, 'Documents')).toHaveClass(/is-drop/);
  await page.mouse.up();
  await expect.poll(async () => (await calls(page, 'planOrganize')).map((c) => c[0].dest)).toEqual([{ rootId: 2, rel: '' }]);
  expect(app.errors).toEqual([]);
});

test('macOS says no, or the folder cannot be added: said in the panel or in the folder', async ({ page }) => {
  await boot(page, { added: ['Desktop', 'Documents', 'Downloads', 'Pictures'], fail: { addRoot: { code: 'E_NOT_FOUND', message: 'that folder does not exist' } } });
  await row(page, 'Music').click();
  await panel(page).getByRole('button', { name: 'Add' }).click();
  await expect(panel(page).locator('.pop-status.is-error')).not.toBeEmpty();
  await expect(panel(page).getByRole('button', { name: 'Add' })).toBeEnabled();
  await page.keyboard.press('Escape');
  // it was added in the meantime (another window): it opens
  await page.evaluate(() => { __siftFake.opts.fail = {}; __siftFake.addRoot = async () => { throw Object.assign(new Error('x'), { code: 'E_CONFLICT', details: { reason: 'same_root', rootId: 2 } }); }; });
  await row(page, 'Music').click();
  await panel(page).getByRole('button', { name: 'Add' }).click();
  await expect(crumbs(page)).toHaveText(['Documents']);
});

test('Windows program: Videos, Explorer, and what happens with files that are only online', async ({ page }) => {
  await boot(page, { places: 'windows', added: ['Desktop', 'Documents', 'Downloads', 'Pictures'] });
  await expect(names(page)).toHaveText(['Desktop', 'Documents', 'Downloads', 'Pictures', 'Videos', 'Music']);
  await row(page, 'Videos').click();
  await expect(panel(page)).toContainText('on this PC only. Files that are only online are not downloaded.');
  await page.keyboard.press('Escape');
  await row(page, 'Desktop').click({ button: 'right' });
  await expect(page.getByRole('menuitem', { name: 'Show in Explorer' })).toBeVisible();
});

test('browser: added folders only, with the icon of a standard folder by name; hiding works, no row that cannot', async ({ page }) => {
  const app = await boot(page, { kind: 'web', places: false });
  await page.evaluate(() => {
    const s = __siftFake.state;
    s.roots = [{ ...s.roots[0], id: 2, name: 'Work' }, { ...s.roots[0], id: 1, name: 'Pictures' }];
    __siftFake.emit('roots', JSON.parse(JSON.stringify(s.roots)));
  });
  await expect(side(page).locator('.ft-row.is-root .ft-name')).toHaveText(['Pictures', 'Work']);
  expect(await icon(row(page, 'Pictures').first())).toBe('#i-pictures');
  await row(page, 'Work').click({ button: 'right' });
  await expect(page.getByRole('menuitem', { name: /^Show in (Finder|Explorer)/ })).toHaveCount(0);
  await page.getByRole('menuitem', { name: 'Hide from sidebar' }).click();
  await expect(side(page).locator('.ft-row.is-root .ft-name')).toHaveText(['Pictures']);
  await expect(row(page, 'More folders')).toBeVisible();
  expect(app.errors).toEqual([]);
});

test('Collections: four and "Show all", remembered; the open one keeps its row. The sidebar fits 900 px', async ({ page }) => {
  const app = await boot(page, { added: [...ALL, 'Code'], settings: { 'ui.sidebarCollapsed': ['tags'] } });
  await page.evaluate(async () => {
    const home = __siftFake.home.bind(__siftFake);
    __siftFake.home = async () => ({ ...(await home()), saved: [], shelves: ['screenshot', 'receipt', 'scan', 'recording', 'screen-recording', 'music'].map((c, i) => ({ id: c, label: c, query: `is:${c}`, count: 10 + i })) });
    await (await import(new URL('ui/homedata.js', document.baseURI).href)).refreshHome({ now: true });
  });
  const list = side(page).locator('.sb-sec[data-sec="collections"] .sb-name');
  await expect(list).toHaveText(['Starred', 'Screenshots', 'Receipts', 'Scans']);
  const all = side(page).getByRole('button', { name: 'Show all 7' });
  expect(await side(page).locator('.sb-scroll').evaluate((el) => el.scrollHeight <= el.clientHeight)).toBe(true);
  await all.click();
  await expect(list).toHaveCount(7);
  expect(await lastSetting(page, 'ui.sidebarCollapsed')).toEqual(['tags', 'collections-all']);
  await expect(side(page).getByRole('button', { name: 'Show fewer' })).toBeFocused();       // also after the setting came back
  await side(page).locator('.sb-row[data-key="is:music"]').click();
  await side(page).getByRole('button', { name: 'Show fewer' }).click();
  await expect(list).toHaveText(['Starred', 'Screenshots', 'Receipts', 'Scans', 'Music']);
  await expect(side(page).getByRole('button', { name: 'Show all 7' })).toBeFocused();
  expect(app.errors).toEqual([]);
});

test('drawer on a phone: the question fits, and the folder opens after Add', async ({ page }) => {
  const app = await boot(page, { added: ['Desktop', 'Documents', 'Downloads', 'Pictures'] }, { width: 390, height: 800 });
  await page.locator('#sidebar-toggle').click();
  await row(page, 'Movies').click();
  const b = await panel(page).boundingBox();
  expect(b.x >= 0 && b.x + b.width <= 390 && b.y >= 0 && b.y + b.height <= 800).toBe(true);
  await panel(page).getByRole('button', { name: 'Add' }).click();
  await expect(page.locator('body')).toHaveAttribute('data-sidebar', 'hidden');
  await expect(crumbs(page)).toHaveText(['Movies']);
  expect(app.errors).toEqual([]);
});

test('drawer: Open and Show all files inside in the menu of a folder close it, as a click on the folder does', async ({ page }) => {
  const app = await boot(page, { added: ['Desktop', 'Documents'] }, { width: 900, height: 800 });
  for (const [name, item, files] of [['Documents', 'Open', 4], ['Desktop', 'Show all files inside', 2]]) {
    await page.locator('#sidebar-toggle').click();
    await expect(page.locator('body')).toHaveAttribute('data-sidebar', 'shown');
    await row(page, name).click({ button: 'right' });
    await page.getByRole('menuitem', { name: item, exact: true }).click();
    await expect(page.locator('body')).toHaveAttribute('data-sidebar', 'hidden');
    await expect(crumbs(page)).toHaveText([name]);
    await expect(page.locator('#results-list .tile')).toHaveCount(files);
  }
  expect(app.errors).toEqual([]);
});

for (const [where, fake, name, words] of [['Mac', { added: ['Documents'] }, 'Documents', 'Open Privacy Settings'],
  ['Windows program', { added: ['Documents'], places: 'windows' }, 'Documents', 'Check again'], ['browser', { kind: 'web', places: false }, 'My files', 'Reconnect']]) {
  test(`a folder that may not be read, ${where}: the folder, the banner and Settings name the same button`, async ({ page }) => {
    const app = await boot(page, fake);
    await row(page, name).click();
    await page.evaluate(() => { __siftFake.state.roots[0].state = 'needs_permission'; __siftFake.emit('roots', JSON.parse(JSON.stringify(__siftFake.state.roots))); });
    await expect(page.locator('#view-folders .fb-note button')).toHaveText(words);
    await expect(page.locator('#view-banners').getByRole('button', { name: words })).toBeVisible();
    await page.evaluate(() => __sift.store.set({ sheet: 'settings', sheetArgs: { section: 'sources' } }));
    await expect(page.locator('.settings-sheet .root-card .btn.primary')).toHaveText(words);
    expect(app.errors).toEqual([]);
  });
}
