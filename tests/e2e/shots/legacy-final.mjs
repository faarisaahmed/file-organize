// v1 README set (was `screenshots.mjs --final`), moved unchanged into the runner (docs/V2-PLAN.md §10). Owner:
// W1-INFRA (W3-SHOWCASE adds the v2 `final` set). Strict: console errors, off-origin requests, a failed scene and a PNG
// of 400 KB or more fail the job. Light theme only. The landing page, text in a photo, said in a recording, on screen
// in a video, a code search with a language filter and a grid of photos and videos; then (never failing) every
// video's thumbnail and frame timed through the engine and the capability probe of the v2 browser-power research
// (probe.json in this set's folder).
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { probeCapabilities, videoRenders } from './_lib.mjs';

export const set = { name: 'legacy-final', needs: 'fixtures', viewport: { width: 1440, height: 900 }, scale: 1, themes: ['light'], strict: true };

// [file name, query, fixture to select | null]
const FINAL_SCENES = [
  ['final-1-web-text-in-photo', 'wifi password', 'photos/IMG_4821.jpg'],
  ['final-2-web-said-in-recording', 'spare key', 'audio/Kitchen memo.m4a'],
  ['final-3-web-on-screen-in-video', 'disk quota', 'video/Screen Recording 2024-06-02.mov'],
  ['final-4-web-code-search', 'lang:python berth allocation', 'code/harbour_master.py'],
  ['final-8-web-grid-photos-videos', 'type:photo,video', null],
];

export async function run(t) {
  const { page } = t;
  // the landing page (static, no service worker), in its own tab of the same context
  const lp = await t.newPage();
  await lp.goto(t.env.srv.url);
  await lp.locator('#open-web').waitFor({ timeout: 30000 });
  await lp.evaluate(() => document.fonts.ready);
  await t.shoot('final-0-landing', { page: lp });
  await lp.close();

  for (const [scene, q, rel] of FINAL_SCENES) {
    await t.search(q);
    await page.locator('#results-list [role="option"]').first().waitFor({ timeout: 15000 });
    if (rel) {
      const res = await t.runQuery(q);
      const hit = res.hits.find((h) => h.relPath === rel);
      if (!hit) throw new Error(`${q}: ${rel} not found`);
      await page.locator(`#hit-${hit.id}`).click();
      // preview: page render / frame / transcript (the media module replaces .pv-loading when it is done)
      await page.locator('.pv-loading').first().waitFor({ state: 'detached', timeout: 30000 }).catch(() => t.fail(scene, `${q}: preview still loading after 30 s`));
      await page.waitForTimeout(1500);
    }
    // thumbnails in view: wait until each has arrived (at most 30 s; a file that has none keeps its kind icon)
    await t.waitThumbs(1500);
    await t.shoot(scene);
  }

  // after the shots (so the UI renders its own): every video's thumbnail and a frame through the engine, timed
  try { t.data.videos = await videoRenders(page, t.log); } catch (e) { t.data.videos = { failed: String(e && e.message || e).slice(0, 300) }; }
  // capability probe for the v2 browser-power research (docs/v2-audit/web-power.md): never fails the job
  try {
    t.data.probe = await probeCapabilities(page);
    mkdirSync(t.dir, { recursive: true });
    writeFileSync(path.join(t.dir, 'probe.json'), JSON.stringify(t.data.probe, null, 1));
  } catch (e) { t.data.probe = { failed: String(e && e.message || e).slice(0, 300) }; }
}
