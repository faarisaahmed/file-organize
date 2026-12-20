// Grid tile thumbnails against the FakeEngine (docs/SPEC.md §3.5): video tiles show their frame with a play badge,
// or the video icon when no frame can be made (never a blank tile). Owner: P11.
import { test, expect } from 'playwright/test';
import { startServer, openApp } from '../lib.mjs';

let srv;
test.beforeAll(async () => { srv = await startServer(); });
test.afterAll(async () => { if (srv) await srv.close(); });

const search = async (page, text) => {
  // filters of an earlier query become pills: remove them first
  while (await page.locator('.qpill .qpill-x').count()) await page.locator('.qpill .qpill-x').first().click();
  await page.fill('#search-input', text);
  await page.press('#search-input', 'Enter');
};
const asGrid = async (page) => {
  const btn = page.locator('.res [data-layout="grid"]');
  if (await btn.getAttribute('aria-pressed') !== 'true') await btn.click();
  await expect(page.locator('#results-list .tile').first()).toBeVisible();
};

test('video tiles: the frame with a play badge; no frame -> the video icon, never a blank tile', async ({ page }) => {
  const app = await openApp(page, srv, { fake: { kind: 'mac' } });
  // id 25 (Movies/lecture.webm) gets no frame (an undecodable codec, a render timeout)
  await page.evaluate(() => {
    const e = __siftFake;
    const orig = e.thumbnailUrl.bind(e);
    e.thumbnailUrl = async (id, o) => (id === 25 ? null : orig(id, o));
  });
  await search(page, 'type:video');
  await asGrid(page);
  const withFrame = page.locator('#results-list #hit-11 .thumb-l');
  await expect(withFrame).toHaveClass(/has-img/);
  await expect(withFrame.locator('img')).toBeVisible();
  const badge = withFrame.locator('.thumb-play');
  await expect(badge).toBeVisible();
  await expect(badge.locator('use')).toHaveAttribute('href', '#i-play');
  // centred on the tile, drawn over the frame
  const [tb, bb] = [await withFrame.boundingBox(), await badge.boundingBox()];
  expect(Math.abs(tb.x + tb.width / 2 - (bb.x + bb.width / 2))).toBeLessThan(2);
  expect(Math.abs(tb.y + tb.height / 2 - (bb.y + bb.height / 2))).toBeLessThan(2);
  const noFrame = page.locator('#results-list #hit-25 .thumb-l');
  await expect(noFrame.locator('.thumb-icon use')).toHaveAttribute('href', '#i-video');
  await expect(noFrame.locator('.thumb-icon')).toBeVisible();
  await expect(noFrame.locator('img')).toHaveCount(0);
  // photos have no play badge
  await search(page, 'type:photos');
  await asGrid(page);
  await expect(page.locator('#results-list .tile .thumb-l.has-img').first()).toBeVisible();
  await expect(page.locator('#results-list .thumb-play')).toHaveCount(0);
  expect(app.errors).toEqual([]);
});
