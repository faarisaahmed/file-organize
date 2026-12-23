// Browsing folders on the sample library: tree, folder view, crumbs, search inside a folder, new folder, a drop, the Move
// sheet and auto-sort (docs/progress/V2-W4-FOLDERS-UI.md). Owner: W4-FOLDERS-UI.
// The sample engine changes only its own list, so moves and new folders can really run here.
// Dispatch: gh workflow run ci.yml --ref main -f sets=folders -f shots_only=true
export const set = { name: 'folders', needs: 'demo', viewport: { width: 1440, height: 900 }, scale: 1 };

export async function run(t) {
  const { page } = t;
  const row = (name) => page.locator('#view-sidebar .ft-row').filter({ has: page.locator('.ft-name', { hasText: new RegExp(`^${name}$`) }) });
  const tile = (name) => page.locator('#results-lead .fv-tile').filter({ has: page.locator('.fv-name', { hasText: new RegExp(`^${name}$`) }) });
  const quiet = () => page.evaluate(() => globalThis.__sift.store.set({ toasts: [], selection: new Set(), previewId: null, sheet: null, popover: null }));
  const open = (rel, deep = false) => page.evaluate(async ([r, d]) => {
    const m = await import(new URL('ui/views/preview/_search.js', document.baseURI).href);
    await m.controller({ store: globalThis.__sift.store, engine: globalThis.__sift.engine }).openFolder({ rootId: globalThis.__sift.store.get('roots')[0].id, rel: r, deep: d });
  }, [rel, deep]);
  const act = (name, ...args) => page.evaluate(async ([k, a]) => { (await import(new URL('ui/actions.js', document.baseURI).href))[k](...a); }, [name, args]);
  const settle = async () => { await page.mouse.move(700, 5); await t.waitThumbs(); await page.waitForTimeout(400); };

  await row('Sample files').waitFor({ timeout: 15000 });
  const names = await page.evaluate(async () => (await globalThis.__sift.engine.browseFolder(globalThis.__sift.store.get('roots')[0].id, '')).folders.map((f) => [f.name, f.files, f.hasFolders]));
  t.log && t.log(JSON.stringify(names));
  const withFolders = (names.find((n) => n[2]) || names[0])[0];
  const withFiles = (names.slice().sort((a, b) => b[1] - a[1])[0])[0];

  const withBoth = (names.find((n) => n[2] && n[1]) || names.find((n) => n[2]) || names[0])[0];

  await t.step('top', async () => { await quiet(); await open(''); await settle(); await t.shoot('folder-top'); });
  await t.step('inside', async () => {
    await open(withFolders); await settle(); await t.shoot('folder-inside');
    await open(withFiles); await settle(); await t.shoot('folder-files');
    await page.evaluate(() => globalThis.__sift.store.set({ layout: 'list' })); await settle(); await t.shoot('folder-list', { themes: ['light'] });
    await open(withFolders, true); await settle(); await t.shoot('folder-deep', { themes: ['light'] });
  });
  await t.step('loading', async () => {
    // a library so large that the files of a folder take a while
    await quiet(); await open(withBoth); await settle();
    await page.evaluate(() => { const e = globalThis.__sift.engine; const ask = e.folderFiles; globalThis.__ask = ask; e.folderFiles = async (...a) => { await new Promise((r) => { globalThis.__go = [...(globalThis.__go || []), r]; }); return ask.apply(e, a); }; });
    const go = () => page.evaluate(() => { globalThis.__sift.engine.folderFiles = globalThis.__ask; for (const f of globalThis.__go || []) f(); });
    try {
      await page.locator('.fb-deep .seg-btn').nth(1).click();
      await page.locator('.fv-wait').waitFor({ timeout: 5000 });
      await t.shoot('folder-loading-all');
      await page.locator('.fb-deep .seg-btn').nth(0).click();
      await page.locator('.fv-wait').waitFor({ timeout: 5000 });
      await page.locator('.fv-tile').first().waitFor({ timeout: 5000 });
      await t.shoot('folder-loading', { themes: ['light'] });
    } finally { await go(); }
  });
  await t.step('actions', async () => {
    await quiet();
    await page.fill('#search-input', '>');
    await page.waitForTimeout(400);
    await t.shoot('actions', { themes: ['light'] });
    await page.keyboard.press('Escape');
  });
  await t.step('keys and menus', async () => {
    await open('');
    await page.locator('#search-input').focus();
    await page.keyboard.press('ArrowDown');
    await page.keyboard.press('ArrowRight');
    await page.waitForTimeout(300);
    await t.shoot('folder-focus', { themes: ['light'] });
    await tile(withFolders).click({ button: 'right' });
    await page.waitForTimeout(300);
    await t.shoot('folder-menu');
    await page.keyboard.press('Escape');
    await page.locator('.fb-new').click();
    await page.getByRole('textbox', { name: 'Name of the new folder' }).fill('Letters');
    await page.waitForTimeout(300);
    await t.shoot('folder-new');
    await page.keyboard.press('Enter');
    await tile('Letters').waitFor({ timeout: 8000 });
    await page.waitForTimeout(400);
    await t.shoot('folder-made', { themes: ['light'] });
    await open('Letters');
    await page.waitForTimeout(400);
    await t.shoot('folder-empty');
  });
  await t.step('drag', async () => {
    await quiet();
    await open(withFiles);
    await settle();
    const ids = await page.evaluate(() => globalThis.__sift.store.get('result').hits.slice(0, 3).map((x) => x.id));
    await page.evaluate((l) => globalThis.__sift.store.set({ selection: new Set(l) }), ids);
    const a = await page.locator(`#hit-${ids[0]}`).boundingBox();
    const b = await row('Letters').boundingBox();
    await page.mouse.move(a.x + 60, a.y + 60);
    await page.mouse.down();
    await page.mouse.move(a.x + 76, a.y + 70, { steps: 4 });
    await page.mouse.move(b.x + 70, b.y + 14, { steps: 8 });
    await page.mouse.move(b.x + 72, b.y + 14);
    await page.locator('#view-sidebar .ft-row.is-drop').waitFor({ timeout: 3000 }).catch(() => t.log('no drop mark'));
    await t.shoot('folder-drag', { themes: ['light'] });
    await page.mouse.up();
    await page.locator('.toast').first().waitFor({ timeout: 8000 });
    await page.waitForTimeout(500);
    await t.shoot('folder-dropped', { themes: ['light'] });
  });
  await t.step('move sheet', async () => {
    await quiet();
    await t.search('type:pdf');
    await page.locator('#results-list [role=option]').first().waitFor({ timeout: 15000 });
    await act('move', await page.evaluate(() => globalThis.__sift.store.get('result').hits.slice(0, 2).map((x) => x.id)));
    await page.locator('.organize-sheet .ft-row').first().waitFor({ timeout: 8000 });
    await page.waitForTimeout(600);
    const s = page.locator('.fp-chip').first();
    if (await s.count()) await s.click(); else await page.locator('.organize-sheet .ft-row').nth(1).click();
    await page.waitForTimeout(400);
    await t.shoot('move-sheet');
    await page.locator('.organize-sheet [data-primary]').click();
    await page.locator('.organize-sheet .plan-row').first().waitFor({ timeout: 8000 });
    await page.waitForTimeout(300);
    await t.shoot('move-preview', { themes: ['light'] });
    await quiet();
  });
  await t.step('rules', async () => {
    await act('openSheet', 'rules', {});
    await page.locator('.rule-starter').first().waitFor({ timeout: 8000 });
    await page.waitForTimeout(500);
    await t.shoot('rules-empty');
    await page.locator('.rule-starter').first().click();
    await page.waitForTimeout(500);
    await t.shoot('rules-edit');
    await page.locator('.rules-sheet [data-primary]').click();
    await page.locator('.rule').first().waitFor({ timeout: 8000 });
    await page.evaluate(async () => {
      const e = globalThis.__sift.engine; const r = globalThis.__sift.store.get('settings')['organize.rules'];
      await e.setSettings({ 'organize.rules': [...r, { id: 'old1', name: 'Old downloads', enabled: false, match: { olderThanDays: 365 }, from: null, dest: { rootId: r[0].dest.rootId, rel: 'Letters' }, template: '{yyyy}' }] });
      globalThis.__sift.store.set({ sheet: null }); globalThis.__sift.store.set({ sheet: 'rules', sheetArgs: {} });
    });
    await page.waitForTimeout(500);
    await t.shoot('rules-list');
    await page.locator('.rules-sheet [data-primary]').click();
    await page.locator('.organize-sheet .plan-row').first().waitFor({ timeout: 8000 });
    await page.waitForTimeout(300);
    await t.shoot('rules-preview', { themes: ['light'] });
    await quiet();
  });
  await t.step('search inside', async () => {
    await quiet();
    await open(withFolders);
    await page.fill('#search-input', 'the');
    await page.press('#search-input', 'Enter');
    await page.waitForTimeout(600);
    await settle();
    await t.shoot('folder-search', { themes: ['light'] });
  });
  await t.step('small window with the preview open', async () => {
    await quiet();
    await t.setViewport(1010, 700);
    await open(withFiles); await settle();
    await page.evaluate(() => globalThis.__sift.store.set({ previewId: globalThis.__sift.store.get('result').hits[0].id }));
    await page.waitForTimeout(500); await settle();
    await t.shoot('folder-small-preview');
    await open(withBoth);
    await settle();
    await page.evaluate(() => { const r = globalThis.__sift.store.get('result'); if (r.hits[0]) globalThis.__sift.store.set({ previewId: r.hits[0].id }); });
    await page.waitForTimeout(500);
    await page.locator('.fb-more').click();
    await page.waitForTimeout(300);
    await t.shoot('folder-small-menu', { themes: ['light'] });
    await page.keyboard.press('Escape');
  });
  await t.step('narrow', async () => {
    await quiet();
    await t.setViewport(390, 844);
    await open(withFolders);
    await settle();
    await t.shoot('folder-phone');
    await page.locator('.fb-more').click();
    await page.waitForTimeout(300);
    await t.shoot('folder-phone-menu', { themes: ['light'] });
    await page.keyboard.press('Escape');
    await page.locator('#sidebar-toggle').click();
    await page.waitForTimeout(600);
    await t.shoot('folder-phone-tree', { themes: ['light'] });
  });
}
