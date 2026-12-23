// W2-SEARCH (docs/V2-PLAN.md §3.5.3-§3.5.5, §4.2): toolbar, suggestion palette, filter bar, typing state, auto-preview
// and history against the FakeEngine: palette sections and keyboard, ">" commands, capability-gated actions, filter
// menus and pills, options that cannot narrow, short queries, the previewed top hit, the browser's Back/Forward,
// reload, recent searches, saved searches seen, the status text and the progress line, the phone toolbar.
// The first tests are pure (no browser).
import { test, expect } from 'playwright/test';
import { startServer, openApp } from '../lib.mjs';
import * as fmt from '../../../site/app/ui/format.js';
import { filterSuggestions, matchActions, actionList } from '../../../site/app/ui/views/suggest.js';
import { typeOptions, usefulChips, shownFacets, familyOf, canonRaw, narrows } from '../../../site/app/ui/views/chips.js';
import { statusPill, progressState, placeholders, PLACEHOLDER } from '../../../site/app/ui/views/topbar.js';
import { addRecent, isShortText, isSameTyping, dropWords } from '../../../site/app/ui/views/preview/_query.js';
import { cleanEntry } from '../../../site/app/ui/views/preview/_search.js';
import { waitingOnModel, blockedModelId } from '../../../site/app/ui/waiting.js';

let srv;
test.beforeAll(async () => { srv = await startServer(); });
test.afterAll(async () => { if (srv) await srv.close(); });

const WIDE = { width: 1440, height: 900 };
/** Open the app with an engine that knows the v2 settings and Home counts, and an 'invoices' tag on one file. */
async function boot(page, fake = {}, size = WIDE) {
  await page.setViewportSize(size);
  const app = await openApp(page, srv, { fake: { kind: 'mac', ...fake,
    settings: { 'search.recent': [], 'search.rememberRecent': true, 'saved.seenAt': {}, ...(fake.settings || {}) } } });
  await page.evaluate(async () => {
    const e = globalThis.__siftFake;
    const clone = (v) => JSON.parse(JSON.stringify(v));
    e.setSettings = async function setSettings(patch) {
      await this._enter('setSettings', [patch]);
      Object.assign(this.state.settings, clone(patch));
      this.emit('settings', clone(this.state.settings));
      return clone(this.state.settings);
    };
    const f = e.state.files.find((x) => x.id === 4);
    if (f) { f.tags = [...f.tags, 'invoices']; e.state.tags.push({ id: 900, name: 'invoices' }); }
    const home = e.home.bind(e);
    e.home = async () => {
      const h = await home();
      const n = (g) => e.state.files.filter((x) => x.group === g && x.status !== 'missing').length;
      h.kinds = [['photos', 'Photos'], ['videos', 'Videos'], ['audio', 'Audio'], ['documents', 'Documents'], ['code', 'Code']]
        .map(([value, label]) => ({ value, label, count: n(value), raw: `type:${value}` })).filter((k) => k.count);
      h.langs = [{ value: 'python', label: 'Python', count: 1, raw: 'lang:python' }];
      // both engines list Starred first when something is starred (core SHELVES); the FakeEngine's shelves lack it
      const starred = e.state.files.filter((x) => x.favorite && x.status !== 'missing').length;
      if (starred) h.shelves.unshift({ id: 'favorite', label: 'Starred', query: 'is:favorite', count: starred });
      return h;
    };
    const m = await import(new URL('ui/homedata.js', document.baseURI).href);
    await m.refreshHome({ now: true });
  });
  return app;
}
const get = (page, key) => page.evaluate((k) => { const v = __sift.store.get(k); return v instanceof Set ? [...v] : v; }, key);
const input = (page) => page.locator('#search-input');
const search = async (page, text) => { await page.fill('#search-input', text); await page.press('#search-input', 'Enter'); };
const hits = (page) => page.locator('#results-list [role=option]');
const palette = (page) => page.locator('#suggest-list');
const opt = (page, text) => page.locator('#suggest-list [role=option]', { hasText: text });
const section = (page, name) => page.locator(`#suggest-list [data-section="${name}"]`);
const mod = async (page) => ((await page.evaluate(async () => (await import(new URL('ui/keys.js', document.baseURI).href)).isMac)) ? 'Meta' : 'Control');
const calls = (page, method) => page.evaluate((m) => __siftFake.calls.filter((c) => c.method === m).map((c) => c.args), method);
const clean = (app) => { expect(app.requests.external()).toEqual([]); expect(app.errors).toEqual([]); };

// ---------------------------------------------------------------------------------------------------- pure
test('filters read from the text: types, tags, folders, languages, dates, marks, extensions', () => {
  const data = { tags: [{ name: 'invoices', count: 3 }, { name: 'tax 2026', count: 2 }], folders: [{ label: 'Documents', raw: 'in:"u/Documents"' }],
    langs: [{ value: 'python', label: 'Python', raw: 'lang:python', count: 4 }], exts: { '.docx': 'document', '.pdf': 'pdf' }, now: new Date(2026, 11, 21) };
  const f = (t, extra) => filterSuggestions(t, { ...data, ...extra });
  const raws = (t, extra) => f(t, extra).map((x) => x.raw);
  expect(f('pdf')).toEqual([{ raw: 'type:pdf', label: 'Only PDFs', icon: 'pdf', group: 'type', exact: true, from: 0 }]);
  expect(raws('inv')).toEqual(['tag:"invoices"']);
  expect(f('lisbon photos')[0]).toMatchObject({ raw: 'type:photos', from: 1, exact: true });
  expect(f('py')[0]).toMatchObject({ raw: 'lang:python', label: 'Python files', count: 4 });
  expect(raws('2024')).toEqual(['date:2024']);
  expect(raws('last')).toEqual(['date:last-week', 'date:last-month', 'date:last-year']);
  expect(f('trip last week')[0]).toMatchObject({ raw: 'date:last-week', from: 1 });
  expect(raws('march')).toEqual(['date:march-2026']);
  expect(raws('docu')).toEqual(expect.arrayContaining(['type:documents', 'in:"u/Documents"']));
  expect(raws('docx')).toContain('ext:docx');
  expect(raws('star')).toEqual(['is:favorite']);
  // never for text that already is query syntax, nor what is a pill already
  expect(raws('type:pdf')).toEqual([]);
  expect(raws('"last week"')).toEqual([]);
  expect(raws('pdf', { pills: [{ raw: 'type:pdf' }] })).toEqual([]);
});

test('actions: only what the engine can do, found by their other names too', () => {
  expect(actionList({}).map((a) => a.id)).toEqual(['add-folder', 'duplicates', 'activity', 'settings', 'shortcuts', 'sidebar']);
  expect(actionList({ renameFiles: true, organize: true }).map((a) => a.id)).toEqual(expect.arrayContaining(['names', 'auto-sort', 'undo']));
  const all = actionList({ renameFiles: true, organize: true });
  expect(matchActions(all, 'rename').map((a) => a.id)).toEqual(['names']);
  expect(matchActions(all, 'pref').map((a) => a.id)).toEqual(['settings']);
  expect(matchActions(all, '')).toHaveLength(all.length);
});

test('filter bar rules: what cannot narrow is not offered', () => {
  expect([narrows(0, 10), narrows(10, 10), narrows(4, 10), narrows(undefined, 10)]).toEqual([false, false, true, true]);
  const src = { total: 10, kinds: [{ value: 'photos', label: 'Photos', count: 4, raw: 'type:photos' }, { value: 'documents', label: 'Documents', count: 6, raw: 'type:documents' }],
    cats: [{ value: 'photo', label: 'Photos', count: 4, raw: 'is:photo' }, { value: 'receipt', label: 'Receipts', count: 2, raw: 'is:receipt' }], subs: { pdf: 6, spreadsheet: 2, presentation: 0 } };
  // photos = every photo-category file; all documents are PDFs; there are no presentations
  expect(typeOptions(src).map((o) => o.raw)).toEqual(['type:photos', 'type:documents', 'type:spreadsheet', 'is:receipt']);
  expect(typeOptions({ ...src, total: 6, kinds: [src.kinds[1]], cats: [], subs: {} })).toEqual([]);
  expect(typeOptions({ ...src, total: 6, kinds: [src.kinds[1]], cats: [], subs: {} }, (raw) => raw === 'type:documents').map((o) => o.raw)).toEqual(['type:documents']);
  expect(usefulChips([{ raw: 'type:photos', count: 4 }, { raw: 'is:photo', count: 4 }, { raw: 'date:today', count: 10 }], src).map((c) => c.raw)).toEqual(['type:photos']);
  expect(['type:pdf', 'is:screenshot', 'date:today', 'before:2020', 'in:x', 'tag:x', 'is:favorite', 'is:duplicate'].map((raw) => familyOf({ raw }))).toEqual(
    ['type', 'type', 'date', 'date', 'folder', 'tag', 'starred', null]);
  // hits found by meaning are not in the word counts: the list on screen decides
  const near = { total: 3, tier: 'ranked', hits: [{ group: 'documents', tags: ['home'] }, { group: 'documents', tags: [] }, { group: 'photos', tags: [] }] };
  expect(shownFacets({ total: 0, kinds: [], dates: [] }, near)).toMatchObject({ total: 3, dates: null, kinds: [{ raw: 'type:documents', count: 2 }, { raw: 'type:photos', count: 1 }] });
  expect(shownFacets({ total: 2, kinds: [1] }, near)).toEqual({ total: 3, kinds: [1] });
  expect(canonRaw('tag:"tax"')).toBe(canonRaw('tag:tax'));
  expect(canonRaw('type:photo', { photo: 'photos' })).toBe('type:photos');
});

test('status: never about downloads; progress only grows; placeholders from the library', () => {
  const lane = (o) => ({ queued: 0, running: 0, blocked: 0, failed: 0, ...o });
  const q = { paused: false, scanning: [], stages: { labels: lane({ blocked: 5 }), speech: lane({ blocked: 2 }) }, blockedByReason: { 'needs_model:tinyclip-39m': 5, 'needs_model:moonshine-base': 2 } };
  const s = statusPill(q, [], 'web', fmt, 1e6, 0, []);
  expect(`${s.text} ${s.title}`).not.toMatch(/download/i);
  expect(s.text).toBe('');
  const models = [{ id: 'tinyclip-39m', feature: 'photos', state: 'downloading' }, { id: 'moonshine-base', feature: 'speech', state: 'absent' }];
  const g = statusPill(q, [], 'web', fmt, 1e6, 0, models);
  expect(g.text).toBe('Getting the photo helper');
  expect(g.title).not.toMatch(/download/i);
  // models by feature, by name without a list; a stage this engine has no model for is not waited on
  expect(waitingOnModel(q, models)).toEqual({ labels: 'tinyclip-39m', speech: 'moonshine-base' });
  expect(waitingOnModel(q)).toEqual({ labels: 'tinyclip-39m', speech: 'moonshine-base' });
  expect(blockedModelId('labels', { 'needs_model:zeta-1': 3 }, [{ id: 'zeta-1', feature: 'photos' }])).toBe('zeta-1');
  expect(waitingOnModel({ stages: q.stages, blockedByReason: { 'unavailable:labels': 5, 'unavailable:speech': 2 } })).toEqual({});

  // the last stage (meaning vectors) and a stage this UI does not know are work too: the status and the line agree
  const last = (o) => ({ paused: false, scanning: [], stages: { text: lane(), ...o } });
  const e = statusPill(last({ embed: lane({ queued: 9 }) }), [], 'web', fmt, 1e6, 0, []);
  expect(e).toMatchObject({ text: 'Finishing up · 9 left', tone: 'busy' });
  expect(statusPill({ ...last({ embed: lane({ running: 1 }) }), failed: 3 }, [], 'web', fmt, 1e6, 0, []).tone).toBe('busy');
  expect(statusPill(last({ embed: lane({ queued: 123456 }) }), [], 'web', fmt, 1e6, 0, []).text.length).toBeLessThanOrEqual(28);
  expect(statusPill(last({ embed: lane({ queued: 9 }), ocr: lane({ queued: 2 }) }), [], 'web', fmt, 1e6, 0, []).text).toBe('Reading photos · 2 left');
  expect(statusPill(last({ later: lane({ queued: 4 }) }), [], 'web', fmt, 1e6, 0, [])).toMatchObject({ text: 'Reading files · 4 left', tone: 'busy' });
  expect(statusPill(last({ embed: lane({ blocked: 4 }) }), [], 'web', fmt, 1e6, 0, []).text).toBe('');

  const at = (n) => ({ stages: { text: lane({ queued: n }) }, scanning: [] });
  let p = progressState(null, at(100));
  expect(p.value).toBeCloseTo(0.03);
  p = progressState(p, at(40)); expect(p.value).toBeCloseTo(0.6);
  p = progressState(p, at(90)); expect(p.value).toBeCloseTo(0.6);            // more work was found: never backwards
  expect(progressState(p, at(0))).toBeNull();

  expect(placeholders(null)).toEqual([PLACEHOLDER]);
  expect(placeholders({ examples: [{ query: '"wifi password"' }, { query: 'a' }, { query: 'b' }, { query: 'c' }] })).toEqual([PLACEHOLDER, 'Try "wifi password"', 'Try a', 'Try b']);
});

test('query helpers: short text, one typing, recent list, history entries from storage', () => {
  expect(['ha', 'har', 'a b', 'type:pdf', '', '日本'].map(isShortText)).toEqual([true, false, true, false, false, false]);
  expect([isSameTyping('har', 'harbour'), isSameTyping('harbour', 'har'), isSameTyping('harbour', 'invoice')]).toEqual([true, true, false]);
  expect(dropWords('lisbon trip pdf', 2)).toBe('lisbon trip');
  expect(addRecent(['b', 'a'], ' A ')).toEqual(['A', 'b']);
  expect(addRecent(['har', 'x'], 'harbour', 20, 'har')).toEqual(['harbour', 'x']);
  expect(addRecent(Array.from({ length: 25 }, (_, i) => `q${i}`), 'new')).toHaveLength(20);
  expect(cleanEntry({ q: 5 })).toBeNull();
  expect(cleanEntry({ n: 2, q: 'a', sort: 'newest', layout: 'x', previewId: '7', junk: 1 })).toEqual({ n: 2, q: 'a', sort: 'newest', layout: 'list', previewId: null });
});

// ---------------------------------------------------------------------------------------------------- palette
test('palette: ⌘K opens it with Saved and Actions; ↓ ↑ move, Esc closes, the next Esc clears', async ({ page }) => {
  const app = await boot(page);
  await expect(palette(page)).toBeHidden();
  await page.keyboard.press(`${await mod(page)}+KeyK`);
  await expect(palette(page)).toBeVisible();
  await expect(input(page)).toBeFocused();
  await expect(input(page)).toHaveAttribute('role', 'combobox');
  await expect(input(page)).toHaveAttribute('aria-expanded', 'true');
  await expect(input(page)).toHaveAttribute('aria-controls', 'suggest-list');
  await expect(section(page, 'saved')).toContainText('Tax receipts');
  await expect(section(page, 'actions')).toContainText('Add folder');
  await expect(section(page, 'recent')).toHaveCount(0);
  // as wide as the field, right under it
  const [f, p] = await Promise.all([page.locator('.tb-field').boundingBox(), page.locator('.sg').boundingBox()]);
  expect(Math.abs(f.width - p.width)).toBeLessThanOrEqual(8);
  expect(p.y).toBeGreaterThan(f.y + f.height);
  await page.keyboard.press('ArrowDown');
  const first = palette(page).locator('[role=option]').first();
  await expect(first).toHaveAttribute('aria-selected', 'true');
  await expect(input(page)).toHaveAttribute('aria-activedescendant', await first.getAttribute('id'));
  await page.keyboard.press('ArrowUp');
  await expect(first).toHaveAttribute('aria-selected', 'false');
  // the palette is not a search: nothing ran
  expect(await get(page, 'q')).toBe('');
  await page.keyboard.type('harb');
  await expect(palette(page)).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(palette(page)).toBeHidden();
  await expect(input(page)).toHaveValue('harb');
  await page.keyboard.press('Escape');
  await expect(input(page)).toHaveValue('');
  clean(app);
});

test('palette: "/" and a programmatic focus only focus the field; a click opens it; a click elsewhere closes it', async ({ page }) => {
  const app = await boot(page);
  await page.evaluate(() => document.activeElement.blur());
  await page.keyboard.press('/');
  await expect(input(page)).toBeFocused();
  await expect(palette(page)).toBeHidden();
  await input(page).click();
  await expect(palette(page)).toBeVisible();
  await page.mouse.click(1300, 850);
  await expect(palette(page)).toBeHidden();
  await input(page).focus();
  await page.keyboard.press('ArrowDown');                              // Home has no list to enter
  await expect(palette(page)).toBeVisible();
  await page.keyboard.press('Tab');
  await expect(palette(page)).toBeHidden();
  clean(app);
});

test('palette: "pdf" offers Only PDFs and Enter makes the pill; words before it stay a search', async ({ page }) => {
  const app = await boot(page);
  await page.fill('#search-input', 'pdf');
  await expect(opt(page, 'Only PDFs')).toHaveAttribute('aria-selected', 'true');
  await page.keyboard.press('Enter');
  await expect(page.locator('.qpill')).toHaveCount(1);
  await expect(page.locator('.qpill')).toHaveAttribute('data-raw', 'type:pdf');
  await expect(input(page)).toHaveValue('');
  await expect(palette(page)).toBeHidden();
  await expect.poll(() => get(page, 'q')).toBe('type:pdf');
  await expect(hits(page).first()).toBeVisible();
  // the pill goes, then the filter word after other words is an offer, not the default
  await page.locator('.qpill .qpill-x').click();
  await page.fill('#search-input', 'invoice pdf');
  await expect(opt(page, 'Only PDFs')).toHaveAttribute('aria-selected', 'false');
  await opt(page, 'Only PDFs').click();
  await expect(input(page)).toHaveValue('invoice');
  await expect.poll(() => get(page, 'q')).toBe('type:pdf invoice');
  await expect(hits(page)).toHaveCount(1);
  clean(app);
});

test('palette: "inv" offers the tag and the files with that name; Enter without a choice searches', async ({ page }) => {
  const app = await boot(page);
  await input(page).focus();
  await page.keyboard.type('inv');
  await expect(section(page, 'filters')).toContainText('Tagged invoices');
  await expect(section(page, 'files')).toContainText('Invoice_March_2026.pdf');
  await opt(page, 'Tagged invoices').click();
  await expect(page.locator('.qpill')).toHaveAttribute('data-raw', 'tag:"invoices"');
  await expect(hits(page)).toHaveCount(1);
  await page.locator('.qpill .qpill-x').click();
  // a file opens in the preview, selected in the list of its search
  await page.fill('#search-input', 'invoice');
  await expect(opt(page, 'parse_invoice.py')).toBeVisible();
  await opt(page, 'parse_invoice.py').click();
  await expect.poll(() => get(page, 'previewId')).toBe(6);
  expect(await get(page, 'selection')).toEqual([6]);
  await expect(hits(page)).toHaveCount(2);
  // Enter with no active row is a plain search
  await page.fill('#search-input', 'pelican');
  await page.keyboard.press('Enter');
  await expect(palette(page)).toBeHidden();
  await expect.poll(() => get(page, 'q')).toBe('pelican');
  // the names search ran on its own channel, for names only
  const own = (await calls(page, 'search')).filter((a) => a[1] && a[1].channel === 'palette');
  expect(own.length).toBeGreaterThan(0);
  expect(own.every((a) => a[1].limit === 5 && a[0].includes('name:'))).toBe(true);
  clean(app);
});

test('palette: ">" shows only actions and never searches; Enter runs one', async ({ page }) => {
  const app = await boot(page);
  await search(page, 'invoice');
  await expect(hits(page)).toHaveCount(2);
  const before = (await calls(page, 'search')).length;
  await page.fill('#search-input', '>');
  await expect(palette(page).locator('[role=group]')).toHaveCount(1);
  await expect(section(page, 'actions')).toContainText('Find duplicates');
  await expect(section(page, 'actions')).toContainText('Suggest names for unclear files');
  await page.fill('#search-input', '>sett');
  await expect(palette(page).locator('[role=option]')).toHaveCount(1);
  await expect(opt(page, 'Settings')).toHaveAttribute('aria-selected', 'true');
  await page.waitForTimeout(800);
  expect((await calls(page, 'search')).length).toBe(before);
  await input(page).focus();
  await page.keyboard.press('Enter');
  await expect.poll(() => get(page, 'sheet')).toBe('settings');
  await expect(input(page)).toHaveValue('invoice');                    // the search is as it was
  await page.keyboard.press('Escape');
  // Esc in a command goes back to the search, too
  await page.fill('#search-input', '>dup');
  await page.keyboard.press('Escape');
  await expect(input(page)).toHaveValue('invoice');
  await page.fill('#search-input', '>dup');
  await page.keyboard.press('Enter');
  await expect.poll(() => get(page, 'q')).toBe('is:duplicate');
  clean(app);
});

test('palette: actions an engine cannot do are hidden', async ({ page }) => {
  const app = await boot(page, { kind: 'web', caps: { organize: false, renameFiles: false } });
  await page.fill('#search-input', '>');
  await expect(section(page, 'actions')).toContainText('Add folder');
  await expect(section(page, 'actions')).not.toContainText('Suggest names for unclear files');
  await expect(section(page, 'actions')).not.toContainText('Undo');
  await page.fill('#search-input', '>toggle');
  await page.keyboard.press('Enter');
  await expect(page.locator('body')).toHaveAttribute('data-sidebar', 'hidden');
  await expect(page.locator('.tb-brand')).toBeVisible();
  clean(app);
});

// ---------------------------------------------------------------------------------------------------- filter bar
test('filter bar: a menu choice becomes a pill, shows on its button and is replaced or taken off there', async ({ page }) => {
  const app = await boot(page);
  const bar = page.locator('#view-chips');
  await expect(bar.locator('[data-fb]').first()).toBeVisible();         // on Home as well
  await expect(bar.locator('.chip[data-raw]')).toHaveCount(0);
  await bar.locator('[data-fb="type"]').click();
  const menu = page.getByRole('menu', { name: 'Type' });
  await expect(menu).toBeVisible();
  expect(await get(page, 'popover')).toMatchObject({ kind: 'filterbar', args: { menu: 'type' } });
  await expect(bar.locator('[data-fb="type"]')).toHaveAttribute('aria-expanded', 'true');
  await expect(menu.locator('.fb-item', { hasText: 'Photos' }).locator('.menu-key')).toHaveText('4');
  await expect(menu.locator('.fb-item').first()).toBeFocused();
  await expect(menu.locator('.fb-item', { hasText: 'PDFs' }).locator('.menu-key')).not.toHaveText('');
  await menu.locator('.fb-item', { hasText: 'PDFs' }).click();
  await expect(page.locator('.qpill')).toHaveAttribute('data-raw', 'type:pdf');
  await expect(bar.locator('[data-fb-active="type"]')).toContainText('Type: PDFs');
  // another type replaces it; its counts are those of the other filters, not of "PDFs"
  await bar.locator('[data-fb="type"]').click();
  await expect(menu.locator('.fb-item[aria-checked="true"]')).toHaveText(/PDFs/);
  await menu.locator('.fb-item', { hasText: 'Code' }).click();
  await expect(page.locator('.qpill')).toHaveCount(1);
  await expect.poll(() => get(page, 'q')).toBe('type:code');
  await expect(bar.locator('[data-fb-active="type"]')).toContainText('Type: Code');
  await bar.locator('[data-fb-active="type"] .fb-x').click();
  await expect(page.locator('.qpill')).toHaveCount(0);
  await expect(page.locator('.view-home .home')).toBeVisible();
  clean(app);
});

test('filter bar: date and tag; menus work from the keyboard; ⋯ keeps size, language and found in', async ({ page }) => {
  const app = await boot(page);
  const bar = page.locator('#view-chips');
  await bar.locator('[data-fb="date"]').click();
  const date = page.getByRole('menu', { name: 'Date' });
  await expect(date.locator('.fb-item').first()).toBeFocused();
  await page.keyboard.press('ArrowDown');
  await expect(date.locator('.fb-item').nth(1)).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(date).toHaveCount(0);
  await expect(bar.locator('[data-fb="date"]')).toBeFocused();
  await bar.locator('[data-fb="date"]').click();
  await date.getByLabel('From date').fill('2026-01-01');
  await date.getByLabel('To date').fill('2026-06-30');
  await date.getByRole('button', { name: 'Apply' }).click();
  await expect(page.locator('.qpill')).toHaveAttribute('data-raw', 'date:2026-01-01..2026-06-30');
  await page.locator('.qpill .qpill-x').click();

  await bar.locator('[data-fb="tag"]').click();
  await page.getByRole('menu', { name: 'Tag' }).locator('.fb-item', { hasText: 'receipts' }).click();
  await expect(bar.locator('[data-fb-active="tag"]')).toContainText('Tag: receipts');
  await expect(hits(page)).toHaveCount(2);
  await page.locator('.qpill .qpill-x').click();

  await bar.locator('.chip-more').click();
  const more = page.locator('.p11-pop.mf');
  await expect(more).toContainText('Size');
  await expect(more).toContainText('Language');
  await expect(more).toContainText('Found in');
  await more.locator('[data-raw="size:>10mb"]').click();
  await expect(page.locator('.qpill')).toHaveAttribute('data-raw', 'size:>10mb');
  clean(app);
});

test('filter bar: Starred turns on and off, and is not offered when nothing is starred', async ({ page }) => {
  const app = await boot(page);
  const star = page.locator('#view-chips [data-fb="starred"]');
  await expect(star).toHaveText('Starred');
  await expect(star).toHaveAttribute('aria-pressed', 'false');
  await star.click();
  await expect(page.locator('.qpill')).toHaveAttribute('data-raw', 'is:favorite');
  await expect(star).toHaveAttribute('aria-pressed', 'true');
  await expect(hits(page)).toHaveCount(1);
  expect((await get(page, 'result')).hits.map((x) => x.favorite)).toEqual([true]);
  await star.click();
  await expect(page.locator('.qpill')).toHaveCount(0);
  await expect(page.locator('.view-home .home')).toBeVisible();
  await expect(star).toHaveAttribute('aria-pressed', 'false');
  // it narrows a search, too, next to its words
  await search(page, 'pelican');
  await expect(hits(page).nth(1)).toBeVisible();
  await star.click();
  await expect.poll(() => get(page, 'q')).toBe('is:favorite pelican');
  await star.click();
  await expect.poll(() => get(page, 'q')).toBe('pelican');
  // nothing starred: no button, on Home or on results
  await page.evaluate(async () => {
    const e = __sift.engine;
    await e.setFavorite(e.state.files.filter((x) => x.favorite).map((x) => x.id), false);
    await (await import(new URL('ui/homedata.js', document.baseURI).href)).refreshHome({ now: true });
  });
  await expect(star).toHaveCount(0);
  await page.locator('#view-sidebar .sb-row[data-key="home"]').click();
  await expect(page.locator('#view-chips [data-fb="type"]')).toBeVisible();
  await expect(star).toHaveCount(0);
  clean(app);
});

test('filter bar: Folder lists the folders of the library on Home and those of the matches on results', async ({ page }) => {
  const app = await boot(page);
  const bar = page.locator('#view-chips');
  const menu = page.getByRole('menu', { name: 'Folder' });
  await bar.locator('[data-fb="folder"]').click();
  await expect(menu.locator('.fb-item', { hasText: 'Documents' })).toBeVisible();
  await expect(menu.locator('.fb-item', { hasText: 'Music' })).toBeVisible();
  await expect(menu.locator('.fb-item', { hasText: '.ssh' })).toHaveCount(0);
  expect(await calls(page, 'listFolders')).toContainEqual([1, '']);
  await menu.locator('.fb-item', { hasText: 'Documents' }).click();
  await expect(menu).toHaveCount(0);
  await expect(page.locator('.qpill')).toHaveAttribute('data-raw', /^in:"?[^"]+\/Documents"?$/);
  await expect(bar.locator('[data-fb-active="folder"]')).toContainText('Folder: Documents');
  await bar.locator('[data-fb-active="folder"] .fb-x').click();
  await expect(page.locator('.qpill')).toHaveCount(0);

  // on results: only the folders the matches are in, with their counts; another choice replaces the first
  await search(page, 'invoice');
  await expect(hits(page)).toHaveCount(2);
  await bar.locator('[data-fb="folder"]').click();
  await expect(menu.locator('.fb-item')).toHaveCount(2);
  await expect(menu.locator('.fb-item', { hasText: 'Code' }).locator('.menu-key')).toHaveText('1');
  await menu.locator('.fb-item', { hasText: 'Code' }).click();
  await expect(page.locator('.qpill')).toHaveAttribute('data-raw', 'in:Code');
  await expect(hits(page)).toHaveCount(1);
  await expect(hits(page).first()).toContainText('parse_invoice.py');
  await bar.locator('[data-fb="folder"]').click();
  await expect(menu.locator('.fb-item[aria-checked="true"]')).toHaveText(/Code/);
  await menu.locator('.fb-item', { hasText: 'Documents' }).click();
  await expect(page.locator('.qpill')).toHaveCount(1);
  await expect.poll(() => get(page, 'q')).toBe('in:Documents invoice');
  await expect(bar.locator('[data-fb-active="folder"]')).toContainText('Folder: Documents');
  clean(app);
});

test('filter bar: options and suggestions that cannot narrow are hidden', async ({ page }) => {
  const app = await boot(page);
  await search(page, 'type:photos');
  await expect(hits(page).first()).toBeVisible();
  // every hit is a photo: no "Photos" suggestion, and nothing a suggestion covers completely
  const f = () => page.evaluate(() => {
    const x = __sift.store.get('facets');
    const all = [...x.kinds, ...x.dates, ...x.folders, ...x.langs, ...x.tags, ...x.cats];
    return [...document.querySelectorAll('#view-chips .chip[data-raw]')].map((c) => (all.find((o) => o.raw === c.dataset.raw) || {}).count).filter((n) => !(n > 0 && n < x.total)).length;
  });
  await expect.poll(() => page.evaluate(() => Boolean(__sift.store.get('facets')))).toBe(true);
  expect(await f()).toBe(0);
  await expect(page.locator('#view-chips .chip[data-raw="type:photo"]')).toHaveCount(0);
  // one hit: there is nothing to narrow at all, only the active filter and ⋯ stay
  await page.locator('.qpill .qpill-x').click();
  await search(page, 'said:passport');
  await expect(hits(page)).toHaveCount(1);
  await expect(page.locator('#view-chips .chip[data-raw]')).toHaveCount(0);
  await expect(page.locator('#view-chips [data-fb="date"], #view-chips [data-fb="tag"], #view-chips [data-fb="folder"]')).toHaveCount(0);
  await expect(page.locator('#view-chips .chip-more')).toBeVisible();
  clean(app);
});

// ---------------------------------------------------------------------------------------------------- typing, preview
test('typing state: under three characters never says that nothing contains the text', async ({ page }) => {
  const app = await boot(page);
  await page.evaluate(() => {
    window.__seen = [];
    new MutationObserver(() => { if (/Nothing contains/.test(document.getElementById('view-results').textContent)) window.__seen.push(__sift.store.get('q')); })
      .observe(document.getElementById('view-results'), { childList: true, subtree: true, characterData: true });
  });
  await input(page).focus();
  await page.keyboard.type('ha');
  await expect.poll(async () => { const r = await get(page, 'result'); return r && r.q; }).toBe('ha');
  expect((await get(page, 'result')).typing).toBe(true);
  await expect(page.locator('.sg-foot')).toHaveText('Keep typing to search inside files');
  // settled, and then Enter: files whose name starts a word with it are still found, never "no file name has it"
  await page.waitForTimeout(900);
  const names = () => page.evaluate(() => { const r = __sift.store.get('result'); return { tier: r.tier, some: r.total > 0 }; });
  expect(await names()).toEqual({ tier: 'names', some: true });
  await page.fill('#search-input', 'zq');
  await expect.poll(async () => { const r = await get(page, 'result'); return r && `${r.q} ${r.total}`; }).toBe('zq 0');
  await page.waitForTimeout(900);                                       // settled: still too short to say "nothing"
  expect((await get(page, 'result')).typing).toBe(true);
  await page.keyboard.press('Escape');
  await expect(page.locator('#view-results')).not.toContainText('Nothing contains');
  expect(await page.evaluate(() => window.__seen)).toEqual([]);
  // a real word that is nowhere does say so once it settled
  await search(page, 'zzyzxq');
  await expect(page.locator('#view-results')).toContainText('Nothing contains');
  expect((await get(page, 'result')).typing).toBe(false);
  clean(app);
});

test('auto-preview: a settled query previews its top hit in a wide window without selecting it', async ({ page }) => {
  const app = await boot(page);
  await input(page).focus();
  await page.keyboard.type('invoice');
  await expect.poll(() => get(page, 'previewId')).not.toBeNull();        // 600 ms after the last key, no Enter
  const top = await page.evaluate(() => __sift.store.get('result').hits[0].id);
  expect(await get(page, 'previewId')).toBe(top);
  expect(await get(page, 'selection')).toEqual([]);
  await expect(page.locator('body')).toHaveAttribute('data-pane', 'open');
  await expect(page.getByRole('toolbar', { name: 'Selected files' })).toBeHidden();
  await expect(input(page)).toBeFocused();
  // a new query moves on to its own top hit; a file the user picked stays while it is still a match
  await search(page, 'pelican');
  await expect.poll(() => page.evaluate(() => { const s = __sift.store; const r = s.get('result'); return r && r.q === 'pelican' && s.get('previewId') === r.hits[0].id; })).toBe(true);
  // closing the preview is respected for this query
  await page.evaluate(() => __sift.store.set({ previewId: null }));
  await page.evaluate(async () => { const { controller } = await import(new URL('ui/views/preview/_search.js', document.baseURI).href); await controller({ store: __sift.store }).rerun(); });
  expect(await get(page, 'previewId')).toBeNull();
  // narrow windows keep the list: the preview is a slide-over there
  await page.setViewportSize({ width: 900, height: 800 });
  await search(page, 'harbour');
  await expect(hits(page).first()).toBeVisible();
  expect(await get(page, 'previewId')).toBeNull();
  clean(app);
});

// ---------------------------------------------------------------------------------------------------- history
test('history: the browser\'s Back and Forward walk the searches; the URL never changes; a reload keeps the search', async ({ page }) => {
  const app = await boot(page);
  const url = page.url();
  await search(page, 'invoice');
  await expect(hits(page)).toHaveCount(2);
  await search(page, 'pelican');
  await expect.poll(async () => (await get(page, 'result')).q).toBe('pelican');
  // pick the second hit: Back and Forward bring the preview back, too
  const second = await page.evaluate(() => __sift.store.get('result').hits[1].id);
  await hits(page).nth(1).click();
  await page.waitForTimeout(400);
  await page.goBack();
  await expect(input(page)).toHaveValue('invoice');
  await expect(hits(page)).toHaveCount(2);
  await page.goBack();
  await expect(page.locator('.view-home .home')).toBeVisible();
  await expect(input(page)).toHaveValue('');
  await page.goForward();
  await expect(input(page)).toHaveValue('invoice');
  await page.goForward();
  await expect(input(page)).toHaveValue('pelican');
  await expect.poll(() => get(page, 'previewId')).toBe(second);
  expect(await get(page, 'selection')).toEqual([]);
  expect(page.url()).toBe(url);
  await expect(page.locator('.tb-forward')).toBeDisabled();
  // typing on is one search in the history, not one per pause
  await page.fill('#search-input', '');
  await input(page).focus();
  await page.keyboard.type('harb');
  await expect.poll(async () => { const r = await get(page, 'result'); return r && r.q === 'harb' && !r.typing; }).toBe(true);
  await page.keyboard.type('our');
  await expect.poll(async () => { const r = await get(page, 'result'); return r && r.q === 'harbour' && !r.typing; }).toBe(true);
  expect((await get(page, 'back')).map((e) => e.q)).toEqual(['', 'invoice', 'pelican']);

  await page.reload();
  await page.waitForFunction(() => globalThis.__sift && globalThis.__sift.ready);
  await expect(input(page)).toHaveValue('harbour');
  await expect(hits(page).first()).toBeVisible();
  await page.locator('.tb-back').click();
  await expect(input(page)).toHaveValue('pelican');
  expect(page.url()).toBe(url);
  clean(app);
});

test('history: "Delete all Sift data" forgets the searches: neither Back nor any storage of the page has them', async ({ page }) => {
  const app = await boot(page);
  const url = page.url();
  // what this tab keeps: the text is in sessionStorage only, never in the browser's own history entries
  const kept = () => page.evaluate(() => JSON.stringify([history.state, { ...sessionStorage }, { ...localStorage }]));
  await search(page, 'pelican');
  await expect(hits(page).first()).toBeVisible();
  await search(page, 'lighthouse4821');
  await expect(hits(page)).toHaveCount(1);
  expect(await kept()).toContain('lighthouse4821');
  expect(await page.evaluate(() => JSON.stringify(history.state))).not.toMatch(/lighthouse|pelican/);

  // the browser app's wipe: the engine's data goes and the page reloads into an empty library
  const js = await page.evaluate(() => fetch(new URL('engine/index.js', document.baseURI).href).then((r) => r.text()));
  expect(js).toContain('const OPTS = {');
  await page.route(/\/app\/engine\/index\.js(\?.*)?$/, (route) => route.fulfill({ status: 200, contentType: 'text/javascript', body: js.replace('const OPTS = {', 'const OPTS = {"empty":true,') }));
  await page.reload();
  await page.waitForFunction(() => globalThis.__sift && globalThis.__sift.ready);
  expect(await get(page, 'roots')).toEqual([]);
  expect(await kept()).not.toMatch(/lighthouse|pelican/);
  for (const go of ['goBack', 'goBack', 'goForward', 'goForward']) {
    await page[go]();
    await page.waitForTimeout(300);
    expect(await get(page, 'q')).toBe('');
    expect(await get(page, 'result')).toBeNull();
    await expect(input(page)).toHaveValue('');
    expect(await kept()).not.toMatch(/lighthouse|pelican/);
  }
  expect(page.url()).toBe(url);
  clean(app);
});

test('history: a later visit in the same tab keeps the searches of the earlier one apart', async ({ page }) => {
  const app = await boot(page);
  await search(page, 'invoice');
  await expect(hits(page)).toHaveCount(2);
  await page.goto(srv.url);                                     // the landing page, then the app again
  await page.goto(srv.appUrl + '?sw=0');
  await page.waitForFunction(() => globalThis.__sift && globalThis.__sift.ready);
  await expect(input(page)).toHaveValue('');
  await expect(page.locator('.tb-back')).toBeDisabled();
  await search(page, 'pelican');
  await expect(hits(page).first()).toBeVisible();
  await page.goBack();
  await expect(input(page)).toHaveValue('');
  await page.goBack();                                          // the landing page
  await page.goBack();                                          // the first visit: its own search
  await page.waitForFunction(() => globalThis.__sift && globalThis.__sift.ready);
  await expect(input(page)).toHaveValue('invoice');
  await expect(hits(page)).toHaveCount(2);
  expect(app.requests.external()).toEqual([]);
});

// ---------------------------------------------------------------------------------------------------- recents, saved
test('recent searches: stored newest first, offered on an empty field, cleared; not kept when turned off', async ({ page }) => {
  const app = await boot(page);
  await search(page, 'invoice');
  await search(page, 'pelican');
  await search(page, 'invoice');
  await expect.poll(async () => (await get(page, 'settings'))['search.recent']).toEqual(['invoice', 'pelican']);
  // browsing (a filter from the sidebar) is not a search the user typed
  await page.locator('#view-sidebar .sb-row[data-key="home"]').click();
  await input(page).click();
  await expect(section(page, 'recent').locator('[role=option]')).toHaveText(['invoice', 'pelican']);
  await opt(page, 'pelican').click();
  await expect(input(page)).toHaveValue('pelican');
  await expect(hits(page).first()).toBeVisible();
  await page.fill('#search-input', '');
  await input(page).click();
  await section(page, 'recent').getByRole('button', { name: 'Clear' }).click();
  await expect(section(page, 'recent')).toHaveCount(0);
  await expect(palette(page)).toBeVisible();
  await expect.poll(async () => (await get(page, 'settings'))['search.recent']).toEqual([]);
  // turned off: what was stored is erased, nothing new is stored, and turning it on again brings nothing back
  await search(page, 'pelican');
  await expect.poll(async () => (await get(page, 'settings'))['search.recent']).toEqual(['pelican']);
  await page.evaluate(() => __siftFake.setSettings({ 'search.rememberRecent': false }));
  await expect.poll(() => page.evaluate(() => __siftFake.state.settings['search.recent'])).toEqual([]);
  await search(page, 'harbour');
  await expect(hits(page).first()).toBeVisible();
  await page.fill('#search-input', '');
  await input(page).click();
  await expect(section(page, 'recent')).toHaveCount(0);
  await page.keyboard.press('Escape');
  await page.evaluate(() => __siftFake.setSettings({ 'search.rememberRecent': true }));
  await input(page).click();
  await expect(palette(page)).toBeVisible();
  await expect(section(page, 'recent')).toHaveCount(0);
  expect((await get(page, 'settings'))['search.recent']).toEqual([]);
  clean(app);
});

test('opening a saved search marks it seen', async ({ page }) => {
  const app = await boot(page);
  await input(page).click();
  await opt(page, 'Tax receipts').click();
  const saved = await page.evaluate(() => __siftFake.state.saved.find((s) => s.name === 'Tax receipts'));
  await expect.poll(async () => Number((await get(page, 'settings'))['saved.seenAt'][String(saved.id)])).toBeGreaterThan(1e9);
  await expect.poll(() => get(page, 'result')).not.toBeNull();
  clean(app);
});

test('a filter typed after the words keeps its counts when it turns into a pill', async ({ page }) => {
  const app = await boot(page);
  await search(page, 'passport type:pdf');
  await expect.poll(() => get(page, 'q')).toBe('type:pdf passport');
  await expect.poll(async () => { const f = await get(page, 'facets'); return f && f.q; }).toBe('type:pdf passport');
  clean(app);
});

test('opening Sift writes no history entry; the first search does', async ({ page }) => {
  const app = await boot(page);
  expect(await page.evaluate(() => Boolean(history.state && history.state.sift))).toBe(false);
  await search(page, 'invoice');
  await expect.poll(() => page.evaluate(() => Boolean(history.state && history.state.sift && history.state.sift.n))).toBe(true);
  await page.goBack();
  await expect.poll(() => get(page, 'q')).toBe('');
  await expect(page.locator('body')).not.toHaveClass(/mode-results/);
  clean(app);
});

// ---------------------------------------------------------------------------------------------------- toolbar
test('toolbar: centred field, quiet status, progress line while reading', async ({ page }) => {
  const app = await boot(page);
  const [bar, field] = await Promise.all([page.locator('.app-toolbar').boundingBox(), page.locator('.tb-field').boundingBox()]);
  expect(field.width).toBeLessThanOrEqual(680);
  expect(field.height).toBe(36);
  expect(Math.abs((field.x + field.width / 2) - (bar.x + bar.width / 2))).toBeLessThan(24);
  await expect(page.locator('.tb-more')).toBeHidden();
  const queue = (n) => page.evaluate((left) => {
    const q = JSON.parse(JSON.stringify(__sift.store.get('queue')));
    const idle = Object.fromEntries(Object.keys(q.stages || {}).map((k) => [k, { queued: 0, running: 0, blocked: 0, failed: 0 }]));
    q.stages = { ...idle, text: { queued: left, running: 0, blocked: 0, failed: 0 } };
    __siftFake.emit('queue', q);
  }, n);
  await queue(0);                                                       // the fake engine starts in the middle of its work
  await expect(page.locator('.tb-progress')).toBeHidden();
  await queue(200);
  const line = page.getByRole('progressbar', { name: 'Reading your files' });
  await expect(line).toBeVisible();
  await expect(page.locator('#status-pill')).toContainText('Reading documents · 200 left');
  await queue(50);
  await expect(line).toHaveAttribute('aria-valuenow', '75');
  expect((await line.boundingBox()).height).toBe(2);
  await queue(0);
  await expect(page.locator('.tb-progress')).toBeHidden();
  await expect(page.locator('#status-pill')).toContainText('Up to date');
  await expect(page.locator('#status-pill')).not.toContainText(/download/i);
  await page.locator('#status-pill').click();
  await expect.poll(() => get(page, 'sheet')).toBe('activity');
  clean(app);
});

test('phone: the status is a dot, settings and history are in ⋯, the palette spans the window', async ({ page }) => {
  const app = await boot(page, {}, { width: 390, height: 844 });
  await expect(page.locator('.tb-gear')).toBeHidden();
  await expect(page.locator('.tb-status-text')).toBeHidden();
  await input(page).click();
  await expect.poll(async () => { const b = await page.locator('.sg').boundingBox(); return [Math.round(b.x), Math.round(b.width)]; }).toEqual([8, 374]);   // once it has sprung open
  await page.keyboard.press('Escape');
  await page.locator('.tb-more').click();
  await page.getByRole('menuitem', { name: 'Settings' }).click();
  await expect.poll(() => get(page, 'sheet')).toBe('settings');
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
  clean(app);
});
