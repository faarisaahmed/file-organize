// Results list, grid, results tools and empty states on the fixtures library (docs/V2-PLAN.md §3.5.5-§3.5.7, §4.1 D2).
// Owner: W2-RESULTS. Dispatch: gh workflow run ci.yml --ref main -f sets=results -f shots_only=true
export const set = { name: 'results', needs: 'fixtures', viewport: { width: 1440, height: 900 }, scale: 1 };

export async function run(t) {
  const { page } = t;
  const layout = async (name) => {
    const btn = page.locator(`#results-tools [data-layout="${name}"]`);
    // phones have no list/grid buttons (the choice is in ⋯)
    if (await btn.getAttribute('aria-pressed') === 'true') return;
    if (await btn.isVisible()) await btn.click(); else await page.evaluate((l) => globalThis.__sift.store.set({ layout: l }), name);
    await page.waitForTimeout(300);
  };
  const results = () => page.locator('#results-list [role=option]').first().waitFor({ timeout: 15000 });
  const plain = async () => {                       // no preview, no selection: the list has the whole width
    await page.evaluate(() => globalThis.__sift.store.set({ previewId: null, selection: new Set() }));
    await page.mouse.move(5, 5);
  };
  const list = async (q) => { await t.closeAll(); await t.search(q); await results(); await layout('list'); await plain(); await t.waitThumbs(); };
  const grid = async (q) => { await t.closeAll(); await t.search(q); await results(); await layout('grid'); await plain(); await t.waitThumbs(1500); };

  await t.step('list', async () => {
    await list('wifi password');
    await t.shoot('list-wifi');
    await page.locator('#results-list .hit-row').first().hover();
    await t.shoot('list-hover', { themes: ['light'] });
    await page.locator('#results-list .hit-row').first().click();
    await page.waitForTimeout(1200);
    await t.shoot('list-preview');
  });
  await t.step('sort-menu', async () => {
    await list('invoice');
    await page.locator('.res-sort').click();
    await page.waitForTimeout(250);
    await t.shoot('sort-menu');
    await page.keyboard.press('Escape');
  });
  await t.step('python', async () => { await list('lang:python'); await t.shoot('list-python'); });
  await t.step('code-reason', async () => { await list('type:code parse'); await t.shoot('list-code-reason', { themes: ['light'] }); });
  await t.step('documents', async () => { await list('type:documents'); await t.shoot('list-documents'); });
  await t.step('grid', async () => {
    await grid('type:photo,video');
    await t.shoot('grid-photos-1440');
    await page.locator('#results-list .tile').nth(1).hover();
    await page.locator('#results-list .tile').nth(1).locator('.hit-check').click();
    await page.waitForTimeout(300);
    await t.shoot('grid-hover-check', { themes: ['light'] });
    await plain();
    await t.setViewport(1024, 768);
    await page.waitForTimeout(500);
    await t.waitThumbs();
    await t.shoot('grid-photos-1024');
    await t.setViewport(390, 844);
    await page.waitForTimeout(500);
    await t.shoot('grid-photos-390', { themes: ['light'] });
  });
  await t.setViewport(1440, 900);
  await t.step('grid-reason', async () => {
    await grid('wifi password');
    await page.locator('#results-list .tile').first().hover();
    await page.waitForTimeout(300);
    await t.shoot('grid-reason', { themes: ['light'] });
  });
  await t.step('grid-code', async () => { await grid('type:code'); await t.shoot('grid-code'); });
  await t.step('grid-documents', async () => { await grid('type:documents'); await t.shoot('grid-documents'); });
  await t.step('closest', async () => {
    await list('harbor ferry timetabel');
    t.data.closest = await page.evaluate(() => { const r = globalThis.__sift.store.get('result'); return r && { tier: r.tier, total: r.total, missing: r.missing, corrected: r.corrected }; });
    await t.shoot('closest');
  });
  await t.step('typing', async () => {
    await t.closeAll();
    await t.search('');
    await page.fill('#search-input', 'ha');
    await page.waitForTimeout(1500);
    await t.shoot('typing');
  });
  await t.step('nothing', async () => {
    await t.closeAll();
    await t.search('xylophone zeppelin type:pdf');
    await page.locator('.res-empty .empty-title').waitFor({ timeout: 15000 });
    await page.waitForTimeout(400);
    await t.shoot('nothing');
  });
  await t.step('phone', async () => {
    await t.setViewport(390, 844);
    await list('wifi password');
    await t.shoot('list-390', { themes: ['light'] });
    await t.setViewport(1440, 900);
  });
}
