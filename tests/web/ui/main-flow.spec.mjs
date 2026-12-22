// P11 browser tests against the FakeEngine (docs/SPEC.md §14.1 P11): pills/chips round trip of q, natural date
// pill removal, scope pill + Found in rewrite, grid auto rule, results keyboard navigation and ARIA, live-update
// "N new matches", every P11 key registered once, setMarkedHtml rejecting other tags. Owner: P11.
import { test, expect } from 'playwright/test';
import { startServer, openApp, pageKeys } from '../lib.mjs';

let srv;
test.beforeAll(async () => { srv = await startServer(); });
test.afterAll(async () => { if (srv) await srv.close(); });

/** Record the P11-relevant engine calls in the page (a log of their own, independent of FakeEngine.calls). */
const spy = (page) => page.evaluate(() => {
  const e = __siftFake;
  window.__p11calls = [];
  for (const m of ['search', 'facets', 'open', 'reveal', 'setFavorite', 'markOpened', 'getText', 'matches', 'prioritize']) {
    const orig = e[m].bind(e);
    e[m] = (...args) => { window.__p11calls.push({ method: m, args: JSON.parse(JSON.stringify(args)) }); return orig(...args); };
  }
});
const callsOf = (page, method) => page.evaluate((m) => window.__p11calls.filter((c) => c.method === m), method);
/** The q of the last engine.search call on the main channel. */
const lastQ = (page) => page.evaluate(() => {
  const c = window.__p11calls.filter((x) => x.method === 'search' && x.args[1] && x.args[1].channel === 'main');
  return c.length ? c[c.length - 1].args[0] : null;
});
/** The page's ⌘ key: keys.js maps Mod by the page's platform (Desktop Chrome devices report Windows). */
const modKey = (page) => page.evaluate(async () => ((await import(new URL('ui/keys.js', document.baseURI).href)).isMac ? 'Meta' : 'Control'));
const boot = async (page, fake) => { const app = await openApp(page, srv, { fake }); await spy(page); return app; };
const search = async (page, text) => {
  await page.fill('#search-input', text);
  await page.press('#search-input', 'Enter');
};

test('typed filter becomes a pill; q round-trips; Backspace removes it; no external requests', async ({ page }) => {
  const app = await boot(page, { kind: 'mac' });
  await expect(page.locator('.view-home .home')).toBeVisible();
  await search(page, 'invoice type:pdf');
  await expect(page.locator('.qpill')).toHaveCount(1);
  await expect(page.locator('.qpill .qpill-label')).toHaveText('Type: pdf');
  await expect(page.locator('#search-input')).toHaveValue('invoice');
  // the submitted text went to the engine as typed; afterwards q = pill raws + text (§3.2)
  await expect.poll(() => lastQ(page)).toBe('invoice type:pdf');
  await expect(page.locator('#results-list [role=option]')).toHaveCount(1);
  expect(await page.evaluate(() => __sift.store.get('q'))).toBe('type:pdf invoice');

  // Backspace at caret 0: first selects the pill, then removes it
  await page.focus('#search-input');
  await page.keyboard.press('Home');
  await page.keyboard.press('Backspace');
  await expect(page.locator('.qpill.selected')).toHaveCount(1);
  await page.keyboard.press('Backspace');
  await expect(page.locator('.qpill')).toHaveCount(0);
  await expect.poll(() => lastQ(page)).toBe('invoice');

  // a chip click adds a pill and narrows q
  const chip = page.locator('.view-chips .chip', { hasText: 'Code' }).first();
  await chip.click();
  await expect(page.locator('.qpill')).toHaveCount(1);
  await expect.poll(() => lastQ(page)).toBe('type:code invoice');

  // pill × removes it again
  await page.locator('.qpill .qpill-x').click();
  await expect.poll(() => lastQ(page)).toBe('invoice');

  // Esc: clears text, then (nothing left) blurs
  await page.focus('#search-input');
  await page.keyboard.press('Escape');
  await expect(page.locator('#search-input')).toHaveValue('');
  await expect(page.locator('.view-home .home')).toBeVisible();
  expect(app.requests.external()).toEqual([]);
  expect(app.errors).toEqual([]);
});

test('natural date pill: removal puts the words back as a quoted phrase', async ({ page }) => {
  const app = await boot(page, { kind: 'mac' });
  await search(page, 'notes yesterday');
  await expect(page.locator('.qpill.natural')).toHaveCount(1);
  await expect(page.locator('#search-input')).toHaveValue('notes');
  await page.locator('.qpill.natural .qpill-x').click();
  await expect(page.locator('.qpill')).toHaveCount(0);
  await expect(page.locator('#search-input')).toHaveValue('notes "yesterday"');
  await expect.poll(() => lastQ(page)).toBe('notes "yesterday"');
  expect(app.errors).toEqual([]);
});

test('scope pill and More filters › Found in rewrite the words with the field prefix', async ({ page }) => {
  const app = await boot(page, { kind: 'mac' });
  // typed field prefix → scope pill, words shown plain
  await search(page, 'said:passport');
  await expect(page.locator('.qpill.scope')).toHaveText(/In: what was said/);
  await expect(page.locator('#search-input')).toHaveValue('passport');
  await expect.poll(() => lastQ(page)).toBe('said:passport');
  await expect(page.locator('#results-list [role=option]')).toHaveCount(1);

  // Found in › File name rewrites q, Anywhere removes the scope
  await page.locator('.view-chips .chip-more').click();
  await expect(page.locator('.p11-pop.mf')).toBeVisible();
  await page.locator('.mf-found [data-scope=name]').click();
  await expect.poll(() => lastQ(page)).toBe('name:passport');
  await expect(page.locator('.qpill.scope')).toHaveText(/In: file names/);
  await page.locator('.view-chips .chip-more').click();
  await page.locator('.mf-found [data-scope=anywhere]').click();
  await expect.poll(() => lastQ(page)).toBe('passport');
  await expect(page.locator('.qpill')).toHaveCount(0);

  // F opens More filters from the list; Esc closes it
  await page.locator('#results-list').focus();
  await page.keyboard.press('f');
  await expect(page.locator('.p11-pop.mf')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.locator('.p11-pop.mf')).toHaveCount(0);
  expect(app.errors).toEqual([]);
});

test('grid auto rule: type:photos → grid; G overrides for this query only; a document query is a list', async ({ page }) => {
  const app = await boot(page, { kind: 'mac' });
  await search(page, 'type:photos');
  await expect(page.locator('#results-list .tile').first()).toBeVisible();
  await expect(page.locator('body')).toHaveClass(/layout-grid/);
  await page.locator('#results-list').focus();
  await page.keyboard.press('g');
  await expect(page.locator('#results-list .hit-row').first()).toBeVisible();
  await expect(page.locator('#results-list .tile')).toHaveCount(0);
  await page.locator('.qpill .qpill-x').click();
  await search(page, 'invoice');
  await expect(page.locator('#results-list .hit-row').first()).toBeVisible();
  // is:screenshot also picks the grid
  await search(page, 'is:screenshot');
  await expect(page.locator('#results-list .tile').first()).toBeVisible();
  expect(app.errors).toEqual([]);
});

test('results keyboard navigation and ARIA (listbox, options, active descendant, live region)', async ({ page }) => {
  const app = await boot(page, { kind: 'mac' });
  await search(page, 'invoice');
  const list = page.locator('#results-list');
  await expect(list).toHaveAttribute('role', 'listbox');
  await expect(list).toHaveAttribute('aria-multiselectable', 'true');
  const opts = list.locator('[role=option]');
  await expect(opts).toHaveCount(2);
  const name0 = await opts.nth(0).getAttribute('aria-label');
  expect(name0).toMatch(/Invoice/);
  expect(name0).toMatch(/Filename|Title|Page|In text/);

  // ↓ from the field enters the list and selects the first row; preview follows
  await page.focus('#search-input');
  await page.keyboard.press('ArrowDown');
  await expect(list).toBeFocused();
  await expect(opts.nth(0)).toHaveAttribute('aria-selected', 'true');
  await expect(list).toHaveAttribute('aria-activedescendant', await opts.nth(0).getAttribute('id'));
  await expect(page.locator('#pv-title')).toContainText('Invoice');
  await page.keyboard.press('ArrowDown');
  await expect(opts.nth(1)).toHaveAttribute('aria-selected', 'true');
  await expect(opts.nth(0)).toHaveAttribute('aria-selected', 'false');
  await expect(list).toHaveAttribute('aria-activedescendant', await opts.nth(1).getAttribute('id'));
  await expect(page.locator('#pv-title')).toContainText('parse_invoice');
  // ↑ twice returns to the field
  await page.keyboard.press('ArrowUp');
  await page.keyboard.press('ArrowUp');
  await expect(page.locator('#search-input')).toBeFocused();

  // shift-click extends the selection; S stars the active file
  await opts.nth(0).click();
  await opts.nth(1).click({ modifiers: ['Shift'] });
  expect(await page.evaluate(() => [...(__sift.store.get('selection') || [])].sort())).toEqual([4, 6]);
  await list.focus();
  await page.keyboard.press('s');
  await expect.poll(() => page.evaluate(() => window.__p11calls.some((c) => c.method === 'setFavorite'))).toBe(true);

  // Enter opens the file (Mac: engine.open); Mod+Enter reveals
  await page.keyboard.press('Enter');
  await expect.poll(() => page.evaluate(() => window.__p11calls.filter((c) => c.method === 'open').length)).toBe(1);
  await list.focus();
  await page.keyboard.press(`${await modKey(page)}+Enter`);
  await expect.poll(() => page.evaluate(() => window.__p11calls.filter((c) => c.method === 'reveal').length)).toBe(1);

  // polite live region announces the count
  await expect(page.locator('.view-results [aria-live=polite]')).toContainText('2');
  expect(app.errors).toEqual([]);
});

test('live update: new matching files show "N new matches ↑", not inserted until clicked', async ({ page }) => {
  const app = await boot(page, { kind: 'mac' });
  await search(page, 'invoice');
  await expect(page.locator('#results-list [role=option]')).toHaveCount(2);
  await page.evaluate(() => {
    const e = __siftFake;
    const base = e.state.files.find((f) => f.id === 17);
    const f = JSON.parse(JSON.stringify(base));
    Object.assign(f, { id: 99, name: 'invoice-april.md', relPath: 'invoice-april.md', path: base.folder + '/invoice-april.md', smartTitle: null, junkName: false });
    f.text.content = 'invoice april';
    e.state.files.push(f);
    e.emit('library', { added: 1, changed: 0, removed: 0, ids: [99] });
  });
  const pill = page.locator('.res-newpill');
  await expect(pill).toHaveText(/1 new match/);
  await expect(page.locator('#results-list [role=option]')).toHaveCount(2);
  await pill.click();
  await expect(page.locator('#results-list [role=option]')).toHaveCount(3);
  await expect(pill).toBeHidden();
  expect(app.errors).toEqual([]);
});

test('no results: "Nothing contains", remove-filter suggestion; errors show Try again', async ({ page }) => {
  const app = await boot(page, { kind: 'mac' });
  await search(page, 'type:photos lighthouse4821 xylophone');
  await expect(page.locator('.res-empty .empty-title')).toContainText('Nothing contains');
  await expect(page.locator('.res-empty')).not.toContainText('null');
  await page.evaluate(() => { __siftFake.opts.fail = { search: 'E_INTERNAL' }; });
  await search(page, 'anything');
  await expect(page.locator('.res-error button', { hasText: 'Try again' })).toBeVisible();
  expect(app.errors.filter((e) => !/E_INTERNAL/.test(e))).toEqual([]);
});

test('every P11 key of §3.10 is registered exactly once', async ({ page }) => {
  const app = await openApp(page, srv, { fake: { kind: 'web' } });
  const keys = await pageKeys(page);
  const mine = keys.filter((k) => ['P11', 'W2-PREVIEW'].includes(k.owner))     // the preview's keys carry its own name since v2
    .map((k) => `${k.scope}:${k.combo}`.toLowerCase()).sort();
  const expected = [
    'global:Mod+K', 'global:/', 'global:Mod+[', 'global:Mod+]',
    'list:ArrowDown', 'list:ArrowUp', 'list:Enter', 'list:Mod+Enter', 'list:S', 'list:G', 'list:F',
    'list:Space', 'list:ArrowRight', 'list:ArrowLeft', 'list:[', 'list:]', 'list:K', 'list:Alt+Space', 'list:J', 'list:L',
  ].map((x) => x.toLowerCase()).sort();
  expect(mine).toEqual(expected);
  expect(new Set(mine).size).toBe(mine.length);
  // "/" focuses the field, ⌘K opens the suggestion palette in it
  await page.evaluate(() => document.activeElement.blur());
  await page.keyboard.press('/');
  await expect(page.locator('#search-input')).toBeFocused();
  expect(await page.evaluate(() => __sift.store.get('palette'))).toBe(false);
  await page.evaluate(() => document.activeElement.blur());
  await page.keyboard.press(`${await modKey(page)}+KeyK`);
  await expect(page.locator('#search-input')).toBeFocused();
  await expect(page.locator('#suggest-list')).toBeVisible();
  expect(app.errors).toEqual([]);
});

test('setMarkedHtml renders <mark> only; any other tag falls back to text', async ({ page }) => {
  await openApp(page, srv, { fake: { kind: 'mac' } });
  const r = await page.evaluate(async () => {
    const dom = await import(new URL('ui/dom.js', document.baseURI).href);
    const a = document.createElement('div');
    dom.setMarkedHtml(a, 'the <mark>passport</mark> is here');
    const b = document.createElement('div');
    dom.setMarkedHtml(b, 'x <img src=x onerror="window.__pwned=1"><mark>y</mark>');
    const c = document.createElement('div');
    dom.setMarkedHtml(c, '<b>bold</b>');
    return { a: a.querySelectorAll('mark').length, aText: a.textContent, b: b.children.length, bText: b.textContent, c: c.children.length, pwned: !!window.__pwned };
  });
  expect(r).toEqual({ a: 1, aText: 'the passport is here', b: 0, bText: 'x <img src=x onerror="window.__pwned=1"><mark>y</mark>', c: 0, pwned: false });
});

test('Back / forward walk through searches (⌘[ / ⌘])', async ({ page }) => {
  const app = await boot(page, { kind: 'mac' });
  await search(page, 'invoice');
  await expect(page.locator('#results-list [role=option]')).toHaveCount(2);
  await search(page, 'passport');
  await expect.poll(() => lastQ(page)).toBe('passport');
  await page.locator('#results-list').focus();
  const mod = await modKey(page);
  await page.keyboard.press(`${mod}+BracketLeft`);
  await expect(page.locator('#search-input')).toHaveValue('invoice');
  await page.keyboard.press(`${mod}+BracketRight`);
  await expect(page.locator('#search-input')).toHaveValue('passport');
  // the toolbar arrows walk the same list and stop at its ends
  await expect(page.locator('.tb-forward')).toBeDisabled();
  await page.locator('.tb-back').click();
  await expect(page.locator('#search-input')).toHaveValue('invoice');
  await page.locator('.tb-back').click();
  await expect(page.locator('.view-home .home')).toBeVisible();
  await expect(page.locator('.tb-back')).toBeDisabled();
  expect(app.errors).toEqual([]);
});

test('Home refreshes every time it becomes visible again: a search saved meanwhile shows under Saved', async ({ page }) => {
  const app = await boot(page, { kind: 'mac' });
  const saved = page.locator('.view-home .home-line', { hasText: 'Saved' });
  await expect(saved).toContainText('Tax receipts');
  await page.evaluate(() => __siftFake.saveSearch('review-zzz', 'invoice'));
  await search(page, 'invoice');
  await expect(page.locator('#results-list [role=option]')).toHaveCount(2);
  // Home in the sidebar re-reads engine.home() (no library event happened)
  await page.locator('#view-sidebar .sb-row[data-key="home"]').click();
  await expect(saved).toContainText('review-zzz');
  // back to the search and Home again via Esc in the field: a renamed saved search shows its new name
  await page.evaluate(() => __siftFake.renameSaved(2, 'renamed-zzz'));
  await search(page, 'passport');
  await expect(page.locator('#results-list [role=option]').first()).toBeVisible();
  await page.fill('#search-input', '');
  await expect(saved).toContainText('renamed-zzz');
  // a sheet closing over Home (Settings → saved searches deleted) refreshes it too
  await page.evaluate(() => __sift.store.set({ sheet: 'settings', sheetArgs: {} }));
  await page.evaluate(() => __siftFake.deleteSaved(2));
  await page.evaluate(() => __sift.store.set({ sheet: null }));
  await expect(saved).not.toContainText('renamed-zzz');
  // debounced: one home() per return, not one per store change
  const homes = await page.evaluate(() => __siftFake.calls.filter((c) => c.method === 'home').length);
  expect(homes).toBeLessThanOrEqual(5);
  expect(app.errors).toEqual([]);
});

/** n canned text files that all match "memo", newest first by id. */
const memos = (n) => Array.from({ length: n }, (_, i) => ({ id: i + 1, rel: `Notes/memo-${String(i + 1).padStart(3, '0')}.txt`, kind: 'text', ext: 'txt',
  size: 100, ago: i + 1, content: `memo number ${i + 1}` }));
/** The page's search controller: live refresh without the 5 s throttle, and a log of its 'live' outcomes. */
const liveCtl = (page) => page.evaluate(async () => {
  const { controller } = await import(new URL('ui/views/preview/_search.js', document.baseURI).href);
  const ctl = controller({ store: __sift.store, engine: __sift.engine });
  ctl.setTiming({ liveRefreshMs: 0 });
  window.__live = [];
  ctl.on((type, data) => { if (type === 'live') window.__live.push(data.added.length); });
});
const addMemo = (page, id) => page.evaluate((nid) => {
  const e = __siftFake;
  const f = JSON.parse(JSON.stringify(e.state.files[0]));
  Object.assign(f, { id: nid, name: `memo-new-${nid}.txt`, relPath: `Notes/memo-new-${nid}.txt`, path: `${f.folder}/memo-new-${nid}.txt`, date: e.opts.now, mtime: e.opts.now });
  f.text.content = 'memo brand new';
  e.state.files.push(f);
  e.emit('library', { added: 1, changed: 0, removed: 0, ids: [nid] });
}, id);

test('live update: an older match re-ranked into the loaded rows is not counted as a new match', async ({ page }) => {
  const app = await boot(page, { kind: 'mac', files: memos(70) });
  await liveCtl(page);
  await search(page, 'memo');
  await expect.poll(() => page.evaluate(() => __sift.store.get('result') && __sift.store.get('result').hits.length)).toBe(50);
  // starring file 60 (not loaded) lifts it to the top of the relevance order; it matched all along
  await page.evaluate(() => __siftFake.setFavorite([60], true));
  await expect.poll(() => page.evaluate(() => window.__live)).toEqual([0]);
  expect(await page.evaluate(() => __sift.store.get('newMatches'))).toBe(0);
  await expect(page.locator('.res-newpill')).toBeHidden();
  // a file that really is new still shows the pill
  await addMemo(page, 500);
  await expect.poll(() => page.evaluate(() => window.__live)).toEqual([0, 1]);
  await expect(page.locator('.res-newpill')).toHaveText(/1 new match/);
  expect(app.errors).toEqual([]);
});

test('live update: applying new matches keeps a list paged past 200 rows at its depth', async ({ page }) => {
  const app = await boot(page, { kind: 'mac', files: memos(260) });
  await liveCtl(page);
  await search(page, 'memo');
  await expect.poll(() => page.evaluate(() => __sift.store.get('result') && __sift.store.get('result').hits.length)).toBe(50);
  await page.evaluate(async () => {
    const { controller } = await import(new URL('ui/views/preview/_search.js', document.baseURI).href);
    const ctl = controller({ store: __sift.store, engine: __sift.engine });
    while (__sift.store.get('result').hits.length < 250) await ctl.loadMore();
  });
  expect(await page.evaluate(() => __sift.store.get('result').hits.length)).toBe(250);
  await addMemo(page, 900);
  await expect(page.locator('.res-newpill')).toHaveText(/1 new match/);
  const live = await page.evaluate(() => window.__p11calls.filter((c) => c.method === 'search' && c.args[1].channel === 'live').map((c) => [c.args[1].offset, c.args[1].limit]));
  expect(live).toEqual([[0, 200], [200, 50]]);
  await page.locator('.res-newpill').click();
  await expect.poll(() => page.evaluate(() => __sift.store.get('result').hits[0].id)).toBe(900);
  // the same 250 rows deep (not cut back to the 200 of one live fetch); paging continues from there
  expect(await page.evaluate(() => __sift.store.get('result').hits.length)).toBe(250);
  expect(await page.evaluate(() => __sift.store.get('result').total)).toBe(261);
  expect(app.errors).toEqual([]);
});
