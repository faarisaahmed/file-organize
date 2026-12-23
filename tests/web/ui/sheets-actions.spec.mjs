// W3-ACTIONS, was P12 (docs/SPEC.md §14.1): actions.js used by another view, the selection capsule per capability (2+
// files, B11), Tag / Trash / Rename / Save popovers, organize preview → apply → Undo from the toast, dedupe, ⌘Z.
// v2-actions.spec.mjs has the context menu, the capsule's place on the page and the direct Undo in detail.
import { test, expect } from 'playwright/test';
import { startServer, open, calls, planReqs } from './sheets-util.mjs';

let srv;
test.beforeAll(async () => { srv = await startServer(); });
test.afterAll(async () => { await srv.close(); });

const sel = (page, ids) => page.evaluate((x) => __sift.store.set({ selection: new Set(x) }), ids);
const toast = (page) => page.locator('.toast').last();
/** keys.js decides ⌘ vs Ctrl from the browser's platform (the Desktop Chrome device reports Windows). */
const mod = async (page) => ((await page.evaluate(async () => (await import(new URL('ui/keys.js', document.baseURI).href)).isMac)) ? 'Meta' : 'Control');

test('actions.js exports exactly the §4.3 API and every call is safe for a P11 caller', async ({ page }) => {
  const app = await open(page, srv, { kind: 'mac' });
  const names = await page.evaluate(() => Object.keys(__p12.actions).sort());
  expect(names).toEqual(['dedupe', 'move', 'openSheet', 'rename', 'saveSearch', 'tag', 'toast', 'trash', 'undoBatch', 'undoLast']);
  // a fake P11 caller: openSheet, toast, tag/trash with an anchor element
  await page.evaluate(() => __p12.actions.openSheet('shortcuts'));
  await expect(page.locator('.sheet[data-sheet="shortcuts"], .shortcuts-sheet')).toBeVisible();
  await page.evaluate(() => __p12.actions.openSheet(null));
  await expect(page.locator('.shortcuts-sheet')).toHaveCount(0);
  await page.evaluate(() => __p12.actions.toast('Hello from P11', { label: 'Again', run() { globalThis.__ran = 1; } }));
  await expect(toast(page)).toContainText('Hello from P11');
  await toast(page).getByRole('button', { name: 'Again' }).click();
  expect(await page.evaluate(() => globalThis.__ran)).toBe(1);
  await page.evaluate(() => __p12.actions.tag([2, 3], document.querySelector('.app-top') || null));
  expect(await page.evaluate(() => __sift.store.get('popover').kind)).toBe('tag');
  await expect(page.getByRole('heading', { name: 'Tag 2 files' })).toBeVisible();
  await page.keyboard.press('Escape');
  await page.evaluate(() => __p12.actions.trash([2]));
  expect(await page.evaluate(() => __sift.store.get('popover'))).toMatchObject({ kind: 'trash', args: { ids: [2] } });
  // errors become toasts, never unhandled rejections
  await page.evaluate(() => { __siftFake.suggestNames = async () => { throw __siftFake._err('E_INTERNAL', 'boom'); }; });
  await page.evaluate(() => __sift.store.set({ popover: null }));
  await page.evaluate(() => __p12.actions.rename([1, 2]));
  await expect(toast(page)).toBeVisible();
  expect(app.errors).toEqual([]);
});

test('B11: one selected file never raises the bar; it shows from 2 files and hides again at 1', async ({ page }) => {
  const app = await open(page, srv, { kind: 'mac' });
  const bar = page.getByRole('toolbar', { name: 'Selected files' });
  await sel(page, [1]);
  await expect(bar).toBeHidden();
  await sel(page, [1, 2]);
  await expect(bar).toBeVisible();
  await expect(bar).toContainText('2 files selected');
  await sel(page, [2]);
  await expect(bar).toBeHidden();
  expect(app.errors).toEqual([]);
});

// one page per test: three app pages in one 60 s test timed out under full-suite load
test('selection bar per capability: Mac', async ({ page }) => {
  await open(page, srv, { kind: 'mac' });
  await sel(page, [1, 2, 4]);
  const bar = page.getByRole('toolbar', { name: 'Selected files' });
  await expect(bar).toBeVisible();
  await expect(bar).toContainText('3 files selected');
  for (const n of ['Tag', 'Star', 'Rename', 'Move', 'Trash', 'Clear selection']) await expect(bar.getByRole('button', { name: n, exact: true })).toBeVisible();
  await sel(page, []);
  await expect(bar).toBeHidden();
});

test('selection bar per capability: browser with live folders', async ({ page }) => {
  await open(page, srv, { kind: 'web' });
  await sel(page, [1, 2]);
  const bar = page.getByRole('toolbar', { name: 'Selected files' });
  for (const n of ['Tag', 'Star', 'Rename', 'Move', 'Trash']) await expect(bar.getByRole('button', { name: n, exact: true })).toBeVisible();
});

test('selection bar per capability: browser snapshot (no organize)', async ({ page }) => {
  await open(page, srv, { kind: 'web', caps: { organize: false, renameFiles: false, moveFiles: false, directoryPicker: false, snapshotRoots: true } });
  await sel(page, [1, 2]);
  const bar = page.getByRole('toolbar', { name: 'Selected files' });
  await expect(bar).toContainText('2 files selected');
  await expect(bar.getByRole('button', { name: 'Tag' })).toBeVisible();
  for (const n of ['Rename', 'Move', 'Trash']) await expect(bar.getByRole('button', { name: n, exact: true })).toBeHidden();
});

test('Star in the capsule calls setFavorite, and x clears the selection', async ({ page }) => {
  await open(page, srv, { kind: 'mac' });
  await sel(page, [1, 2]);
  await page.getByRole('toolbar', { name: 'Selected files' }).getByRole('button', { name: 'Star' }).click();
  await expect.poll(async () => (await calls(page, 'setFavorite')).length).toBe(1);
  expect((await calls(page, 'setFavorite'))[0].args).toEqual([[1, 2], true]);
  await page.getByRole('toolbar', { name: 'Selected files' }).getByRole('button', { name: 'Clear selection' }).click();
  expect(await page.evaluate(() => __sift.store.get('selection').size)).toBe(0);
});

test('tag popover: add, partial chips, remove', async ({ page }) => {
  await open(page, srv, { kind: 'mac' });
  await sel(page, [2, 3, 4]);
  await page.getByRole('toolbar', { name: 'Selected files' }).getByRole('button', { name: 'Tag' }).click();
  const pop = page.locator('.popover');
  await expect(pop.getByRole('heading', { name: 'Tag 3 files' })).toBeVisible();
  const input = pop.getByRole('combobox', { name: 'Tag name' });
  await expect(input).toBeFocused();
  await input.fill('road trip');
  await expect(pop.getByRole('option', { name: /Create “road trip”/ })).toBeVisible();
  await input.press('Enter');
  await expect.poll(async () => (await calls(page, 'tagFiles')).length).toBe(1);
  expect((await calls(page, 'tagFiles'))[0].args).toEqual([[2, 3, 4], ['road trip']]);
  await expect(pop.getByRole('button', { name: 'Remove road trip' })).toBeVisible();
  await pop.getByRole('button', { name: 'Remove road trip' }).click();
  await expect.poll(async () => (await calls(page, 'untagFiles')).length).toBe(1);
  // a tag on only some of the files is a partial chip that gives it to all
  const receipts = pop.getByRole('listitem').filter({ hasText: 'receipts' });
  await expect(receipts).toHaveClass(/is-partial/);
  await expect(receipts).toContainText('receipts (1 of 3)');
  await pop.getByRole('button', { name: 'Give receipts to all 3 files' }).click();
  await expect.poll(async () => (await calls(page, 'tagFiles')).length).toBe(2);
  expect((await calls(page, 'tagFiles'))[1].args).toEqual([[2, 3, 4], ['receipts']]);
  await expect(receipts).not.toHaveClass(/is-partial/);
});

test('trash popover lists the files and the skipped ones, then applies with an Undo toast', async ({ page }) => {
  const app = await open(page, srv, { kind: 'mac' });
  await sel(page, [2, 3, 21]);
  await page.getByRole('toolbar', { name: 'Selected files' }).getByRole('button', { name: 'Trash' }).click();
  const pop = page.locator('.popover');
  await expect(pop.getByRole('heading', { name: 'Move 2 files to Trash?' })).toBeVisible();
  await expect(pop.locator('.trash-names li')).toHaveCount(2);
  await expect(pop.locator('.trash-skipped')).toContainText('1 file will be left alone');
  await expect(pop.locator('.trash-skipped')).toContainText('missing');
  const go = pop.getByRole('button', { name: 'Move 2 to Trash' });
  await expect(go).toBeFocused();
  await go.click();
  await expect(toast(page)).toContainText('Moved 2 files to Trash', { timeout: 5000 });
  expect(await page.evaluate(() => __sift.store.get('selection').size)).toBe(0);
  expect((await planReqs(page))[0]).toMatchObject({ op: 'trash', ids: [2, 3, 21] });
  // Undo puts them back at once, without a second sheet
  await toast(page).getByRole('button', { name: 'Undo' }).click();
  await expect(toast(page)).toContainText('Put back', { timeout: 5000 });
  await expect(toast(page).getByRole('button', { name: 'Redo' })).toBeVisible();
  await expect(page.locator('.organize-sheet')).toHaveCount(0);
  expect((await planReqs(page)).at(-1)).toMatchObject({ op: 'undo' });
  expect(app.errors).toEqual([]);
});

test('single rename popover suggests a name, selects the stem, plans and applies', async ({ page }) => {
  await open(page, srv, { kind: 'mac' });
  await sel(page, [1]);
  // one file: no selection bar (B11); Rename comes from the preview, the context menu or R
  await page.evaluate(() => __p12.actions.rename([1]));
  const input = page.locator('.popover input.pop-input');
  await expect(input).toBeFocused();
  const v = await input.inputValue();
  expect(v).toBe(await page.evaluate(() => __siftFake.state.files.find((f) => f.id === 1).name));     // the present name, not Sift's idea
  const selected = await input.evaluate((el) => el.value.slice(el.selectionStart, el.selectionEnd));
  expect(selected).toBe(v.replace(/\.png$/, ''));
  await page.locator('.popover .pop-suggest').click();                                                 // a suggestion comes when asked for
  await expect(input).not.toHaveValue(v);
  await expect(input).toBeFocused();
  await input.fill('WiFi password.png');
  await input.press('Enter');
  await expect(toast(page)).toContainText('Renamed to “WiFi password.png”', { timeout: 5000 });
  expect((await planReqs(page))[0]).toEqual({ op: 'rename', items: [{ id: 1, newName: 'WiFi password.png' }] });
});

test('organize preview: batch rename with editable rows → apply → Undo toast', async ({ page }) => {
  const app = await open(page, srv, { kind: 'mac' });
  await sel(page, [1, 2, 3]);
  await page.evaluate(() => __p12.actions.rename([1, 2, 3]));
  const sheet = page.locator('.organize-sheet');
  await expect(sheet).toBeVisible();
  // suggestions only: nothing is ticked, nothing can be applied
  await expect(sheet.locator('.plan-row')).toHaveCount(3);
  await expect(sheet.locator('.plan-row input[type="checkbox"]:checked')).toHaveCount(0);
  await expect(sheet.locator('[data-primary]')).toBeDisabled();
  await expect(sheet.locator('[data-primary]')).toHaveText('Rename');
  await sheet.getByRole('button', { name: 'Tick all' }).click();
  await expect(sheet.getByRole('button', { name: 'Rename 3 files' })).toBeEnabled();
  // untick one row → re-plan with an empty name for it → 2 files
  await sheet.locator('.plan-row input[type="checkbox"]').nth(1).uncheck();
  await expect(sheet.getByRole('button', { name: 'Rename 2 files' })).toBeVisible();
  await expect(sheet.locator('.plan-row')).toHaveCount(3);       // it stays in the list, to be ticked again
  // edit a name → re-plan with the edited name
  const edit = sheet.locator('.plan-row input[type="text"]').first();
  await edit.fill('Router.png');
  await edit.press('Enter');
  await expect.poll(async () => JSON.stringify((await planReqs(page)).at(-1))).toContain('Router.png');
  // every re-plan sends only the §11.6 request fields (suggestions stay in sheetArgs)
  for (const r of await planReqs(page)) expect(Object.keys(r).sort()).toEqual(['items', 'op']);
  expect(await page.evaluate(() => (__sift.store.get('sheetArgs').suggestions || []).length)).toBe(3);
  await sheet.getByRole('button', { name: /Rename \d files/ }).click();
  await expect(toast(page)).toContainText(/Renamed 2 files/, { timeout: 5000 });
  await expect(sheet).toHaveCount(0);
  expect(app.errors).toEqual([]);
});

test('move: a folder tree inside the root; on the Mac also the folder dialog of the system', async ({ page, browser }) => {
  await open(page, srv, { kind: 'mac' });
  await page.evaluate(() => __p12.actions.move([4, 15]));
  await expect(page.locator('.organize-sheet')).toBeVisible();
  await page.locator('.organize-sheet').getByRole('button', { name: 'Other folder…' }).click();
  await expect.poll(async () => (await calls(page, 'pickDestination')).length).toBe(1);
  await expect(page.locator('.organize-sheet').getByRole('button', { name: 'Move 2 files' })).toBeVisible();
  expect((await planReqs(page))[0]).toMatchObject({ op: 'move', ids: [4, 15], dest: { path: '/Users/u/Documents/Sorted' } });
  await expect(page.locator('.organize-sheet').getByRole('button', { name: 'Move 2 files' })).toBeVisible();

  const p2 = await browser.newPage();
  await open(p2, srv, { kind: 'web' });
  await p2.evaluate(() => __p12.actions.move([4, 15]));
  const sheet = p2.locator('.organize-sheet');
  await expect(sheet.getByRole('tree')).toBeVisible();
  await expect(sheet.getByRole('button', { name: 'Other folder…' })).toHaveCount(0);
  await sheet.getByRole('treeitem', { name: /Archive/ }).first().click();
  await sheet.getByRole('checkbox', { name: /subfolders by date/ }).check();
  await sheet.getByRole('button', { name: 'Preview move' }).click();
  await expect(sheet.getByRole('button', { name: 'Move 2 files' })).toBeVisible();
  const req = (await planReqs(p2))[0];
  expect(req).toMatchObject({ op: 'move', ids: [4, 15], dest: { rootId: 1, rel: 'Archive' } });
  expect(req.template).toBe('{yyyy}/{mm}');
  await p2.close();
});

test('dedupe "Keep one of each…" asks for a strategy, then previews', async ({ page }) => {
  await open(page, srv, { kind: 'mac' });
  await page.evaluate(() => __p12.actions.dedupe({}));
  const sheet = page.locator('.organize-sheet');
  await expect(sheet.getByRole('heading', { name: 'Keep one of each…' })).toBeVisible();
  await sheet.getByRole('radio', { name: /Keep the newest/ }).check();
  await sheet.getByRole('button', { name: /^Preview · frees / }).click();
  await expect(sheet.getByRole('button', { name: /Move \d+ duplicates? to Trash/ })).toBeVisible();
  // the default is planned first, for the size on the button; the preview shows the plan of the chosen strategy
  expect(await planReqs(page)).toEqual([{ op: 'dedupe', strategy: 'oldest' }, { op: 'dedupe', strategy: 'newest' }]);
  // keepId from the preview's duplicates block plans straight away
  await page.evaluate(() => __sift.store.set({ sheet: null }));
  await page.evaluate(() => __p12.actions.dedupe({ keepId: 2 }));
  await expect(sheet.getByRole('button', { name: /duplicates? to Trash/ })).toBeVisible();
  expect((await planReqs(page)).at(-1)).toEqual({ op: 'dedupe', keepId: 2 });
});

test('save search popover saves, and shows a conflict inline', async ({ page }) => {
  await open(page, srv, { kind: 'mac' });
  await page.evaluate(() => __sift.store.set({ q: 'invoice march' }));
  await page.evaluate(() => __p12.actions.saveSearch());
  const input = page.getByRole('textbox', { name: 'Name of the saved search' });
  await expect(input).toBeFocused();
  await input.fill('Tax receipts');
  await page.locator('.popover').getByRole('button', { name: 'Save' }).click();
  await expect(page.locator('.popover .pop-status')).not.toBeEmpty();
  await input.fill('March invoices');
  await page.locator('.popover').getByRole('button', { name: 'Save' }).click();
  await expect(toast(page)).toContainText('March invoices');
  expect((await calls(page, 'saveSearch')).at(-1).args).toEqual(['March invoices', 'invoice march']);
});

test('save search popover: the name is prefilled with the query text minus filters; the query keeps them', async ({ page }) => {
  await open(page, srv, { kind: 'mac' });
  const input = page.getByRole('textbox', { name: 'Name of the saved search' });
  // typed in the field: filters became pills, the free text stays in `text`
  await page.fill('#search-input', 'invoice type:pdf');
  await page.press('#search-input', 'Enter');
  await expect.poll(() => page.evaluate(() => __sift.store.get('pills').length)).toBe(1);
  await page.evaluate(() => __p12.actions.saveSearch());
  await expect(input).toHaveValue('invoice');
  await expect(page.locator('.popover .pop-query')).toHaveText('type:pdf invoice');
  await input.press('Enter');
  await expect.poll(async () => (await calls(page, 'saveSearch')).at(-1)?.args).toEqual(['invoice', 'type:pdf invoice']);
  // q set without pills: filter tokens and natural-date chips are dropped, scope prefixes become words
  await page.evaluate(() => __sift.store.set({ q: 'said:passport -in:Old tag:receipts last week', text: '', pills: [] }));
  await page.evaluate(() => __p12.actions.saveSearch());
  await expect(input).toHaveValue('passport last week');
  await page.keyboard.press('Escape');
  const pure = await page.evaluate(async () => {
    const m = await import(new URL('ui/views/selection.js', document.baseURI).href);
    return [
      m.saveName({ text: 'march last week', q: 'type:pdf march last week', chips: [{ key: 'date', raw: 'last week' }] }),
      m.saveName({ text: '', q: 'type:pdf -ext:tmp', pills: [{ key: 'type', label: 'Type: PDF' }] }),
      m.saveName({ text: '', q: 'invoice  type:pdf' }),
    ];
  });
  expect(pure).toEqual(['march', 'Type: PDF', 'invoice']);
});

test('⌘Z previews the last undoable batch; with nothing to undo it says so', async ({ page }) => {
  await open(page, srv, { kind: 'mac' });
  const M = await mod(page);
  await page.locator('body').click({ position: { x: 5, y: 300 } });
  await page.keyboard.press(`${M}+z`);
  await expect(toast(page)).toContainText('Nothing to undo.');
  await page.evaluate(async () => { const p = await __siftFake.planOrganize({ op: 'rename', items: [{ id: 1, newName: 'A.png' }] }); await __siftFake.applyPlan(p.planId, p.planHash); });
  await expect.poll(() => page.evaluate(() => __siftFake.state.batches[0].canUndo)).toBe(true);
  await page.locator('body').click({ position: { x: 5, y: 300 } });
  await page.keyboard.press(`${M}+z`);
  await expect(page.locator('.organize-sheet')).toBeVisible();
  expect((await planReqs(page)).at(-1)).toMatchObject({ op: 'undo' });
});
