// Screenshot set `firstrun` (docs/V2-PLAN.md §3.5.11, §3.5.12, §11.2 W2-FIRSTRUN): the splash, the Welcome steps, Home
// during the first index (about 3 s and 15 s in), "All set" with the examples, Home after indexing (top and further
// down), the drop overlay, and Welcome and Home on a phone. Light and dark.
// Owner: W2-FIRSTRUN. CI only: gh workflow run ci.yml --ref main -f sets=firstrun -f shots_only=true
export const set = { name: 'firstrun', needs: 'fixtures', viewport: { width: 1440, height: 900 }, scale: 1 };

const PHONE = { width: 390, height: 844 };
const DESK = { width: 1440, height: 900 };

async function goHome(page) {
  await page.evaluate(() => globalThis.__sift.store.set({ popover: null, sheet: null, previewId: null }));
  await page.locator('.tb-brand, #view-sidebar .sb-row[data-key="home"]').first().click({ timeout: 5000 }).catch(() => {});
  await page.waitForTimeout(900);
}
const scrollMain = (page, y) => page.evaluate((top) => { document.querySelector('.app-main').scrollTop = top; }, y);

/** The Welcome sheet is open on step 1. */
export async function beforeIndex(t) {
  const { page } = t;
  await t.step('splash', async () => {
    await page.evaluate(() => {
      const s = document.getElementById('splash');
      s.hidden = false;
      document.getElementById('splash-text').textContent = 'Getting Sift ready for offline use. This happens once.';
      document.getElementById('app').hidden = true;
    });
    await t.shoot('splash', { settleMs: 900 });
  });
  await page.evaluate(() => { document.getElementById('splash').hidden = true; document.getElementById('app').hidden = false; });
  await t.step('welcome', async () => { await page.waitForTimeout(1200); await t.shoot('welcome-1-intro'); });
  await t.step('welcome-phone', async () => { await page.setViewportSize(PHONE); await t.shoot('phone-welcome'); });
  await page.setViewportSize(DESK);
  await page.waitForTimeout(300);
}

/** The folder was just dropped: steps 2 and 3, then Home while the index is running. */
export async function whileIndexing(t) {
  const { page } = t;
  const t0 = Date.now();
  const w = page.locator('.welcome-sheet');
  t.data.models = await page.evaluate(async () => (await globalThis.__sift.engine.listModels()).map(({ id, feature, bundle, role, state, bytes }) => ({ id, feature, bundle, role, state, bytes })));
  await t.step('welcome-2', async () => {
    await page.waitForFunction(() => ['2', '3'].includes((document.querySelector('.welcome-sheet') || { dataset: {} }).dataset.step), null, { timeout: 20000 });
    if (await w.getAttribute('data-step') === '2') {
      await t.shoot('welcome-2-understand');
      await w.getByRole('button', { name: 'Continue' }).click();
    } else t.data.step2 = 'skipped: one helper only';
  });
  await t.step('welcome-3', async () => { await page.waitForTimeout(700); await t.shoot('welcome-3-doing', { settleMs: 250 }); });
  await t.step('home-3s', async () => {
    const go = w.getByRole('button', { name: 'Start searching' });
    if (await go.isVisible().catch(() => false)) await go.click();
    await page.waitForTimeout(900);
    t.data.home3s = { ms: Date.now() - t0, phase: await page.locator('.home-first').getAttribute('data-phase') };
    await t.shoot('home-indexing-early', { settleMs: 250 });
  });
  await t.step('home-15s', async () => {
    await page.waitForTimeout(Math.max(0, 15000 - (Date.now() - t0)));
    t.data.home15s = { ms: Date.now() - t0, phase: await page.locator('.home-first').getAttribute('data-phase') };
    await t.shoot('home-indexing-later', { settleMs: 250 });
  });
}

/** Everything is read. */
export async function run(t) {
  const { page } = t;
  await t.step('all-set', async () => {
    // searches of the sets before this one count too, and the card leaves after five
    await page.evaluate(async () => { localStorage.setItem('sift.searches', '0'); await globalThis.__sift.engine.setSettings({ 'search.recent': [] }); });
    await goHome(page);
    await page.locator('.home-first[data-phase="done"]').waitFor({ timeout: 15000 });
    await page.waitForTimeout(3000);
    t.data.shelves = await page.locator('.home-shelf:visible').evaluateAll((els) => els.map((e) => [e.dataset.shelf, e.querySelectorAll('.hcard').length]));
    await t.shoot('all-set');
  });
  await t.step('home-lower', async () => { await scrollMain(page, 700); await t.shoot('home-after-lower'); await scrollMain(page, 1e6); await t.shoot('home-after-bottom'); await scrollMain(page, 0); });
  await t.step('drop-overlay', async () => {
    await page.evaluate(() => {
      const dt = new DataTransfer();
      dt.items.add(new File(['x'], 'x.txt'));
      globalThis.__dz = setInterval(() => document.body.dispatchEvent(new DragEvent('dragover', { dataTransfer: dt, bubbles: true, cancelable: true })), 300);
    });
    await page.waitForTimeout(500);
    await t.shoot('drop-overlay');
    await page.evaluate(() => clearInterval(globalThis.__dz));
    await page.waitForTimeout(1500);
  });
  await t.step('home-later', async () => {
    // a later session: no first-run card, the examples while there were fewer than five searches
    await page.evaluate(() => globalThis.__sift.store.set({ firstRun: null }));
    await t.shoot('home-later-session');
  });
  await t.step('phone-home', async () => {
    await page.setViewportSize(PHONE);
    await page.waitForTimeout(500);
    await t.shoot('phone-home');
    await scrollMain(page, 700);
    await t.shoot('phone-home-lower');
    await scrollMain(page, 0);
  });
  await page.setViewportSize(DESK);
}
