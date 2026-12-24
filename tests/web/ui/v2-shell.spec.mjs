// W1-SHELL (docs/V2-PLAN.md §3.4, §3.5.10, §7.8, §11.2): the v2 app shell against the FakeEngine. Sidebar sections
// and counts, current-item marking, tag and saved-search rename/delete, ui.sidebar persistence and ⌘⌥S, the drawer
// at 900 px, body[data-pane], the Esc order, the selection bar for 2+ files only, the context menu per capability,
// the footer per capability (folder picker or file input), tag order and Show all, rows that share a query, the drawer's
// focus trap, homedata's refresh rules (debounce, max wait, skip rule) on a fake clock, no CSP violations.
import { test, expect } from 'playwright/test';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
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
const byUid = (page, uid) => page.locator(`#view-sidebar .sb-row[data-uid="${cssStr(uid)}"]`);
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
  await expect(nav.locator('.sb-label')).toHaveText(['Folders', 'Library', 'Collections', 'Tags', 'Saved searches']);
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
  await expect.poll(async () => (await calls(page, 'setSettings')).map((a) => a[0]['ui.sidebarCollapsed']).filter(Boolean).at(-1)).toEqual(['langs-open']);
  // section collapse persists
  await page.locator('#view-sidebar .sb-label[data-sec="collections"]').click();
  await expect(row(page, 'is:favorite')).toBeHidden();
  await expect.poll(async () => (await calls(page, 'setSettings')).map((a) => a[0]['ui.sidebarCollapsed']).filter(Boolean).at(-1)).toEqual(['langs-open', 'collections']);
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

test('inspector: hidden on Home, open with the previewed top hit, and hidden for 0 results', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 860 });
  const app = await boot(page);
  await expect(page.locator('body')).toHaveAttribute('data-pane', 'closed');
  await page.fill('#search-input', 'invoice');
  await page.press('#search-input', 'Enter');
  await expect(page.locator('#results-list [role=option]').first()).toBeVisible();
  // a settled search previews its top hit in a wide window without selecting it (V2-PLAN §4.2)
  await expect(page.locator('body')).toHaveAttribute('data-pane', 'open');
  expect(await page.evaluate(() => __sift.store.get('selection').size)).toBe(0);
  // closed by the user, the inspector stays away until a file is focused
  await page.evaluate(() => __sift.store.set({ previewId: null }));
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
  await expect(menu.locator('.menu-item:visible')).toHaveText([/^Open(?! with)/, /^Open with$/, /Quick Look/, /Show in Finder/, /Tag…/, /Rename…/, /Move…/, /Move to Trash/,
    /Copy path/, /Show everything in/, /Find similar names/]);
  await expect(menu.locator('.menu-item').first()).toBeFocused();
  await menu.getByRole('menuitem', { name: /Tag…/ }).click();
  await expect.poll(() => page.evaluate(() => __sift.store.get('popover') && __sift.store.get('popover').kind)).toBe('tag');
  expect(app.errors).toEqual([]);

  const p2 = await browser.newPage({ viewport: { width: 1280, height: 860 } });
  const app2 = await boot(p2, { kind: 'web', caps: { organize: false, renameFiles: false, moveFiles: false, directoryPicker: false, snapshotRoots: true } });
  await p2.fill('#search-input', 'invoice');
  await p2.press('#search-input', 'Enter');
  await p2.locator('#results-list [role=option]').first().click({ button: 'right' });
  await expect(p2.locator('.ctx-menu .menu-item:visible')).toHaveText([/Open in new tab|Download/, /Quick (Look|view)/, /Tag…/, /Show everything in/, /Find similar names/]);
  await expect(p2.locator('.ctx-menu .menu-sep:visible')).toHaveCount(2);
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
  expect(await page.evaluate(() => document.querySelectorAll('.icon-sprite symbol').length)).toBe(64);
  expect(await page.evaluate(() => Boolean(document.querySelector('.icon-sprite #i-gear')) && Boolean(document.querySelector('.icon-sprite #i-sidebar')))).toBe(true);
  expect(app.requests.external()).toEqual([]);
  expect(app.errors).toEqual([]);
});

test('tags: most used first (engines list them by name), top 8, Show all; Home counts (live files) win', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  const app = await boot(page);
  await page.evaluate(async () => {
    const e = globalThis.__siftFake;
    // listTags() as both engines return it: ORDER BY name; counts include trashed files
    const names = ['alpha', 'beta', 'delta', 'echo', 'foxtrot', 'golf', 'hotel', 'india', 'juliet', 'kilo'];
    const counts = { alpha: 1, beta: 2, delta: 9, echo: 3, foxtrot: 9, golf: 1, hotel: 7, india: 4, juliet: 5, kilo: 6 };
    e.listTags = async () => names.map((name) => ({ name, count: counts[name] }));
    const home = e.home.bind(e);
    e.home = async () => ({ ...(await home()), tags: [{ name: 'alpha', count: 0, query: 'tag:"alpha"' }, { name: 'delta', count: 8, query: 'tag:"delta"' }] });
    const m = await import(new URL('ui/homedata.js', document.baseURI).href);
    await m.refreshHome({ now: true });
  });
  const tagRows = page.locator('#view-sidebar .sb-sec[data-sec="tags"] .sb-row');
  // foxtrot 9 > delta 8 (Home's live count beats listTags' 9) > hotel 7 > kilo 6 > juliet 5 > india 4 > echo 3 > beta 2
  await expect(tagRows.locator('.sb-name')).toHaveText(['foxtrot', 'delta', 'hotel', 'kilo', 'juliet', 'india', 'echo', 'beta']);
  await expect(byUid(page, 'tag:delta').locator('.sb-count')).toHaveText('8');
  const more = page.locator('#view-sidebar .sb-showall');
  await expect(more).toHaveText('Show all 10');
  await expect(more).toHaveAttribute('aria-expanded', 'false');
  await more.click();
  await expect(tagRows).toHaveCount(10);
  await expect(tagRows.locator('.sb-name')).toHaveText(['foxtrot', 'delta', 'hotel', 'kilo', 'juliet', 'india', 'echo', 'beta', 'golf', 'alpha']);
  await expect(more).toHaveText('Show fewer');
  await expect(more).toBeFocused();
  await more.click();
  await expect(tagRows).toHaveCount(8);
  // the pure model sorts the same way and gives every row a uid
  const m = await page.evaluate(async () => {
    const { model } = await import(new URL('ui/views/sidebar.js', document.baseURI).href);
    const r = model({ tags: [], saved: [{ id: 4, name: 'P', query: 'type:photos' }] }, [{ name: 'b', count: 1 }, { name: 'a', count: 1 }, { name: 'c', count: 3 }]);
    return { tags: r.tags.map((t) => t.uid), saved: r.saved.map((t) => [t.uid, t.key]), lib: r.library[0].uid };
  });
  expect(m).toEqual({ tags: ['tag:c', 'tag:a', 'tag:b'], saved: [['saved:4', 'type:photos']], lib: 'lib:photos' });
  expect(app.errors).toEqual([]);
});

test('rows that share a query: one current row (the one clicked), rename opens in the right row', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 860 });
  const app = await boot(page);
  await page.evaluate(async () => {
    const e = globalThis.__siftFake;
    const home = e.home.bind(e);
    e.home = async () => { const h = await home(); return { ...h, saved: [...h.saved, { id: 9, name: 'All my photos', query: 'type:photos' }] }; };
    const m = await import(new URL('ui/homedata.js', document.baseURI).href);
    await m.refreshHome({ now: true });
  });
  const current = page.locator('#view-sidebar .sb-row[aria-current="page"]');
  await expect(byUid(page, 'saved:9')).toBeVisible();
  await byUid(page, 'saved:9').click();
  await expect.poll(() => page.evaluate(() => __sift.store.get('q'))).toBe('type:photos');
  await expect(current).toHaveCount(1);
  await expect(current).toHaveAttribute('data-uid', 'saved:9');
  await byUid(page, 'lib:photos').click();
  await expect(current).toHaveCount(1);
  await expect(current).toHaveAttribute('data-uid', 'lib:photos');
  // rename from the saved row edits the saved row, not another row with the same query
  await byUid(page, 'saved:9').click({ button: 'right' });
  await page.locator('.sb-menu').getByRole('menuitem', { name: 'Rename…' }).click();
  const input = page.locator('#view-sidebar .sb-item[data-uid="saved:9"] input.sb-rename');
  await expect(input).toBeFocused();
  await expect(input).toHaveValue('All my photos');
  await expect(byUid(page, 'lib:photos')).toBeVisible();
  await input.fill('Pictures');
  await input.press('Enter');
  await expect.poll(() => calls(page, 'renameSaved')).toEqual([[9, 'Pictures']]);
  expect(app.errors).toEqual([]);
});

test('drawer: Tab stays inside the open drawer (modal dialog)', async ({ page }) => {
  await page.setViewportSize({ width: 900, height: 760 });
  const app = await boot(page);
  await page.locator('#sidebar-toggle').click();
  await expect(sidebar(page)).toHaveAttribute('role', 'dialog');
  await expect(sidebar(page)).toHaveAttribute('aria-modal', 'true');
  await expect.poll(() => page.evaluate(() => document.getElementById('view-sidebar').contains(document.activeElement))).toBe(true);
  for (let i = 0; i < 60; i++) {
    await page.keyboard.press('Tab');
    expect(await page.evaluate(() => document.getElementById('view-sidebar').contains(document.activeElement))).toBe(true);
  }
  for (let i = 0; i < 5; i++) {
    await page.keyboard.press('Shift+Tab');
    expect(await page.evaluate(() => document.getElementById('view-sidebar').contains(document.activeElement))).toBe(true);
  }
  await page.keyboard.press('Escape');
  await expect(page.locator('body')).toHaveAttribute('data-sidebar', 'hidden');
  await expect(sidebar(page)).not.toHaveAttribute('aria-modal', 'true');
  expect(app.errors).toEqual([]);
});

test('footer: with only a file input (no folder picker), Add folder opens the folder input and adds what it gives', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 860 });
  const app = await boot(page, { kind: 'web', caps: { directoryPicker: false, nativeFolderDialog: false, fileInput: true } });
  const add = page.locator('#view-sidebar [data-sb="add-folder"]');
  await expect(add).toBeVisible();
  const chooser = page.waitForEvent('filechooser');
  await add.click();
  const fc = await chooser;
  expect(fc.isMultiple()).toBe(true);
  expect((await calls(page, 'pickFolders')).length).toBe(0);
  // a webkitdirectory input takes a directory path
  const tmp = await mkdtemp(join(tmpdir(), 'sift-shell-'));
  const dir = join(tmp, 'Holiday');
  await mkdir(dir);
  await writeFile(join(dir, 'notes.txt'), 'hello');
  try {
    await fc.setFiles(dir);
    // the fake records only the source kind; the root it adds carries the folder's name
    await expect.poll(() => calls(page, 'addRoot')).toEqual([['files']]);
    await expect.poll(() => page.evaluate(() => __siftFake.state.roots.map((r) => r.name))).toContain('Holiday');
  } finally { await rm(tmp, { recursive: true, force: true }); }
  expect(app.errors).toEqual([]);
});

test('Quick Look from the context menu opens the preview while Quick Look is the wave-1 stub', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 860 });
  const app = await boot(page, { kind: 'web', caps: { quickLook: false } });
  const stub = await page.evaluate(async () => (await import(new URL('ui/views/quicklook.js', document.baseURI).href)).STUB === true);
  await page.fill('#search-input', 'invoice');
  await page.press('#search-input', 'Enter');
  const first = page.locator('#results-list [role=option]').first();
  await expect(first).toBeVisible();
  await first.click({ button: 'right' });
  await page.locator('.ctx-menu').getByRole('menuitem', { name: /Quick (Look|view)/ }).click();
  await expect.poll(() => page.evaluate(() => __sift.store.get('previewId'))).not.toBeNull();
  expect(await page.evaluate(() => __sift.store.get('quicklook'))).toBe(stub ? null : await page.evaluate(() => __sift.store.get('previewId')));
  expect(app.errors).toEqual([]);
});

test('toolbar hairline only when the content below is scrolled', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 600 });
  const app = await boot(page);
  await expect(page.locator('body')).toHaveAttribute('data-scrolled', 'false');
  await page.evaluate(() => { const m = document.querySelector('.app-main'); const pad = document.createElement('div'); pad.className = 'test-pad'; pad.style.height = '3000px'; m.appendChild(pad); m.scrollTop = 200; });
  await expect(page.locator('body')).toHaveAttribute('data-scrolled', 'true');
  await page.evaluate(() => { document.querySelector('.app-main').scrollTop = 0; });
  await expect(page.locator('body')).toHaveAttribute('data-scrolled', 'false');
  await page.evaluate(() => document.querySelector('.test-pad').remove());
  expect(app.errors).toEqual([]);
});

/** homedata scenario on a fake clock (runs in the page; self-contained for page.evaluate). */
async function homedataScenario() {
  const m = await import(new URL('ui/homedata.js', document.baseURI).href);
  const flush = async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); };
  let t = 0; let nextId = 1; const timers = new Map();
  const setT = (f, ms) => { const id = nextId++; timers.set(id, { at: t + ms, f }); return id; };
  const clearT = (id) => { timers.delete(id); };
  const advance = async (ms) => {
    const end = t + ms;
    for (;;) {
      let best = null;
      for (const [id, x] of timers) if (x.at <= end && (!best || x.at < best[1].at)) best = [id, x];
      if (!best) break;
      timers.delete(best[0]); t = best[1].at; best[1].f(); await flush();
    }
    t = end; await flush();
  };
  const mkStore = () => {
    const data = { settings: {} }; const ls = new Map();
    return {
      get: (k) => data[k],
      set(o) { for (const [k, v] of Object.entries(o)) { const old = data[k]; data[k] = v; for (const f of [...(ls.get(k) || [])]) f(v, old); } },
      on(k, f) { if (!ls.has(k)) ls.set(k, new Set()); ls.get(k).add(f); return () => ls.get(k).delete(f); },
    };
  };
  const mkEngine = () => {
    const e = { calls: [], pending: null,
      home() { e.calls.push(t); if (e.pending) { const p = e.pending; e.pending = null; return p.promise; } return Promise.resolve({ at: t }); } };
    return e;
  };
  const deferred = () => { let resolve; const promise = new Promise((r) => { resolve = r; }); return { promise, resolve }; };
  const out = {};
  const opts = { now: () => t, setTimeout: setT, clearTimeout: clearT };

  { const store = mkStore(); const engine = mkEngine(); const orig = engine.home; const hd = m.start({ store, engine }, opts);
    await advance(m.BOOT_DELAY_MS - 1); out.bootBefore = engine.calls.length;
    await advance(1); out.bootAfter = engine.calls.length; out.bootSet = Boolean(store.get('home'));
    hd.stop(); out.restored = engine.home === orig; }

  { t = 0; timers.clear(); const store = mkStore(); const engine = mkEngine(); const hd = m.start({ store, engine }, opts);
    await advance(1000); const base = engine.calls.length;
    for (let i = 1; i <= 12; i++) { store.set({ libraryTick: { n: i } }); await advance(1000); }
    out.tickCalls = engine.calls.slice(base);
    const n = engine.calls.length; store.set({ libraryTick: { n: 99 } }); await advance(m.TICK_DEBOUNCE_MS - 1);
    out.trailingEarly = engine.calls.length - n; await advance(1); out.trailing = engine.calls.length - n;
    hd.stop(); }

  { t = 0; timers.clear(); const store = mkStore(); const engine = mkEngine(); const hd = m.start({ store, engine }, opts);
    await advance(1000);
    store.set({ roots: [1] });
    await advance(10);
    store.set({ home: await engine.home() });
    const n = engine.calls.length;
    await advance(m.CHANGE_DELAY_MS);
    out.skipAfter = engine.calls.length - n;
    const d = deferred(); engine.pending = d;
    const early = engine.home();
    await advance(10);
    store.set({ roots: [1, 2] });
    await advance(10);
    d.resolve({ stale: true }); store.set({ home: await early });
    const n2 = engine.calls.length;
    await advance(m.CHANGE_DELAY_MS);
    out.skipBefore = engine.calls.length - n2;
    out.freshAfter = !store.get('home').stale;
    hd.stop(); }

  { t = 0; timers.clear(); const store = mkStore(); const engine = mkEngine(); const hd = m.start({ store, engine }, opts);
    await advance(1000); let n = engine.calls.length;
    store.set({ settings: { 'ui.theme': 'dark' } }); await advance(1000); out.unrelated = engine.calls.length - n;
    n = engine.calls.length;
    store.set({ settings: { 'ui.theme': 'dark', 'saved.seenAt': { 1: 5 } } }); await advance(1000); out.related = engine.calls.length - n;
    hd.stop(); }
  return out;
}

test('homedata: boot read, 2 s debounce with a 5 s max wait, roots/settings triggers, skip rule by start time', async ({ page }) => {
  const app = await boot(page);
  const r = await page.evaluate(homedataScenario);
  expect(r).toMatchObject({ bootBefore: 0, bootAfter: 1, bootSet: true, restored: true, trailingEarly: 0, trailing: 1,
    skipAfter: 0, skipBefore: 1, freshAfter: true, unrelated: 0, related: 1 });
  // ticks every second from t = 1 s: a read at least every 5 s, not one per tick
  expect(r.tickCalls).toEqual([6000, 11000]);
  expect(app.errors).toEqual([]);
});
