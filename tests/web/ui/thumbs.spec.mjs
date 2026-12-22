// Grid tile thumbnails against the FakeEngine (docs/V2-PLAN.md §3.5.7): video tiles show their frame with a duration
// badge (no play disc), or the video kind tile when no frame can be made (never a blank tile); text-heavy pictures (screenshots, documents,
// cards) fit inside the tile, photos fill it (site/app/ui/thumbfit.js). Owner: W2-RESULTS (was P11).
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
  const btn = page.locator('#results-tools [data-layout="grid"]');
  if (await btn.getAttribute('aria-pressed') !== 'true') await btn.click();
  await expect(page.locator('#results-list .tile').first()).toBeVisible();
};

test('video tiles: the frame with a duration badge; no frame -> the video tile, never a blank one', async ({ page }) => {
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
  const badge = page.locator('#results-list #hit-11 .thumb-dur');
  await expect(badge).toHaveText('0:42');
  await expect(badge.locator('use')).toHaveAttribute('href', '#i-play');
  await expect(page.locator('#results-list .thumb-play')).toHaveCount(0);
  // in the bottom right corner, drawn over the frame
  const [tb, bb] = [await withFrame.boundingBox(), await badge.boundingBox()];
  expect(Math.abs(tb.x + tb.width - 8 - (bb.x + bb.width))).toBeLessThan(2);
  expect(Math.abs(tb.y + tb.height - 8 - (bb.y + bb.height))).toBeLessThan(2);
  const noFrame = page.locator('#results-list #hit-25 .thumb-l');
  await expect(noFrame.locator('.kind-tile use')).toHaveAttribute('href', '#i-video');
  await expect(noFrame.locator('.kind-tile')).toBeVisible();
  await expect(page.locator('#results-list #hit-25 .thumb-dur')).toHaveText('1:00:00');
  await expect(noFrame.locator('img')).toHaveCount(0);
  // photos have no badge
  await search(page, 'type:photos');
  await asGrid(page);
  await expect(page.locator('#results-list .tile .thumb-l.has-img').first()).toBeVisible();
  await expect(page.locator('#results-list .thumb-dur')).toHaveCount(0);
  expect(app.errors).toEqual([]);
});

test('text-heavy pictures fit inside the tile (contain), photos fill it (cover)', async ({ page }) => {
  const app = await openApp(page, srv, { fake: { kind: 'mac' } });
  await page.evaluate(() => {
    // 4:3 thumbnails like a camera's: id 2 is a photo of a card (plain paper, a line of text running close to the
    // left and right edges), id 3 a photo (sky over sea, varied edges); id 1 is a screenshot by name
    const draw = (paint) => { const c = document.createElement('canvas'); c.width = 256; c.height = 192; paint(c.getContext('2d')); return c.toDataURL('image/png'); };
    const card = draw((g) => {
      g.fillStyle = '#ecece6'; g.fillRect(0, 0, 256, 192);
      g.fillStyle = '#111'; g.font = 'bold 18px sans-serif'; g.fillText('WiFi: lighthouse4821', 26, 90); g.font = '13px sans-serif'; g.fillText('Network: Harbour-5G', 26, 112);
    });
    const photo = draw((g) => {
      const sky = g.createLinearGradient(0, 0, 0, 192); sky.addColorStop(0, '#f7a35c'); sky.addColorStop(0.55, '#c05a7a'); sky.addColorStop(1, '#1d3c6e');
      g.fillStyle = sky; g.fillRect(0, 0, 256, 192);
      for (let i = 0; i < 400; i++) { g.fillStyle = `hsl(${(i * 47) % 360},60%,${30 + (i % 40)}%)`; g.fillRect((i * 37) % 256, 120 + (i * 13) % 72, 6, 3); }
    });
    const e = __siftFake;
    const orig = e.thumbnailUrl.bind(e);
    e.thumbnailUrl = async (id, o) => (id === 2 ? card : id === 3 ? photo : orig(id, o));
  });
  await search(page, 'type:photos');
  await asGrid(page);
  // retried: the grid may still replace a tile while it settles, and a detached <img> has no computed style
  const fitIs = (id, v) => expect(page.locator(`#results-list #hit-${id} .thumb-l.has-img img`)).toHaveCSS('object-fit', v);
  await expect(page.locator('#results-list #hit-2 .thumb-l.has-img img')).toBeVisible();
  await expect(page.locator('#results-list #hit-3 .thumb-l.has-img img')).toBeVisible();
  await fitIs(2, 'contain');
  await expect(page.locator('#results-list #hit-2 .thumb-l')).toHaveClass(/fit-contain/);
  await fitIs(3, 'cover');
  await expect(page.locator('#results-list #hit-3 .thumb-l')).not.toHaveClass(/fit-contain/);
  // the contained picture is whole: its drawn width fits the tile (no text cut at the left and right edges)
  const box = await page.locator('#results-list #hit-2 .thumb-l').boundingBox();
  const drawn = await page.locator('#results-list #hit-2 .thumb-l img').evaluate((img) => {
    const r = img.getBoundingClientRect(); const cs = getComputedStyle(img);
    const w = r.width - parseFloat(cs.paddingLeft) - parseFloat(cs.paddingRight); const hgt = r.height - parseFloat(cs.paddingTop) - parseFloat(cs.paddingBottom);
    const scale = Math.min(w / img.naturalWidth, hgt / img.naturalHeight);
    return img.naturalWidth * scale;
  });
  expect(drawn).toBeLessThanOrEqual(box.width);
  // a screenshot (by name) fits inside as well
  await search(page, 'is:screenshot');
  await asGrid(page);
  await expect(page.locator('#results-list #hit-1 .thumb-l')).toHaveClass(/fit-contain/);
  await fitIs(1, 'contain');
  expect(app.errors).toEqual([]);
});

