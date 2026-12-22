// W2-RESULTS (docs/V2-PLAN.md §3.5.5-§3.5.7, §4.1 D1 D2 B14, §4.2): rows, tiles, results tools and empty states against
// the FakeEngine: fluid grid columns, kind tiles and language names, smart titles without quotes, code reasons as source
// lines, mini previews, thumbnail sizes, the tools slot, check boxes, the file menu, closest matches, typing state,
// true zero, skeleton rows, grid arrow keys, search and paging failures, touch targets, Mac and browser capability flags.
import { test, expect } from 'playwright/test';
import { startServer, openApp } from '../lib.mjs';
import { gridMetrics, windowRange, removeWord, isShortQuery, rowFacts, pendingGlyph, ROW_H, ROW_GAP } from '../../../site/app/ui/views/results.js';
import { markedLine, titleOf, isSmart } from '../../../site/app/ui/views/preview/_common.js';
import * as fmt from '../../../site/app/ui/format.js';

let srv;
test.beforeAll(async () => { srv = await startServer(); });
test.afterAll(async () => { if (srv) await srv.close(); });

const boot = async (page, fake = {}, size = { width: 1440, height: 900 }) => {
  await page.setViewportSize(size);
  return openApp(page, srv, { fake: { kind: 'mac', ...fake } });
};
const search = async (page, text) => {
  while (await page.locator('.qpill .qpill-x').count()) await page.locator('.qpill .qpill-x').first().click();
  await page.fill('#search-input', text);
  await page.press('#search-input', 'Enter');
};
const get = (page, key) => page.evaluate((k) => { const v = __sift.store.get(k); return v instanceof Set ? [...v] : v; }, key);
const unfocus = (page) => page.evaluate(() => __sift.store.set({ previewId: null, selection: new Set() }));
const setLayout = async (page, name) => {
  const btn = page.locator(`#results-tools [data-layout="${name}"]`);
  await expect(btn).toBeVisible();
  if (await btn.getAttribute('aria-pressed') !== 'true') await btn.click();
  await expect(page.locator(`#results-list ${name === 'grid' ? '.tile' : '.hit-row'}`).first()).toBeVisible();
};
const row = (page, id) => page.locator(`#results-list #hit-${id}`);

// ---------------------------------------------------------------------------------------------------- pure
test('grid geometry: columns of at least 176 px share the whole width; gap 16 px from 1,200 px', () => {
  for (const [width, cols, gap] of [[1208, 6, 16], [792, 4, 12], [668, 3, 12], [390, 2, 12]]) {
    const g = gridMetrics(width);
    expect([width, g.cols, g.gap]).toEqual([width, cols, gap]);
    const used = g.cols * g.tileW + (g.cols - 1) * g.gap;
    expect(width - 32 - used).toBeGreaterThanOrEqual(0);
    expect(width - 32 - used).toBeLessThan(g.cols);                         // only rounding is left over
    expect(g.mediaH).toBe(Math.round(g.tileW * 0.75));                      // 4:3
    expect(g.pitch).toBeGreaterThan(g.mediaH);
  }
  expect(gridMetrics(0).cols).toBe(1);
  const [a, b] = windowRange((ROW_H + ROW_GAP) * 50, 660, 1000, 'list', 1, 0, 0);
  expect([a, b]).toEqual([50, 60]);
});

test('query and row helpers: remove a word, short queries, line-2 facts, pending glyph, marked code line', () => {
  expect(removeWord('harbor ferry timetabel', 'timetabel')).toBe('harbor ferry');
  expect(removeWord('Harbor  ferry Harbor', 'harbor')).toBe('ferry Harbor');
  expect(removeWord('"blue drawer" -draft café', 'cafe')).toBe('"blue drawer" -draft');
  expect(removeWord('harbor ferry', 'pelican')).toBe('harbor ferry');
  expect(isShortQuery('ha', [])).toBe(true);
  expect(isShortQuery('har', [])).toBe(false);
  expect(isShortQuery('ha', [{ raw: 'type:pdf' }])).toBe(false);
  expect(isShortQuery('日本', [])).toBe(false);
  expect(isShortQuery('', [])).toBe(false);
  expect(rowFacts({ kind: 'code', lang: 'python', folder: '/u/Code/billing' }, fmt).map((f) => f.text)).toEqual(['billing', 'Python']);
  expect(rowFacts({ kind: 'code', lang: 'cpp', folder: '/x' }, fmt).map((f) => f.text)).toEqual(['x', 'C++']);
  expect(rowFacts({ kind: 'audio', folder: '/u/Memos', duration: 12 }, fmt).map((f) => f.text)).toEqual(['Memos', '0:12']);
  expect(pendingGlyph({ pendingDeep: true, error: 'E_CORRUPT' }, null)).toBeNull();
  expect(pendingGlyph({ pendingDeep: true, group: 'photos' }, null).label).toBe('Still reading this file');
  expect(markedLine('import re\n  def <mark>parse</mark>(x):\n  pass')).toBe('def <mark>parse</mark>(x):');
  expect(markedLine('a <mark>b\nc</mark> d')).toBe('a <mark>b</mark>');
  expect(markedLine('no match')).toBe('');
  expect(titleOf({ name: 'IMG_1.jpg', junkName: true, smartTitle: 'Dog on the beach' })).toBe('Dog on the beach');
  expect(isSmart({ name: 'a', junkName: false, smartTitle: 'b' })).toBe(false);
});

// ---------------------------------------------------------------------------------------------------- grid
test('the grid fills the width at 1,440, 1,024 and 390 px, and reflows when the inspector opens', async ({ page }) => {
  const app = await boot(page);
  await page.evaluate(() => {
    const e = __siftFake;
    const base = e.state.files.filter((f) => f.kind === 'image');
    for (let i = 0; i < 12; i++) e.state.files.push({ ...structuredClone(base[i % base.length]), id: 200 + i, dupOf: null });
  });
  await search(page, 'type:photos');
  await setLayout(page, 'grid');
  await unfocus(page);
  const edges = () => page.evaluate(() => {
    const list = document.getElementById('results-list').getBoundingClientRect();
    const tiles = [...document.querySelectorAll('#results-list .tile')].map((t) => t.getBoundingClientRect());
    const top = Math.min(...tiles.map((t) => t.top));
    const first = tiles.filter((t) => Math.abs(t.top - top) < 2);
    return { cols: first.length, left: Math.min(...first.map((t) => t.left)) - list.left, right: list.right - Math.max(...first.map((t) => t.right)), min: Math.min(...first.map((t) => t.width)) };
  });
  const cols = [];
  for (const [w, h] of [[1440, 900], [1024, 800], [390, 844]]) {
    await page.setViewportSize({ width: w, height: h });
    await expect.poll(async () => { const e = await edges(); return e.right >= 14 && e.right < 16 + e.cols + 1; }).toBe(true);
    const e = await edges();
    expect(Math.round(e.left)).toBe(16);
    if (w > 480) expect(e.min).toBeGreaterThanOrEqual(176);
    cols.push(e.cols);
  }
  expect(cols[0]).toBeGreaterThan(cols[1]);
  expect(cols[2]).toBe(2);
  // media box 4:3 and no caption or tile overlaps the next row
  await page.setViewportSize({ width: 1440, height: 900 });
  await expect.poll(async () => (await edges()).cols).toBe(cols[0]);
  const box = await page.locator('#results-list .tile-media').first().boundingBox();
  expect(Math.abs(box.width / box.height - 4 / 3)).toBeLessThan(0.02);
  await page.locator('#results-list .tile').first().click();
  await expect.poll(async () => (await edges()).cols).toBeLessThan(cols[0]);
  const e = await edges();
  expect(e.right).toBeLessThan(16 + e.cols + 1);
  expect(app.errors).toEqual([]);
});

test('code tiles show their first lines with the language badge; pictures ask for 512 px, rows for 256 px', async ({ page }) => {
  const app = await boot(page, { kind: 'web' });
  await page.evaluate(() => {
    const e = __siftFake;
    window.__sizes = new Set();
    const orig = e.thumbnailUrl.bind(e);
    e.thumbnailUrl = (id, o) => { window.__sizes.add(o.size); return orig(id, o); };
  });
  await search(page, 'type:code');
  await setLayout(page, 'grid');
  const tile = row(page, 6);
  await expect(tile.locator('.tile-page.mini-code')).toBeVisible();
  await expect(tile.locator('.mini-line').first()).toContainText('Parse supplier invoices');
  expect(await tile.locator('.mini-line').count()).toBeLessThanOrEqual(10);
  await expect(tile.locator('.tile-badge')).toHaveText('PY');
  await expect(tile.locator('.tk-k').first()).toHaveText('import');
  const texts = await page.evaluate(() => __siftFake.calls.filter((c) => c.method === 'getText').map((c) => c.args));
  expect(texts.filter(([id, o]) => id === 6 && o.limit === 600)).toHaveLength(1);
  // back and forth: cached, no second request
  await setLayout(page, 'list');
  await setLayout(page, 'grid');
  await expect(tile.locator('.mini-line').first()).toBeVisible();
  expect((await page.evaluate(() => __siftFake.calls.filter((c) => c.method === 'getText' && c.args[0] === 6 && c.args[1].limit === 600).length))).toBe(1);
  await search(page, 'type:photos');
  await setLayout(page, 'grid');
  await expect(page.locator('#results-list .thumb-l.has-img').first()).toBeVisible();
  expect(await page.evaluate(() => [...window.__sizes])).toContain(512);
  // a 44 px cover box at DPR 2 needs 88 px on the shorter side: 96 px on the longer one is too little
  await setLayout(page, 'list');
  await expect(page.locator('#results-list .hit-row .thumb.has-img').first()).toBeVisible();
  const sizes = await page.evaluate(() => [...window.__sizes]);
  expect(sizes).toContain(256);
  expect(sizes).not.toContain(96);
  expect(app.errors).toEqual([]);
});

test('tall pictures are cropped around their middle, in tiles and in rows', async ({ page }) => {
  const app = await boot(page);
  await page.evaluate(() => {
    __siftFake.thumbnailUrl = async () => {
      const c = document.createElement('canvas');
      c.width = 256; c.height = 512;
      const g = c.getContext('2d');
      for (let y = 0; y < 512; y += 8) { g.fillStyle = `hsl(${y}, 90%, 50%)`; g.fillRect(0, y, 256, 8); }       // colourful edges: cover
      return URL.createObjectURL(await new Promise((r) => c.toBlob(r)));
    };
  });
  await search(page, 'type:photos');
  for (const [name, item] of [['grid', '.tile'], ['list', '.hit-row']]) {
    await setLayout(page, name);
    const box = page.locator(`#results-list ${item}[data-id="3"] .thumb.has-img`);
    await expect(box).toBeVisible();
    expect(await box.evaluate((el) => { const i = el.querySelector('img'); return [i.offsetTop, i.offsetHeight - el.clientHeight, i.offsetWidth - el.clientWidth]; })).toEqual([0, 0, 0]);
  }
  expect(app.errors).toEqual([]);
});

test('grid keys: arrows move by tile and by row, up from the first row returns to the field', async ({ page }) => {
  const app = await boot(page);
  await page.evaluate(() => {
    const e = __siftFake;
    const base = e.state.files.find((f) => f.id === 3);
    for (let i = 0; i < 10; i++) e.state.files.push({ ...structuredClone(base), id: 200 + i });
  });
  await search(page, 'type:photos');
  await setLayout(page, 'grid');
  await page.focus('#search-input');
  await page.keyboard.press('ArrowDown');
  await expect(page.locator('#results-list')).toBeFocused();
  const index = () => page.evaluate(() => Number(document.querySelector('#results-list .tile.active').dataset.index));
  expect(await index()).toBe(0);
  await page.keyboard.press('ArrowRight');
  expect(await index()).toBe(1);
  await page.keyboard.press('ArrowDown');
  await expect.poll(index).toBeGreaterThan(1);
  await page.keyboard.press('ArrowLeft');
  await page.keyboard.press('ArrowUp');
  expect(await index()).toBe(0);
  await page.keyboard.press('ArrowUp');
  await expect(page.locator('#search-input')).toBeFocused();
  expect(app.errors).toEqual([]);
});

// ---------------------------------------------------------------------------------------------------- rows
test('rows: language tiles and names, extension badges, durations, never the word "code"', async ({ page }) => {
  const app = await boot(page);
  await search(page, 'lang:python');
  await setLayout(page, 'list');
  await expect(row(page, 6).locator('.kind-tile .kt-lang')).toHaveText('PY');
  await expect(row(page, 6).locator('.hit-l2')).toHaveText('billing·Python');
  await search(page, 'lang:go');
  await expect(row(page, 8).locator('.kt-lang')).toHaveText('GO');
  await expect(row(page, 8).locator('.hit-lang')).toHaveText('Go');
  await search(page, 'type:documents');
  await setLayout(page, 'list');
  for (const [id, ext] of [[12, 'DOCX'], [13, 'XLSX'], [16, 'ODT']]) await expect(row(page, id).locator('.kt-ext')).toHaveText(ext);
  // two-line rows: the star and the file menu stay on line 2, clear of the date
  await row(page, 12).hover();
  // both measured in one go: the row may still be rising
  const gap = await row(page, 12).evaluate((el) => el.querySelector('.hit-star').getBoundingClientRect().top - el.querySelector('.hit-date').getBoundingClientRect().bottom);
  expect(gap).toBeGreaterThanOrEqual(-2);
  // PDFs and slides with a picture keep a page shape
  await expect(row(page, 4).locator('.thumb.is-page.has-img img')).toBeVisible();
  await search(page, 'type:audio');
  await setLayout(page, 'list');
  await expect(row(page, 9).locator('.hit-dur')).toHaveText('0:06');
  await expect(row(page, 9).locator('.hit-date')).toHaveText(/\d+ \w{3}|ago|day/);
  expect(app.errors).toEqual([]);
});

test('smart titles: no curly quotes, a sparkle with the tooltip, the real name on line 2', async ({ page }) => {
  const app = await boot(page);
  await search(page, 'lighthouse4821');
  await setLayout(page, 'list');
  const r = row(page, 1);
  await expect(r.locator('.hit-title')).toHaveText('Screenshot: WiFi Password: lighthouse4821');
  await expect(r.locator('.hit-file')).toContainText('Screenshot 2026-11-02 at 14.03.11.png');
  await expect(r.locator('.smart-mark')).toHaveAttribute('title', "Sift named this from what's inside");
  await expect(r.locator('.hit-title mark')).toHaveText('lighthouse4821');
  await r.click();
  await expect(page.locator('#pv-title')).toContainText('Screenshot: WiFi Password');
  await expect(page.locator('#view-results')).not.toContainText(/[“”]/);
  await expect(page.locator('#pv-title')).not.toContainText(/[“”]/);
  await setLayout(page, 'grid');
  await expect(row(page, 1).locator('.tile-cap .smart-mark')).toBeVisible();
  await expect(page.locator('#view-results')).not.toContainText(/[“”]/);
  expect(app.errors).toEqual([]);
});

test('code reasons show the source line with its number, not index text', async ({ page }) => {
  const app = await boot(page);
  await search(page, 'InvoiceLine');
  await setLayout(page, 'list');
  const r = row(page, 6);
  await expect(r.locator('.hit-rlabel')).toHaveText('In code');
  await expect(r.locator('.code-no')).toHaveText('7');
  await expect(r.locator('.code-src')).toHaveText('class InvoiceLine:');
  await expect(r.locator('.code-src mark')).toHaveText('InvoiceLine');
  expect(app.errors).toEqual([]);
});

test('a match on part of a symbol finds its source line and number in the text', async ({ page }) => {
  const app = await boot(page);
  await page.evaluate(() => {
    const e = __siftFake;
    const orig = e.search.bind(e);
    // what the engines answer when only a fragment of the symbol matched: the fragment, no line
    e.search = async (q, o) => {
      const r = await orig(q, o);
      return { ...r, hits: r.hits.map((x) => (x.id === 6 ? { ...x, reason: { kind: 'code', col: 'symbols', symbol: 'parse', snippetHtml: '<mark>parse</mark>', charStart: 0 } } : x)) };
    };
  });
  await search(page, 'parse type:code');
  await setLayout(page, 'list');
  const r = row(page, 6);
  await expect(r.locator('.code-no')).toHaveText('12');
  await expect(r.locator('.code-src')).toHaveText('def parse_invoice(text: str) -> list[InvoiceLine]:');
  await expect(r.locator('.code-src mark')).toHaveText('parse');
  expect(app.errors).toEqual([]);
});

test('the first eight rows of a new result rise one after another; rows seen before stay put', async ({ page }) => {
  const app = await boot(page);
  await page.evaluate(() => {
    const e = __siftFake;
    const base = e.state.files.find((f) => f.id === 12);
    for (let i = 0; i < 12; i++) e.state.files.push({ ...structuredClone(base), id: 200 + i });
  });
  await search(page, 'xylophone');
  await expect(page.locator('.res-empty')).toBeVisible();
  await page.evaluate(() => {
    window.__rises = [];
    new MutationObserver((muts) => {
      for (const m of muts) for (const el of m.addedNodes) if (el.classList.contains('rise')) window.__rises.push([Number(el.dataset.id), el.style.animationDelay, getComputedStyle(el).animationName]);
    }).observe(document.querySelector('#results-list .res-layer'), { childList: true });
  });
  await search(page, 'type:documents');
  await expect.poll(() => page.locator('#results-list .hit-row').count()).toBeGreaterThan(8);
  const rises = () => page.evaluate(() => window.__rises);
  expect((await rises()).map((x) => x[1])).toEqual(['0ms', '20ms', '40ms', '60ms', '80ms', '100ms', '120ms', '140ms']);
  expect(new Set((await rises()).map((x) => x[2]))).toEqual(new Set(['res-rise']));
  // narrowing the same list down: nothing rises again
  await page.fill('#search-input', 'pelican');
  await expect(row(page, 200)).toHaveCount(0);
  await expect(row(page, 16)).toBeVisible();
  expect(await rises()).toHaveLength(8);
  expect(app.errors).toEqual([]);
});

test('the row reached with the keyboard has a 2 px accent bar; a click takes it away', async ({ page }) => {
  const app = await boot(page);
  await search(page, 'type:documents');
  await setLayout(page, 'list');
  await page.focus('#search-input');
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('ArrowDown');
  const bar = () => page.evaluate(() => [...document.querySelectorAll('#results-list .hit-row')].map((el) => {
    const s = getComputedStyle(el, '::before');
    return s.content === 'none' ? null : [Number(el.dataset.index), s.width, s.backgroundColor !== 'rgba(0, 0, 0, 0)'];
  }).filter(Boolean));
  await expect.poll(bar).toEqual([[1, '2px', true]]);
  await page.locator('#results-list .hit-row').nth(2).click();
  await expect.poll(bar).toEqual([]);
  expect(app.errors).toEqual([]);
});

test('the +N badge opens the preview at the matches', async ({ page }) => {
  const app = await boot(page);
  await search(page, 'lighthouse4821');
  await setLayout(page, 'list');
  await unfocus(page);
  const badge = row(page, 1).locator('.hit-more');
  await expect(badge).toHaveText('+1');
  await expect(badge).toHaveAttribute('aria-label', '1 more match in this file');
  await badge.click();
  await expect.poll(() => get(page, 'previewId')).toBe(1);
  await expect(page.locator('#view-preview .pv-why').first()).toBeInViewport();
  expect(app.errors).toEqual([]);
});

test('hover shows a check box that selects without opening the preview, and the file menu button', async ({ page }) => {
  const app = await boot(page);
  await search(page, 'type:documents');
  await setLayout(page, 'list');
  await unfocus(page);
  const a = row(page, 12); const b = row(page, 13);
  await expect(a.locator('.hit-check')).toHaveCSS('opacity', '0');
  await a.hover();
  await expect(a.locator('.hit-check')).toHaveCSS('opacity', '1');
  await a.locator('.hit-check').click();
  await expect.poll(() => get(page, 'selection')).toEqual([12]);
  expect(await get(page, 'previewId')).toBeNull();
  await expect(a.locator('.hit-check')).toHaveAttribute('aria-checked', 'true');
  await expect(a).toHaveAttribute('aria-selected', 'true');
  // while picking, every row shows its box
  await expect(b.locator('.hit-check')).toHaveCSS('opacity', '1');
  await b.locator('.hit-check').click();
  await expect.poll(async () => (await get(page, 'selection')).sort()).toEqual([12, 13]);
  // the file menu acts on the picked files when the row is one of them, else on the row alone
  await b.hover();
  await b.locator('.hit-menu').click();
  await expect.poll(() => page.evaluate(() => { const p = __sift.store.get('popover'); return p && [p.kind, [...p.args.ids].sort()]; })).toEqual(['context', [12, 13]]);
  await expect(page.locator('.ctx-menu')).toBeVisible();
  await page.keyboard.press('Escape');
  const c = row(page, 16);
  await c.hover();
  await c.locator('.hit-menu').click();
  await expect.poll(() => page.evaluate(() => { const p = __sift.store.get('popover'); return p && p.args.ids; })).toEqual([16]);
  const anchor = await page.evaluate(() => __sift.store.get('popover').args.anchor);
  expect(Number.isFinite(anchor.x) && Number.isFinite(anchor.y)).toBe(true);
  await page.keyboard.press('Escape');
  await a.locator('.hit-check').click();
  await expect.poll(() => get(page, 'selection')).toEqual([13]);
  expect(app.errors).toEqual([]);
});

test('a file that could not be read says so on its tile; nothing else is badged', async ({ page }) => {
  const app = await boot(page, { kind: 'web' });
  await search(page, 'type:documents');
  await setLayout(page, 'grid');
  await page.evaluate(() => { document.querySelector('.res-scroll').scrollTop = 99999; });
  await expect(row(page, 24).locator('.tile-warn')).toHaveText("Couldn't read");
  await expect(row(page, 24).locator('.tile-warn')).toHaveAttribute('title', "Couldn't read: password-protected");
  await expect(page.locator('#results-list .tile .glyph')).toHaveCount(0);
  expect(app.errors).toEqual([]);
});

// ---------------------------------------------------------------------------------------------------- tools
test('results tools: count, sort menu, list/grid, more; hidden on Home and for nothing found (except the count)', async ({ page }) => {
  const app = await boot(page);
  const tools = page.locator('#results-tools');
  await expect(tools).toBeHidden();
  await search(page, 'invoice');
  await expect(tools.locator('.res-count')).toHaveText('2 files');
  const sort = tools.locator('.res-sort');
  await expect(sort).toHaveText('Relevance');
  await sort.click();
  const menu = page.locator('.cm-menu');
  await expect(menu.getByRole('menuitemradio')).toHaveText(['Relevance', 'Newest', 'Largest first', 'Name']);
  await expect(menu.getByRole('menuitemradio', { name: 'Relevance' })).toHaveAttribute('aria-checked', 'true');
  // the menu hangs off its button, inside the window
  const [mb, sb] = [await menu.boundingBox(), await sort.boundingBox()];
  expect(mb.y).toBeGreaterThan(sb.y + sb.height - 1);
  expect(mb.x + mb.width).toBeLessThanOrEqual(1440);
  await menu.getByRole('menuitemradio', { name: 'Newest' }).click();
  await expect(sort).toHaveText('Newest');
  await expect.poll(() => get(page, 'sort')).toBe('newest');
  // filter-only: always newest, relevance has nothing to rank
  await search(page, 'type:pdf');
  await expect(sort).toHaveText('Newest');
  await sort.click();
  await expect(menu.getByRole('menuitemradio', { name: 'Relevance' })).toBeDisabled();
  await page.keyboard.press('Escape');
  await tools.locator('.res-more').click();
  await expect(menu.getByRole('menuitem', { name: /Save search/ })).toBeVisible();
  await expect(menu.getByRole('menuitem', { name: 'Copy query' })).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(menu).toHaveCount(0);
  await search(page, 'xylophone');
  await expect(tools.locator('.res-count')).toHaveText('No files');
  await expect(sort).toBeHidden();
  await expect(tools.locator('.seg')).toBeHidden();
  await expect(tools.locator('.res-more')).toBeHidden();
  await expect(page.locator('body')).toHaveAttribute('data-pane', 'closed');
  expect(app.errors).toEqual([]);
});

// ---------------------------------------------------------------------------------------------------- empty and fallback
test('closest matches: the header and a chip that drops the missing word and searches again', async ({ page }) => {
  const app = await boot(page);
  await page.evaluate(() => {
    const e = __siftFake;
    const orig = e.search.bind(e);
    e.search = async (q, o) => {
      if (!/timetabel/.test(q)) return orig(q, o);
      const r = await orig('ferry', o);
      return { ...r, q, tier: 'closest', missing: ['timetabel'], corrected: null, didYouMean: null };
    };
  });
  await search(page, 'algarve ferry timetabel');
  const bar = page.locator('.res-closest');
  await expect(bar).toContainText('No file has all these words. Closest matches:');
  await expect(page.locator('.res-count')).toHaveText('1 close match');
  await expect(page.locator('#results-list [role=option]')).toHaveCount(1);
  await bar.getByRole('button', { name: 'Remove timetabel' }).click();
  await expect(page.locator('#search-input')).toHaveValue('algarve ferry');
  await expect(bar).toBeHidden();
  await expect.poll(() => get(page, 'q')).toBe('algarve ferry');
  await expect(page.locator('#results-list [role=option]')).toHaveCount(1);
  expect(app.errors).toEqual([]);
});

test('one or two letters: name matches with "Keep typing", never "Nothing contains"', async ({ page }) => {
  const app = await boot(page);
  await page.fill('#search-input', 'ha');
  await expect(page.locator('.res-hint')).toHaveText('Keep typing to search inside files');
  await expect(page.locator('#results-list [role=option]').first()).toBeVisible();
  await page.fill('#search-input', 'qx');
  await expect(page.locator('.res-empty .empty-title')).toHaveText('Keep typing to search inside files');
  await page.waitForTimeout(900);                                  // after the query settles too
  await expect(page.locator('.res-empty .empty-title')).toHaveText('Keep typing to search inside files');
  await expect(page.locator('.res-empty')).not.toContainText('Nothing contains');
  await expect(page.locator('.res-empty button')).toHaveCount(0);
  expect(app.errors).toEqual([]);
});

test('nothing found: names only, without the filter, did you mean', async ({ page }) => {
  const app = await boot(page);
  await search(page, 'xylophone');
  const empty = page.locator('.res-empty');
  await expect(empty.locator('.empty-title')).toHaveText('Nothing contains xylophone');
  await empty.getByRole('button', { name: 'Search names only' }).click();
  await expect(page.locator('.qpill.scope')).toBeVisible();
  await expect(empty.getByRole('button', { name: 'Search everywhere' })).toBeVisible();
  await empty.getByRole('button', { name: 'Search everywhere' }).click();
  await expect(page.locator('.qpill.scope')).toHaveCount(0);
  // a filter hides the only match: its button says how many files come back
  await search(page, 'passport type:pdf');
  const drop = empty.locator('[data-suggest="remove"]');
  await expect(drop).toContainText('2 files');
  await expect(empty.locator('.btn.primary')).toHaveCount(1);
  await empty.getByRole('button', { name: 'Search all files' }).click();
  await expect(page.locator('#results-list [role=option]')).toHaveCount(2);
  await expect(page.locator('.qpill')).toHaveCount(0);
  // two filters or more: one button drops them all and keeps the words
  await search(page, 'passport type:pdf is:starred');
  await expect(page.locator('.qpill')).toHaveCount(2);
  await empty.getByRole('button', { name: 'Remove filters' }).click();
  await expect(page.locator('.qpill')).toHaveCount(0);
  await expect(page.locator('#search-input')).toHaveValue('passport');
  await expect(page.locator('#results-list [role=option]')).toHaveCount(2);
  await search(page, 'pasport');
  await expect(empty.locator('[data-suggest="didyoumean"]')).toHaveText('Did you mean passport?');
  await empty.locator('[data-suggest="didyoumean"]').click();
  await expect(page.locator('#search-input')).toHaveValue('passport');
  expect(app.errors).toEqual([]);
});

test('a slow first result shows skeleton rows; files still being read are counted', async ({ page }) => {
  const app = await boot(page);
  await page.evaluate(() => {
    const e = __siftFake;
    const orig = e.search.bind(e);
    e.search = async (q, o) => {
      await new Promise((r) => setTimeout(r, 700));
      const r = await orig(q, o);
      return { ...r, pending: { text: 0, ocr: 3, speech: 0, video: 0 } };
    };
  });
  await page.fill('#search-input', 'invoice');
  await page.press('#search-input', 'Enter');
  await expect(page.locator('.res-skel')).toBeVisible();
  await expect(page.locator('#results-list [role=option]').first()).toBeVisible();
  await expect(page.locator('.res-skel')).toBeHidden();
  await expect(page.locator('.res > .res-pending')).toHaveText('Still reading: 3 photos. Results will update.');
  expect(app.errors).toEqual([]);
});

// ---------------------------------------------------------------------------------------------------- failures
const failSearch = (page, on) => page.evaluate((x) => { __siftFake.opts.fail = x ? { search: 'E_INTERNAL' } : null; }, on);
/** Nothing of an earlier result may show next to the error: no rows, empty state, lines or tools. */
const expectOnlyError = async (page) => {
  await expect(page.locator('.res-error .empty-title')).toHaveText("Search didn't work");
  for (const sel of ['.res-scroll', '.res-empty', '.res-skel', '.res-notice', '.res-closest', '.res-hint', '.res-newpill', '#results-tools']) await expect(page.locator(sel)).toBeHidden();
  await expect(page.locator('.res > .res-pending')).toBeHidden();
};

test('a failed search replaces the earlier result and its tools, also while typing on, until a search works', async ({ page }) => {
  const app = await boot(page, {}, { width: 1440, height: 420 });
  await page.evaluate(() => {
    const e = __siftFake;
    const base = e.state.files.find((f) => f.id === 16);
    for (let i = 0; i < 12; i++) e.state.files.push({ ...structuredClone(base), id: 200 + i });
  });
  await search(page, 'pelican');
  await setLayout(page, 'list');
  await expect(page.locator('#results-tools .res-count')).toBeVisible();
  await page.evaluate(() => { document.querySelector('.res-scroll').scrollTop = 150; });
  await expect.poll(() => page.evaluate(() => document.querySelector('.res-scroll').scrollTop)).toBeGreaterThan(0);
  await failSearch(page, true);
  await search(page, 'invoice');
  await expectOnlyError(page);
  expect(await page.evaluate(() => Boolean(__sift.store.get('result')))).toBe(true);        // the old result is still loaded
  // typing on (a 'q' event) and late events of the old result do not bring its rows back
  const typed = await page.evaluate(() => {
    const seen = () => ['.res-scroll', '.res-empty', '#results-tools'].filter((s) => document.querySelector(s).getClientRects().length);
    const inp = document.getElementById('search-input');
    inp.value = 'invoice m'; inp.dispatchEvent(new Event('input', { bubbles: true }));
    const out = [__sift.store.get('q'), seen()];
    const st = __sift.store;
    if (st.get('facets')) st.set({ facets: { ...st.get('facets') } });
    st.set({ newMatches: 2 });
    st.set({ result: { ...st.get('result'), __derived: true } });
    return [...out, seen()];
  });
  expect(typed).toEqual(['invoice m', [], []]);
  await page.waitForTimeout(900);                                  // the typed search and the settled one fail as well
  await expectOnlyError(page);
  // the arrow keys do not walk through rows nobody sees
  expect(await page.evaluate(() => {
    const st = __sift.store; const before = st.get('previewId');
    const free = document.getElementById('view-results').dispatchEvent(new CustomEvent('sift:enter-list', { cancelable: true }));
    st.set({ newMatches: 0 });
    return free && st.get('previewId') === before;
  })).toBe(true);
  await page.fill('#search-input', 'invoice');
  await page.waitForTimeout(900);
  await failSearch(page, false);
  await page.locator('.res-error').getByRole('button', { name: 'Try again' }).click();
  await expect(page.locator('.res-error')).toBeHidden();
  await expect(page.locator('#results-list [role=option]')).toHaveCount(2);
  await expect(page.locator('#results-list [role=option]').first()).toBeInViewport();
  expect(await page.evaluate(() => document.querySelector('.res-scroll').scrollTop)).toBe(0);
  await expect(page.locator('#results-tools .res-count')).toHaveText('2 files');
  await expect(page.locator('#results-tools .res-sort')).toBeVisible();
  expect(app.errors).toEqual([]);
});

test('a failed search after nothing was found shows the error alone; a cleared field goes Home without it', async ({ page }) => {
  const app = await boot(page);
  await search(page, 'xylophone');
  await expect(page.locator('.res-empty')).toBeVisible();
  await failSearch(page, true);
  await search(page, 'zeppelin');
  await expectOnlyError(page);
  await page.evaluate(() => { const st = __sift.store; if (st.get('facets')) st.set({ facets: { ...st.get('facets') } }); });
  await page.fill('#search-input', 'zeppelins');
  await expectOnlyError(page);
  await page.fill('#search-input', '');
  await expect(page.locator('#view-results')).toBeHidden();
  await failSearch(page, false);
  await search(page, 'xylophone');
  await expect(page.locator('.res-empty .empty-title')).toHaveText('Nothing contains xylophone');
  await expect(page.locator('.res-error')).toBeHidden();
  expect(app.errors).toEqual([]);
});

test('a page that fails to load keeps the list and offers "Try again" under it', async ({ page }) => {
  const app = await boot(page);
  await page.evaluate(() => {
    const e = __siftFake;
    const base = e.state.files.find((f) => f.id === 12);
    for (let i = 0; i < 70; i++) e.state.files.push({ ...structuredClone(base), id: 200 + i });
    const orig = e.search.bind(e);
    window.__failPages = true;
    e.search = async (q, o) => {
      if (o.channel === 'page' && window.__failPages) throw Object.assign(new Error('page failed'), { code: 'E_INTERNAL' });
      return orig(q, o);
    };
  });
  await search(page, 'type:documents');
  await setLayout(page, 'list');
  const total = await page.evaluate(() => __sift.store.get('result').total);
  expect(total).toBeGreaterThan(70);
  const end = () => page.evaluate(() => { const s = document.querySelector('.res-scroll'); s.scrollTop = s.scrollHeight; });
  await end();
  const line = page.locator('.res-footer .res-loading');
  await expect(line).toContainText("Couldn't load more.");
  await end();                                                     // reaching the end again asks again, and says so again
  await expect(line).toContainText("Couldn't load more.");
  await expect(page.locator('.res-error')).toBeHidden();
  await expect(page.locator('#results-tools .res-count')).toHaveText(`${total} files`);
  await expect(page.locator('#results-list [role=option]').first()).toBeVisible();
  expect(await page.evaluate(() => __sift.store.get('result').hits.length)).toBe(50);
  await page.evaluate(() => { window.__failPages = false; });
  // clicked in the page: scrolling to the button would load the page by itself
  await line.getByRole('button', { name: 'Try again' }).evaluate((b) => b.click());
  await expect.poll(() => page.evaluate(() => __sift.store.get('result').hits.length)).toBe(total);
  await expect(line).toHaveCount(0);
  expect(app.errors).toEqual([]);
});

// ---------------------------------------------------------------------------------------------------- touch
test('touch: check box, star, file menu and +N have 40 px targets; an unseen star takes no taps', async ({ browser }) => {
  const context = await browser.newContext({ viewport: { width: 820, height: 1180 }, hasTouch: true, isMobile: true });
  const page = await context.newPage();
  try {
    const app = await openApp(page, srv, { fake: { kind: 'web' } });
    expect(await page.evaluate(() => [matchMedia('(pointer: coarse)').matches, matchMedia('(hover: none)').matches])).toEqual([true, true]);
    /** Width and height of the area around the middle of `sel` whose taps reach it. */
    const area = (id, sel) => page.evaluate(([i, s]) => {
      const el = document.querySelector(`#hit-${i} ${s}`);
      const r = el.getBoundingClientRect();
      const [x, y] = [r.left + r.width / 2, r.top + r.height / 2];
      const hits = (px, py) => { const t = document.elementFromPoint(px, py); return Boolean(t && (t === el || el.contains(t))); };
      const reach = (dx, dy) => { let n = 0; while (n < 60 && hits(x + dx * (n + 0.5), y + dy * (n + 0.5))) n += 0.5; return n; };
      return Math.min(reach(1, 0) + reach(-1, 0), reach(0, 1) + reach(0, -1));
    }, [id, sel]);
    await search(page, 'lighthouse4821');
    await setLayout(page, 'list');
    await unfocus(page);
    for (const sel of ['.hit-check', '.hit-menu', '.hit-more']) {
      await expect(row(page, 1).locator(sel)).toBeVisible();
      await expect.poll(() => area(1, sel), { message: sel }).toBeGreaterThanOrEqual(39);
    }
    // the menu has a column of its own: it covers neither the date nor the text
    const clear = await row(page, 1).evaluate((el) => el.querySelector('.hit-right').getBoundingClientRect().left - el.querySelector('.hit-body').getBoundingClientRect().right);
    expect(clear).toBeGreaterThanOrEqual(0);

    await search(page, 'type:photos');
    await expect.poll(() => page.evaluate(() => (__sift.store.get('result') || {}).q)).toBe('type:photos');
    await setLayout(page, 'grid');
    await unfocus(page);
    const id = await page.evaluate(() => __sift.store.get('result').hits.find((x) => !x.favorite).id);
    const tile = row(page, id);
    await expect.poll(() => area(id, '.hit-check')).toBeGreaterThanOrEqual(39);
    await expect(tile.locator('.hit-star')).toHaveCSS('pointer-events', 'none');
    const corner = async () => { const b = await tile.locator('.tile-media').boundingBox(); return [b.x + b.width - 18, b.y + 18]; };
    await page.touchscreen.tap(...await corner());
    await expect.poll(() => get(page, 'previewId')).toBe(id);              // the file opened, no star
    expect(await page.evaluate(() => __siftFake.calls.filter((c) => c.method === 'setFavorite').length)).toBe(0);
    // the picked tile shows its star, and there it works
    await expect(tile.locator('.hit-star')).toHaveCSS('opacity', '1');
    await expect(tile.locator('.hit-star')).toHaveCSS('pointer-events', 'auto');
    expect(app.errors).toEqual([]);
  } finally { await context.close(); }
});
