// W3-SHEETS (docs/V2-PLAN.md §3.5.1, §4.1 D1 and D3, §4.2, §5.2) against the FakeEngine: the Settings sheet (nav, Search
// switches and Clear, Tags rename / merge / delete with the sidebar following, helper cards per feature), Activity
// without dead downloads and with its offers, the Helpers sheet, banners, shortcuts, and text contrast in both themes.
// The first tests are pure (no browser).
import { test, expect } from 'playwright/test';
import { readFileSync } from 'node:fs';
import { startServer, open, calls } from './sheets-util.mjs';
import { helperCards, helperOffers, looksForeign, featureOf, downloadLabel, OFFER_TEXT_PHOTOS } from '../../../site/app/ui/views/helpers.js';
import { stageRows } from '../../../site/app/ui/views/activity.js';
import { renameEffect, locationRows } from '../../../site/app/ui/views/settings.js';
import { ICON_NAMES } from '../../../site/app/ui/dom.js';
import * as fmt from '../../../site/app/ui/format.js';

let srv;
test.beforeAll(async () => { srv = await startServer(); });
test.afterAll(async () => { if (srv) await srv.close(); });

const M = (id, feature, mb, over = {}) => ({ id, label: id, purpose: `What ${id} does`, bytes: mb * 1e6, downloadBytes: mb * 1e6, host: 'this site',
  licence: 'MIT', bundle: false, state: 'absent', feature, auto: false, role: 'primary', ...over });
const POTION = (o = {}) => M('potion-base-8M', 'meaning', 8, { label: 'Meaning search', auto: true, state: 'ready', ...o });
const CLIP = (o = {}) => M('tinyclip-39m', 'photos', 89, { label: 'Photo search', bundle: true, ...o });
const SPEECH = (o = {}) => M('moonshine-base', 'speech', 87, { label: 'Speech (English)', bundle: true, ...o });
const VAD = (o = {}) => M('silero-vad', 'speech', 2, { label: 'Speech segments', bundle: true, role: 'optional', ...o });
const MULTI = (o = {}) => M('whisper-base', 'speech', 98, { label: 'Speech (many languages)', role: 'optional', ...o });
const OCR = (o = {}) => M('ppocr-v5', 'ocr', 28, { label: 'Better text in photos', role: 'optional', licence: 'Apache-2.0', ...o });
const ALL = () => [POTION(), CLIP(), SPEECH(), VAD(), OCR(), MULTI()];
const lane = (o = {}) => ({ queued: 0, running: 0, done: 0, failed: 0, blocked: 0, ratePerMin: null, etaSec: null, ...o });
const queue = (stages, blockedByReason = {}, o = {}) => ({ stages: { text: lane({ done: 25 }), ...stages }, blockedByReason, failed: 0, failedByReason: {}, current: null, ...o });

/** The app with an engine that knows the v2 settings (the FakeEngine rejects keys it does not list). */
async function boot(page, fake = {}, size = { width: 1280, height: 860 }) {
  await page.setViewportSize(size);
  const app = await open(page, srv, { kind: 'web', ...fake, caps: { serviceWorker: false, semanticSearch: true, imageSearch: true, ...(fake.caps || {}) },
    settings: { 'search.recent': [], 'search.rememberRecent': true, 'search.meaning': true, 'saved.seenAt': {}, ...(fake.settings || {}) } });
  await page.evaluate(() => {
    const e = globalThis.__siftFake;
    const clone = (v) => JSON.parse(JSON.stringify(v));
    e.setSettings = async function setSettings(patch) {
      await this._enter('setSettings', [patch]);
      Object.assign(this.state.settings, clone(patch));
      this.emit('settings', clone(this.state.settings));
      return clone(this.state.settings);
    };
  });
  return app;
}
const openSettings = (page, section) => page.evaluate((s) => __sift.store.set({ sheet: 'settings', sheetArgs: { section: s } }), section);
const panel = (page) => page.getByRole('tabpanel');
const args = async (page, method) => (await calls(page, method)).map((c) => c.args);
const sideTags = (page) => page.locator('#view-sidebar .sb-sec[data-sec="tags"] .sb-name');
const tagRow = (page, name) => page.locator(`.tag-row[data-tag="${name}"]`);

// ------------------------------------------------------------------------------------------------ pure
test('pure: one card per feature, the segment finder folded into speech, legacy and optional models on their own', () => {
  const cards = helperCards([...ALL(), M('whisper-tiny.en', 'speech', 43, { label: 'Speech (English)', role: 'legacy', state: 'ready' })]);
  expect(cards.map((c) => [c.feature, c.ids])).toEqual([
    ['meaning', ['potion-base-8M']], ['photos', ['tinyclip-39m']], ['speech', ['moonshine-base', 'silero-vad']],
    ['speech', ['whisper-tiny.en']], ['speech-multi', ['whisper-base']], ['ocr', ['ppocr-v5']]]);
  expect(cards[2]).toMatchObject({ id: 'moonshine-base', label: 'Speech (English)', bytes: 89e6, downloadBytes: 89e6, state: 'absent' });
  // the segment finder listed first still leaves the speech model as the card's name
  expect(helperCards([VAD(), SPEECH()])[0]).toMatchObject({ id: 'moonshine-base', ids: ['moonshine-base', 'silero-vad'] });
  const half = helperCards([SPEECH({ state: 'downloading', received: 40e6, downloadBytes: 47e6 }), VAD({ state: 'ready', downloadBytes: 0 })])[0];
  expect(half).toMatchObject({ state: 'downloading', received: 42e6, downloadBytes: 47e6 });
  expect(helperCards([SPEECH({ state: 'ready' }), VAD({ state: 'ready' })])[0].state).toBe('ready');
  expect(helperCards([SPEECH({ state: 'ready' }), VAD({ state: 'failed', error: 'E_DOWNLOAD' })])[0]).toMatchObject({ state: 'failed', error: 'E_DOWNLOAD' });
  // engines before v2 name no feature
  expect(featureOf({ id: 'whisper-base', label: 'Speech recognition' })).toBe('speech');
  expect(featureOf({ id: 'tesseract-eng', label: 'Text in images' })).toBe('ocr');
  expect(helperCards(null)).toEqual([]);
  // the engine sends a legacy model once more when it is not installed: no card, and no offer to download it
  for (const state of ['absent', 'failed']) {
    expect(helperCards([SPEECH({ state: 'ready' }), M('whisper-tiny.en', 'speech', 43, { role: 'legacy', state })]).map((c) => c.id)).toEqual(['moonshine-base']);
  }
});

test('pure: a download button never says 0 bytes', () => {
  expect(downloadLabel(0, fmt)).toBe('Download');
  expect(downloadLabel(28e6, fmt)).toBe('Download 28 MB');
});

test('pure: Activity rows leave out what the engine cannot run and never wait on an unlisted model (D1)', () => {
  const by = (q, models) => Object.fromEntries(stageRows(q, models, { transcribeAudio: true, videoText: true }).map((r) => [r.key, r.state]));
  expect(by(queue({ labels: lane({ blocked: 9 }) }, { 'needs_model:mobileclip-s0': 9 }), ALL())).toEqual({ text: 'done' });
  expect(by(queue({ labels: lane() }, { 'unavailable:labels': 9 }), ALL())).toEqual({ text: 'done' });
  expect(by(queue({ labels: lane({ done: 4, blocked: 5 }) }, { 'needs_model:mobileclip-s0': 5 }), ALL())).toEqual({ text: 'done', labels: 'done' });
  expect(by(queue({ labels: lane({ blocked: 9 }) }, { 'needs_model:tinyclip-39m': 9 }), ALL())).toEqual({ text: 'done', labels: 'model' });
  expect(by(queue({ embed: lane({ done: 5, queued: 20 }), ocr: lane({ queued: 2 }) }), ALL())).toEqual({ text: 'done', ocr: 'run', embed: 'run' });
  expect(by(queue({ embed: lane({ blocked: 25 }) }, { 'needs_model:potion-base-8M': 25 }), ALL())).toEqual({ text: 'done', embed: 'model' });
  expect(by(queue({ speech: lane({ done: 1 }) }), ALL())).toEqual({ text: 'done', speech: 'done' });
});

test('pure: offers need a listed helper that is not installed, enough files, and were not closed', () => {
  const p = { textPhotos: OFFER_TEXT_PHOTOS, foreign: 2, heard: 3 };
  const ids = (...a) => helperOffers(...a).map((o) => o.id);
  expect(ids(ALL(), p)).toEqual(['ocr', 'speech-multi']);
  expect(ids(ALL(), { ...p, textPhotos: OFFER_TEXT_PHOTOS - 1 })).toEqual(['speech-multi']);
  expect(ids(ALL(), { ...p, foreign: 1 })).toEqual(['ocr']);                      // one of three is not a pattern
  expect(ids(ALL(), p, ['ocr'])).toEqual(['speech-multi']);
  expect(ids([OCR({ state: 'ready' }), MULTI({ state: 'ready' })], p)).toEqual([]);
  expect(ids([OCR({ bytes: 0, downloadBytes: 0 })], p)).toEqual([]);
  expect(ids([POTION(), CLIP()], p)).toEqual([]);
  expect(ids([M('whisper-base', null, 148, { label: 'Speech recognition' })], p)).toEqual([]);   // the Mac's only speech helper
  expect(ids([MULTI({ role: 'primary' })], p)).toEqual([]);                      // the same on a v2 Mac
});

test('pure: which transcripts look like another language', () => {
  expect(looksForeign('Remind me to renew the passport before we fly to Lisbon, and call the bank about the card.', 20)).toBe(false);
  expect(looksForeign('Ich habe gestern mit meiner Schwester telefoniert und wir haben beschlossen, im Sommer nach Portugal zu fahren.', 20)).toBe(true);
  expect(looksForeign('', 45)).toBe(true);
  expect(looksForeign('', 5)).toBe(false);
  expect(looksForeign('Okay.', 6)).toBe(false);
  expect(looksForeign('(speaking in foreign language)', 30)).toBe(true);
  expect(looksForeign('you you you '.repeat(30), 60)).toBe(true);
  expect(looksForeign('passport renewal Tuesday', 8)).toBe(false);
});

test('pure: renaming onto another tag is a merge, a change of case is not', () => {
  const tags = [{ name: 'receipts' }, { name: 'Tax 2026' }];
  expect(renameEffect(tags, 'receipts', 'tax 2026')).toBe('merge');
  expect(renameEffect(tags, 'receipts', 'Receipts')).toBe('rename');
  expect(renameEffect(tags, 'receipts', ' receipts ')).toBe('same');
  expect(renameEffect(tags, 'receipts', '')).toBe('same');
  expect(renameEffect(tags, 'receipts', 'invoices')).toBe('rename');
});

test('pure: where the data is, without "0 bytes" for what the browser only measures as a whole', () => {
  const web = [{ label: 'Index, journal and thumbnails (this browser, OPFS /sift)', path: 'OPFS /sift/pool', bytes: 218e6 },
    { label: 'App files and downloaded models (Cache Storage "sift-*")', path: 'Cache Storage sift-*', bytes: 0 }];
  expect(locationRows(web, false)).toEqual([{ label: 'Index, journal and thumbnails', path: 'OPFS /sift/pool', bytes: 218e6 },
    { label: 'App files and downloaded models', path: 'Cache Storage sift-*', bytes: null }]);
  expect(locationRows([{ label: 'Index', path: '~/a', bytes: 5 }, { label: 'Logs', path: '~/b', bytes: 0 }], true).map((r) => r.bytes)).toEqual([5, 0]);
  expect(locationRows([{ label: 'Sample library (this tab only, in memory)', path: 'Nothing is stored', bytes: 0 }], false)[0].bytes).toBe(0);
  expect(locationRows(null, false)).toEqual([]);
});

test('pure: ICON_NAMES is exactly the sprite', () => {
  const svg = readFileSync(new URL('../../../site/app/ui/icons.svg', import.meta.url), 'utf8');
  expect([...ICON_NAMES].sort()).toEqual([...svg.matchAll(/id="i-([a-z0-9-]+)"/g)].map((m) => m[1]).sort());
});

// ------------------------------------------------------------------------------------------------ Search
test('Settings › Search: the meaning switch re-runs the open search, recent searches off and Clear', async ({ page }) => {
  const app = await boot(page, { models: ALL(), settings: { 'search.recent': ['wifi password', 'lease'] } });
  // an engine that finds one file by meaning alone while the setting is on
  await page.evaluate(() => {
    const e = __siftFake;
    const search = e.search.bind(e);
    e.search = async (q, o) => {
      const r = await search(q, o);
      const f = e.state.files.find((x) => x.id === 4);
      if (/invoice/.test(q) && e.state.settings['search.meaning'] && !r.hits.some((h) => h.id === 9004)) {
        r.hits.push({ ...e._hit(f, null, 0), id: 9004, name: 'by-meaning.txt', reason: { kind: 'meaning', col: 'content', snippetHtml: 'rental' }, reasons: [] });
        r.total += 1;
      }
      return r;
    };
  });
  await page.fill('#search-input', 'invoice');
  await page.press('#search-input', 'Enter');
  await expect(page.locator('#hit-9004')).toBeAttached();
  await openSettings(page, 'search');
  const p = panel(page);
  const sw = p.getByRole('switch', { name: /Also find files with a similar meaning/ });
  await expect(sw).toBeChecked();
  await sw.uncheck();
  await expect.poll(() => args(page, 'setSettings')).toContainEqual([{ 'search.meaning': false }]);
  await expect(page.locator('#hit-9004')).toHaveCount(0);
  await expect(page.locator('#results-list [role=option]')).not.toHaveCount(0);

  const clear = p.getByRole('button', { name: 'Clear recent searches' });
  await expect(p).toContainText(/\d recent searches/);
  await clear.click();
  await expect(p).toContainText('No recent searches');
  await expect(clear).toBeDisabled();
  expect(await page.evaluate(() => __siftFake.state.settings['search.recent'])).toEqual([]);
  await p.getByRole('switch', { name: /Remember recent searches/ }).uncheck();
  await expect(p).toContainText('Recent searches are off');
  expect(await page.evaluate(() => __siftFake.state.settings['search.rememberRecent'])).toBe(false);
  expect(app.errors).toEqual([]);
});

test('Settings › Search: no meaning switch where the engine has no meaning search', async ({ page }) => {
  await boot(page, { kind: 'mac', caps: { semanticSearch: false } });
  await openSettings(page, 'search');
  await expect(panel(page).getByRole('switch', { name: /Remember recent searches/ })).toBeVisible();
  await expect(panel(page).getByRole('switch', { name: /similar meaning/ })).toHaveCount(0);
});

test('Mac: the open sheets follow flags that change at run time, though engine.capabilities stays as it was', async ({ page }) => {
  const app = await boot(page, { kind: 'mac', caps: { semanticSearch: false } });
  const emit = (patch) => page.evaluate((c) => {
    const e = globalThis.__siftFake;
    e.emit('capabilities', { capabilities: { ...e.capabilities, ...c } });
    return e.capabilities.semanticSearch;
  }, patch);
  await openSettings(page, 'search');
  const p = panel(page);
  const sw = p.getByRole('switch', { name: /similar meaning/ });
  const recent = p.getByRole('switch', { name: /Remember recent searches/ });
  await expect(recent).toBeVisible();
  await expect(sw).toHaveCount(0);
  await recent.focus();
  expect(await emit({ semanticSearch: true })).toBe(false);          // the engine's own copy is still the old one
  await expect(sw).toBeVisible();
  await expect(sw).toBeChecked();
  await expect(recent).toBeFocused();                                // the new row does not take the keyboard away
  await sw.uncheck();
  expect((await args(page, 'setSettings')).at(-1)).toEqual([{ 'search.meaning': false }]);
  await openSettings(page, 'about');                                 // a sheet opened later knows the flag too
  await openSettings(page, 'search');
  await expect(sw).toBeVisible();
  await emit({ semanticSearch: false });                             // the helper was removed
  await expect(sw).toHaveCount(0);
  expect(app.errors).toEqual([]);
});

// ------------------------------------------------------------------------------------------------ Tags
test('Settings › Tags: rename, merge onto an existing name and delete; the sidebar follows', async ({ page }) => {
  const app = await boot(page);
  const before = await page.evaluate(() => __siftFake.listTags());
  const names = before.map((t) => t.name);
  expect(names).toContain('receipts');
  const other = names.find((n) => n !== 'receipts');
  await openSettings(page, 'tags');
  await expect(page.locator('.tag-row')).toHaveCount(names.length);
  await expect(tagRow(page, 'receipts').locator('.tag-count')).toHaveText(/^\d+ files?$/);
  await expect(sideTags(page).filter({ hasText: /^receipts$/ })).toHaveCount(1);

  // Esc closes the field, not the sheet
  await page.getByRole('button', { name: 'Rename receipts' }).click();
  const field = page.getByRole('textbox', { name: 'New name for receipts' });
  await expect(field).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(field).toHaveCount(0);
  await expect(page.locator('.settings-sheet')).toBeVisible();

  await page.getByRole('button', { name: 'Rename receipts' }).click();
  await field.fill('bills');
  await field.press('Enter');
  await expect.poll(() => args(page, 'renameTag')).toEqual([['receipts', 'bills']]);
  await expect(tagRow(page, 'bills')).toBeVisible();
  await expect(sideTags(page).filter({ hasText: /^bills$/ })).toHaveCount(1);
  await expect(sideTags(page).filter({ hasText: /^receipts$/ })).toHaveCount(0);

  // merge: the button says so, and the existing spelling is kept
  await page.getByRole('button', { name: 'Rename bills' }).click();
  const f2 = page.getByRole('textbox', { name: 'New name for bills' });
  await f2.fill(other.toUpperCase());
  await expect(tagRow(page, 'bills')).toContainText('exists already');
  await tagRow(page, 'bills').getByRole('button', { name: 'Merge' }).click();
  await expect.poll(async () => (await args(page, 'renameTag')).at(-1)).toEqual(['bills', other]);
  await expect(tagRow(page, 'bills')).toHaveCount(0);
  await expect(tagRow(page, other)).toHaveCount(1);
  await expect(sideTags(page).filter({ hasText: /^bills$/ })).toHaveCount(0);

  // delete asks first
  await page.getByRole('button', { name: `Delete ${other}` }).click();
  const dlg = page.getByRole('alertdialog', { name: `Delete the tag ${other}?` });
  await dlg.getByRole('button', { name: 'Cancel' }).click();
  expect(await args(page, 'deleteTag')).toEqual([]);
  await page.getByRole('button', { name: `Delete ${other}` }).click();
  await dlg.getByRole('button', { name: 'Delete tag' }).click();
  await expect.poll(() => args(page, 'deleteTag')).toEqual([[other]]);
  await expect(tagRow(page, other)).toHaveCount(0);
  await expect(page.locator('#view-sidebar .sb-name').filter({ hasText: new RegExp(`^${other}$`) })).toHaveCount(0);
  expect(app.errors).toEqual([]);
});

test('Settings › Tags: a refused name stays open with the reason; no tags has its own words', async ({ page }) => {
  await boot(page, { fail: { renameTag: { code: 'E_BAD_REQUEST', message: 'A tag cannot contain a comma.' } } });
  await openSettings(page, 'tags');
  await page.getByRole('button', { name: 'Rename receipts' }).click();
  const field = page.getByRole('textbox', { name: 'New name for receipts' });
  await field.fill('a,b');
  await field.press('Enter');
  await expect(tagRow(page, 'receipts')).toContainText('A tag cannot contain a comma.');
  await expect(field).toBeFocused();
  await page.evaluate(() => { for (const f of __siftFake.state.files) f.tags = []; __siftFake.state.tags = []; });
  await page.keyboard.press('Escape');
  await openSettings(page, 'about');
  await openSettings(page, 'tags');
  await page.evaluate(async () => { await (await import(new URL('ui/homedata.js', document.baseURI).href)).refreshHome({ now: true }); });
  await expect(panel(page)).toContainText('No tags yet');
});

// ------------------------------------------------------------------------------------------------ Helpers
test('Settings › Helpers: a card per feature, built-in meaning, one Download for speech and its segment finder', async ({ page }) => {
  const app = await boot(page, { models: ALL(), downloadMs: 60000 });
  await openSettings(page, 'helpers');
  const cards = panel(page).locator('.model-row');
  await expect(cards).toHaveCount(5);
  expect(await cards.evaluateAll((els) => els.map((e) => e.dataset.feature))).toEqual(['meaning', 'photos', 'speech', 'speech-multi', 'ocr']);
  const card = (id) => panel(page).locator(`.model-row[data-model="${id}"]`);
  await expect(card('potion-base-8M')).toContainText('Built in');
  const lede = await panel(page).locator('.section-lede').boundingBox();
  expect((await cards.first().boundingBox()).y - lede.y - lede.height).toBeGreaterThanOrEqual(8);
  await expect(card('potion-base-8M').locator('.model-state')).toHaveText('Ready');
  await expect(card('ppocr-v5')).toContainText('28 MB · from this site · Apache-2.0 licence');
  await card('moonshine-base').getByRole('button', { name: 'Download 89 MB' }).click();
  await expect.poll(() => args(page, 'downloadModels')).toEqual([[['moonshine-base', 'silero-vad']]]);
  await expect(card('moonshine-base').getByRole('progressbar')).toBeVisible();
  await card('moonshine-base').getByRole('button', { name: 'Cancel' }).click();
  await expect.poll(async () => (await args(page, 'cancelDownload')).map((a) => a[0]).sort()).toEqual(['moonshine-base', 'silero-vad']);
  await expect(card('moonshine-base').getByRole('button', { name: 'Download 89 MB' })).toBeVisible();
  await card('potion-base-8M').getByRole('button', { name: 'Remove' }).click();
  await expect.poll(() => args(page, 'removeModel')).toEqual([['potion-base-8M']]);
  await expect(card('potion-base-8M')).toContainText('Arrives by itself after you add a folder');
  expect(app.errors).toEqual([]);
});

// ------------------------------------------------------------------------------------------------ Activity
const openActivity = (page) => page.evaluate(() => __sift.store.set({ sheet: 'activity', sheetArgs: {} }));
const row = (page, key) => page.locator(`.activity-sheet [data-row="${key}"]`);

test('Settings › Privacy: one total in the browser, the parts say they are included', async ({ page }) => {
  await open(page, srv, { kind: 'web' });
  await page.evaluate(() => {
    const e = __sift.engine;
    const report = e.privacyReport.bind(e);
    e.privacyReport = async () => ({ ...(await report()), locations: [
      { label: 'Index (this browser, OPFS /sift)', path: 'OPFS /sift/pool', bytes: 25e6 }, { label: 'App files', path: 'Cache Storage sift-*', bytes: 0 }] });
    __sift.store.set({ storage: { usage: 6e6, quota: 11e9, persisted: false }, sheet: 'settings', sheetArgs: { section: 'privacy' } });
  });
  await expect(panel(page).locator('.loc-row')).toHaveText([/^Index\s*OPFS \/sift\/pool\s*25 MB$/, /Included above$/]);
  await expect(panel(page).locator('.storage-usage')).toHaveText('Using 25 MB of 11 GB.');
});

test('Activity: a bar per moving stage, understanding meaning, and nothing about models Sift does not have', async ({ page }) => {
  const app = await boot(page, { models: ALL(), queue: queue({
    ocr: lane({ done: 30, queued: 9, running: 1 }), embed: lane({ done: 5, queued: 20 }), labels: lane({ blocked: 12 }),
    speech: lane({ blocked: 3 }), video: lane() }, { 'needs_model:mobileclip-s0': 12, 'unavailable:video': 2, 'needs_model:moonshine-base': 3 }) });
  await openActivity(page);
  await expect(row(page, 'ocr').getByRole('progressbar')).toHaveAttribute('aria-valuenow', '75');
  await expect(row(page, 'embed')).toContainText('Understanding meaning');
  await expect(row(page, 'embed')).toContainText('5 of 25');
  await expect(row(page, 'embed').getByRole('progressbar')).toHaveAttribute('aria-valuenow', '20');
  await expect(row(page, 'labels')).toHaveCount(0);
  await expect(row(page, 'video')).toHaveCount(0);
  await expect(row(page, 'speech').getByRole('button', { name: 'Download 87 MB' })).toBeVisible();
  const text = await page.locator('.activity-sheet').innerText();
  expect(text).not.toMatch(/mobileclip|\b0 bytes/i);
  const bar = await row(page, 'ocr').getByRole('progressbar').boundingBox();
  expect(Math.round(bar.height)).toBe(4);
  // the queue moves on under the pointer: the focused button of a row keeps the focus
  await row(page, 'speech').getByRole('button').focus();
  await page.evaluate(() => __sift.engine.emit('queue', JSON.parse(JSON.stringify(__sift.store.get('queue')))));
  await expect(row(page, 'speech').getByRole('button')).toBeFocused();
  expect(app.errors).toEqual([]);
});

test('Activity: a listed model of unknown size gets a plain Download; the built-in table arrives by itself', async ({ page }) => {
  await boot(page, { models: [POTION({ state: 'absent' }), CLIP({ bytes: 0, downloadBytes: 0 })],
    queue: queue({ labels: lane({ blocked: 4 }), embed: lane({ blocked: 25 }) }, { 'needs_model:tinyclip-39m': 4, 'needs_model:potion-base-8M': 25 }) });
  await openActivity(page);
  await expect(row(page, 'labels').getByRole('button')).toHaveText('Download');
  await expect(row(page, 'embed')).toContainText('waiting for the word table');
  await expect(row(page, 'embed').getByRole('button')).toHaveCount(0);
});

test('Activity: offers in context, once: many text photos, recordings in another language', async ({ page }) => {
  const app = await boot(page, { models: ALL(), downloadMs: 60000 });
  await page.evaluate(() => {
    localStorage.removeItem('sift.ui');
    const e = __siftFake;
    const facets = e.facets.bind(e), search = e.search.bind(e), getText = e.getText.bind(e);
    e.facets = async (q, o) => (q === 'type:photos has:ocr' ? { total: 34, kinds: [], dates: [], folders: [], langs: [], tags: [], cats: [], withoutChip: [] } : facets(q, o));
    e.search = async (q, o) => (q === 'is:recording' ? { hits: [{ id: 7001, duration: 95, pendingDeep: false }, { id: 7002, duration: 60, pendingDeep: true }] } : search(q, o));
    e.getText = async (id, o) => (id === 7001 ? { text: 'Wir treffen uns morgen um neun am Bahnhof und fahren danach gemeinsam weiter nach Hamburg, bring bitte die Unterlagen mit.' } : getText(id, o));
  });
  await openActivity(page);
  const offer = (id) => page.locator(`.activity-sheet [data-offer="${id}"]`);
  await expect(offer('ocr')).toContainText('34 screenshots and photos with text');
  await expect(offer('speech-multi')).toContainText('1 recording may not be in English');
  await offer('ocr').getByRole('button', { name: 'Download 28 MB' }).click();
  await expect.poll(() => args(page, 'downloadModels')).toEqual([[['ppocr-v5']]]);
  await expect(offer('ocr').getByRole('progressbar')).toBeVisible();
  await offer('speech-multi').getByRole('button', { name: 'Not now' }).click();
  await expect(offer('speech-multi')).toHaveCount(0);
  await page.evaluate(() => __sift.store.set({ sheet: null }));
  await openActivity(page);
  await expect(offer('ocr')).toBeVisible();                       // still downloading
  await expect(offer('speech-multi')).toHaveCount(0);             // asked once
  expect(app.errors).toEqual([]);
});

// ------------------------------------------------------------------------------------------------ kit, contrast
test('shortcuts sheet: the palette, the sidebar, Quick Look and the file menu, in kit keys', async ({ page }) => {
  await boot(page);
  await page.evaluate(() => __sift.store.set({ sheet: 'shortcuts' }));
  const s = page.locator('.shortcuts-sheet');
  for (const t of ['Search, with suggestions and commands', 'Show or hide the sidebar', /^Quick (Look|view)$/, 'Menu for this file']) await expect(s.getByText(t, { exact: true })).toBeVisible();
  expect(await s.locator('kbd:not(.kbd)').count()).toBe(0);
  // each key sits on the line of its action
  const dy = await s.locator('.shortcut-list').first().evaluate((dl) => [...dl.querySelectorAll('dt')].map((dt) => {
    const a = dt.getBoundingClientRect(), b = dt.nextElementSibling.getBoundingClientRect();
    return Math.abs((a.top + a.bottom) / 2 - (b.top + b.bottom) / 2);
  }));
  expect(Math.max(...dy)).toBeLessThan(3);
  // and never touches its text
  const gap = await s.locator('.shortcut-list').first().evaluate((dl) => Math.min(...[...dl.querySelectorAll('dt')].map((dt) => dt.getBoundingClientRect().left - dt.nextElementSibling.getBoundingClientRect().right)));
  expect(gap).toBeGreaterThanOrEqual(8);
});

/** Text under 4.5:1 inside `sel`: [text, ratio]. Backgrounds are composited from the element up; disabled controls are exempt. */
const lowContrast = (page, sel) => page.evaluate((s) => {
  const cv = document.createElement('canvas'); cv.width = cv.height = 1;
  const g = cv.getContext('2d', { willReadFrequently: true });
  const rgba = (c) => { g.clearRect(0, 0, 1, 1); g.fillStyle = c; g.fillRect(0, 0, 1, 1); const d = g.getImageData(0, 0, 1, 1).data; return [d[0], d[1], d[2], d[3] / 255]; };
  const over = (a, b) => [0, 1, 2].map((i) => a[i] * a[3] + b[i] * (1 - a[3])).concat(1);
  const lum = (c) => { const v = c.slice(0, 3).map((x) => { const y = x / 255; return y <= 0.04045 ? y / 12.92 : ((y + 0.055) / 1.055) ** 2.4; }); return 0.2126 * v[0] + 0.7152 * v[1] + 0.0722 * v[2]; };
  const bgOf = (el) => {
    const stack = [];
    for (let e = el; e; e = e.parentElement) { const c = rgba(getComputedStyle(e).backgroundColor); if (c[3] > 0) stack.push(c); if (c[3] >= 0.999) break; }
    return stack.reverse().reduce((b, c) => over(c, b), [255, 255, 255, 1]);
  };
  const out = [];
  for (const el of document.querySelectorAll(`${s}, ${s} *`)) {
    const own = [...el.childNodes].some((n) => n.nodeType === 3 && n.textContent.trim());
    if (!own || !el.getClientRects().length || el.closest(':disabled, [aria-disabled="true"], [aria-hidden="true"]')) continue;
    const bg = bgOf(el);
    const a = lum(over(rgba(getComputedStyle(el).color), bg)), b = lum(bg);
    const r = (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
    if (r < 4.5) out.push([el.textContent.trim().slice(0, 40), Math.round(r * 100) / 100]);
  }
  return out;
}, sel);

for (const theme of ['light', 'dark']) {
  test(`contrast (${theme}): every sheet of this package, a banner and the sidebar stay at 4.5:1 or better`, async ({ page }, info) => {
    await page.emulateMedia({ colorScheme: theme, reducedMotion: 'reduce' });
    const app = await boot(page, { models: [POTION(), CLIP({ state: 'failed', error: 'E_DOWNLOAD', received: 4e6 }), SPEECH(), OCR()] });
    const low = {};
    // the same states as pictures in the CI report (the Mac set `sheets` is the one to judge the looks by)
    const pic = async (name) => info.attach(`${theme}-${name}.png`, { body: await page.screenshot(), contentType: 'image/png' });
    for (const s of ['sources', 'search', 'tags', 'helpers', 'reading', 'privacy', 'history', 'about']) {
      await openSettings(page, s);
      await expect(page.locator(`#settings-tab-${s}`)).toHaveAttribute('aria-selected', 'true');
      await page.waitForTimeout(150);
      low[s] = await lowContrast(page, '.settings-sheet');
      await pic(`settings-${s}`);
    }
    await openSettings(page, 'privacy');
    await panel(page).getByRole('button', { name: 'Delete all Sift data…' }).click();
    await page.getByRole('alertdialog').getByRole('textbox').fill('DELETE');
    low.confirm = await lowContrast(page, '.confirm-box');
    await pic('confirm');
    await page.keyboard.press('Escape');
    for (const sheet of ['activity', 'helpers', 'shortcuts']) {
      await page.evaluate((n) => __sift.store.set({ sheet: n, sheetArgs: {} }), sheet);
      await page.waitForTimeout(150);
      low[sheet] = await lowContrast(page, `.${sheet}-sheet`);
      await pic(sheet);
    }
    await page.evaluate(() => { __sift.store.set({ sheet: null }); __sift.engine.emit('storage', { usage: 900e6, quota: 1000e6, persisted: true }); });
    await expect(page.locator('.banner')).toBeVisible();
    low.banner = await lowContrast(page, '.banner');
    await pic('banner');
    low.sidebar = await lowContrast(page, '#view-sidebar');
    expect(Object.fromEntries(Object.entries(low).filter(([, v]) => v.length))).toEqual({});
    expect(app.errors).toEqual([]);
  });
}

test('sheets fit a phone: the settings nav scrolls sideways and nothing is wider than the window', async ({ page }) => {
  await boot(page, { models: ALL() }, { width: 390, height: 780 });
  for (const s of ['sources', 'tags', 'helpers', 'privacy']) {
    await openSettings(page, s);
    await expect(panel(page)).toBeVisible();
    const over = await page.locator('.settings-panel').evaluate((el) => el.scrollWidth - el.clientWidth);
    expect(over, s).toBeLessThanOrEqual(1);
  }
  await openActivity(page);
  const box = await page.locator('.activity-sheet').boundingBox();
  expect(box.x).toBeGreaterThanOrEqual(0);
  expect(box.x + box.width).toBeLessThanOrEqual(390);
});
