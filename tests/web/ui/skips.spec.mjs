// What Sift skips in code folders (ui/views/skips.js, ui/views/skips/_projects.js, docs/progress/V2-W4-SKIPS-UI.md) on the
// sample-files engine (?demo) with the scan of a made-up workspace (skips-scan.mjs): the confirmation of a large folder, the
// review with Include / Skip / Undo, "Respect .gitignore", the message after a scan, the Project filter. Pictures:
// tests/e2e/shots/skips.mjs. The words and lists without a page: skips.test.mjs.
import { test, expect } from 'playwright/test';
import { startServer, openApp } from '../lib.mjs';
import { SCAN, TOP, LARGE, counted, useScan, setRoot } from './skips-scan.mjs';

let srv;
test.beforeAll(async () => { srv = await startServer(); });
test.afterAll(async () => { await srv.close(); });

/** The app on the sample-files engine; its folder becomes a code folder with the given state. */
async function open(page, over = {}, scan = SCAN) {
  const app = await openApp(page, srv, { engine: 'demo', query: 'demo' });
  await useScan(page, over, scan);
  return app;
}
const calls = (page, m) => page.evaluate((x) => __calls.filter((c) => c[0] === x).map((c) => c.slice(1)), m);
/** rootSkipSummary calls of the sheet (the watcher asks without options). */
const sheetCalls = async (page) => (await calls(page, 'rootSkipSummary')).filter((c) => c.length > 1);
const banner = (page) => page.locator('.banner:not(#demo-banner)');
const sheet = (page) => page.locator('.skips-sheet');
const row = (page, rel) => sheet(page).locator(`.skips-row[data-rel="${rel}"]`);
const tab = (page, name) => sheet(page).getByRole('tab', { name });
const show = (page) => page.evaluate(() => __sift.store.set({ sheet: 'skips', sheetArgs: { rootId: 1 } }));
const toast = (page) => page.locator('.toast', { hasText: /^Skipped/ });
const q = (page) => page.evaluate(() => __sift.store.get('q').trim());

test('a large folder: a calm banner, a sheet with its folders, unticked ones are skipped and the rest is indexed', async ({ page }) => {
  const app = await open(page, { ...LARGE, settings: { exclude: ['Old/**'], namesOnly: [] } });
  await expect(banner(page)).toHaveText(/Code is a large folder: 200,514 files to add\. Nothing in it has been read yet\./);
  await expect(banner(page)).toHaveClass(/is-info/);
  await expect(banner(page).getByRole('button')).toHaveText(['Review', 'Index everything']);
  await expect(sheet(page)).toHaveCount(0);                          // the question was there before: it does not jump up
  await banner(page).getByRole('button', { name: 'Review' }).click();
  await expect(sheet(page).getByRole('heading', { name: 'Code is a large folder' })).toBeVisible();
  await expect(sheet(page).getByRole('checkbox')).toHaveCount(TOP.length);
  await expect(sheet(page).locator('.skips-total')).toHaveText('200,514 files');
  await expect(sheet(page)).toContainText('room for 100,000 more files');
  await expect(sheet(page)).toContainText('Skipped 812,430 files in 1,204 folders already');
  await sheet(page).getByRole('checkbox', { name: /old-backup/ }).uncheck();
  await sheet(page).getByRole('checkbox', { name: /client-sites/ }).uncheck();
  await expect(sheet(page).locator('.skips-total')).toHaveText('58,237 of 200,514 files');
  await expect(sheet(page)).not.toContainText('room for');
  await sheet(page).getByRole('button', { name: 'Index 58,237 files' }).click();
  await expect(sheet(page)).toHaveCount(0);
  await expect(banner(page)).toHaveCount(0);
  expect(await calls(page, 'setRootSettings')).toEqual([[1, { exclude: ['Old/**', 'old-backup/**', 'client-sites/**'], acceptLarge: true }]]);
  expect(await calls(page, 'rescan')).toEqual([]);
  expect(app.errors).toEqual([]);
});

test('a large folder: Index everything from the banner and from the sheet; untick all; Not now', async ({ page }) => {
  await open(page, LARGE);
  await banner(page).getByRole('button', { name: 'Review' }).click();
  await sheet(page).getByRole('button', { name: 'Untick all' }).click();
  await expect(sheet(page).getByRole('button', { name: 'Index 4 files' })).toBeVisible();
  await sheet(page).getByRole('button', { name: 'Tick all', exact: true }).click();
  await sheet(page).getByRole('button', { name: 'Not now' }).click();
  await expect(banner(page)).toBeVisible();
  expect(await calls(page, 'rescan')).toEqual([]);
  await banner(page).getByRole('button', { name: 'Review' }).click();
  await sheet(page).getByRole('button', { name: 'See what is skipped' }).click();
  await expect(sheet(page).getByRole('heading', { name: 'What Sift skips in Code' })).toBeVisible();
  await sheet(page).getByRole('button', { name: 'Back' }).click();
  await sheet(page).getByRole('button', { name: 'Index everything' }).click();
  await expect(banner(page)).toHaveCount(0);
  expect(await calls(page, 'rescan')).toEqual([[1, { acceptLarge: true }]]);

  await setRoot(page, LARGE);
  await banner(page).getByRole('button', { name: 'Index everything' }).click();
  await expect(banner(page)).toHaveCount(0);
  expect(await calls(page, 'rescan')).toHaveLength(2);
});

test('a folder that was just added and is large asks by itself, but not over a search or another sheet', async ({ page }) => {
  await open(page);
  await setRoot(page, { state: 'scanning' });
  await setRoot(page, LARGE);
  await expect(sheet(page).getByRole('heading', { name: 'Code is a large folder' })).toBeVisible();
  await sheet(page).getByRole('button', { name: 'Not now' }).click();
  await setRoot(page, LARGE);                                        // the same question again is not a new one
  await page.waitForTimeout(200);
  await expect(sheet(page)).toHaveCount(0);

  await page.evaluate(() => __sift.store.set({ sheet: 'activity' }));
  await setRoot(page, { state: 'scanning', attention: null });
  await setRoot(page, LARGE);
  await page.waitForTimeout(200);
  await expect(page.locator('.activity-sheet')).toBeVisible();
  await page.keyboard.press('Escape');
  await page.waitForTimeout(200);
  await expect(sheet(page)).toHaveCount(0);

  await page.evaluate(() => __sift.store.set({ sheet: 'welcome' }));   // Welcome ends first
  await setRoot(page, { state: 'scanning', attention: null });
  await setRoot(page, LARGE);
  await expect(page.locator('.sheet[data-sheet="welcome"]')).toBeVisible();
  await page.evaluate(() => __sift.store.set({ sheet: null }));
  await expect(sheet(page)).toBeVisible();
  await sheet(page).getByRole('button', { name: 'Not now' }).click();

  await page.fill('#search-input', 'invoice');
  await expect.poll(() => q(page)).toBe('invoice');
  await setRoot(page, { state: 'scanning', attention: null });
  await setRoot(page, LARGE);
  await page.waitForTimeout(200);
  await expect(sheet(page)).toHaveCount(0);
  await expect(banner(page)).toBeVisible();
});

test('Home and the status say that a large folder waits; the card opens the question', async ({ page }) => {
  await open(page, LARGE);
  const card = page.locator('.hfolder[data-root="1"]');
  await expect(card).toContainText('Waiting for your OK');
  await card.click();
  await expect(sheet(page).getByRole('heading', { name: 'Code is a large folder' })).toBeVisible();
});

test('Settings and Activity: the open question in words, Review, the skip line, Respect .gitignore, Always include', async ({ page }) => {
  const app = await open(page, { ...LARGE, skipped: SCAN.preview.skipped });
  await page.evaluate(() => __sift.store.set({ sheet: 'settings' }));
  const card = page.locator('.root-card');
  await expect(card.locator('.state-chip')).toHaveText('Large folder: waiting for your OK');
  await expect(card.getByRole('button', { name: 'Check again' })).toHaveCount(0);
  await expect(card).toContainText('Skipped 812,430 files in 1,204 folders');
  await card.getByRole('button', { name: 'Review Code' }).click();
  await expect(sheet(page)).toBeVisible();
  await sheet(page).getByRole('button', { name: 'Not now' }).click();
  await expect(page.locator('.settings-sheet')).toBeVisible();                  // back where the user came from
  await card.locator('summary').click();
  await card.getByRole('switch', { name: /Respect \.gitignore/ }).uncheck();
  await expect.poll(() => calls(page, 'setRootSettings')).toEqual([[1, { respectGitignore: false }]]);
  if (!(await card.locator('details').getAttribute('open').then((x) => x !== null))) await card.locator('summary').click();
  await card.getByLabel(/^Always include/).fill('/data');
  await card.getByLabel(/^Always include/).press('Enter');
  await expect.poll(async () => (await calls(page, 'setRootSettings')).at(-1)).toEqual([1, { include: ['/data'] }]);

  await page.evaluate(() => {
    __sift.store.set({ sheet: 'activity' });
    __sift.engine.emit('queue', { ...__sift.store.get('queue'), scanning: [{ rootId: 1, found: 5250, skipped: { files: 81006, folders: 412, uncounted: 0 },
      byReason: { deps: { files: 80000, folders: 400, uncounted: 0 }, gitignore: { files: 1006, folders: 12, uncounted: 0 } } }] });
  });
  const act = page.locator('.activity-sheet');
  await expect(act.locator('[data-row="names"]')).toContainText('Finding files… 5,250');
  await expect(act.locator('[data-row="names"]')).toContainText('Skipped 81,006 files in installed packages and git-ignored files');
  await expect(act.locator('.src-row .state-chip')).toHaveText('Large folder: waiting for your OK');
  await act.getByRole('button', { name: 'Review Code' }).click();
  await expect(sheet(page)).toBeVisible();
  expect(app.errors).toEqual([]);
});

test('after a scan: one message says what was skipped, once per folder, and leads to the review', async ({ page }) => {
  const app = await open(page, {}, counted());
  await setRoot(page, { state: 'scanning' });
  await setRoot(page, { state: 'ok', skipped: counted().summary.skipped, lastScanAt: 1900000000 });
  await expect(toast(page)).toContainText('Skipped 640,900 files in node_modules, git-ignored files, build folders and more.');
  await toast(page).getByRole('button', { name: 'Review' }).click();
  await expect(sheet(page).getByRole('heading', { name: 'What Sift skips in Code' })).toBeVisible();
  await expect(toast(page)).toHaveCount(0);
  await sheet(page).getByRole('button', { name: 'Done' }).click();
  await setRoot(page, { state: 'scanning' });
  await setRoot(page, { state: 'ok', lastScanAt: 1900000100 });
  await page.waitForTimeout(1200);
  await expect(toast(page)).toHaveCount(0);
  // Settings and Activity use the same words
  await page.evaluate(() => __sift.store.set({ sheet: 'settings' }));
  await expect(page.locator('.root-skips')).toContainText('Skipped 640,900 files in node_modules, git-ignored files, build folders and more');
  expect(app.errors).toEqual([]);
});

test('after a scan: nothing is said about a handful of skipped files', async ({ page }) => {
  await open(page, {}, { summary: { ...SCAN.summary, skipped: { files: 7, folders: 1, uncounted: 0 }, byReason: [{ reason: 'junk', files: 7, folders: 0, uncounted: 0 }] } });
  await setRoot(page, { state: 'scanning' });
  await setRoot(page, { state: 'ok', lastScanAt: 1900000000 });
  await page.waitForTimeout(1200);
  await expect(toast(page)).toHaveCount(0);
});

test('the review: reasons narrow the list, counting until complete, Include / Skip / Undo with the given globs', async ({ page }) => {
  const app = await open(page, { skipped: SCAN.summary.skipped, settings: { exclude: ['old-backup/**'], namesOnly: [] } });
  await show(page);
  await expect(sheet(page).locator('.skips-headline')).toHaveText('Skipped at least 640,000 files in node_modules, git-ignored files, build folders and more.');
  await expect(sheet(page).locator('.skips-sub')).toHaveText('12,650 files can be found. Counting the rest…');
  await expect(row(page, 'data')).toContainText('“/data/” in .gitignore');
  await expect(row(page, 'work-app/.git').getByRole('button')).toHaveCount(0);
  // focus and place survive the counting
  await row(page, 'data').getByRole('button', { name: 'Include data' }).focus();
  await page.evaluate(() => { const s = __sift.engine.state.scans[1].summary; s.skipped = { files: 640900, folders: 1204, uncounted: 0 }; });
  await expect(sheet(page).locator('.skips-headline')).toHaveText(/^Skipped 640,900 files in/);
  await expect(sheet(page).locator('.skips-sub')).toHaveText('12,650 files can be found.');
  await expect(row(page, 'data').getByRole('button')).toBeFocused();
  const n = (await sheetCalls(page)).length;
  await page.waitForTimeout(1500);
  expect((await sheetCalls(page)).length).toBe(n);                // complete: not asked again
  expect((await sheetCalls(page)).slice(0, 2)).toEqual([[1, { countMs: 0 }], [1, { countMs: 1000 }]]);

  await page.keyboard.press('Enter');
  await expect(row(page, 'data')).toContainText('Included');
  await row(page, 'data').getByRole('button', { name: 'Undo: data' }).click();
  await expect(row(page, 'data').getByRole('button', { name: 'Include data' })).toBeFocused();
  await row(page, 'data').getByRole('button').click();
  await row(page, 'work-app/vendor').getByRole('button').click();
  await row(page, 'old-backup').getByRole('button', { name: 'Include old-backup' }).click();
  await expect(row(page, 'old-backup')).toContainText('Included');
  await expect.poll(() => calls(page, 'setRootSettings')).toEqual([[1, { include: ['/data'] }], [1, { include: [] }], [1, { include: ['/data'] }],
    [1, { include: ['/data', 'work-app/vendor'] }], [1, { exclude: [] }]]);

  await sheet(page).getByRole('button', { name: /^Git-ignored/ }).click();
  await expect(sheet(page).locator('.skips-row')).toHaveCount(2);
  await expect(row(page, 'data')).toContainText('Included');
  await sheet(page).getByRole('button', { name: 'Everything', exact: true }).click();
  await expect(sheet(page).locator('.skips-row')).toHaveCount(SCAN.summary.topSkipped.length);

  await tab(page, 'Skipped').focus();
  await page.keyboard.press('ArrowRight');
  await expect(tab(page, 'Searchable')).toBeFocused();
  await expect(tab(page, 'Searchable')).toHaveAttribute('aria-selected', 'true');
  await row(page, 'client-sites/shop').getByRole('button', { name: 'Skip client-sites/shop' }).click();
  await expect(row(page, 'client-sites/shop')).toContainText('Skipped');
  await expect.poll(async () => (await calls(page, 'setRootSettings')).at(-1)).toEqual([1, { exclude: ['client-sites/shop'] }]);

  await tab(page, 'Projects').click();
  await sheet(page).getByRole('button', { name: /My Shop/ }).click();
  await expect(sheet(page)).toHaveCount(0);
  await expect.poll(() => q(page)).toBe('in:"Code/client-sites/My Shop"');
  expect(app.errors).toEqual([]);
});

test('the review: Respect .gitignore turns off for this folder', async ({ page }) => {
  await open(page, {}, counted());
  await show(page);
  const git = sheet(page).getByRole('switch', { name: /Respect \.gitignore/ });
  await expect(git).toBeChecked();
  await git.uncheck();
  await expect.poll(() => calls(page, 'setRootSettings')).toEqual([[1, { respectGitignore: false }]]);
});

test('counting that cannot go on says "at least" and is not asked again', async ({ page }) => {
  await open(page, {}, { summary: { ...SCAN.summary, canCount: false } });
  await show(page);
  await expect(sheet(page).locator('.skips-headline')).toHaveText(/^Skipped at least 640,000 files/);
  await expect(sheet(page).locator('.skips-sub')).toHaveText('12,650 files can be found.');
  await page.waitForTimeout(1200);
  expect(await sheetCalls(page)).toHaveLength(1);
});

test('ignore files that would empty much of the index: the question and both answers', async ({ page }) => {
  const asked = { state: 'needs_attention', attention: { reason: 'many_ignored', files: 1812 } };
  await open(page, asked);
  await expect(banner(page)).toContainText('Files that .gitignore lists are now left out of search. In Code, that is 1,812 files you can find today.');
  await banner(page).getByRole('button', { name: 'Leave them out' }).click();
  await expect(banner(page)).toHaveCount(0);
  expect(await calls(page, 'rescan')).toEqual([[1, { acceptMissing: true }]]);
  await setRoot(page, asked);
  await show(page);
  await sheet(page).locator('.skips-ask').getByRole('button', { name: 'Keep them' }).click();
  await expect(sheet(page).locator('.skips-ask')).toHaveCount(0);
  expect(await calls(page, 'setRootSettings')).toEqual([[1, { respectGitignore: false }]]);
});

// ---------------------------------------------------------------------------------------------------- Project ▾
test('Project filter: the projects of the library, counted for the search, one place at a time', async ({ page }) => {
  const app = await openApp(page, srv, { engine: 'demo', query: 'demo' });
  const bar = page.locator('#view-chips');
  const menu = page.getByRole('menu', { name: 'Project' });
  await bar.locator('[data-fb="project"]').click();
  await expect(menu.locator('.fb-item')).toHaveCount(6);
  await expect(menu.locator('.fb-item').first()).toBeFocused();
  await expect(menu.locator('.fb-item', { hasText: 'kestrel' })).toContainText('JavaScript');
  await menu.locator('.fb-item', { hasText: 'kestrel' }).click();
  await expect(menu).toHaveCount(0);
  await expect.poll(() => q(page)).toBe('in:"Sample files/Code/kestrel"');
  await expect(bar.locator('[data-fb-active="project"]')).toContainText('Project: kestrel');
  await expect(bar.locator('[data-fb-active="folder"]')).toHaveCount(0);
  await expect(page.locator('#results-list [role=option]')).toHaveCount(2);

  // with words: only projects that have them, with how many
  await page.locator('.qpill .qpill-x').click();
  await page.fill('#search-input', 'quota');
  await page.keyboard.press('Enter');
  await bar.locator('[data-fb="project"]').click();
  await expect(menu.locator('.fb-item', { hasText: 'quota' }).locator('.menu-key')).toHaveText('1');
  await expect(menu.locator('.fb-item', { hasText: 'fuzzy' })).toHaveCount(0);
  await menu.locator('.fb-item', { hasText: 'quota' }).click();
  await expect.poll(() => q(page)).toBe('in:"Sample files/Code/quota" quota');
  await bar.locator('[data-fb="project"]').click();                  // the menu still offers the others
  await expect(menu.locator('.fb-item[aria-checked="true"]')).toContainText('quota');
  await page.keyboard.press('Escape');
  await expect(bar.locator('[data-fb="project"]')).toBeFocused();
  await bar.locator('[data-fb-active="project"] .fb-x').click();
  await expect.poll(() => q(page)).toBe('quota');
  expect(app.errors).toEqual([]);
});

test('Project filter: many projects can be found by name; nested ones only then; typing in the search offers them too', async ({ page }) => {
  const many = Array.from({ length: 14 }, (_, i) => ({ root: `repo-${i + 1}`, name: `repo-${i + 1}`, kind: 'go', kinds: ['go'], branch: null, parent: null, files: 100 - i, langs: ['go'] }));
  const app = await open(page, {}, { summary: { ...SCAN.summary, projects: [...SCAN.summary.projects, ...many] } });
  await expect.poll(() => page.evaluate(() => ((__sift.store.get('skips')[1] || {}).projects || []).length)).toBe(19);
  await page.locator('#view-chips [data-fb="project"]').click();
  const menu = page.getByRole('menu', { name: 'Project' });
  await expect(menu.locator('.fb-item')).toHaveCount(18);
  await menu.getByLabel('Find a project').fill('ui');
  await expect(menu.locator('.fb-item')).toHaveText([/^ui/]);
  await menu.getByLabel('Find a project').fill('shop');
  await page.keyboard.press('ArrowDown');
  await expect(menu.locator('.fb-item', { hasText: 'My Shop' })).toBeFocused();
  await page.keyboard.press('Enter');
  await expect.poll(() => q(page)).toBe('in:"Code/client-sites/My Shop"');
  await page.locator('.qpill .qpill-x').click();
  await page.locator('#search-input').pressSequentially('repo-7');
  await page.locator('.sg-row[data-raw="in:Code/repo-7"]').click();
  await expect.poll(() => q(page)).toBe('in:Code/repo-7');
  await expect(page.locator('#view-chips [data-fb-active="project"]')).toContainText('Project: repo-7');
  expect(app.errors).toEqual([]);
});

test('no code folders: no Project filter', async ({ page }) => {
  await openApp(page, srv, { engine: 'fake', fake: { kind: 'web' } });
  await expect(page.locator('#view-chips [data-fb="type"]')).toBeVisible();
  await page.waitForTimeout(800);
  await expect(page.locator('#view-chips [data-fb="project"]')).toHaveCount(0);
});

test('the Mac engine: the same sheets', async ({ page }) => {
  const app = await openApp(page, srv, { engine: 'fake', fake: { kind: 'mac' } });
  await useScan(page, LARGE, { ...SCAN, preview: { ...SCAN.preview, maxFiles: null } });
  await banner(page).getByRole('button', { name: 'Review' }).click();
  await expect(sheet(page).getByRole('checkbox')).toHaveCount(TOP.length);
  await expect(sheet(page)).not.toContainText('room for');
  await sheet(page).getByRole('button', { name: 'See what is skipped' }).click();
  await expect(row(page, 'work-app/node_modules')).toBeVisible();
  expect(app.errors).toEqual([]);
});

test('a phone-sized window', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 780 });
  await open(page, LARGE);
  await banner(page).getByRole('button', { name: 'Review' }).click();
  await sheet(page).getByRole('button', { name: 'See what is skipped' }).click();
  await expect(row(page, 'data')).toBeVisible();
  await expect(sheet(page).locator('.skips-headline')).toBeInViewport();       // from the end of one page to the top of the next
  expect(await page.evaluate(() => { const b = document.querySelector('.skips-sheet .sheet-body'); return b.scrollWidth <= b.clientWidth + 1; })).toBe(true);
});
