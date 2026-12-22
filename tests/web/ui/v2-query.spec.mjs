// W3-QUERY browser tests (docs/V2-PLAN.md): natural phrases as chips in the search field, read by the real core parser
// (engine/core/query.js) on top of the FakeEngine, which knows only a few phrases of its own: they render, they keep the
// words that were typed around them, and removing one puts its words back in quotes, where they are plain text.
import { test, expect } from 'playwright/test';
import { startServer, openApp } from '../lib.mjs';

let srv;
test.beforeAll(async () => { srv = await startServer(); });
test.afterAll(async () => { if (srv) await srv.close(); });

/** The chips, scope and free words of every search come from core/query.js, with the clock of the vectors. */
async function boot(page) {
  const app = await openApp(page, srv, { fake: { kind: 'mac' } });
  await page.evaluate(async () => {
    const at = (p) => new URL(p, document.baseURI).href;
    const { build } = await import(at('engine/core/query.js'));
    const json = async (n) => (await fetch(at(`shared/${n}.json`))).json();
    const shared = { constants: await json('constants'), filetypes: await json('filetypes'), languages: await json('languages'), labels: await json('labels') };
    const e = __siftFake;
    const search = e.search.bind(e);
    window.__q = [];
    e.search = async (q, opts = {}) => {
      if ((opts.channel || 'main') === 'main') window.__q.push([q, opts]);
      const r = await search(q, opts);
      const cq = build(q, { now: 1797700000, prefixLast: opts.mode === 'typing', shared });
      return { ...r, chips: cq.toJSON().chips, scope: cq.scope, terms: cq.terms };
    };
  });
  return app;
}
const search = async (page, text) => {
  await page.fill('#search-input', text);
  await page.press('#search-input', 'Enter');
};
const lastQ = (page) => page.evaluate(() => window.__q.at(-1) && window.__q.at(-1)[0]);
const labels = (page) => page.locator('.qpill .qpill-label');

for (const [q, want] of [
  ['pdfs from march', ['PDFs', 'March 2026']],
  ['big videos last summer', ['Big videos', 'Last summer']],
  ['screenshots older than 6 months', ['Screenshots', 'Older than 6 months']],
]) {
  test(`"${q}" becomes ${want.length} chips and leaves the field empty`, async ({ page }) => {
    const app = await boot(page);
    await search(page, q);
    await expect(labels(page)).toHaveText(want);
    await expect(page.locator('.qpill.natural')).toHaveCount(want.length);
    await expect(page.locator('#search-input')).toHaveValue('');
    expect(await page.evaluate(() => __sift.store.get('q'))).toBe(q);
    expect(app.requests.external()).toEqual([]);
    expect(app.errors).toEqual([]);
  });
}

test('words around the chips stay in the field; a removed chip comes back as quoted text and stays text', async ({ page }) => {
  const app = await boot(page);
  await search(page, 'harbour pdfs from march');
  await expect(labels(page)).toHaveText(['PDFs', 'March 2026']);
  await expect(page.locator('#search-input')).toHaveValue('harbour');
  await page.locator('.qpill', { hasText: 'March 2026' }).locator('.qpill-x').click();
  await expect(labels(page)).toHaveText(['PDFs']);
  await expect(page.locator('#search-input')).toHaveValue('harbour "from march"');
  await expect.poll(() => lastQ(page)).toBe('pdfs harbour "from march"');
  await page.locator('.qpill .qpill-x').click();
  await expect(page.locator('.qpill')).toHaveCount(0);
  await expect(page.locator('#search-input')).toHaveValue('harbour "from march" "pdfs"');
  await expect.poll(() => lastQ(page)).toBe('harbour "from march" "pdfs"');
  // searching the same text again does not bring the chips back
  await page.press('#search-input', 'Enter');
  await expect.poll(() => page.evaluate(() => window.__q.length)).toBeGreaterThan(3);
  await expect(page.locator('.qpill')).toHaveCount(0);
  expect(app.errors).toEqual([]);
});

test('names and idioms that only look like phrases stay plain words', async ({ page }) => {
  const app = await boot(page);
  for (const q of ['march madness', 'summer camp notes', 'in 2023 report.docx']) {
    await search(page, q);
    await expect.poll(() => lastQ(page)).toBe(q);
    await expect(page.locator('.qpill')).toHaveCount(0);
    await expect(page.locator('#search-input')).toHaveValue(q);
  }
  expect(app.errors).toEqual([]);
});

for (const q of ['in 2023 report.docx', 'harbour in 2023 report.docx', 'march madness', 'summer camp notes']) {
  test(`"${q}" typed key by key ends as plain words`, async ({ page }) => {
    const app = await boot(page);
    await page.focus('#search-input');
    // slow enough for a search, and with it a chip, at the space after a phrase
    for (const word of q.split(/(?<= )/)) {
      await page.keyboard.type(word, { delay: 30 });
      if (word === '2023 ') await expect(labels(page)).toHaveText(['2023']);
    }
    await expect(page.locator('.qpill')).toHaveCount(0);
    await expect(page.locator('#search-input')).toHaveValue(q);
    expect(await page.evaluate(() => document.getElementById('search-input').selectionStart)).toBe(q.length);
    await page.press('#search-input', 'Enter');
    await expect.poll(() => lastQ(page)).toBe(q);
    await expect(page.locator('.qpill')).toHaveCount(0);
    expect(app.errors).toEqual([]);
  });
}

test('the tooltip of a natural chip names the words that were read, also for types and sizes', async ({ page }) => {
  await boot(page);
  await search(page, 'big videos last summer');
  await expect(page.locator('.qpill').first()).toHaveAttribute('title', /“big videos” as a filter/);
});

test('a month that is still being typed waits for its year before it becomes a chip', async ({ page }) => {
  const app = await boot(page);
  await page.focus('#search-input');
  await page.keyboard.type('pdfs from march 2024 ', { delay: 5 });
  await expect(labels(page)).toHaveText(['PDFs', 'March 2024']);
  await expect(page.locator('#search-input')).toHaveValue('');
  expect(app.errors).toEqual([]);
});

test('sort menu: Largest first and Name search with their sort, are kept, and also order filter-only results', async ({ page }) => {
  const app = await boot(page);
  await search(page, 'type:photos');
  const sort = page.locator('#results-tools .res-sort');
  const lastSort = () => page.evaluate(() => window.__q.at(-1)[1].sort);
  const setting = () => page.evaluate(async () => (await __siftFake.getSettings())['ui.sort']);
  const sizes = () => page.evaluate(() => __sift.store.get('result').hits.map((h) => h.size));
  const names = () => page.evaluate(() => __sift.store.get('result').hits.map((h) => h.name.toLowerCase()));
  await expect(sort).toHaveText('Newest');
  for (const [label, id, read, order] of [['Largest first', 'largest', sizes, (a, b) => b - a], ['Name', 'name', names, (a, b) => (a < b ? -1 : a > b ? 1 : 0)]]) {
    await sort.click();
    await page.locator('.cm-menu').getByRole('menuitemradio', { name: label, exact: true }).click();
    await expect(sort).toHaveText(label);
    await expect.poll(lastSort).toBe(id);
    await expect.poll(setting).toBe(id);
    await expect.poll(async () => { const v = await read(); return v.length > 2 && JSON.stringify(v) === JSON.stringify([...v].sort(order)); }).toBe(true);
    await sort.click();
    await expect(page.locator('.cm-menu').getByRole('menuitemradio', { name: label, exact: true })).toHaveAttribute('aria-checked', 'true');
    await page.keyboard.press('Escape');
  }
  // the next search keeps the order
  await search(page, 'harbour');
  await expect.poll(lastSort).toBe('name');
  expect(app.errors).toEqual([]);
});
