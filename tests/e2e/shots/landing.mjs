// Screenshot set `landing` (docs/V2-PLAN.md §10, §11.4 W3-SHOWCASE): the pictures the landing page is made of, from the
// sample library (app/?demo) at 2x, light and dark, and the landing page itself (desktop light and dark, 390 px).
// Owner: W3-SHOWCASE. CI only: gh workflow run ci.yml --ref main -f sets=landing,final -f shots_only=true
// Afterwards: .venv/bin/python -I docs/screenshots/make_images.py <downloaded screenshots>  (PNG -> WebP).
export const set = { name: 'landing', needs: 'demo', viewport: { width: 1280, height: 800 }, scale: 2 };

const HITS = '#results-list [role="option"]';

export async function run(t) {
  const { page } = t;
  /** Search and preview the first hit (or the one called `name`) without selecting it. */
  async function show(q, name = null) {
    await t.closeAll();
    await t.search(q);
    await page.locator(HITS).first().waitFor({ timeout: 10000 });
    const hit = (await t.runQuery(q)).hits.find((h) => !name || h.relPath.split('/').pop() === name);
    if (!hit) throw new Error(`${q}: ${name} not found`);
    await page.evaluate((id) => { document.activeElement.blur(); globalThis.__sift.store.set({ previewId: id, palette: false }); }, hit.id);
    await page.mouse.move(2, 798);
    await t.waitThumbs(400);
    await page.locator('.pv-loading').first().waitFor({ state: 'detached', timeout: 10000 }).catch(() => {});
    await page.waitForTimeout(900);
    return hit;
  }
  /** A clip around an element: at most `h` px high, starting `dy` px below its top. */
  async function clipOf(selector, { h = 1000, dy = 0, pad = 0 } = {}) {
    const b = await page.locator(selector).first().boundingBox();
    if (!b) throw new Error(`${selector} is not visible`);
    const y = Math.max(0, b.y + dy - pad);
    return { x: Math.max(0, b.x - pad), y, width: b.width + 2 * pad, height: Math.min(h, b.height - dy + 2 * pad, page.viewportSize().height - y) };
  }

  /** A clip of the inspector from the top of `from` to the bottom of `to`: what the page's alt text names is in the picture. */
  async function paneSpan(from, to, { above = 8, below = 3 } = {}) {   // small: no edge of the card before, none of the line after
    const [p, a, b] = await Promise.all(['.view-preview', from, to].map((s) => page.locator(s).first().boundingBox()));
    if (!p || !a || !b) throw new Error(`${from} or ${to} is not visible`);
    const y = Math.max(p.y, a.y - above);
    const end = b.y + b.height + below;
    if (end > Math.min(p.y + p.height, page.viewportSize().height)) throw new Error(`${to} is below the edge of the window`);
    return { x: p.x, y, width: p.width, height: end - y };
  }

  // --- the hero: candidates, one is chosen for the page
  await t.step('hero-wifi', async () => { await show('wifi password', 'IMG_4821.jpg'); await t.shoot('hero-wifi'); });
  await t.step('hero-pelican', async () => { await show('pelican', 'IMG_4821.jpg'); await t.shoot('hero-pelican'); });
  await t.step('hero-photos', async () => {
    await show('type:photos', 'IMG_4821.jpg');
    const grid = page.locator('.res [data-layout="grid"], .results-tools [data-layout="grid"]').first();
    if (await grid.count()) await grid.click();
    await page.mouse.move(2, 798);
    await t.waitThumbs(800);
    await t.shoot('hero-photos');
    const list = page.locator('.res [data-layout="list"], .results-tools [data-layout="list"]').first();
    if (await list.count()) await list.click();
  });
  await t.step('home', async () => {
    await t.closeAll();
    await page.locator('#view-sidebar .sb-row[data-key="home"]').click();
    await page.evaluate(() => document.activeElement.blur());
    await page.mouse.move(2, 798);
    await page.waitForTimeout(1500);
    await t.shoot('home');
  });

  // --- the feature crops: the inspector says why, and shows it
  const pane = '.view-preview';
  await t.step('photo-text', async () => { await show('wifi password', 'IMG_4821.jpg'); await t.shoot('crop-photo-text', { clip: await clipOf(pane, { h: 470 }) }); });
  // a taller window for the three that have to reach down to a line: the sentence at 2:05, the error at 0:41, the function
  await t.setViewport(1280, 1200);
  await t.step('said', async () => {
    await show('"blue drawer"', 'recording.m4a');
    await t.shoot('crop-said', { clip: await paneSpan('.pv-head', `${pane} .pv-seg[data-t="125"]`) });
  });
  await t.step('on-screen', async () => {
    await show('quota exceeded', (await t.runQuery('quota exceeded')).hits.find((h) => h.kind === 'video').name);
    await t.shoot('crop-on-screen', { clip: await paneSpan('.pv-kind-video', `${pane} .pv-seg[data-t="41"]`) });
  });
  await t.step('code', async () => {
    await show('lang:python parse invoice', 'final_v2.py');
    await t.shoot('crop-code', { clip: await paneSpan('.pv-whycard', `${pane} .pv-line[data-line="17"]`) });
  });
  await t.setViewport(1280, 800);
  await t.step('meaning', async () => {
    await show('what I pay for power', 'download.pdf');
    await t.shoot('crop-meaning', { clip: await clipOf(pane, { h: 560 }) });
  });
  await t.step('photo-search', async () => {
    await show('puppy by the ocean', 'IMG_5102.HEIC');
    await t.shoot('crop-photo-search', { clip: await clipOf(pane, { h: 470 }) });
  });
  await t.step('rows', async () => {
    await show('pelican', 'IMG_4821.jpg');
    await t.shoot('crop-rows', { clip: await clipOf('#results-list', { h: 420 }) });
  });
  await t.step('rename', async () => {
    await t.closeAll();
    await t.search('is:unnamed');                       // the sheet takes the kind of each file from the results
    await page.locator(HITS).first().waitFor({ timeout: 10000 });
    const ids = await page.evaluate(async () => (await globalThis.__sift.engine.search('is:unnamed', { limit: 100 })).hits
      .filter((h) => ['IMG_4821.jpg', 'recording.m4a', 'download.pdf', 'final_v2.py', 'IMG_5102.HEIC', 'Untitled 3.docx', 'scan_0002.pdf'].includes(h.name)).map((h) => h.id));
    await page.evaluate(async (list) => { const a = await import(new URL('ui/actions.js', document.baseURI).href); await a.rename(list); }, ids);
    await page.locator('.organize-sheet .plan-row').first().waitFor({ timeout: 10000 });
    await page.locator('.organize-sheet .plan-tick').click();          // the sheet opens with nothing ticked
    await page.evaluate(() => document.activeElement.blur());
    await page.waitForTimeout(1500);
    await t.shoot('crop-rename', { clip: await clipOf('.organize-sheet', { h: 560 }) });
    await t.closeAll();
  });

  // --- the landing page itself
  await t.step('landing', async () => {
    const lp = await t.newPage();
    try {
      await lp.setViewportSize({ width: 1280, height: 860 });
      await lp.goto(t.env.srv.url);
      await lp.locator('#open-web').waitFor({ timeout: 30000 });
      // every picture that is loaded on demand
      const settle = async () => {
        await lp.evaluate(async () => {
          for (const im of document.images) im.loading = 'eager';
          await Promise.all([...document.images].map((im) => im.decode().catch(() => {})));
        });
        await lp.waitForTimeout(500);
      };
      await settle();
      await t.shoot('page-top', { page: lp, settleMs: 3000 });
      await t.shoot('page', { page: lp, fullPage: true, settleMs: 1200 });
      t.data.overflow = {};
      for (const width of [390, 768]) {
        await lp.setViewportSize({ width, height: 844 });
        await settle();
        t.data.overflow[width] = await lp.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
        const tall = await lp.evaluate(() => document.documentElement.scrollHeight);
        // Chrome draws at most 16,384 px (8,192 at 2x); a taller picture starts again at the top
        await t.shoot(`page-${width}`, { page: lp, fullPage: true, clip: { x: 0, y: 0, width, height: Math.min(tall, 8190) }, themes: width === 390 ? ['light', 'dark'] : ['light'], settleMs: 1200 });
      }
      await lp.setViewportSize({ width: 1000, height: 844 });
      await lp.goto(new URL('privacy.html', t.env.srv.url).href);
      await t.shoot('privacy', { page: lp, fullPage: true, themes: ['light'] });
      if (Object.values(t.data.overflow).some((x) => x > 0)) throw new Error(`sideways scrolling: ${JSON.stringify(t.data.overflow)}`);
    } finally { await lp.close(); }
  });
}
