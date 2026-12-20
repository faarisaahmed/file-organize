// v1 interaction-audit set (was audit/ux-<nn>-<name>.png of `screenshots.mjs --final`), moved unchanged into the
// runner (docs/V2-PLAN.md §10). Owner: W1-INFRA. Light theme. Progress while the first folder is read, typing,
// filters, the organize flows, menus, keyboard focus and a phone-sized window. Never fails the job.
export const set = { name: 'legacy-ux', needs: 'fixtures', viewport: { width: 1440, height: 900 }, scale: 1, themes: ['light'] };

const SETTLE = 300;

/** Run fn and shoot; a failure is noted, never thrown; then close every dialog, menu and overlay. */
async function uxStep(t, name, fn) {
  await t.step(name, async () => { await fn(); await t.shoot(name, { settleMs: SETTLE }); });
  await t.closeAll().catch(() => {});
}

// progress feedback while the first folder is read (the Welcome "done" step, then the app behind it)
export async function whileIndexing(t) {
  const { page } = t;
  await page.waitForTimeout(3000);
  await t.step('indexing-3s', () => t.shoot('indexing-3s', { settleMs: SETTLE }));
  await page.waitForTimeout(12000);
  await t.step('indexing-15s', () => t.shoot('indexing-15s', { settleMs: SETTLE }));
  await page.evaluate(() => globalThis.__sift && globalThis.__sift.store.set({ sheet: null })).catch(() => {});
  await page.waitForTimeout(8000);
  await t.step('indexing-home-behind', () => t.shoot('indexing-home-behind', { settleMs: SETTLE }));
}

export async function run(t) {
  const { page } = t;
  const input = page.locator('#search-input');
  const firstRow = () => page.locator('#results-list [role="option"]').first().waitFor({ timeout: 15000 });
  const typeOnly = async (text) => {           // type without Enter (live results while typing)
    await t.search('');
    await input.fill('');
    await input.pressSequentially(text, { delay: 60 });
    await page.waitForTimeout(1500);
  };
  await uxStep(t, 'typing-2-letters', async () => { await typeOnly('ha'); });
  await uxStep(t, 'typing-partial-word', async () => { await typeOnly('harb'); });
  await uxStep(t, 'typing-filter-syntax', async () => { await typeOnly('type:'); });
  await uxStep(t, 'natural-date-and-kind-word', async () => {
    await t.search('photos 2024');
    await page.waitForTimeout(2000);
  });
  await uxStep(t, 'typo-did-you-mean', async () => { await t.search('harbor ferry timetabel'); await page.waitForTimeout(2000); });
  await uxStep(t, 'pill-popover', async () => {
    await t.search('type:pdf lease');
    await page.waitForTimeout(1500);
    await page.locator('.qpill .qpill-label').first().click();
    await page.waitForTimeout(500);
  });
  await uxStep(t, 'results-more-menu', async () => {
    await t.search('harbour');
    await firstRow();
    await page.locator('.res-more').click();
    await page.waitForTimeout(400);
  });
  await uxStep(t, 'preview-more-menu', async () => {
    await t.search('harbour');
    await t.focusRow('harbour', null);
    await page.locator('.pv-actions button').last().click();
    await page.waitForTimeout(400);
  });
  await uxStep(t, 'large-preview-space', async () => {
    await t.search('wifi password');
    await t.focusRow('wifi password', 'photos/IMG_4821.jpg');
    await page.keyboard.press('Space');
    await page.waitForTimeout(1200);
  });
  await uxStep(t, 'select-all-keyboard', async () => {
    await t.search('type:code');
    await t.focusRow('type:code', null);
    await page.keyboard.press('ControlOrMeta+a');
    await page.waitForTimeout(600);
  });
  await uxStep(t, 'tag-popover-many', async () => {
    await t.search('type:code');
    await t.focusRow('type:code', null);
    await page.keyboard.press('ControlOrMeta+a');
    await page.keyboard.press('t');
    await page.locator('.pop-tag input').waitFor({ timeout: 5000 });
    await page.locator('.pop-tag input').pressSequentially('wo', { delay: 60 });
    await page.waitForTimeout(500);
  });
  await uxStep(t, 'tag-applied', async () => {
    await t.search('harbour');
    await t.focusRow('harbour', 'code/harbour_master.py');
    await page.keyboard.press('t');
    const tin = page.locator('.pop-tag input');
    await tin.waitFor({ timeout: 5000 });
    await tin.fill('work');
    await tin.press('Enter');
    await page.waitForTimeout(800);
  });
  await uxStep(t, 'rename-one-popover', async () => {
    await t.search('zebracorn');
    await t.focusRow('zebracorn', 'docs/Untitled 3.docx');
    await page.keyboard.press('r');
    await page.waitForTimeout(2000);
  });
  await uxStep(t, 'rename-many-sheet', async () => {
    await t.search('is:unnamed');
    await t.focusRow('is:unnamed', null);
    await page.keyboard.press('ControlOrMeta+a');
    await page.keyboard.press('r');
    await page.waitForTimeout(3000);
  });
  await uxStep(t, 'move-folder-tree', async () => {
    await t.search('type:audio');
    await t.focusRow('type:audio', null);
    await page.keyboard.press('m');
    await page.waitForTimeout(2000);
  });
  await uxStep(t, 'trash-popover', async () => {
    await t.search('type:audio');
    await t.focusRow('type:audio', null);
    await page.keyboard.press('ControlOrMeta+Backspace');
    await page.waitForTimeout(2000);
  });
  await uxStep(t, 'duplicates-results', async () => {
    await t.search('is:duplicate');
    await firstRow();
    await t.waitThumbs();
  });
  await uxStep(t, 'duplicates-keep-menu', async () => {
    await t.search('is:duplicate');
    await firstRow();
    await page.locator('.res-dedupe').click();
    await page.waitForTimeout(400);
  });
  await uxStep(t, 'dedupe-sheet', async () => {
    await page.evaluate(() => globalThis.__sift.store.set({ popover: null, sheet: 'organize', sheetArgs: { plan: null, dedupe: {} } }));
    await page.waitForTimeout(1500);
  });
  await uxStep(t, 'save-search-popover', async () => {
    await t.search('lang:python invoice');
    await page.waitForTimeout(1500);
    await page.locator('.res-save').click();
    await page.waitForTimeout(500);
  });
  await uxStep(t, 'save-search-done-toast', async () => {
    await t.search('lang:python invoice');
    await page.waitForTimeout(1500);
    await page.locator('.res-save').click();
    await page.locator('.pop-save button[type="submit"]').click();
    await page.waitForTimeout(600);
  });
  await uxStep(t, 'home-with-tags-and-saved', async () => { await page.locator('.tb-brand').click(); await page.waitForTimeout(2000); });
  await uxStep(t, 'preview-from-home', async () => {
    await page.locator('.tb-brand').click();
    await page.waitForTimeout(1500);
    await page.locator('.home-row').nth(1).click();
    await page.waitForTimeout(2000);
  });
  await uxStep(t, 'sheet-helpers', async () => {
    await page.evaluate(() => globalThis.__sift.store.set({ popover: null, sheet: 'helpers', sheetArgs: {} }));
    await page.waitForTimeout(1200);
  });
  await uxStep(t, 'sheet-settings-history', async () => {
    await page.evaluate(() => globalThis.__sift.store.set({ popover: null, sheet: 'settings', sheetArgs: { section: 'history' } }));
    await page.waitForTimeout(800);
    const tab = page.getByRole('tab', { name: 'History' }).or(page.getByRole('button', { name: 'History' }));
    if (await tab.count()) await tab.first().click();
    await page.waitForTimeout(1000);
  });
  await uxStep(t, 'keyboard-focus-tab-x4', async () => {
    await page.locator('.tb-brand').click();
    await page.waitForTimeout(1200);
    await input.focus();
    for (let i = 0; i < 4; i++) await page.keyboard.press('Tab');
    await page.waitForTimeout(300);
  });
  await uxStep(t, 'keyboard-focus-results', async () => {
    await t.search('invoice');
    await firstRow();
    await input.press('ArrowDown');
    await page.keyboard.press('ArrowDown');
    await page.waitForTimeout(800);
  });
  // phone-sized window
  await t.setViewport(390, 844);
  await uxStep(t, 'phone-home', async () => { await page.locator('.tb-brand').click(); await page.waitForTimeout(1500); });
  await uxStep(t, 'phone-results', async () => {
    await t.search('invoice');
    await firstRow();
    await t.waitThumbs();
  });
  await uxStep(t, 'phone-preview', async () => {
    await t.search('spare key');
    await page.locator('#results-list [role="option"]').first().click();
    await page.waitForTimeout(800);
    await page.keyboard.press('Enter');
    await page.waitForTimeout(2000);
  });
  await uxStep(t, 'phone-selection-bar', async () => {
    await t.search('type:code');
    await t.focusRow('type:code', null);
    await page.keyboard.press('ControlOrMeta+a');
    await page.waitForTimeout(600);
  });
  await uxStep(t, 'phone-more-filters', async () => {
    await t.search('harbour');
    await firstRow();
    await page.locator('.chip-more').click();
    await page.waitForTimeout(600);
  });
  await uxStep(t, 'phone-welcome', async () => {
    await page.evaluate(() => globalThis.__sift.store.set({ popover: null, sheet: 'welcome', sheetArgs: {} }));
    await page.waitForTimeout(1000);
  });
  await t.setViewport(1440, 900);
}
