// The folder sheet (ui/views/folders.js, docs/progress/CODEFOLDERS-UI.md) on the sample-files engine (?demo) with the scan
// of a made-up code folder: the large-folder question can be answered (banner, sheet, Settings), what is skipped can be
// included again and what is kept skipped, projects open a search, counts go on until they are complete. Also writes
// pictures of it to test-results/folders-shots (the CI job `web` uploads them).
import { mkdirSync } from 'node:fs';
import { test, expect } from 'playwright/test';
import { startServer, openApp } from '../lib.mjs';

let srv;
test.beforeAll(async () => { srv = await startServer(); });
test.afterAll(async () => { await srv.close(); });

const TOP = [['work-app', 48210, 34, 'node'], ['client-sites', 21877, 12, null], ['game-prototype', 9120, 6, 'godot'], ['thesis', 842, 1, 'python'], ['old-backup', 120400, 0, null], ['notes', 61, 0, null]];
const SCAN = {
  preview: { files: 200514, looseFiles: 4, threshold: 50000, maxFiles: 100000, skipped: { files: 812430, folders: 1204, uncounted: 0 },
    folders: TOP.map(([rel, files, skippedFolders, kind]) => ({ rel, name: rel, files, skippedFolders, exclude: `${rel}/**`, project: kind ? rel : null, kind })) },
  summary: { included: { files: 12650, namesOnly: 12 }, skipped: { files: 640000, folders: 1204, uncounted: 300 }, canCount: true,
    byReason: [{ reason: 'deps', files: 601200, folders: 310, uncounted: 300 }, { reason: 'gitignore', files: 30100, folders: 220, uncounted: 0 },
      { reason: 'build-ambiguous', files: 8600, folders: 41, uncounted: 0 }, { reason: 'vcs', files: 100, folders: 30, uncounted: 0 }, { reason: 'excluded', files: 0, folders: 1, uncounted: 0 }],
    topSkipped: [
      { rel: 'work-app/node_modules', reason: 'deps', files: 401200, direct: false, project: 'work-app', include: 'work-app/node_modules' },
      { rel: 'data', reason: 'gitignore', files: 18000, direct: false, project: null, include: '/data', source: '.gitignore', line: 3, pattern: '/data/' },
      { rel: 'work-app/vendor', reason: 'build-ambiguous', files: 812, direct: false, project: 'work-app', include: 'work-app/vendor' },
      { rel: 'work-app/.git', reason: 'vcs', files: 100, direct: false, project: 'work-app', include: null },
      { rel: 'thesis', reason: 'gitignore', files: 9, direct: true, project: 'thesis', include: 'thesis/*' },
      { rel: 'old-backup', reason: 'excluded', files: null, direct: false, project: null, include: null }],
    topIncluded: [{ rel: 'work-app', files: 8210, exclude: 'work-app/**' }, { rel: 'client-sites/shop', files: 2877, exclude: 'client-sites/shop' }],
    projects: [{ root: 'work-app', name: 'work-app', kind: 'node', kinds: ['node', 'git'], branch: 'main', parent: null, files: 8210, langs: ['typescript'] },
      { root: 'client-sites/My Shop', name: 'My Shop', kind: 'php', kinds: ['php'], branch: null, parent: null, files: 2877, langs: ['php'] }] },
};

/** The app on the sample-files engine; its folder becomes a code folder with the given state. */
async function open(page, over = {}, scan = SCAN) {
  const app = await openApp(page, srv, { engine: 'demo', query: 'demo' });
  await page.evaluate(([o, s]) => {
    const e = __sift.engine;
    globalThis.__calls = [];
    for (const m of ['rescan', 'setRootSettings', 'rootSkipSummary', 'scanPreview']) {
      const f = e[m].bind(e);
      e[m] = (...a) => { __calls.push([m, ...a]); return f(...a); };
    }
    Object.assign(e.state.roots[0], { name: 'Code', ...o });
    e.state.scans = { 1: s };
    e.emit('roots', JSON.parse(JSON.stringify(e.state.roots)));
  }, [over, scan]);
  return app;
}
const LARGE = { state: 'needs_attention', attention: { reason: 'large_folder', files: 200514 } };
const calls = (page, m) => page.evaluate((x) => __calls.filter((c) => c[0] === x).map((c) => c.slice(1)), m);
const banner = (page) => page.locator('.banner:not(#demo-banner)');
const sheet = (page) => page.locator('.folders-sheet');
const row = (page, rel) => sheet(page).locator(`.folders-row[data-rel="${rel}"]`);
const SHOTS = 'test-results/folders-shots';
async function shoot(page, name) {
  mkdirSync(SHOTS, { recursive: true });
  for (const theme of ['light', 'dark']) {
    await page.emulateMedia({ colorScheme: theme });
    await page.waitForTimeout(250);
    await page.screenshot({ path: `${SHOTS}/${name}-${theme}.png` });
  }
  await page.emulateMedia({ colorScheme: 'light' });
}

test('a large folder: a calm banner, a sheet with its folders, unticked ones are skipped and the rest is indexed', async ({ page }) => {
  const app = await open(page, { ...LARGE, settings: { exclude: ['Old/**'], namesOnly: [] } });
  await expect(banner(page)).toHaveText(/Code is a large folder: 200,514 files to add\. Nothing in it has been read yet\./);
  await expect(banner(page)).toHaveClass(/is-info/);
  await expect(banner(page)).not.toContainText('gone');
  await expect(banner(page).getByRole('button')).toHaveText(['Review', 'Index everything']);
  await shoot(page, '1-banner');
  await banner(page).getByRole('button', { name: 'Review' }).click();
  await expect(sheet(page).getByRole('heading', { name: 'Code is a large folder' })).toBeVisible();
  await expect(sheet(page).getByRole('checkbox')).toHaveCount(TOP.length);
  await expect(sheet(page)).toContainText('room for 100,000 more files');
  await expect(sheet(page)).toContainText('Skipped 812,430 files in 1,204 folders already');
  await shoot(page, '2-large');
  await sheet(page).getByRole('checkbox', { name: /old-backup/ }).uncheck();
  await sheet(page).getByRole('checkbox', { name: /client-sites/ }).uncheck();
  await expect(sheet(page).locator('.folders-total')).toHaveText('58,237 files of 200,514');
  await expect(sheet(page)).not.toContainText('room for');
  await shoot(page, '3-large-unticked');
  await sheet(page).getByRole('button', { name: 'Index 58,237 files' }).click();
  await expect(sheet(page)).toHaveCount(0);
  await expect(banner(page)).toHaveCount(0);
  expect(await calls(page, 'setRootSettings')).toEqual([[1, { exclude: ['Old/**', 'client-sites/**', 'old-backup/**'], acceptLarge: true }]]);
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

  await page.evaluate((o) => { Object.assign(__sift.engine.state.roots[0], o); __sift.engine.emit('roots', JSON.parse(JSON.stringify(__sift.engine.state.roots))); }, LARGE);
  await banner(page).getByRole('button', { name: 'Index everything' }).click();
  await expect(banner(page)).toHaveCount(0);
  expect(await calls(page, 'rescan')).toHaveLength(2);
});

test('Settings and Activity: the open question in words, Review, the skip line, the .gitignore switch, Always include', async ({ page }) => {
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
  await shoot(page, '4-settings');
  await card.getByRole('switch', { name: /Leave out what \.gitignore lists/ }).uncheck();
  await expect.poll(() => calls(page, 'setRootSettings')).toEqual([[1, { respectGitignore: false }]]);
  if (!(await card.locator('details').getAttribute('open').then((x) => x !== null))) await card.locator('summary').click();
  await card.getByLabel(/^Always include/).fill('/data');
  await card.getByLabel(/^Always include/).press('Enter');
  await expect.poll(async () => (await calls(page, 'setRootSettings')).at(-1)).toEqual([1, { include: ['/data'] }]);

  await page.evaluate(() => {
    __sift.store.set({ sheet: 'activity' });
    __sift.engine.emit('queue', { ...__sift.store.get('queue'), scanning: [{ rootId: 1, found: 5250, skipped: { files: 81006, folders: 412, uncounted: 0 }, byReason: {} }] });
  });
  const act = page.locator('.activity-sheet');
  await expect(act.locator('[data-row="names"]')).toContainText('Finding files… 5,250');
  await expect(act.locator('[data-row="names"]')).toContainText('Skipped 81,006 files in 412 folders');
  await expect(act.locator('.src-row .state-chip')).toHaveText('Large folder: waiting for your OK');
  await shoot(page, '5-activity');
  await act.getByRole('button', { name: 'Review Code' }).click();
  await expect(sheet(page)).toBeVisible();
  expect(app.errors).toEqual([]);
});

test('what is skipped: reasons, counting until complete, Include / Skip with the given globs, projects open a search', async ({ page }) => {
  const app = await open(page, { skipped: SCAN.summary.skipped, settings: { exclude: ['old-backup/**'], namesOnly: [] } });
  await page.evaluate(() => __sift.store.set({ sheet: 'folders', sheetArgs: { rootId: 1 } }));
  await expect(sheet(page).locator('.folders-lede')).toHaveText('Skipped at least 640,000 files in 1,204 folders. 12,650 files can be found. Counting…');
  await expect(sheet(page).locator('.folders-reason').first()).toHaveText('Installed packagesnode_modules, Pods, .m2 and the likeat least 601,200 files');
  await expect(row(page, 'data')).toContainText('“/data/” in .gitignore');
  await expect(row(page, 'work-app/.git').getByRole('button')).toHaveCount(0);
  await shoot(page, '6-review');
  // focus and place survive the counting
  await row(page, 'data').getByRole('button', { name: 'Include data' }).focus();
  await page.evaluate(() => { const s = __sift.engine.state.scans[1].summary; s.skipped = { files: 640900, folders: 1204, uncounted: 0 }; });
  await expect(sheet(page).locator('.folders-lede')).toHaveText('Skipped 640,900 files in 1,204 folders. 12,650 files can be found.');
  await expect(row(page, 'data').getByRole('button')).toBeFocused();
  const n = (await calls(page, 'rootSkipSummary')).length;
  await page.waitForTimeout(1500);
  expect((await calls(page, 'rootSkipSummary')).length).toBe(n);                // complete: not asked again
  expect((await calls(page, 'rootSkipSummary'))[0]).toEqual([1, { countMs: 0 }]);
  expect((await calls(page, 'rootSkipSummary'))[1]).toEqual([1, { countMs: 1000 }]);

  await page.keyboard.press('Enter');
  await expect(row(page, 'data')).toContainText('Included');
  await row(page, 'work-app/vendor').getByRole('button').click();
  await row(page, 'old-backup').getByRole('button', { name: 'Include old-backup' }).click();
  await expect(row(page, 'old-backup')).toContainText('Included');
  await row(page, 'client-sites/shop').getByRole('button', { name: 'Skip client-sites/shop' }).click();
  await expect(row(page, 'client-sites/shop')).toContainText('Skipped');
  await expect.poll(() => calls(page, 'setRootSettings')).toEqual([[1, { include: ['/data'] }], [1, { include: ['/data', 'work-app/vendor'] }],
    [1, { exclude: [] }], [1, { exclude: ['client-sites/shop'] }]]);
  await shoot(page, '7-review-changed');

  await sheet(page).getByRole('button', { name: /My Shop/ }).scrollIntoViewIfNeeded();
  await shoot(page, '8-projects');
  await sheet(page).getByRole('button', { name: /My Shop/ }).click();
  await expect(sheet(page)).toHaveCount(0);
  await expect.poll(() => page.evaluate(() => __sift.store.get('q').trim())).toBe('in:"Code/client-sites/My Shop"');
  expect(app.errors).toEqual([]);
});

test('counting that cannot go on says "at least" and is not asked again', async ({ page }) => {
  await open(page, {}, { summary: { ...SCAN.summary, canCount: false } });
  await page.evaluate(() => __sift.store.set({ sheet: 'folders', sheetArgs: { rootId: 1 } }));
  await expect(sheet(page).locator('.folders-lede')).toHaveText('Skipped at least 640,000 files in 1,204 folders. 12,650 files can be found.');
  await page.waitForTimeout(1200);
  expect(await calls(page, 'rootSkipSummary')).toHaveLength(1);
});

test('ignore files that would empty much of the index: the question and both answers', async ({ page }) => {
  const asked = { state: 'needs_attention', attention: { reason: 'many_ignored', files: 1812 } };
  await open(page, asked);
  await expect(banner(page)).toContainText('Files that .gitignore lists are now left out of search. In Code, that is 1,812 files you can find today.');
  await shoot(page, '9-many-ignored');
  await banner(page).getByRole('button', { name: 'Leave them out' }).click();
  await expect(banner(page)).toHaveCount(0);
  expect(await calls(page, 'rescan')).toEqual([[1, { acceptMissing: true }]]);
  await page.evaluate((o) => { Object.assign(__sift.engine.state.roots[0], o); __sift.engine.emit('roots', JSON.parse(JSON.stringify(__sift.engine.state.roots))); }, asked);
  await page.evaluate(() => __sift.store.set({ sheet: 'folders', sheetArgs: { rootId: 1 } }));
  await sheet(page).locator('.folders-ask').getByRole('button', { name: 'Keep them' }).click();
  await expect(sheet(page).locator('.folders-ask')).toHaveCount(0);
  expect(await calls(page, 'setRootSettings')).toEqual([[1, { respectGitignore: false }]]);
});

test('a phone-sized window', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 780 });
  await open(page, LARGE);
  await banner(page).getByRole('button', { name: 'Review' }).click();
  await shoot(page, '10-phone-large');
  await sheet(page).getByRole('button', { name: 'See what is skipped' }).click();
  await expect(row(page, 'data')).toBeVisible();
  await shoot(page, '11-phone-review');
  expect(await page.evaluate(() => { const b = document.querySelector('.folders-sheet .sheet-body'); return b.scrollWidth <= b.clientWidth + 1; })).toBe(true);
});
