// Screenshot set `final` (docs/V2-PLAN.md §10, §11.4 W3-SHOWCASE): the README pictures. The real browser engine over the
// generated fixture files plus the CC0 photos of tests/web/ml/fixtures/photos, light theme. Replaces legacy-final (kept for
// before/after). Strict: console errors, off-origin requests, a failed scene and a PNG of 400 KB or more fail the job.
// Owner: W3-SHOWCASE. CI only: gh workflow run ci.yml --ref main -f sets=landing,final -f shots_only=true
import { copyFileSync, mkdirSync, readdirSync, rmSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const set = { name: 'final', needs: 'fixtures', viewport: { width: 1280, height: 800 }, scale: 1, themes: ['light'], strict: true };

const PHOTOS = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../web/ml/fixtures/photos');

// [picture, query, file to preview]
const SCENES = [
  ['text-in-photo', 'wifi password', 'photos/IMG_4821.jpg'],
  ['said-in-recording', 'spare key', 'audio/Kitchen memo.m4a'],
  ['on-screen-in-video', 'disk quota', 'video/Screen Recording 2024-06-02.mov'],
  ['code-search', 'lang:python berth allocation', 'code/harbour_master.py'],
  ['meaning-search', 'rental contract', 'docs/Lease agreement - Draft 2.pdf'],
  // no file and no label has these words, so only the picture can answer
  ['photo-search', 'dalmatian by the sea', 'photos/IMG_2201.jpg'],
];
// Files that are broken on purpose (tools/make_fixtures.py): tests need them, the README does not.
const BROKEN = ['photos/IMG_7731.jpg', 'docs/Annual report 2023.pdf', 'docs/Contract final.docx'];
// The mountains: Tesseract reads letters in the snow and they become its title.
const LEAVE_OUT = ['IMG_2204.jpg'];
/** Other sets of the same run share the folder and may picture the broken files. */
const alone = () => {
  const i = process.argv.findIndex((a) => a === '--sets' || a.startsWith('--sets='));
  const sets = i < 0 ? 'all' : process.argv[i].includes('=') ? process.argv[i].slice(7) : process.argv[i + 1] || 'all';
  return sets.split(',').map((x) => x.trim()).filter(Boolean).every((n) => ['final', 'landing'].includes(n));
};

const RENAMES = ['photos/IMG_4821.jpg', 'docs/Untitled 3.docx', 'Screenshots/Screenshot 2024-07-09 at 16.42.10.png', 'video/Screen Recording 2024-06-02.mov',
  'audio/New Recording 12.m4a', 'photos/IMG_2205.jpg'];

export async function beforeIndex(t) {
  mkdirSync(path.join(t.env.fxDir, 'photos'), { recursive: true });
  for (const f of readdirSync(PHOTOS).filter((n) => n.endsWith('.jpg') && !LEAVE_OUT.includes(n))) copyFileSync(path.join(PHOTOS, f), path.join(t.env.fxDir, 'photos', f));
  if (alone()) for (const rel of BROKEN) rmSync(path.join(t.env.fxDir, rel), { force: true });
}

/** The preview starts two seconds before the match, which is an empty picture here: click the line, then pause on it. */
async function showMoment(page) {
  await page.locator('.view-preview .pv-seg.hit').first().click();
  await page.waitForFunction(() => { const v = document.querySelector('.view-preview video'); return v && v.currentTime > 10.3 && !v.seeking; }, null, { timeout: 15000 }).catch(async (e) => {
    // say why: paused, stalled (readyState, networkState) or gone
    const s = await page.evaluate(() => { const v = document.querySelector('.view-preview video'); return v && { t: v.currentTime, paused: v.paused, seeking: v.seeking, ready: v.readyState, net: v.networkState, error: v.error && v.error.message, hidden: document.hidden }; });
    throw new Error(`the film did not play: ${JSON.stringify(s)} (${String(e.message).slice(0, 60)})`);
  });
  await page.evaluate(() => { document.querySelector('.view-preview video').pause(); document.activeElement.blur(); });
  await page.mouse.move(2, 798);
}

export async function run(t) {
  const { page } = t;
  await t.step('home', async () => {
    await t.closeAll();
    await page.locator('#view-sidebar .sb-row[data-key="home"]').click();
    await page.evaluate(() => document.activeElement.blur());
    await page.waitForTimeout(3000);
    await t.shoot('home');
  });
  for (const [name, q, rel] of SCENES) {
    await t.step(name, async () => {
      await t.closeAll();
      await t.search(q);
      await page.locator('#results-list [role="option"]').first().waitFor({ timeout: 15000 });
      await page.waitForTimeout(800);
      const res = await t.runQuery(q);
      const hit = res.hits.find((h) => h.relPath === rel);
      if (!hit) throw new Error(`${q}: ${rel} not found`);
      await page.evaluate((id) => { document.activeElement.blur(); globalThis.__sift.store.set({ previewId: id, palette: false }); }, hit.id);
      await page.locator('.pv-loading').first().waitFor({ state: 'detached', timeout: 30000 });
      if (name === 'on-screen-in-video') await showMoment(page);
      await t.waitThumbs(1500);
      t.data.searches = { ...t.data.searches, [q]: { tier: res.tier, total: res.total, first: res.hits.slice(0, 4).map((h) => [h.relPath, h.reason && h.reason.kind]) } };
      if (alone() && res.tier === 'closest') throw new Error(`${q}: only closest matches, not a picture for the README`);
      await t.shoot(name);
    });
  }
  await t.step('readable-names', async () => {
    await t.closeAll();
    await t.search('is:unnamed');                       // the sheet takes the kind of each file from the results
    await page.locator('#results-list [role="option"]').first().waitFor({ timeout: 15000 });
    const hits = (await t.runQuery('is:unnamed', { limit: 100 })).hits;
    const ids = RENAMES.map((rel) => hits.find((h) => h.relPath === rel)).filter(Boolean).map((h) => h.id);
    if (ids.length < 4) throw new Error(`only ${ids.length} of the unclear names found: ${hits.map((h) => h.relPath).join(', ')}`);
    await page.evaluate(async (list) => { const a = await import(new URL('ui/actions.js', document.baseURI).href); await a.rename(list); }, ids);
    await page.locator('.organize-sheet .plan-row').first().waitFor({ timeout: 20000 });
    await page.locator('.organize-sheet .plan-tick').click();          // the sheet opens with nothing ticked
    await page.evaluate(() => document.activeElement.blur());
    await page.waitForTimeout(1500);
    await t.shoot('readable-names');
  });
}
