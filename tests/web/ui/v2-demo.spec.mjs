// W3-SHOWCASE (docs/V2-PLAN.md §4.1 B2-B4, §11.4): the sample library (?demo) on the real DemoEngine: the toolbar chip and
// the placeholder examples, a full sidebar, readable names, no failed file, the video with frame and timeline, meaning
// and "Looks like" reasons.
import { test, expect } from 'playwright/test';
import { startServer, open } from './sheets-util.mjs';
import { placeholders, PLACEHOLDER } from '../../../site/app/ui/views/topbar.js';
import { DEMO_QUERIES } from '../../../site/app/engine/demo-engine.js';

let srv;
test.beforeAll(async () => { srv = await startServer(); });
test.afterAll(async () => { await srv.close(); });

const demo = (page) => open(page, srv, {}, { engine: 'demo', query: 'demo' });
const search = async (page, q) => {
  await page.fill('#search-input', q);
  await page.press('#search-input', 'Enter');
  await page.locator('#results-list [role="option"]').first().waitFor();
};

test('placeholders: the sample library suggests its own searches, a real library stays as it was', () => {
  expect(placeholders({ examples: [{ query: 'tax' }] }, DEMO_QUERIES)).toEqual(DEMO_QUERIES.map((q) => `Try ${q}`));
  expect(placeholders({ examples: [{ query: 'tax' }] })).toEqual([PLACEHOLDER, 'Try tax']);
  expect(placeholders(null)).toEqual([PLACEHOLDER]);
});

test('the chip names the sample library and leads to the real app; no banner; the status is quiet', async ({ page }) => {
  const app = await demo(page);
  const chip = page.locator('.tb-demo');
  await expect(chip).toBeVisible();
  await expect(chip).toHaveText(/Sample library ·\s*Use my own files/);
  expect(await chip.evaluate((a) => [new URL(a.href).pathname.endsWith('/app/'), new URL(a.href).search])).toEqual([true, '']);
  await expect(page.locator('#demo-banner')).toHaveCount(0);
  await expect(page.locator('#search-input')).toHaveAttribute('placeholder', `Try ${DEMO_QUERIES[0]}`);
  await expect(page.locator('#status-pill')).not.toContainText(/couldn't be read|download/i);
  // the search field keeps its place in the middle and the row does not overflow
  const box = await page.evaluate(() => { const b = document.querySelector('.tb'); return b.scrollWidth - b.clientWidth; });
  expect(box).toBeLessThanOrEqual(1);
  expect(app.errors).toEqual([]);
});

test('narrow windows: a shorter chip, and on a phone the way out is in the ⋯ menu', async ({ page }) => {
  await demo(page);
  await page.setViewportSize({ width: 1000, height: 800 });
  await expect(page.locator('.tb-demo')).toHaveText(/Use my own files/);
  await expect(page.locator('.tb-demo-name')).toBeHidden();
  await page.setViewportSize({ width: 390, height: 800 });
  await expect(page.locator('.tb-demo')).toBeHidden();
  await page.locator('.tb-more').click();
  await expect(page.getByRole('menuitem', { name: 'Use my own files' })).toBeVisible();
  await page.getByRole('menuitem', { name: 'Use my own files' }).click();
  await page.waitForURL((u) => u.pathname.endsWith('/app/') && !u.search);
});

test('the sidebar is full: counts for every type, languages, tags, saved searches with something new', async ({ page }) => {
  await demo(page);
  const side = page.locator('#view-sidebar');
  for (const name of ['Photos', 'Videos', 'Audio', 'Documents', 'Code']) {
    await expect(side.locator('.sb-row', { hasText: name }).first()).toContainText(/\d/);
  }
  await expect(side).toContainText('Tax receipts');
  await expect(side).toContainText('holiday 2026');
  await expect(side).toContainText('Screenshots');
});

test('Home never asks for renames; "Suggest names" from the palette, all ticked, applies and Undo puts the names back', async ({ page }) => {
  const app = await demo(page);
  await expect(page.locator('.home')).not.toContainText(/unclear name|Name them for me|Names Sift fixed/);
  await page.evaluate(async () => {
    const a = await import(new URL('ui/actions.js', document.baseURI).href);
    const r = await __sift.engine.search('is:unnamed', { mode: 'submit', limit: 50 });
    await a.rename(r.hits.map((x) => x.id));
  });
  const sheet = page.locator('.organize-sheet');
  await expect(sheet).toBeVisible();
  const primary = sheet.locator('[data-primary]');
  await sheet.getByRole('button', { name: 'Tick all' }).click();
  await expect(primary).toHaveText(/^Rename \d+ files$/);
  const n = Number((await primary.textContent()).replace(/\D/g, ''));
  expect(n).toBeGreaterThan(0);
  await expect(sheet.locator('.plan-row')).toHaveCount(n);
  await expect(sheet.locator('.plan-row', { hasText: 'IMG_4821.jpg' }).locator('.name-input')).toHaveValue(/Guest Wi-Fi card on the fridge\.jpg$/);
  await primary.click();
  const toast = page.locator('.toast', { hasText: `Renamed ${n} files` });
  await expect(toast).toBeVisible({ timeout: 15000 });
  expect(await page.evaluate(async () => (await __sift.engine.listBatches())[0].title)).toBe(`Rename ${n} sample files`);
  await toast.getByRole('button', { name: 'Undo' }).click();
  await expect.poll(() => page.evaluate(async () => (await __sift.engine.getFile(1)).name), { timeout: 15000 }).toBe('IMG_4821.jpg');
  expect(app.errors).toEqual([]);
});

test('the video shows its frame and a timeline, never "can\'t play"', async ({ page }) => {
  const app = await demo(page);
  await search(page, 'quota exceeded');
  await page.locator('#results-list [role="option"]').first().click();
  const pane = page.locator('.view-preview');
  await expect(pane.locator('.pv-still')).toBeVisible();
  await expect(pane.locator('.pv-moment').first()).toBeVisible();
  await expect(pane).toContainText('Error: storage quota exceeded');
  await expect(pane).toContainText('And there it fails, storage quota exceeded.');
  await expect(pane).not.toContainText(/can.t play/i);
  expect(app.errors).toEqual([]);
});

test('meaning and photo search explain themselves', async ({ page }) => {
  await demo(page);
  await search(page, 'what I pay for power');
  await expect(page.locator('#results-list [role="option"]').first()).toContainText('Similar meaning');
  await search(page, 'puppy by the ocean');
  await expect(page.locator('#results-list [role="option"]').first()).toContainText('Looks like');
});
