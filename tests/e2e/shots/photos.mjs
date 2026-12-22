// Screenshot set `photos` (docs/V2-PLAN.md §10, §11.3 W2-PHOTOS): photo search over the fixture library plus the CC0 photos
// of tests/web/ml/fixtures/photos (added before the folder is dropped). Owner: W2-PHOTOS.
// CI only: gh workflow run ci.yml --ref main -f sets=photos -f shots_only=true
import { copyFileSync, mkdirSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const set = { name: 'photos', needs: 'fixtures', viewport: { width: 1440, height: 900 }, scale: 1 };

const CLIP = 'tinyclip-39m';
const PHOTOS = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../web/ml/fixtures/photos');
const SHOTS = [
  ['dog', 'dog on a beach', 'photos/IMG_2201.jpg'],
  ['sunset', 'tropical sunset', 'photos/IMG_2205.jpg'],
  ['receipt', 'shop receipt', 'photos/IMG_2203.jpg'],
];

const openHelpers = (t) => t.page.evaluate(() => globalThis.__sift.store.set({ sheet: 'helpers' }));

export async function beforeIndex(t) {
  mkdirSync(path.join(t.env.fxDir, 'photos'), { recursive: true });
  for (const f of readdirSync(PHOTOS).filter((n) => n.endsWith('.jpg'))) copyFileSync(path.join(PHOTOS, f), path.join(t.env.fxDir, 'photos', f));
}

export async function run(t) {
  const layout = async (name) => { const b = t.page.locator(`.res [data-layout="${name}"]`).first(); if (await b.count()) await b.click(); };
  const model = () => t.page.evaluate(async (id) => (await globalThis.__sift.engine.listModels()).find((m) => m.id === id), CLIP);
  await t.step('installed', async () => {
    if ((await model()).state !== 'ready') {                         // the Welcome switch was off
      await t.page.evaluate((id) => globalThis.__sift.engine.downloadModels([id]), CLIP);
      await t.waitIdle();
    }
    t.data.model = await model();
    t.data.labels = await t.page.evaluate(async () => {
      const e = globalThis.__sift.engine;
      const out = {};
      for (const h of (await e.search('type:photos', { limit: 50 })).hits) out[h.relPath] = ((await e.getFile(h.id)).labels || []).map((l) => `${l.label} ${l.confidence}`);
      return out;
    });
  });
  t.data.looks = [];
  for (const [name, q, file] of SHOTS) {
    await t.step(name, async () => {
      await t.closeAll();
      await t.search(q);
      await t.page.waitForTimeout(1200);
      const r = await t.runQuery(q);
      t.data.looks.push({ q, tier: r.tier, total: r.total, hits: r.hits.slice(0, 6).map((h) => ({ file: h.relPath, reason: h.reason })) });
      await layout('grid');
      await t.waitThumbs();
      await t.shoot(`${name}-grid`);
      await layout('list');
      await t.selectHit(q, file);
      await t.waitThumbs();
      await t.shoot(`${name}-inspector`);
    });
  }
  // the Helpers list while the model downloads: remove it, start again, take the picture, let it finish
  await t.step('helpers', async () => {
    await t.closeAll();
    await t.page.evaluate((id) => globalThis.__sift.engine.removeModel(id), CLIP);
    await openHelpers(t);
    await t.page.waitForTimeout(800);
    await t.shoot('helpers-offered');
    await t.page.evaluate((id) => globalThis.__sift.engine.downloadModels([id]), CLIP);
    for (let i = 0; i < 400; i++) {
      t.data.during = await model();
      if (t.data.during.state === 'ready' || t.data.during.received > 1e6) break;
      await t.page.waitForTimeout(25);
    }
    await t.shoot('helpers-downloading', { themes: ['light'], settleMs: 0 });
    await t.waitIdle();
    await t.closeAll();
  });
}
