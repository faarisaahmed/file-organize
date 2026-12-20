// v1 first-impression set (was audit/delight-<nn>-<name>-<theme>.png of `screenshots.mjs --final`), moved unchanged
// into the runner (docs/V2-PLAN.md §10). Owner: W1-INFRA. The whole landing page (light, dark, a 390 px phone) and the
// sample library (?demo): Home, the example searches, labels, a grid, badly named files, "Give readable names" and a
// phone window. Never fails the job.
export const set = { name: 'legacy-delight', needs: 'demo', viewport: { width: 1440, height: 900 }, scale: 1, themes: ['light'] };

export async function run(t) {
  const dp = t.page;
  const snap = (name, { theme = 'light', full = false } = {}) => t.shoot(name, { themes: [theme], fullPage: full });
  const step = async (name, fn) => {
    await t.step(name, fn);
    await t.escapeDialogs(3);
  };
  const dsearch = async (q) => {
    await t.search(q);
    await dp.locator('#results-list [role="option"]').first().waitFor({ timeout: 15000 });
    await dp.waitForTimeout(800);
  };
  const openFirst = async () => {
    await dp.locator('#results-list [role="option"]').first().click();
    await dp.locator('.pv-loading').first().waitFor({ state: 'detached', timeout: 20000 }).catch(() => {});
    await dp.waitForTimeout(1500);
  };
  const home = async () => { await dp.locator('.tb-brand').click(); await dp.waitForTimeout(1200); };
  await step('landing', async () => {
    await dp.goto(t.env.srv.url);
    await dp.locator('#open-web').waitFor({ timeout: 30000 });
    await dp.evaluate(() => document.fonts.ready);
    await snap('landing-full', { full: true });
    await snap('landing-full', { theme: 'dark', full: true });
    await t.setViewport(390, 844);
    await snap('landing-phone', { full: true });
    await t.setViewport(1440, 900);
  });
  await step('demo-open', async () => {
    await dp.goto(t.env.srv.appUrl + '?demo');
    await dp.waitForFunction(() => globalThis.__sift && globalThis.__sift.ready === true, null, { timeout: 60000 });
    await dp.waitForTimeout(2500);
    await snap('demo-first-paint');
    await snap('demo-home', { theme: 'dark' });
    await snap('demo-home-scrolled', { full: true });
  });
  for (const [name, q] of [['demo-text-in-photo', 'wifi password'], ['demo-said', '"blue drawer"'],
    ['demo-video-text', 'quota exceeded'], ['demo-code', 'parse_invoice'], ['demo-photo-labels', 'dog beach']]) {
    await step(name, async () => { await dsearch(q); await openFirst(); await snap(name); });
  }
  await step('demo-grid', async () => {
    await dsearch('type:photo');
    await dp.locator('.seg-btn[data-layout="grid"]').click();
    await dp.waitForTimeout(2000);
    await snap('demo-grid');
    await dp.locator('.seg-btn[data-layout="list"]').click();
  });
  await step('demo-unnamed', async () => { await dsearch('is:unnamed'); await snap('demo-unnamed'); });
  await step('demo-rename', async () => {
    await home();
    await dp.locator('.home-rename').click();
    await dp.locator('[role="dialog"]').first().waitFor({ timeout: 15000 });
    await dp.waitForTimeout(1500);
    await snap('demo-give-readable-names');
  });
  await step('demo-phone', async () => {
    await home();
    await t.setViewport(390, 844);
    await dp.waitForTimeout(800);
    await snap('demo-phone-home');
    await dsearch('wifi password');
    await openFirst();
    await snap('demo-phone-preview');
    await t.setViewport(1440, 900);
  });
}
