// Screenshot set `sheets` (docs/V2-PLAN.md §3.5.1, §4.1, §4.2, §5.2): every Settings panel, Activity while indexing and
// idle (with its offers), the Helpers sheet, Shortcuts, a banner; light and dark, plus a phone-sized Settings.
// Owner: W3-SHEETS. CI only: gh workflow run ci.yml --ref main -f sets=sheets -f shots_only=true
export const set = { name: 'sheets', needs: 'fixtures', viewport: { width: 1280, height: 860 }, scale: 1 };

const show = (page, sheet, sheetArgs = {}) => page.evaluate(([s, a]) => globalThis.__sift.store.set({ sheet: s, sheetArgs: a }), [sheet, sheetArgs]);
const SECTIONS = ['sources', 'search', 'tags', 'helpers', 'reading', 'privacy', 'history', 'about'];

export async function whileIndexing(t) {
  const { page } = t;
  await t.step('activity-indexing', async () => {
    const before = await page.evaluate(() => ({ sheet: globalThis.__sift.store.get('sheet'), sheetArgs: globalThis.__sift.store.get('sheetArgs') }));
    await show(page, 'activity');
    await page.locator('.activity-sheet .act-row').first().waitFor({ timeout: 20000 });
    await page.locator('.activity-sheet .act-row .bar').first().waitFor({ timeout: 20000 }).catch(() => {});
    await t.shoot('activity-indexing');
    await show(page, before.sheet || null, before.sheetArgs || {});
  });
}

export async function run(t) {
  const { page } = t;
  await t.closeAll();

  await t.step('tags', async () => {      // the fixtures carry no tags of their own
    await page.evaluate(async () => {
      const { engine } = globalThis.__sift;
      const ids = async (q, n) => (await engine.search(q, { limit: n })).hits.map((h) => h.id);
      await engine.tagFiles(await ids('type:documents', 6), ['paperwork']);
      await engine.tagFiles(await ids('type:photos', 9), ['trip']);
      await engine.tagFiles(await ids('type:code', 3), ['side project']);
      await (await import(new URL('ui/homedata.js', document.baseURI).href)).refreshHome({ now: true });
    });
  });

  for (const s of SECTIONS) {
    await t.step(`settings-${s}`, async () => {
      await show(page, 'settings', { section: s });
      await page.locator(`#settings-tab-${s}[aria-selected="true"]`).waitFor({ timeout: 10000 });
      await page.waitForTimeout(700);
      await t.shoot(`settings-${s}`);
    });
  }

  await t.step('tags-merge', async () => {
    await show(page, 'settings', { section: 'tags' });
    await page.locator('.tag-row [data-act="rename"]').first().click();
    const names = await page.locator('.tag-row .tag-open').allInnerTexts();
    await page.locator('.tag-edit input').fill(names[0]);
    await t.shoot('settings-tags-merge');
    await page.locator('.tag-edit input').press('Escape');
  });

  await t.step('confirm', async () => {
    await page.locator('.tag-row [data-act="delete"]').first().click();
    await page.waitForTimeout(400);
    await t.shoot('settings-confirm');
    await page.locator('.confirm-layer').getByRole('button', { name: 'Cancel' }).click();
  });

  await t.step('activity', async () => {
    await show(page, 'activity');
    await page.waitForTimeout(1500);
    await t.shoot('activity-idle');
  });
  await t.step('helpers', async () => { await show(page, 'helpers'); await page.waitForTimeout(600); await t.shoot('helpers'); });
  await t.step('shortcuts', async () => { await show(page, 'shortcuts'); await page.waitForTimeout(600); await t.shoot('shortcuts'); });

  await t.step('banner', async () => {
    await show(page, null);
    // the state a 'storage' event of the engine sets (the real engine has no way to send one from here)
    const real = await page.evaluate(() => {
      const { store } = globalThis.__sift;
      const was = store.get('storage');
      store.set({ storage: { usage: 900e6, quota: 1000e6, persisted: true } });
      return was;
    });
    await page.locator('.banner').waitFor({ timeout: 10000 });
    await page.waitForTimeout(500);
    await t.shoot('banner');
    await page.evaluate((s) => globalThis.__sift.store.set({ storage: s }), real);
  });

  await t.step('phone', async () => {
    await t.setViewport(390, 780);
    await show(page, 'settings', { section: 'sources' });
    await page.waitForTimeout(700);
    await t.shoot('phone-settings');
    await show(page, 'activity');
    await page.waitForTimeout(700);
    await t.shoot('phone-activity', { themes: ['light'] });
    await show(page, null);
    await t.setViewport(1280, 860);
  });
}
