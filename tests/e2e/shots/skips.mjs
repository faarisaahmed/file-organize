// Screenshot set `skips` (docs/progress/V2-W4-SKIPS-UI.md): code folders. The question before a large folder is indexed, what
// Sift skips and why, the message after a scan, Settings and Activity, the Project filter; light and dark, and on a phone.
// The sample library with the made-up scan of tests/web/ui/skips-scan.mjs. Owner: W4-SKIPS-UI.
// CI only: gh workflow run ci.yml --ref main -f sets=skips -f shots_only=true
import { SCAN, LARGE, counted, useScan, setRoot } from '../../web/ui/skips-scan.mjs';

export const set = { name: 'skips', needs: 'demo', viewport: { width: 1280, height: 860 }, scale: 2 };

const show = (page, sheet, sheetArgs = {}) => page.evaluate(([s, a]) => globalThis.__sift.store.set({ sheet: s, sheetArgs: a, popover: null }), [sheet, sheetArgs]);
const settled = (page, ms = 600) => page.waitForTimeout(ms);

export async function run(t) {
  const { page } = t;
  const sheet = page.locator('.skips-sheet');
  const tab = (name) => sheet.getByRole('tab', { name }).click();
  await t.closeAll();

  await t.step('project-menu', async () => {
    await page.locator('#view-chips [data-fb="project"]').click();
    await settled(page);
    await t.shoot('project-menu-home');
    await page.keyboard.press('Escape');
    await t.search('storage');
    await settled(page, 900);
    await page.locator('#view-chips [data-fb="project"]').click();
    await settled(page, 900);
    await t.shoot('project-menu-search', { themes: ['light'] });
    await page.locator('.fb-menu .fb-item').first().click();
    await settled(page, 900);
    await t.shoot('project-chosen');
    await t.closeAll();
    await page.evaluate(() => globalThis.__sift.store.set({ pills: [], text: '', q: '', result: null }));
  });

  await t.step('large', async () => {
    await useScan(page, { ...LARGE, skipped: SCAN.preview.skipped });
    await settled(page);
    await t.shoot('banner');
    await page.locator('.banner').getByRole('button', { name: 'Review' }).click();
    await settled(page, 900);
    await t.shoot('large');
    await sheet.getByRole('checkbox', { name: /old-backup/ }).uncheck();
    await sheet.getByRole('checkbox', { name: /notes/ }).uncheck();
    await settled(page);
    await t.shoot('large-unticked');
    await show(page, 'settings');
    await settled(page);
    await t.shoot('settings-waiting', { themes: ['light'] });
  });

  await t.step('review', async () => {
    await show(page, null);
    await useScan(page, { state: 'ok', attention: null, skipped: counted().summary.skipped, settings: { exclude: ['old-backup/**'], namesOnly: [] } }, counted());
    await settled(page, 1200);
    await show(page, 'skips', { rootId: 1 });
    await settled(page, 900);
    await t.shoot('review');
    await sheet.getByRole('button', { name: 'Include data' }).click();
    await sheet.getByRole('button', { name: /^Git-ignored/ }).click();
    await settled(page);
    await t.shoot('review-git-included');
    await tab('Searchable');
    await settled(page);
    await t.shoot('review-searchable', { themes: ['light'] });
    await tab('Projects');
    await settled(page);
    await t.shoot('review-projects');
  });

  await t.step('ignored', async () => {
    await setRoot(page, { state: 'needs_attention', attention: { reason: 'many_ignored', files: 1812 } });
    await show(page, 'skips', { rootId: 1 });
    await settled(page, 900);
    await t.shoot('many-ignored', { themes: ['light'] });
    await show(page, null);
  });

  await t.step('settings', async () => {
    await setRoot(page, { state: 'ok', attention: null });
    await show(page, 'settings');
    await page.locator('.root-card summary').click();
    await settled(page);
    await page.locator('.root-card .switch').scrollIntoViewIfNeeded();
    await t.shoot('settings');
  });

  await t.step('activity', async () => {
    await page.evaluate(() => {
      const { store, engine } = globalThis.__sift;
      globalThis.__queue = store.get('queue');
      store.set({ sheet: 'activity' });
      engine.emit('queue', { ...store.get('queue'), scanning: [{ rootId: 1, found: 5250, skipped: { files: 81006, folders: 412, uncounted: 0 },
        byReason: { deps: { files: 80000, folders: 400, uncounted: 0 }, gitignore: { files: 1006, folders: 12, uncounted: 0 } } }] });
    });
    await settled(page);
    await t.shoot('activity', { themes: ['light'] });
    await page.evaluate(() => globalThis.__sift.engine.emit('queue', globalThis.__queue));
    await show(page, null);
  });

  await t.step('toast', async () => {
    await page.evaluate(() => localStorage.removeItem('sift.skipsTold'));
    await setRoot(page, { state: 'scanning' });
    await setRoot(page, { state: 'ok', lastScanAt: 1900000000 });
    await page.locator('.toast', { hasText: 'Skipped' }).waitFor({ timeout: 10000 });
    await settled(page);
    await t.shoot('toast');
  });

  await t.step('phone', async () => {
    await page.evaluate(() => globalThis.__sift.store.set({ toasts: [] }));
    await t.setViewport(390, 780);
    await setRoot(page, LARGE);
    await show(page, 'skips', { rootId: 1 });
    await settled(page, 900);
    await t.shoot('phone-large', { themes: ['light'] });
    await sheet.getByRole('button', { name: 'See what is skipped' }).click();
    await settled(page, 900);
    await t.shoot('phone-review', { themes: ['light'] });
    await show(page, null);
    await t.setViewport(1280, 860);
  });
}
