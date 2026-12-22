// Screenshot set `meaning` (docs/V2-PLAN.md §10, §11.3 W2-MEANING): searches that share no word with the file they find,
// over the real fixture library, with the inspector open on a "Similar meaning" hit. Owner: W2-MEANING.
// CI only: gh workflow run ci.yml --ref main -f sets=meaning -f shots_only=true
export const set = { name: 'meaning', needs: 'fixtures', viewport: { width: 1440, height: 900 }, scale: 1 };

const SHOTS = [
  ['lease', 'rental contract', 'docs/Lease agreement - Draft 2.pdf'],
  ['ferry', 'boat schedule', 'photos/IMG_5520.heic'],
];

export async function run(t) {
  t.data.meaning = [];
  for (const [name, q, file] of SHOTS) {
    await t.step(name, async () => {
      await t.closeAll();
      await t.search(q);
      await t.page.waitForTimeout(1200);
      const r = await t.runQuery(q);
      t.data.meaning.push({ q, tier: r.tier, total: r.total, hits: r.hits.slice(0, 6).map((h) => ({ file: h.relPath, reason: h.reason })) });
      await t.selectHit(q, file);
      await t.waitThumbs();
      await t.shoot(`${name}-results`);
    });
  }
}
