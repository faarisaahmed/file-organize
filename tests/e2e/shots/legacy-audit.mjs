// v1 design-audit set (was audit/a-<nn>-<scene>-<theme>.png of `screenshots.mjs --final`), moved unchanged into the
// runner (docs/V2-PLAN.md §10). Owner: W1-INFRA. Light and dark. The Welcome sheet (before the drop), Home, the
// results/preview scenes, no results, More filters, a selection, the Settings, Activity and Shortcuts sheets and a
// narrow window. Never fails the job.
export const set = { name: 'legacy-audit', needs: 'fixtures', viewport: { width: 1440, height: 900 }, scale: 1, themes: ['light', 'dark'] };

// [scene, query | null, fixture to select | null]
const AUDIT_SCENES = [
  ['text-in-photo', 'wifi password', 'photos/IMG_4821.jpg'],
  ['said-in-recording', 'spare key', 'audio/Kitchen memo.m4a'],
  ['on-screen-in-video', 'disk quota', 'video/Screen Recording 2024-06-02.mov'],
  ['scanned-page', 'parking permit', 'scans/scan0012.pdf'],
  ['document-pdf', 'security deposit', 'docs/Lease agreement - Draft 2.pdf'],
  ['document-docx', 'zebracorn', 'docs/Untitled 3.docx'],
  ['code-symbol', 'lang:python berth allocation', 'code/harbour_master.py'],
  ['grid', 'type:photo,video', null],
];

/** Run fn, shoot (light + dark), then close dialogs; a failure is noted, never thrown. */
async function auditStep(t, name, fn, keepOpen = false) {
  await t.step(name, async () => { await fn(); await t.shoot(name); });
  if (!keepOpen) await t.escapeDialogs(3);
}

// the Welcome sheet stays open for the drop
export async function beforeIndex(t) {
  await auditStep(t, 'welcome', async () => { await t.page.waitForTimeout(500); }, true);
}

export async function run(t) {
  const { page } = t;
  const firstRow = () => page.locator('#results-list [role="option"]').first().waitFor({ timeout: 15000 });
  await auditStep(t, 'home', async () => { await page.locator('.tb-brand').click(); await page.waitForTimeout(1500); });
  for (const [scene, q, rel] of AUDIT_SCENES) {
    await auditStep(t, scene, async () => {
      await t.search(q);
      await firstRow();
      if (rel) await t.selectHit(q, rel);
      await t.waitThumbs();
    });
  }
  await auditStep(t, 'no-results', async () => { await t.search('qwxzv nothing like this'); await page.waitForTimeout(2000); });
  await auditStep(t, 'more-filters', async () => {
    await t.search('harbour');
    await firstRow();
    await page.locator('.chip-more').click();
    await page.locator('.p11-pop.mf').waitFor({ timeout: 5000 });
    await page.waitForTimeout(500);
  });
  await auditStep(t, 'selection', async () => {
    await t.search('type:document,pdf');
    await firstRow();
    const rows = page.locator('#results-list [role="option"]');
    await rows.nth(0).click();
    await rows.nth(2).click({ modifiers: ['Shift'] });
    await t.waitThumbs();
  });
  await page.keyboard.press('Escape');
  for (const sheet of ['settings', 'activity', 'shortcuts']) {
    await auditStep(t, `sheet-${sheet}`, async () => {
      await page.evaluate((s) => globalThis.__sift.store.set({ popover: null, sheet: s, sheetArgs: {} }), sheet);
      await page.waitForTimeout(1200);
    });
  }
  await auditStep(t, 'narrow-900', async () => {
    await t.setViewport(900, 800);
    await t.search('wifi password');
    await firstRow();
    await t.waitThumbs();
  });
  await t.setViewport(1440, 900);
}
