// Screenshot set `preview` (docs/V2-PLAN.md §3.5.8, §3.5.9, §10): the inspector for every kind of match over the
// real fixture library, a selection of several files, and Quick Look. Light and dark.
// Owner: W2-PREVIEW. CI only: gh workflow run ci.yml --ref main -f sets=preview -f shots_only=true
export const set = { name: 'preview', needs: 'fixtures', viewport: { width: 1440, height: 900 }, scale: 1 };

const SCENES = [
  ['text-in-photo', 'wifi password', 'photos/IMG_4821.jpg', '.pv-box'],
  ['screenshot', 'quota exceeded', 'Screenshots/Screenshot 2024-05-01 at 10.00.00.png', '.pv-box'],
  ['said-in-recording', 'spare key', 'audio/Kitchen memo.m4a', '.pv-tick'],
  ['on-screen-in-video', 'disk quota', 'video/Screen Recording 2024-06-02.mov', '.pv-moment img[src]'],
  ['scanned-page', 'total vat', 'scans/scan0007.pdf', '.pv-box'],
  ['pdf-hit-boxes', 'security deposit', 'docs/Lease agreement - Draft 2.pdf', '.pv-box'],
  ['code', 'parse invoice', 'code/parse_invoice.py', '.pv-code mark'],
  ['docx', 'harbour planning', 'docs/Untitled 3.docx', '.pv-read-text mark'],
  ['deck', 'type:presentation', 'docs/deck.pptx', '.pv-about'],
];

export async function run(t) {
  const { page } = t;
  /** Type the query, then click the file's row (selectHit only looks the file up). */
  const pick = async (q, rel) => {
    await t.search(q);
    await page.locator('#results-list [role=option]').first().waitFor({ timeout: 15000 });
    await page.waitForTimeout(500);
    return t.selectHit(q, rel);
  };
  const ready = async (sel) => {
    await page.locator(sel).first().waitFor({ timeout: 15000 }).catch(() => t.fail && t.fail('preview', `${sel} did not appear`));
    await page.waitForTimeout(700);
  };
  for (const [name, q, rel, sel] of SCENES) {
    await t.step(name, async () => {
      await t.closeAll();
      await pick(q, rel);
      await ready(`#view-preview ${sel}`);
      await t.shoot(name);
    });
  }

  await t.step('facts-below', async () => {
    await t.closeAll();
    await pick('wifi password', 'photos/IMG_4821.jpg');
    await page.evaluate(() => { const p = document.querySelector('#view-preview'); const d = p.querySelector('.pv-alltext'); if (d) d.open = true; });
    await page.waitForTimeout(500);
    await page.evaluate(() => { const p = document.querySelector('#view-preview'); p.scrollTop = p.scrollHeight; });
    await t.shoot('facts-and-all-text', { themes: ['light'] });
  });

  await t.step('multi-selection', async () => {
    await t.closeAll();
    await t.search('type:documents');
    await page.locator('#results-list [role=option]').nth(3).waitFor({ timeout: 15000 });
    const rows = page.locator('#results-list [role=option]');
    await rows.nth(0).click();
    await rows.nth(1).click({ modifiers: ['ControlOrMeta'] });
    await rows.nth(3).click({ modifiers: ['ControlOrMeta'] });
    await ready('#view-preview .pv-multi');
    await page.waitForTimeout(1500);
    await t.shoot('multi-selection');
  });
  await t.step('multi-photos', async () => {
    await t.closeAll();
    await t.search('type:photos');
    const rows = page.locator('#results-list [role=option]');
    await rows.nth(3).waitFor({ timeout: 15000 });
    await rows.nth(0).click();
    await rows.nth(1).click({ modifiers: ['ControlOrMeta'] });
    await rows.nth(2).click({ modifiers: ['ControlOrMeta'] });
    await ready('#view-preview .pv-stack img');
    await t.shoot('multi-photos');
  });

  for (const [name, q, rel, sel] of [
    ['quicklook-photo', 'wifi password', 'photos/IMG_4821.jpg', '.pv-box'],
    ['quicklook-pdf', 'security deposit', 'docs/Lease agreement - Draft 2.pdf', '.pv-box'],
    ['quicklook-code', 'parse invoice', 'code/parse_invoice.py', '.pv-code'],
    ['quicklook-audio', 'spare key', 'audio/Kitchen memo.m4a', '.pv-tick'],
    ['quicklook-deck', 'type:presentation', 'docs/deck.pptx', '.pv-slide'],
    ['quicklook-video', 'disk quota', 'video/Screen Recording 2024-06-02.mov', 'video'],
  ]) {
    await t.step(name, async () => {
      await t.closeAll();
      await pick(q, rel);
      await page.keyboard.press('Space');
      await ready(`#view-quicklook ${sel}`);
      await t.shoot(name, /photo|pdf/.test(name) ? {} : { themes: ['light'] });
      await page.keyboard.press('Escape');
      await page.waitForTimeout(300);
    });
  }

  await t.step('narrow', async () => {
    await t.setViewport(820, 900);
    await t.closeAll();
    await pick('spare key', 'audio/Kitchen memo.m4a');
    await t.shoot('narrow-slide-over', { themes: ['light'] });
    await t.closeAll();
    await t.setViewport(1440, 900);
  });
}
