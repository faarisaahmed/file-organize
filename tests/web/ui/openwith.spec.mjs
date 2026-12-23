// "Open with" (docs/SPEC.md §9.7) on the FakeEngine: the submenu of the file menu by mouse and keyboard, the arrow beside Open, "Always
// use" and its undo in the toast, the menu and Settings, several files, the Windows program's plain item, and nothing in the browser.
// The Mac engine with macOS' own list of apps and a real launch: tests/e2e/test_mac_openwith.py.
import { test, expect } from 'playwright/test';
import { startServer, open, calls } from './sheets-util.mjs';
import { openWithKind } from '../../../site/app/ui/views/preview/_openwith.js';
import { menuItems } from '../../../site/app/ui/views/contextmenu.js';

let srv;
test.beforeAll(async () => { srv = await startServer(); });
test.afterAll(async () => { if (srv) await srv.close(); });

const MOVIE = 11;                                                // standup-demo.mov
const menu = (page) => page.locator('.ctx-menu:not(.ow-menu)');
const sub = (page) => page.locator('.ow-menu');
const app = (page, name) => sub(page).locator('.menu-item').filter({ has: page.locator('.menu-text', { hasText: new RegExp(`^${name}$`) }) });
const texts = (page) => sub(page).locator('.menu-item').allTextContents();
const row = (page, id) => page.locator(`#results-list [role=option][data-id="${id}"]`);
const toast = (page) => page.locator('#view-toasts .toast').last();
const opened = async (page) => (await calls(page, 'openWith')).map((c) => c.args);
async function boot(page, fake = {}, q = 'type:videos', size = { width: 1440, height: 900 }) {
  await page.setViewportSize(size);
  const a = await open(page, srv, { kind: 'mac', ...fake });
  await page.fill('#search-input', q);
  await page.press('#search-input', 'Enter');
  await expect(page.locator('#results-list [role=option]').first()).toBeVisible();
  return a;
}

test('pure: who offers what', () => {
  const mac = { openWith: true, openWithList: true };
  expect([openWithKind(mac), openWithKind(mac, 100), openWithKind(mac, 101), openWithKind(mac, 0)]).toEqual(['list', 'list', null, null]);
  expect([openWithKind({ openWith: true }), openWithKind({ openWith: true }, 2), openWithKind({}), openWithKind(null)]).toEqual(['dialog', null, null, null]);
  const of = (caps, ids = [1]) => menuItems(ids, caps).filter((i) => i.act === 'openwith').map((i) => [i.label, Boolean(i.sub)]);
  expect([of(mac), of({ openWith: true }), of({ openWith: true }, [1, 2]), of({})]).toEqual([[['Open with', true]], [['Open with…', false]], [], []]);
});

test('by mouse: resting on the item opens the list, the default app is first, a click opens the file there', async ({ page }) => {
  const a = await boot(page);
  await row(page, MOVIE).click({ button: 'right' });
  await expect.poll(async () => (await calls(page, 'openWithApps')).map((c) => c.args[0])).toEqual([[MOVIE]]);      // asked at once
  await expect(sub(page)).toHaveCount(0);
  const item = menu(page).getByRole('menuitem', { name: 'Open with' });
  await item.hover();
  await expect(sub(page)).toBeVisible();
  await expect(item).toHaveAttribute('aria-expanded', 'true');
  expect(await texts(page)).toEqual(['QuickTime Player(default)', 'Google Chrome', 'IINA', 'VLC', 'Other…', 'Always use for .mov files']);
  await expect(app(page, 'VLC').locator('img')).toBeVisible();
  const [m, s] = [await menu(page).boundingBox(), await sub(page).boundingBox()];
  expect(Math.abs(s.x - (m.x + m.width))).toBeLessThan(8);
  await app(page, 'VLC').hover();
  await page.waitForTimeout(500);                                // the way into it does not close it
  await app(page, 'VLC').click();
  await expect(page.locator('.ctx-menu')).toHaveCount(0);
  const [ids, id, opts] = (await opened(page))[0];
  expect([ids, opts]).toEqual([[MOVIE], {}]);
  expect(id).toMatch(/^app-\d+$/);                               // never a path
  expect((await calls(page, 'open')).length).toBe(0);
  expect(a.errors).toEqual([]);
});

test('another item of the file menu closes the list after a moment; Escape closes both', async ({ page }) => {
  await boot(page);
  await row(page, MOVIE).click({ button: 'right' });
  await menu(page).getByRole('menuitem', { name: 'Open with' }).hover();
  await expect(sub(page)).toBeVisible();
  await menu(page).getByRole('menuitem', { name: 'Copy path' }).hover();
  await expect(sub(page)).toHaveCount(0);
  await menu(page).getByRole('menuitem', { name: 'Open with' }).hover();
  await expect(sub(page)).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.locator('.ctx-menu')).toHaveCount(0);
  expect(await opened(page)).toEqual([]);
});

test('by keyboard: right arrow opens it, letters and arrows move, left arrow goes back', async ({ page }) => {
  const a = await boot(page);
  await row(page, MOVIE).click();
  await page.locator('#results-list').focus();
  await page.keyboard.press('Shift+F10');
  await page.keyboard.press('ArrowDown');
  const item = menu(page).getByRole('menuitem', { name: 'Open with' });
  await expect(item).toBeFocused();
  await page.keyboard.press('ArrowRight');
  await expect(app(page, 'QuickTime Player')).toBeFocused();
  await page.keyboard.press('ArrowLeft');
  await expect(sub(page)).toHaveCount(0);
  await expect(item).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(app(page, 'QuickTime Player')).toBeFocused();
  await page.keyboard.press('v');
  await expect(app(page, 'VLC')).toBeFocused();
  await page.keyboard.press('ArrowDown');
  await expect(app(page, 'Other…')).toBeFocused();
  await page.keyboard.press('Enter');
  await expect.poll(async () => (await opened(page)).map((x) => x[1])).toEqual(['other']);
  await expect(page.locator('#results-list')).toBeFocused();
  expect(a.errors).toEqual([]);
});

test('Always use: kept for the type, undone in the toast, in the menu and in Settings', async ({ page }) => {
  const a = await boot(page);
  const pickAlways = async (name) => {
    await row(page, MOVIE).click({ button: 'right' });
    await menu(page).getByRole('menuitem', { name: 'Open with' }).hover();
    const box = sub(page).getByRole('menuitemcheckbox');
    await box.click();
    await expect(box).toHaveAttribute('aria-checked', 'true');
    await expect(sub(page)).toBeVisible();                       // ticking it does not close the menu
    await app(page, name).click();
  };
  await pickAlways('VLC');
  await expect(toast(page)).toContainText('Sift now opens .mov files with VLC.');
  expect((await opened(page))[0][2]).toEqual({ always: true });
  await toast(page).getByRole('button', { name: 'Undo' }).click();
  await expect(toast(page)).toContainText('The default app opens .mov files again.');
  await expect.poll(async () => (await calls(page, 'forgetOpenWith')).map((c) => c.args)).toEqual([['mov']]);

  await pickAlways('VLC');
  await row(page, MOVIE).click({ button: 'right' });
  await menu(page).getByRole('menuitem', { name: 'Open with' }).hover();
  await expect(sub(page).locator('.menu-item').first()).toHaveText('VLC(default)');
  await expect(sub(page).getByRole('menuitemcheckbox')).toHaveAttribute('aria-checked', 'false');       // a click opens there once
  await app(page, 'Stop always using VLC').click();
  await expect.poll(async () => (await calls(page, 'forgetOpenWith')).length).toBe(2);

  await pickAlways('IINA');
  await expect(toast(page)).toContainText('IINA');
  await page.evaluate(() => __sift.store.set({ sheet: 'settings', sheetArgs: { section: 'opening' } }));
  const rule = page.locator('.open-rule');
  await expect(rule).toHaveCount(1);
  await expect(rule).toContainText('.mov files open in IINA');
  await rule.getByRole('button', { name: 'Use the default app for .mov files' }).click();
  await expect(rule).toHaveCount(0);
  await expect(page.getByRole('tabpanel')).toContainText('No apps chosen');
  expect(a.errors).toEqual([]);
});

test('an app that is gone: the file opens in the default app and Sift says so', async ({ page }) => {
  await boot(page, { openApps: { mov: { app: 'VLC', missing: true } } });
  await row(page, MOVIE).dblclick();
  await expect(toast(page)).toContainText('VLC is gone, so the default app opened this.');
  await page.evaluate(() => __sift.store.set({ sheet: 'settings', sheetArgs: { section: 'opening' } }));
  await expect(page.locator('.open-rule')).toContainText('This app is gone');
});

test('the arrow beside Open: the same list; Open itself stays one click', async ({ page }) => {
  const a = await boot(page);
  await row(page, MOVIE).click();
  const arrow = page.locator('.pv-openwith');
  await expect(arrow).toBeVisible();
  await arrow.click();
  await expect(app(page, 'QuickTime Player')).toBeFocused();
  await expect(arrow).toHaveAttribute('aria-expanded', 'true');
  const [b, s] = [await arrow.boundingBox(), await sub(page).boundingBox()];
  expect(s.y).toBeGreaterThanOrEqual(b.y + b.height);
  await page.keyboard.press('Escape');
  await expect(sub(page)).toHaveCount(0);
  await expect(arrow).toBeFocused();
  expect(await page.evaluate(() => __sift.store.get('previewId'))).toBe(MOVIE);       // Escape closed the menu only
  await arrow.click();
  await expect(sub(page)).toBeVisible();
  await arrow.click();                                           // a second click closes it
  await expect(sub(page)).toHaveCount(0);
  await arrow.click();
  await app(page, 'IINA').click();
  await expect.poll(async () => (await opened(page)).map((x) => x[0])).toEqual([[MOVIE]]);
  await page.locator('.pv-open').click();
  await expect.poll(async () => (await calls(page, 'open')).map((c) => c.args)).toEqual([[MOVIE]]);
  expect(a.errors).toEqual([]);
});

test('several files go to the app together; none that opens all is said', async ({ page }) => {
  await boot(page, {}, 'type:photos');
  const ids = await page.evaluate(() => __sift.store.get('result').hits.filter((x) => x.kind === 'image').slice(0, 2).map((x) => x.id));
  await page.evaluate((x) => __sift.store.set({ selection: new Set(x) }), ids);
  await row(page, ids[1]).click({ button: 'right' });
  await menu(page).getByRole('menuitem', { name: 'Open with' }).hover();
  await app(page, 'Pixelmator').click();
  await expect.poll(async () => (await opened(page)).map((x) => x[0])).toEqual([ids]);
  await page.evaluate(([x]) => __sift.store.set({ popover: { kind: 'context', args: { ids: [x, 9], anchor: { x: 400, y: 300 } } } }), ids);
  await menu(page).getByRole('menuitem', { name: 'Open with' }).hover();
  await expect(sub(page)).toContainText('No app opens all of these');
});

test('a slow list says so, an error is told in the menu, and a refusal in a toast', async ({ page }) => {
  await boot(page, { delayMs: 700 });
  await row(page, MOVIE).click({ button: 'right' });
  await menu(page).getByRole('menuitem', { name: 'Open with' }).hover();
  await expect(sub(page)).toContainText('Looking for apps…');
  await expect(app(page, 'VLC')).toBeVisible();
  await page.keyboard.press('Escape');
  await page.evaluate(() => { __siftFake.opts.delayMs = 0; __siftFake.opts.fail = { openWithApps: { code: 'E_DATALESS', message: 'This file is in iCloud and not downloaded.' } }; });
  await row(page, MOVIE).click({ button: 'right' });
  await menu(page).getByRole('menuitem', { name: 'Open with' }).hover();
  await expect(sub(page)).toContainText('This file is in iCloud and not downloaded.');
  await page.keyboard.press('Escape');
  await page.evaluate(() => { __siftFake.opts.fail = { openWith: { code: 'E_IO', message: 'VLC could not open this file.' } }; });
  await row(page, MOVIE).click({ button: 'right' });
  await menu(page).getByRole('menuitem', { name: 'Open with' }).hover();
  await app(page, 'VLC').click();
  await expect(toast(page)).toContainText('VLC could not open this file.');
});

for (const size of [{ width: 760, height: 480 }, { width: 1100, height: 700 }]) {
  test(`the list stays inside a ${size.width} x ${size.height} window`, async ({ page }) => {
    await boot(page, {}, 'type:videos', size);
    for (const x of [40, size.width - 60]) {
      await page.evaluate(([id, at]) => __sift.store.set({ popover: { kind: 'context', args: { ids: [id], anchor: at } } }), [MOVIE, { x, y: size.height - 40 }]);
      await menu(page).getByRole('menuitem', { name: 'Open with' }).hover();
      await expect(app(page, 'VLC')).toBeVisible();
      await page.waitForTimeout(400);
      const b = await sub(page).boundingBox();
      expect(b.x >= 0 && b.y >= 0 && b.x + b.width <= size.width && b.y + b.height <= size.height, JSON.stringify(b)).toBe(true);
      await page.keyboard.press('Escape');
    }
  });
}

test('the Windows program: one plain item for the system\'s dialog, no list, no arrow, no Settings section', async ({ page }) => {
  await boot(page, { caps: { openWithList: false, quickLook: false } });
  await row(page, MOVIE).click();
  await expect(page.locator('.pv-open')).toBeVisible();
  await expect(page.locator('.pv-openwith')).toHaveCount(0);
  await row(page, MOVIE).click({ button: 'right' });
  await menu(page).getByRole('menuitem', { name: 'Open with…' }).click();
  await page.locator('.pv-more').click();
  await page.getByRole('menuitem', { name: 'Open with…' }).click();
  await expect.poll(async () => (await opened(page)).map((x) => x.slice(0, 2))).toEqual([[[MOVIE], 'other'], [[MOVIE], 'other']]);
  expect((await calls(page, 'openWithApps')).length).toBe(0);
  await page.evaluate(() => __sift.store.set({ sheet: 'settings', sheetArgs: { section: 'opening' } }));
  await expect(page.getByRole('tab', { name: 'Sources' })).toHaveAttribute('aria-selected', 'true');
  await expect(page.getByRole('tab', { name: 'Opening' })).toHaveCount(0);
});

test('the browser app shows nothing new', async ({ page }) => {
  const a = await boot(page, { kind: 'web' });
  await row(page, MOVIE).click();
  await expect(page.locator('.pv-open')).toBeVisible();
  await expect(page.locator('.pv-openwith, .pv-split')).toHaveCount(0);
  await page.locator('.pv-more').click();
  await expect(page.locator('.cm-menu')).not.toContainText('Open with');
  await page.keyboard.press('Escape');
  await row(page, MOVIE).click({ button: 'right' });
  await expect(menu(page)).toBeVisible();
  await expect(menu(page)).not.toContainText('Open with');
  await page.keyboard.press('Escape');
  await page.evaluate(() => __sift.store.set({ sheet: 'settings' }));
  await expect(page.getByRole('tab', { name: 'Privacy' })).toBeVisible();
  await expect(page.getByRole('tab', { name: 'Opening' })).toHaveCount(0);
  expect((await calls(page)).filter((c) => /openWith|appIcons/i.test(c.method))).toEqual([]);
  expect(a.errors).toEqual([]);
});
