// The selection capsule, the file menu, the tag, rename and Trash popovers, the Organize sheet and toasts on the fixtures
// library (docs/V2-PLAN.md §3.5.13). Owner: W3-ACTIONS.
// Dispatch: gh workflow run ci.yml --ref main -f sets=actions -f shots_only=true
export const set = { name: 'actions', needs: 'fixtures', viewport: { width: 1440, height: 900 }, scale: 1 };

export async function run(t) {
  const { page } = t;
  const store = (patch) => page.evaluate((p) => {
    if (p.selection) p.selection = new Set(p.selection);
    globalThis.__sift.store.set(p);
  }, patch);
  const ids = (n) => page.evaluate((k) => globalThis.__sift.store.get('result').hits.slice(0, k).map((h) => h.id), n);
  const act = (name, ...args) => page.evaluate(async ([k, a]) => {
    const m = await import(new URL('ui/actions.js', document.baseURI).href);
    m[k](...a);
  }, [name, args]);
  const results = async (q, layout = 'list') => {
    await t.closeAll();
    await store({ toasts: [] });
    await t.search(q);
    await page.locator('#results-list [role=option]').first().waitFor({ timeout: 15000 });
    // Enter closes the suggestions; still open means the page gets no key presses (a browser prompt), so fail here
    await page.locator('#suggest-list').waitFor({ state: 'hidden', timeout: 5000 });
    await store({ layout, previewId: null, selection: [] });
    await page.mouse.move(5, 5);
    await t.waitThumbs();
  };
  const sheet = page.locator('.organize-sheet');
  const ready = () => sheet.locator('[data-primary]:not([disabled])').waitFor({ timeout: 15000 });

  await t.step('capsule', async () => {
    await results('invoice');
    await store({ selection: await ids(3) });
    await page.waitForTimeout(500);
    await t.shoot('capsule-3');
    await results('type:photo', 'grid');
    await store({ selection: await ids(3) });
    await page.waitForTimeout(500);
    await t.shoot('capsule-grid');
    await store({ previewId: (await ids(1))[0] });
    await page.waitForTimeout(900);
    await t.shoot('capsule-inspector', { themes: ['light'] });
  });
  await t.step('menu', async () => {
    await results('invoice');
    await page.locator('#results-list .hit-row').nth(1).click({ button: 'right', position: { x: 260, y: 30 } });
    await page.waitForTimeout(300);
    await page.keyboard.press('ArrowDown');
    await t.shoot('menu-row');
    await page.keyboard.press('Escape');
    await results('type:photo', 'grid');
    await page.locator('#results-list .tile').nth(1).click({ button: 'right' });
    await page.waitForTimeout(300);
    await t.shoot('menu-tile');
    await page.keyboard.press('Escape');
    await store({ selection: await ids(3) });
    await page.locator('#results-list .tile').nth(1).click({ button: 'right' });
    await page.waitForTimeout(300);
    await t.shoot('menu-many', { themes: ['light'] });
    await page.keyboard.press('Escape');
  });
  await t.step('popovers', async () => {
    await results('invoice');
    const three = await ids(3);
    // a tag on one of the three: a dashed chip
    await page.evaluate((id) => globalThis.__sift.engine.tagFiles([id], ['receipts']), three[0]);
    await store({ selection: three });
    await page.locator('.selbar [data-act="tag"]').click();
    await page.locator('.popover .tag-chip').first().waitFor({ timeout: 8000 });
    await page.locator('.popover input').first().fill('re');
    await page.waitForTimeout(400);
    await t.shoot('tag-popover');
    await page.keyboard.press('Escape');
    await store({ popover: null });
    await page.locator('.selbar [data-act="trash"]').click();
    await page.locator('.popover .trash-names').waitFor({ timeout: 8000 });
    await page.waitForTimeout(300);
    await t.shoot('trash-popover');
    await store({ popover: null, selection: [] });
    await act('rename', [three[0]]);
    await page.locator('.popover input').waitFor({ timeout: 8000 });
    await page.waitForTimeout(400);
    await t.shoot('rename-popover', { themes: ['light'] });
    await store({ popover: null });
    await act('saveSearch');
    await page.locator('.popover input').waitFor({ timeout: 8000 });
    await t.shoot('save-popover', { themes: ['light'] });
    await store({ popover: null });
  });
  await t.step('rename-preview', async () => {
    await results('type:photo', 'grid');
    await act('rename', await ids(6));
    await sheet.waitFor({ timeout: 15000 });
    await page.waitForTimeout(1200);
    await t.shoot('rename-preview');
    await store({ sheet: null });
  });
  await t.step('dedupe', async () => {
    await act('dedupe', {});
    await ready();
    t.data.dedupe = await sheet.locator('[data-primary]').textContent();
    await t.shoot('dedupe');
    await sheet.locator('[data-primary]').click();
    await ready();
    await page.waitForTimeout(300);
    await t.shoot('dedupe-preview', { themes: ['light'] });
    await store({ sheet: null });
  });
  // Rename, its toast, and Undo from the toast. The plan is the engine's, but nothing is written: applyPlan on this
  // dropped folder makes Chrome ask to edit files, and with nobody to answer, that prompt blocks the page for every later
  // step and set. So applying only reports a finished batch.
  await t.step('undo', async () => {
    await results('invoice');
    const [id] = await ids(1);
    const name = await page.evaluate((i) => globalThis.__sift.engine.getFile(i).then((f) => f.name), id);
    await page.evaluate(() => {
      const { engine, store } = globalThis.__sift;
      let last = null;
      let n = 0;
      const plan = engine.planOrganize.bind(engine);
      const swap = (p) => ({ ...p, op: 'undo', items: p.items.map((i) => ({ ...i, src: i.dst, dst: i.src })) });
      engine.planOrganize = async (req) => { last = req.op === 'undo' ? swap(last) : await plan(req); return last; };
      engine.applyPlan = async () => {
        const batchId = `shots-${++n}`;
        setTimeout(() => store.set({ batch: { batchId, state: 'done', done: 1, total: 1, failed: 0 } }), 50);
        return { batchId };
      };
    });
    try {
      await act('rename', [id]);
      const input = page.locator('.popover input');
      await input.waitFor({ timeout: 8000 });
      await input.fill(`Renamed by the screenshots${name.slice(name.lastIndexOf('.'))}`);
      await input.press('Enter');
      const undo = page.locator('.toast .toast-action', { hasText: 'Undo' });
      await undo.waitFor({ timeout: 15000 });
      await page.waitForTimeout(400);
      await store({ selection: await ids(2) });
      await page.waitForTimeout(400);
      await t.shoot('toast-undo');
      await undo.click();
      await page.locator('.toast .toast-action', { hasText: 'Redo' }).waitFor({ timeout: 15000 });
      await page.waitForTimeout(400);
      t.data.undo = { name, sheet: await sheet.count() };
      await t.shoot('toast-redo', { themes: ['light'] });
    } finally {
      await page.evaluate(() => { const { engine } = globalThis.__sift; delete engine.planOrganize; delete engine.applyPlan; });
    }
  });
  await t.step('phone', async () => {
    const cdp = await t.context.newCDPSession(page);
    try {
      await cdp.send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 1 });
      await t.setViewport(390, 844);
      await results('invoice');
      await store({ selection: await ids(3) });
      await page.waitForTimeout(500);
      await t.shoot('phone-capsule');
      await store({ selection: [] });
      const box = await page.locator('#results-list .hit-row').first().boundingBox();
      const at = { x: Math.round(box.x + box.width / 3), y: Math.round(box.y + box.height / 2) };
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [at] });
      await page.locator('.ctx-menu').waitFor({ timeout: 3000 });
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
      await page.waitForTimeout(400);
      t.data.longPress = await page.locator('.ctx-menu').count();
      await t.shoot('phone-menu', { themes: ['light'] });
      await store({ popover: null });
      await results('type:photo');              // files with better names to offer
      await act('rename', await ids(4));
      await sheet.waitFor({ timeout: 15000 });
      await page.waitForTimeout(1200);
      await t.shoot('phone-rename', { themes: ['light'] });
      await store({ sheet: null });
    } finally {
      await cdp.send('Emulation.setTouchEmulationEnabled', { enabled: false }).catch(() => {});
      await cdp.detach().catch(() => {});
      await t.setViewport(1440, 900);
    }
  });
}
