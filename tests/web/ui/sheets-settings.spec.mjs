// P12 (docs/SPEC.md §3.8, §3.10, §14.1): Settings — eight sections with keyboard navigation, Sources (rules, remove,
// add), Helpers, Reading, Privacy (locations, auto backup, export/import, wipe, Technical details), History
// (undo, Sift Trash), About — and the shortcuts sheet. Search, Tags and the helper cards: v2-sheets.spec.mjs (W3-SHEETS).
import { test, expect } from 'playwright/test';
import { startServer, open, calls, planReqs, root, setRoots, onPlatform } from './sheets-util.mjs';

let srv;
test.beforeAll(async () => { srv = await startServer(); });
test.afterAll(async () => { await srv.close(); });

const openSettings = (page, section) => page.evaluate((s) => __sift.store.set({ sheet: 'settings', sheetArgs: s ? { section: s } : {} }), section);
const sheet = (page) => page.locator('.settings-sheet');
const panel = (page) => page.getByRole('tabpanel');
const mod = async (page) => ((await page.evaluate(async () => (await import(new URL('ui/keys.js', document.baseURI).href)).isMac)) ? 'Meta' : 'Control');

test('nine sections on the Mac, arrow-key navigation, opened with ⌘, (Ctrl+,)', async ({ page }) => {
  const app = await open(page, srv, { kind: 'mac' });
  await page.locator('body').click({ position: { x: 5, y: 400 } });
  await page.keyboard.press(`${await mod(page)}+Comma`);
  await expect(sheet(page)).toBeVisible();
  const tabs = page.getByRole('tablist', { name: 'Settings sections' }).getByRole('tab');
  await expect(tabs).toHaveText(['Sources', 'Search', 'Tags', 'Helpers', 'Reading', 'Opening', 'Privacy', 'History', 'About']);
  await expect(tabs.first()).toHaveAttribute('aria-selected', 'true');
  await tabs.first().focus();
  for (let i = 0; i < 3; i++) await page.keyboard.press('ArrowDown');
  await expect(page.getByRole('tab', { name: 'Helpers' })).toBeFocused();
  await expect(panel(page)).toContainText('Speech recognition');
  for (let i = 0; i < 4; i++) await page.keyboard.press('ArrowUp');
  await expect(page.getByRole('tab', { name: 'About' })).toHaveAttribute('aria-selected', 'true');
  await page.keyboard.press('Escape');
  await expect(sheet(page)).toHaveCount(0);
  expect(app.errors).toEqual([]);
});

test('Sources: root card, Skip/Names-only rules, Remove with confirmation, Add folder', async ({ page }) => {
  await open(page, srv, { kind: 'mac' });
  await setRoots(page, [root({ settings: { exclude: ['Archive/old'], namesOnly: [] } })]);
  await openSettings(page);
  const card = panel(page).locator('.root-card[data-root="1"]');
  await expect(card).toContainText('Documents');
  await expect(card).toContainText('/Users/u/Documents');
  await expect(card).toContainText('120 files');
  await card.locator('summary', { hasText: 'Skip folders and private files' }).click();
  await expect(card.getByRole('button', { name: 'Remove Archive/old' })).toBeVisible();
  const namesOnly = card.getByRole('textbox', { name: /Names only/ });
  await namesOnly.fill('Clients/**');
  await namesOnly.press('Enter');
  await expect.poll(async () => (await calls(page, 'setRootSettings')).map((c) => c.args)).toEqual([[1, { namesOnly: ['Clients/**'] }]]);
  await card.getByRole('button', { name: 'Remove Archive/old' }).click();
  await expect.poll(async () => (await calls(page, 'setRootSettings')).length).toBe(2);
  expect((await calls(page, 'setRootSettings'))[1].args).toEqual([1, { exclude: [] }]);
  // Remove asks first; Esc cancels only the dialog
  await card.getByRole('button', { name: 'Remove', exact: true }).click();
  const dlg = page.getByRole('alertdialog', { name: 'Remove Documents from Sift?' });
  await expect(dlg).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(dlg).toHaveCount(0);
  await expect(sheet(page)).toBeVisible();
  expect(await calls(page, 'removeRoot')).toEqual([]);
  await card.getByRole('button', { name: 'Remove', exact: true }).click();
  await dlg.getByRole('button', { name: /Remove/ }).click();
  await expect.poll(async () => (await calls(page, 'removeRoot')).map((c) => c.args[0])).toEqual([1]);
  await panel(page).getByRole('button', { name: 'Add folder' }).click();
  await expect.poll(async () => (await calls(page, 'addRoot')).length).toBe(1);
});

test('Sources: TCC root shows Open Privacy Settings; snapshot roots get the live-folders note', async ({ page, browser }) => {
  await open(page, srv, { kind: 'mac' });
  await page.evaluate((r) => __sift.engine.emit('roots', [r]), root({ state: 'needs_permission' }));
  await openSettings(page);
  const card = panel(page).locator('.root-card');
  await expect(card).toContainText('macOS blocked access');
  await card.getByRole('button', { name: 'Open Privacy Settings' }).click();
  await expect.poll(async () => (await calls(page, 'reconnectRoot')).length).toBe(1);

  const p2 = await browser.newPage();
  await onPlatform(p2, 'macOS');
  await open(p2, srv, { kind: 'web', caps: { directoryPicker: false, snapshotRoots: true, organize: false } });
  await p2.evaluate((r) => __sift.engine.emit('roots', [r]), root({ kind: 'snapshot', path: null, snapshotAt: 1797700000 }));
  await openSettings(p2);
  await expect(panel(p2)).toContainText('Live folders and file changes need Chrome, Edge or the Mac app.');
  await expect(panel(p2).locator('.root-card')).toContainText(/Snapshot · \d+ \w+/);
  await p2.close();
});

test('Reading: Mac CJK toggles put the language first; battery and video toggles call setSettings', async ({ page }) => {
  await open(page, srv, { kind: 'mac' });
  await openSettings(page, 'reading');
  await panel(page).getByRole('switch', { name: /Also read Japanese/ }).check();
  await expect.poll(async () => (await calls(page, 'setSettings')).map((c) => c.args[0])).toEqual([{ 'reading.ocrLanguages': ['ja-JP', 'en-US'] }]);
  await expect(panel(page).getByRole('switch', { name: /Also read Japanese/ })).toBeChecked();
  await expect(panel(page)).toContainText('Sift reads text in Japanese, English');
  await panel(page).getByRole('switch', { name: /Pause reading photos and recordings on battery/ }).check();
  await panel(page).getByRole('switch', { name: /on-screen text in videos/ }).uncheck();
  await expect.poll(async () => (await calls(page, 'setSettings')).length).toBe(3);
  expect((await calls(page, 'setSettings')).slice(1).map((c) => c.args[0])).toEqual([{ 'reading.pauseOnBattery': true }, { 'reading.videoTextAuto': false }]);
});

test('Privacy (browser): locations, storage, auto backup, export, import, Technical details', async ({ page }) => {
  const app = await open(page, srv, { kind: 'web' });
  await openSettings(page, 'privacy');
  const p = panel(page);
  await expect(p).toContainText('What leaves this device: nothing.');
  await expect(p).toContainText('Origin private file system');
  await expect(p).toContainText('42 MB');
  await expect(p.getByRole('link', { name: 'How Sift protects your data' })).toHaveAttribute('href', '../privacy.html');
  // auto backup
  const auto = p.getByRole('switch', { name: /Keep a backup of my tags in a file/ });
  await expect(auto).not.toBeChecked();
  await auto.check();
  await expect.poll(async () => (await calls(page, 'setSettings')).map((c) => c.args[0])).toEqual([{ 'backup.autoExport': true }]);
  await expect(auto).toBeChecked();
  // export → a download
  const dl = page.waitForEvent('download');
  await p.getByRole('button', { name: 'Export tags & saved searches' }).click();
  expect((await dl).suggestedFilename()).toMatch(/\.sift\.json$/);
  // import
  await p.locator('input[type="file"][accept*="json"]').setInputFiles({ name: 'b.json', mimeType: 'application/json',
    buffer: Buffer.from(JSON.stringify({ format: 'sift-userdata', version: 1, files: [{ relPath: 'notes.md', tags: ['x'] }] })) });
  await expect(p.locator('.settings-flash')).toContainText('Imported tags for 1 file');
  // Technical details is a closed disclosure with the guard facts
  const tech = p.locator('details.tech-details');
  await expect(tech).not.toHaveAttribute('open', '');
  await tech.locator('summary').click();
  await expect(tech).toContainText('Content Security Policy');
  await expect(tech).toContainText('Cross-origin isolation');
  await expect(tech.getByRole('button', { name: 'Export full index' })).toBeVisible();
  expect(app.errors).toEqual([]);
});

test('Privacy (Mac): network log in Technical details, export path toast, no auto-backup when the cap is off', async ({ page }) => {
  await open(page, srv, { kind: 'mac' });
  await openSettings(page, 'privacy');
  const p = panel(page);
  await expect(p).toContainText('~/Library/Application Support/Sift');
  await expect(p.getByRole('switch', { name: /Keep a backup of my tags/ })).toBeHidden();
  await p.locator('details.tech-details summary').click();
  await expect(p).toContainText('Network guard in Sift’s own code');
  await expect(p.locator('.net-log')).toContainText('huggingface.co');
  await p.getByRole('button', { name: 'Export tags & saved searches' }).click();
  await expect(page.locator('.toast').last()).toContainText('Saved to ~/Downloads/Sift backup 2026-12-19.json');
  expect((await calls(page, 'exportUserData'))[0].args).toEqual([{ save: true }]);
});

test('Privacy: Delete all Sift data needs DELETE typed', async ({ page }) => {
  await open(page, srv, { kind: 'mac' });
  await openSettings(page, 'privacy');
  await panel(page).getByRole('button', { name: 'Delete all Sift data…' }).click();
  const dlg = page.getByRole('alertdialog', { name: 'Delete all Sift data?' });
  const go = dlg.getByRole('button', { name: 'Delete everything' });
  await expect(go).toBeDisabled();
  await dlg.getByRole('textbox').fill('delete');
  await expect(go).toBeDisabled();
  await dlg.getByRole('textbox').fill('DELETE');
  await go.click();
  await expect.poll(async () => (await calls(page, 'wipeAll')).map((c) => c.args)).toEqual([['DELETE']]);
});

test('History: batches with Undo (→ preview), and Empty Sift Trash in the browser', async ({ page }) => {
  await open(page, srv, { kind: 'web' });
  await page.evaluate(async () => { const p = await __siftFake.planOrganize({ op: 'rename', items: [{ id: 1, newName: 'A.png' }, { id: 2, newName: 'B.jpg' }] }); await __siftFake.applyPlan(p.planId, p.planHash); });
  await expect.poll(() => page.evaluate(() => __siftFake.state.batches[0].canUndo)).toBe(true);
  await openSettings(page, 'history');
  const row = panel(page).locator('.batch-row').first();
  await expect(row).toContainText('Rename 2 files');
  await expect(row).toContainText('Done');
  // Sift Trash (browser, live folders)
  const caps = await page.evaluate(() => __sift.engine.capabilities.siftTrash);
  if (caps) {
    await panel(page).getByRole('button', { name: 'Empty Sift Trash' }).click();
    const dlg = page.getByRole('alertdialog', { name: /Empty Sift Trash in/ });
    await dlg.getByRole('textbox').fill('EMPTY');
    await dlg.getByRole('button', { name: /Empty/ }).click();
    await expect(page.locator('.toast').last()).toContainText('Deleted 2 files (3.1 MB) from Sift Trash.');
  }
  await row.getByRole('button', { name: 'Undo' }).click();
  await expect(page.locator('.organize-sheet')).toBeVisible();
  expect((await planReqs(page)).at(-1)).toMatchObject({ op: 'undo' });
});

test('About: version, install command (Mac) or Mac-app link (browser), licences, shortcuts link', async ({ page, browser }) => {
  await open(page, srv, { kind: 'mac' });
  await openSettings(page, 'about');
  const p = panel(page);
  await expect(p).toContainText('Version 0.1.0');
  await expect(p.locator('img.about-mark')).toBeVisible();
  await expect(p.locator('.cmd-box code')).toHaveText('curl -fsSL https://faarisaahmed.github.io/file-organize/install.sh | bash');
  await expect(p).toContainText('pdf.js');
  await p.getByRole('button', { name: 'Keyboard shortcuts' }).click();
  await expect(page.locator('.shortcuts-sheet')).toBeVisible();

  const p2 = await browser.newPage();
  await onPlatform(p2, 'macOS');
  await open(p2, srv, { kind: 'web' });
  await openSettings(p2, 'about');
  await expect(panel(p2).getByRole('link', { name: 'Get the Mac app →' })).toHaveAttribute('href', '../#mac');
  await p2.close();
});

test('shortcuts sheet: ? toggles it, not while typing; keys follow the platform', async ({ page }) => {
  await onPlatform(page, 'Linux');
  await open(page, srv, { kind: 'mac' });
  const isMac = (await mod(page)) === 'Meta';
  await page.locator('body').click({ position: { x: 5, y: 400 } });
  await page.keyboard.press('Shift+Slash');
  const s = page.locator('.shortcuts-sheet');
  await expect(s.getByRole('heading', { name: 'Keyboard shortcuts' })).toBeVisible();
  for (const g of ['Search', 'Files', 'Organize', 'Sift']) await expect(s.getByRole('heading', { name: g, exact: true })).toBeVisible();
  await expect(s).toContainText('Undo the last change');
  await expect(s).toContainText('Move to Trash (asks first)');
  await expect(s.locator('kbd', { hasText: isMac ? '⌘' : 'Ctrl' }).first()).toBeVisible();
  // §3.10: play-pause is K or ⌥Space (Alt Space outside macOS); J / L seek
  const play = s.locator('dt', { has: page.locator('kbd', { hasText: /^Space$/ }) }).filter({ hasText: /^K or / });
  await expect(play).toHaveText(isMac ? 'K or ⌥Space' : 'K or AltSpace');
  await expect(play.locator('+ dd')).toHaveText('Play / pause');
  await expect(s.locator('dt', { has: page.locator('kbd', { hasText: /^J$/ }) }).locator('+ dd')).toHaveText('Back 5 s / forward 5 s');
  await expect(s).toContainText('"wifi password"');
  await page.keyboard.press('Shift+Slash');
  await expect(s).toHaveCount(0);
  // typing "?" into the search field types it
  const search = page.getByRole('searchbox').or(page.getByRole('combobox', { name: /Search/ })).first();
  if (await search.count()) {
    await search.click();
    await page.keyboard.type('what?');
    await expect(s).toHaveCount(0);
  }
});

for (const kind of ['mac', 'web']) {
  test(`Privacy (${kind}): "Keep likely-secret files names-only" toggles privacy.sensitiveDefaults, default on`, async ({ page }) => {
    const app = await open(page, srv, { kind });
    await openSettings(page, 'privacy');
    const p = panel(page);
    const sw = p.getByRole('switch', { name: /Keep likely-secret files names-only \(\.env, keys, \.ssh, …\)/ });
    await expect(sw).toBeChecked();
    await expect(p).toContainText('Changing this rescans your folders.');
    await sw.uncheck();
    await expect.poll(async () => (await calls(page, 'setSettings')).map((c) => c.args[0])).toEqual([{ 'privacy.sensitiveDefaults': false }]);
    expect(await page.evaluate(() => __siftFake.state.settings['privacy.sensitiveDefaults'])).toBe(false);
    await sw.check();
    await expect.poll(async () => (await calls(page, 'setSettings')).length).toBe(2);
    expect((await calls(page, 'setSettings'))[1].args[0]).toEqual({ 'privacy.sensitiveDefaults': true });
    expect(app.errors).toEqual([]);
  });
}

test('Privacy: a refused privacy.sensitiveDefaults change flips the switch back and says why', async ({ page }) => {
  await open(page, srv, { kind: 'mac', settings: { 'privacy.sensitiveDefaults': false }, fail: { setSettings: { code: 'E_BUSY', message: 'busy' } } });
  await openSettings(page, 'privacy');
  const sw = panel(page).getByRole('switch', { name: /Keep likely-secret files names-only/ });
  await expect(sw).not.toBeChecked();
  await sw.click();
  await expect(panel(page).locator('.settings-flash')).not.toBeEmpty();
  await expect(sw).not.toBeChecked();
});
