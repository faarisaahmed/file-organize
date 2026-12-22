// Screenshot set `search` (docs/V2-PLAN.md §3.5.3-§3.5.5, §10, §11.2 W2-SEARCH) over the real fixture library: the
// palette with an empty field (recent, saved, actions), with "pdf", "inv" and ">", the Type menu, an active filter,
// typing "ha", the reading progress line, and the phone toolbar.
// Owner: W2-SEARCH. CI only: gh workflow run ci.yml --ref main -f sets=search -f shots_only=true
export const set = { name: 'search', needs: 'fixtures', viewport: { width: 1440, height: 900 }, scale: 1 };

const PALETTE = '#suggest-list';

async function type(t, text) {
  await t.page.locator('#search-input').click();
  await t.page.fill('#search-input', '');
  if (text) await t.page.keyboard.type(text, { delay: 40 });
  await t.page.locator(PALETTE).waitFor({ timeout: 5000 });
  await t.page.waitForTimeout(900);
}
async function reset(t) {
  await t.closeAll();
  const { page } = t;
  await page.evaluate(() => { const s = globalThis.__sift.store; s.set({ palette: false, popover: null }); });
  const home = page.locator('#view-sidebar .sb-row[data-key="home"]');
  if (await home.isVisible()) await home.click(); else await page.fill('#search-input', '');
  await page.waitForTimeout(700);
}

/** The line is only there while Sift reads. */
export async function whileIndexing(t) {
  await t.step('progress', async () => {
    await t.page.locator('.tb-progress:not([hidden])').waitFor({ timeout: 20000 });
    await t.page.waitForTimeout(600);
    await t.closeAll();                                                   // the first-run sheet lies over the toolbar
    // the first files take a moment: a line at 0 % shows nothing
    const shown = await t.page.waitForFunction(() => { const f = document.querySelector('.tb-progress > *'); return f && f.getBoundingClientRect().width > 24; }, null, { timeout: 15000 }).then(() => true, () => false);
    await t.shoot('indexing-progress', { settleMs: 250 });
    if (!shown) throw new Error('the progress line never showed: look at the indexing-progress pictures');
  });
}

export async function run(t) {
  const { page } = t;
  await t.step('data', async () => {
    await page.evaluate(async () => {
      const { engine } = globalThis.__sift;
      const r = await engine.search('invoice');
      const ids = r.hits.slice(0, 2).map((h) => h.id);
      if (ids.length) await engine.tagFiles(ids, ['invoices']);
      const s = await engine.listSaved();
      if (!s.some((x) => x.name === 'Invoices')) await engine.saveSearch('Invoices', 'invoice');
    });
    await t.search('harbour');
    await page.waitForTimeout(800);
    await t.search('invoice');
    await page.waitForTimeout(2500);
    await t.shoot('results-auto-preview');
  });

  await t.step('palette-empty', async () => {
    await reset(t);
    await t.shoot('home-filterbar', { themes: ['light'] });
    await page.locator('#search-input').click();
    await page.locator(PALETTE).waitFor({ timeout: 5000 });
    await page.waitForTimeout(800);
    await t.shoot('palette-empty');
  });
  await t.step('palette-pdf', async () => { await type(t, 'pdf'); await t.shoot('palette-pdf'); });
  await t.step('palette-inv', async () => { await type(t, 'inv'); await page.keyboard.press('ArrowDown'); await t.shoot('palette-inv'); });
  await t.step('typing-ha', async () => { await type(t, 'ha'); await t.shoot('typing-ha'); });
  await t.step('palette-actions', async () => { await type(t, '>'); await t.shoot('palette-actions'); await page.keyboard.press('Escape'); });

  await t.step('type-menu', async () => {
    await reset(t);
    await page.locator('#view-chips [data-fb="type"]').click();
    await page.locator('.fb-menu').waitFor({ timeout: 5000 });
    await page.waitForTimeout(900);
    await t.shoot('type-menu');
    await page.locator('.fb-item[data-raw="type:pdf"]').click();
    await t.waitThumbs();
    await page.waitForTimeout(1500);
    await t.shoot('active-type-pdfs');
    await page.locator('#view-chips .chip-more').click();
    await page.waitForTimeout(400);
    await t.shoot('more-filters', { themes: ['dark'] });
    await page.keyboard.press('Escape');
  });

  await t.step('date-menu', async () => {
    await reset(t);
    await page.locator('#view-chips [data-fb="date"]').click();
    await page.waitForTimeout(600);
    await t.shoot('date-menu', { themes: ['light'] });
    await page.keyboard.press('Escape');
  });

  await t.step('sidebar-hidden', async () => {
    await reset(t);
    await page.locator('#view-sidebar .sb-toggle').click();
    await page.waitForTimeout(700);
    await t.shoot('toolbar-sidebar-hidden', { themes: ['light'], clip: { x: 0, y: 0, width: 1440, height: 120 } });
    await page.locator('#sidebar-toggle').click();
    await page.waitForTimeout(500);
  });

  await t.step('phone', async () => {
    await reset(t);
    await t.setViewport(390, 844);
    await page.waitForTimeout(600);
    await t.shoot('phone-toolbar');
    await type(t, 'inv');
    await t.shoot('phone-palette');
    await page.keyboard.press('Enter');
    await page.waitForTimeout(1200);
    await t.shoot('phone-results', { themes: ['light'] });
    await page.locator('.tb-more').click();
    await page.waitForTimeout(400);
    await t.shoot('phone-more', { themes: ['light'] });
    await page.keyboard.press('Escape');
  });
  await t.setViewport(set.viewport.width, set.viewport.height);
}
