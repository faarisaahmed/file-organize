// W1-SHELL (docs/V2-PLAN.md §3.4, §3.5.10, §7.8, §11.2): the v2 app shell against the FakeEngine. Sidebar sections
// and counts, current-item marking, tag and saved-search rename/delete, ui.sidebar persistence and ⌘⌥S, the drawer
// at 900 px, body[data-pane], the Esc order, the selection bar for 2+ files only, the context menu per capability,
// the footer per capability, no CSP violations.
import { test, expect } from 'playwright/test';
import { startServer, openApp } from '../lib.mjs';

let srv;
test.beforeAll(async () => { srv = await startServer(); });
test.afterAll(async () => { await srv.close(); });

/**
 * Open the app and make the FakeEngine speak the v2 contract the sidebar uses: setSettings accepts the v2 keys and
 * (with `counts`) home() returns kinds, langs and saved counts like W1-CORE's engines.
 */
async function boot(page, fake = {}, { counts = false } = {}) {
  const app = await openApp(page, srv, { fake: { kind: 'mac', ...fake } });
  await page.evaluate(async (withCounts) => {
    const e = globalThis.__siftFake;
    const clone = (v) => JSON.parse(JSON.stringify(v));
    e.setSettings = async function setSettings(patch) {
      await this._enter('setSettings', [patch]);
      Object.assign(this.state.settings, clone(patch));
      this.emit('settings', clone(this.state.settings));
      return clone(this.state.settings);
    };
    if (withCounts) {
      const home = e.home.bind(e);
      e.home = async () => {
        const h = await home();
        h.kinds = [{ value: 'photos', label: 'Photos', count: 4, raw: 'type:photos' }, { value: 'videos', label: 'Videos', count: 2, raw: 'type:videos' },
          { value: 'audio', label: 'Audio', count: 2, raw: 'type:audio' }, { value: 'documents', label: 'Documents', count: 1204, raw: 'type:documents' },
          { value: 'code', label: 'Code', count: 3, raw: 'type:code' }];
        h.langs = [{ value: 'python', label: 'Python', count: 1, raw: 'lang:python' }, { value: 'go', label: 'Go', count: 1, raw: 'lang:go' }];
        h.saved = h.saved.map((s) => ({ ...s, count: 2, newCount: s.id === 1 ? 3 : 0 }));
        return h;
      };
      const m = await import(new URL('ui/homedata.js', document.baseURI).href);
      await m.refreshHome({ now: true });
    }
  }, counts);
  return app;
}
const calls = (page, method) => page.evaluate((m) => __siftFake.calls.filter((c) => c.method === m).map((c) => c.args), method);
const sidebar = (page) => page.locator('#view-sidebar');
const cssStr = (s) => s.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
const row = (page, key) => page.locator(`#view-sidebar .sb-row[data-key="${cssStr(key)}"]`);
const item = (page, key) => page.locator(`#view-sidebar .sb-item[data-key="${cssStr(key)}"]`);
const mod = async (page) => ((await page.evaluate(async () => (await import(new URL('ui/keys.js', document.baseURI).href)).isMac)) ? 'Meta' : 'Control');

test('sidebar: sections, counts from Home, and no counts when the engine has none', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 860 });
  const app = await boot(page);
  const nav = sidebar(page);
  await expect(nav).toBeVisible();
  await expect(nav.locator('.sb-brand')).toHaveText('Sift');
  for (const k of ['home', 'recents', 'type:photos', 'type:videos', 'type:audio', 'type:documents', 'type:code', 'is:favorite']) {
    await expect(row(page, k)).toBeVisible();
  }
  await expect(nav.locator('.sb-label')).toHaveText(['Library', 'Collections', 'Tags', 'Saved searches']);
  // v1 Home: no kinds → library rows without counts; automatic collection from the shelves; tags from listTags()
  await expect(row(page, 'type:photos').locator('.sb-count')).toHaveCount(0);
  await expect(row(page, 'is:screenshot')).toContainText('Screenshots');
  await expect(row(page, 'tag:"receipts"')).toContainText('receipts');
  await expect(row(page, 'tag:"receipts"').locator('.sb-count')).toHaveText('2');
  await expect(row(page, 'tag:receipts tag:"tax 2026"')).toContainText('Tax receipts');
  expect(app.errors).toEqual([]);
});

test('sidebar: counts, languages disclosure and the "N new" badge with the v2 Home fields', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 860 });
  const app = await boot(page, {}, { counts: true });
  await expect(row(page, 'type:photos').locator('.sb-count')).toHaveText('4');
  await expect(row(page, 'type:documents').locator('.sb-count')).toHaveText('1,204');
  await expect(row(page, 'tag:receipts tag:"tax 2026"').locator('.sb-new')).toHaveText('3 new');
  const disc = page.locator('#view-sidebar .sb-disclose');
  await expect(disc).toHaveAttribute('aria-expanded', 'false');
  await expect(row(page, 'lang:python')).toHaveCount(0);
  await disc.click();
  await expect(row(page, 'lang:python')).toBeVisible();
  await expect(row(page, 'lang:python')).toContainText('Python');
  await expect.poll(async () => (await calls(page, 'setSettings')).map((a) => a[0]['ui.sidebarCollapsed']).filter(Boolean).at(-1)).toEqual(['langs']);
  // section collapse persists
  await page.locator('#view-sidebar .sb-label[data-sec="collections"]').click();
  await expect(row(page, 'is:favorite')).toBeHidden();
  await expect.poll(async () => (await calls(page, 'setSettings')).map((a) => a[0]['ui.sidebarCollapsed']).filter(Boolean).at(-1)).toEqual(['langs', 'collections']);
  // opening a saved search runs it and marks it seen
  await row(page, 'tag:receipts tag:"tax 2026"').click();
  await expect.poll(() => page.evaluate(() => __sift.store.get('q'))).toBe('tag:receipts tag:"tax 2026"');
  await expect.poll(async () => (await calls(page, 'setSettings')).some((a) => a[0]['saved.seenAt'] && a[0]['saved.seenAt']['1'] > 0)).toBe(true);
  expect(app.errors).toEqual([]);
});

test('sidebar: every item runs its query and marks itself as current', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 860 });
  const app = await boot(page);
  await expect(row(page, 'home')).toHaveAttribute('aria-current', 'page');
  const cases = [['type:photos', 'type:photos'], ['type:code', 'type:code'], ['is:favorite', 'is:favorite'],
    ['is:screenshot', 'is:screenshot'], ['tag:"receipts"', 'tag:"receipts"']];
  for (const [key, q] of cases) {
    await row(page, key).click();
    await expect.poll(() => page.evaluate(() => __sift.store.get('q'))).toBe(q);
    await expect(row(page, key)).toHaveAttribute('aria-current', 'page');
    await expect(page.locator('#view-sidebar .sb-row[aria-current="page"]')).toHaveCount(1);
  }
  await row(page, 'recents').click();
  await expect.poll(() => page.evaluate(() => Boolean(__sift.store.get('result')))).toBe(true);
  expect(await page.evaluate(() => [__sift.store.get('q'), __sift.store.get('sort')])).toEqual(['', 'newest']);
  await expect(row(page, 'recents')).toHaveAttribute('aria-current', 'page');
  await row(page, 'home').click();
  await expect(row(page, 'home')).toHaveAttribute('aria-current', 'page');
  expect(await page.evaluate(() => __sift.store.get('result'))).toBeNull();
  expect(app.errors).toEqual([]);
});

test('sidebar: rename and delete a tag (⋯ menu, inline field, confirm)', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 860 });
  const app = await boot(page);
  const receipts = item(page, 'tag:"receipts"');
  await receipts.hover();
  await receipts.locator('.sb-more').click();
  const menu = page.locator('.sb-menu');
  await expect(menu.getByRole('menuitem')).toHaveText(['Rename…', 'Delete…']);
  await menu.getByRole('menuitem', { name: 'Rename…' }).click();
  const input = page.locator('#view-sidebar input.sb-rename');
  await expect(input).toBeFocused();
  await expect(input).toHaveValue('receipts');
  await input.fill('bills');
  await input.press('Enter');
  await expect.poll(() => calls(page, 'renameTag')).toEqual([['receipts', 'bills']]);
  await expect(row(page, 'tag:"bills"')).toBeVisible();
  // Esc in the field cancels without a call
  const bills = item(page, 'tag:"bills"');
  await row(page, 'tag:"bills"').click({ button: 'right' });
  await page.locator('.sb-menu').getByRole('menuitem', { name: 'Rename…' }).click();
  await page.locator('#view-sidebar input.sb-rename').press('Escape');
  await expect(page.locator('#view-sidebar input.sb-rename')).toHaveCount(0);
  expect((await calls(page, 'renameTag')).length).toBe(1);
  // delete with confirmation
  await bills.hover();
  await bills.locator('.sb-more').click();
  await page.locator('.sb-menu').getByRole('menuitem', { name: 'Delete…' }).click();
  const confirm = page.getByRole('alertdialog');
  await expect(confirm).toContainText('Delete the tag “bills”?');
  await confirm.getByRole('button', { name: 'Delete' }).click();
  await expect.poll(() => calls(page, 'deleteTag')).toEqual([['bills']]);
  await expect(row(page, 'tag:"bills"')).toHaveCount(0);
  expect(app.errors).toEqual([]);
});

test('sidebar: rename and delete a saved search; Cancel keeps it', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 860 });
  const app = await boot(page);
  const key = 'tag:receipts tag:"tax 2026"';
  const saved = item(page, key);
  await saved.hover();
  await saved.locator('.sb-more').click();
  await page.locator('.sb-menu').getByRole('menuitem', { name: 'Rename…' }).click();
  const input = page.locator('#view-sidebar input.sb-rename');
  await input.fill('Taxes');
  await input.press('Enter');
  await expect.poll(() => calls(page, 'renameSaved')).toEqual([[1, 'Taxes']]);
  await expect(row(page, key)).toContainText('Taxes');
  await saved.hover();
  await saved.locator('.sb-more').click();
  await page.locator('.sb-menu').getByRole('menuitem', { name: 'Delete…' }).click();
  await page.getByRole('alertdialog').getByRole('button', { name: 'Cancel' }).click();
  expect((await calls(page, 'deleteSaved')).length).toBe(0);
  await saved.hover();
  await saved.locator('.sb-more').click();
  await page.locator('.sb-menu').getByRole('menuitem', { name: 'Delete…' }).click();
  await page.getByRole('alertdialog').getByRole('button', { name: 'Delete' }).click();
  await expect.poll(() => calls(page, 'deleteSaved')).toEqual([[1]]);
  await expect(row(page, key)).toHaveCount(0);
  expect(app.errors).toEqual([]);
});

test('sidebar collapse: header button, toolbar button and ⌘⌥S; persisted in ui.sidebar', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 860 });
  const app = await boot(page);
  await expect(page.locator('body')).toHaveAttribute('data-sidebar', 'shown');
  await expect(page.locator('#sidebar-toggle')).toBeHidden();
  await page.locator('#view-sidebar .sb-toggle').click();
  await expect(page.locator('body')).toHaveAttribute('data-sidebar', 'hidden');
  await expect.poll(async () => (await calls(page, 'setSettings')).map((a) => a[0]['ui.sidebar']).filter(Boolean)).toEqual(['hidden']);
  await expect(page.locator('#sidebar-toggle')).toBeVisible();
  await expect(page.locator('#sidebar-toggle')).toHaveAttribute('aria-expanded', 'false');
  await page.locator('#sidebar-toggle').click();
  await expect(page.locator('body')).toHaveAttribute('data-sidebar', 'shown');
  await page.keyboard.press(`${await mod(page)}+Alt+KeyS`);
  await expect(page.locator('body')).toHaveAttribute('data-sidebar', 'hidden');
  await expect.poll(async () => (await calls(page, 'setSettings')).map((a) => a[0]['ui.sidebar']).filter(Boolean)).toEqual(['hidden', 'shown', 'hidden']);
  expect(app.errors).toEqual([]);
});

test('sidebar starts hidden when ui.sidebar is "hidden"', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 860 });
  const app = await boot(page, { settings: { 'ui.sidebar': 'hidden' } });
  await expect(page.locator('body')).toHaveAttribute('data-sidebar', 'hidden');
  await expect(page.locator('#view-sidebar .sb-row').first()).toBeHidden();
  expect(app.errors).toEqual([]);
});

test('drawer at 900 px: closed by default, opens over a scrim, closes on item click, Esc and scrim', async ({ page }) => {
  await page.setViewportSize({ width: 900, height: 760 });
  const app = await boot(page);
  await expect(page.locator('body')).toHaveAttribute('data-sidebar', 'hidden');
  await expect(row(page, 'home')).not.toBeInViewport();
  const toggle = page.locator('#sidebar-toggle');
  await expect(toggle).toBeVisible();
  await toggle.click();
  await expect(page.locator('body')).toHaveAttribute('data-sidebar', 'shown');
  await expect(row(page, 'type:photos')).toBeInViewport();
  expect(await sidebar(page).evaluate((el) => getComputedStyle(el).position)).toBe('fixed');
  await expect(page.locator('#sidebar-scrim')).toBeVisible();
  await row(page, 'type:photos').click();
  await expect(page.locator('body')).toHaveAttribute('data-sidebar', 'hidden');
  await expect.poll(() => page.evaluate(() => __sift.store.get('q'))).toBe('type:photos');
  await toggle.click();
  await expect(page.locator('body')).toHaveAttribute('data-sidebar', 'shown');
  await page.keyboard.press('Escape');
  await expect(page.locator('body')).toHaveAttribute('data-sidebar', 'hidden');
  await toggle.click();
  await page.locator('#sidebar-scrim').click({ position: { x: 800, y: 400 } });
  await expect(page.locator('body')).toHaveAttribute('data-sidebar', 'hidden');
  // the drawer is transient: nothing was persisted
  expect((await calls(page, 'setSettings')).filter((a) => 'ui.sidebar' in a[0])).toEqual([]);
  // back to a wide window: the sidebar is a column again
  await page.setViewportSize({ width: 1280, height: 860 });
  await expect(page.locator('body')).toHaveAttribute('data-sidebar', 'shown');
  expect(await sidebar(page).evaluate((el) => getComputedStyle(el).position)).not.toBe('fixed');
  expect(app.errors).toEqual([]);
});

test('inspector: hidden until a file is focused, and for 0 results', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 860 });
  const app = await boot(page);
  await expect(page.locator('body')).toHaveAttribute('data-pane', 'closed');
  await page.fill('#search-input', 'invoice');
  await page.press('#search-input', 'Enter');
  await expect(page.locator('#results-list [role=option]').first()).toBeVisible();
  await expect(page.locator('body')).toHaveAttribute('data-pane', 'closed');
  await expect(page.locator('#view-preview')).toBeHidden();
  await page.locator('#results-list [role=option]').first().click();
  await expect(page.locator('body')).toHaveAttribute('data-pane', 'open');
  await expect(page.locator('#view-preview')).toBeVisible();
  // a single click selects the row without raising the selection bar (B11)
  expect(await page.evaluate(() => __sift.store.get('selection').size)).toBe(1);
  await expect(page.getByRole('toolbar', { name: 'Selected files' })).toBeHidden();
  await page.evaluate(() => __sift.store.set({ selection: new Set(__sift.store.get('result').hits.slice(0, 2).map((h) => h.id)) }));
  await expect(page.getByRole('toolbar', { name: 'Selected files' })).toBeVisible();
  await expect(page.getByRole('toolbar', { name: 'Selected files' })).toContainText('2 files selected');
  // 0 results: closed even with a focused file
  await page.evaluate(() => __sift.store.set({ result: { ...__sift.store.get('result'), total: 0, hits: [] }, previewId: 4 }));
  await expect(page.locator('body')).toHaveAttribute('data-pane', 'closed');
  expect(app.errors).toEqual([]);
});

test('Esc order: context menu → palette → Quick Look → sheet → preview → selection', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 860 });
  const app = await boot(page);
  await page.evaluate(() => __sift.store.set({ previewId: 2, selection: new Set([2, 3]), quicklook: 2, palette: true, sheet: 'shortcuts' }));
  await expect(page.locator('.shortcuts-sheet')).toBeVisible();
  await page.evaluate(() => __sift.store.set({ popover: { kind: 'context', args: { ids: [2], anchor: { x: 400, y: 300 } } } }));
  await expect(page.locator('.ctx-menu')).toBeVisible();
  const state = () => page.evaluate(() => {
    const s = __sift.store;
    return { popover: Boolean(s.get('popover')), palette: s.get('palette'), quicklook: s.get('quicklook'), sheet: s.get('sheet'),
      previewId: s.get('previewId'), selection: s.get('selection').size };
  });
  const steps = [
    { popover: false, palette: true, quicklook: 2, sheet: 'shortcuts', previewId: 2, selection: 2 },
    { popover: false, palette: false, quicklook: 2, sheet: 'shortcuts', previewId: 2, selection: 2 },
    { popover: false, palette: false, quicklook: null, sheet: 'shortcuts', previewId: 2, selection: 2 },
    { popover: false, palette: false, quicklook: null, sheet: null, previewId: 2, selection: 2 },
    { popover: false, palette: false, quicklook: null, sheet: null, previewId: null, selection: 2 },
    { popover: false, palette: false, quicklook: null, sheet: null, previewId: null, selection: 0 },
  ];
  for (const want of steps) {
    // the search field has its own Esc (clear, then blur): press from outside it
    await page.evaluate(() => { const a = document.activeElement; if (a && a.id === 'search-input') a.blur(); });
    await page.keyboard.press('Escape');
    await expect.poll(state).toEqual(want);
  }
  await expect(page.locator('.ctx-menu')).toHaveCount(0);
  expect(app.errors).toEqual([]);
});

test('context menu per capability: Mac has every item, a browser snapshot only Open, Quick Look and Tag', async ({ page, browser }) => {
  await page.setViewportSize({ width: 1280, height: 860 });
  const app = await boot(page, { kind: 'mac' });
  await page.fill('#search-input', 'invoice');
  await page.press('#search-input', 'Enter');
  const first = page.locator('#results-list [role=option]').first();
  await expect(first).toBeVisible();
  await first.click({ button: 'right' });
  const menu = page.locator('.ctx-menu');
  await expect(menu).toBeVisible();
  await expect(menu.locator('.menu-item:visible')).toHaveText([/Open/, /Quick Look/, /Tag…/, /Rename…/, /Move…/, /Show in Finder/, /Move to Trash/]);
  await expect(menu.locator('.menu-item').first()).toBeFocused();
  await menu.getByRole('menuitem', { name: /Tag…/ }).click();
  await expect.poll(() => page.evaluate(() => __sift.store.get('popover') && __sift.store.get('popover').kind)).toBe('tag');
  expect(app.errors).toEqual([]);

  const p2 = await browser.newPage({ viewport: { width: 1280, height: 860 } });
  const app2 = await boot(p2, { kind: 'web', caps: { organize: false, renameFiles: false, moveFiles: false, directoryPicker: false, snapshotRoots: true } });
  await p2.fill('#search-input', 'invoice');
  await p2.press('#search-input', 'Enter');
  await p2.locator('#results-list [role=option]').first().click({ button: 'right' });
  await expect(p2.locator('.ctx-menu .menu-item:visible')).toHaveText([/Open/, /Quick Look/, /Tag…/]);
  await expect(p2.locator('.ctx-menu .menu-sep:visible')).toHaveCount(1);
  await p2.keyboard.press('Escape');
  await expect(p2.locator('.ctx-menu')).toHaveCount(0);
  expect(app2.errors).toEqual([]);
  await p2.close();
});

test('footer: Add folder uses the right picker per capability; the privacy line opens Settings › Privacy', async ({ page, browser }) => {
  await page.setViewportSize({ width: 1280, height: 860 });
  const app = await boot(page, { kind: 'mac' });
  const add = page.locator('#view-sidebar [data-sb="add-folder"]');
  await expect(add).toBeVisible();
  await add.click();
  await expect.poll(async () => (await calls(page, 'addRoot')).length).toBe(1);
  expect((await calls(page, 'pickFolders')).length).toBe(1);
  const lock = page.locator('#view-sidebar [data-sb="privacy"]');
  await expect(lock).toHaveText('Private · on this Mac');
  await lock.click();
  await expect(page.locator('.settings-sheet')).toBeVisible();
  await expect(page.locator('#settings-tab-privacy')).toHaveAttribute('aria-selected', 'true');
  expect(app.errors).toEqual([]);

  const p2 = await browser.newPage({ viewport: { width: 1280, height: 860 } });
  const app2 = await boot(p2, { kind: 'web', caps: { directoryPicker: false, nativeFolderDialog: false, fileInput: false } });
  await expect(p2.locator('#view-sidebar [data-sb="add-folder"]')).toBeHidden();
  await expect(p2.locator('#view-sidebar [data-sb="privacy"]')).toHaveText('Private · in this browser');
  expect(app2.errors).toEqual([]);
  await p2.close();
});

test('sidebar material: translucent with backdrop blur where supported; app mark and icon sprite resolve', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 860 });
  const app = await boot(page);
  const st = await sidebar(page).evaluate((el) => {
    const cs = getComputedStyle(el);
    return { filter: cs.backdropFilter || cs.webkitBackdropFilter || '', bg: cs.backgroundColor };
  });
  expect(st.filter).toContain('blur');
  const alpha = Number((st.bg.match(/rgba?\(([^)]+)\)/) || [])[1]?.split(',')[3] ?? 1);
  expect(alpha).toBeLessThan(1);
  await expect(page.locator('#view-sidebar .sb-mark')).toHaveJSProperty('complete', true);
  expect(await page.locator('#view-sidebar .sb-mark').evaluate((img) => img.naturalWidth)).toBeGreaterThan(0);
  expect(await page.evaluate(() => document.querySelectorAll('.icon-sprite symbol').length)).toBe(52);
  expect(await page.evaluate(() => Boolean(document.querySelector('.icon-sprite #i-gear')) && Boolean(document.querySelector('.icon-sprite #i-sidebar')))).toBe(true);
  expect(app.requests.external()).toEqual([]);
  expect(app.errors).toEqual([]);
});
