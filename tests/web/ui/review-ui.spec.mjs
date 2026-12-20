// Review findings UI-1 … UI-10 (UI area): each test reproduces one confirmed finding against the FakeEngine.
// Owner: UI review fixes.
import { test, expect } from 'playwright/test';
import { startServer, open, calls } from './sheets-util.mjs';
import * as fmt from '../../../site/app/ui/format.js';
import { statusPill } from '../../../site/app/ui/views/topbar.js';
import { waitingOnModel, hitNeeds } from '../../../site/app/ui/waiting.js';

let srv;
test.beforeAll(async () => { srv = await startServer(); });
test.afterAll(async () => { await srv.close(); });

const emit = (page, type, data) => page.evaluate(([t, d]) => __sift.engine.emit(t, d), [type, data]);
const row = (page, key) => page.locator(`.activity-sheet [data-row="${key}"]`);
const search = async (page, text) => { await page.fill('#search-input', text); await page.press('#search-input', 'Enter'); };
const options = (page) => page.locator('#results-list [role=option]');
const lane = (o = {}) => ({ queued: 0, running: 0, done: 0, failed: 0, blocked: 0, ratePerMin: null, etaSec: null, ...o });

const WEB_MODELS = {
  speech: (o = {}) => ({ id: 'whisper-tiny.en', label: 'Speech (English)', purpose: 'Turns speech in recordings and videos into searchable text',
    bytes: 43536374, downloadBytes: 65000000, host: 'this site', licence: 'MIT', bundle: true, state: 'absent', ...o }),
  ocr: (o = {}) => ({ id: 'tesseract-eng', label: 'Text in images', purpose: 'Reads text in screenshots, photos and scans',
    bytes: 4113088, downloadBytes: 0, host: 'this site', licence: 'Apache-2.0', bundle: true, state: 'ready', ...o }),
  labels: (o = {}) => ({ id: 'mobileclip-s0', label: 'Things in photos', purpose: 'Recognises things in photos (dog, beach, receipt…)',
    bytes: 23110373, downloadBytes: 45000000, host: 'this site', licence: 'Apple Sample Code', bundle: true, state: 'absent', ...o }),
};

/** A browser queue where speech and photo labels wait only on their models (both GROUP BY-sorted keys present). */
const blockedQueue = (o = {}) => ({
  stages: { text: lane({ done: 20 }), ocr: lane({ done: 6 }), labels: lane({ blocked: 7 }), speech: lane({ done: 6, blocked: 5 }), video: lane({ done: 3 }) },
  lanes: { light: lane({ done: 20 }), heavy: lane({ done: 15, blocked: 12 }) },
  blockedByReason: { 'needs_model:mobileclip-s0': 7, 'needs_model:whisper-tiny.en': 5 },
  failed: 0, failedByReason: {}, current: null, ...o,
});

// ------------------------------------------------------------------------------------------------ UI-1
test('UI-1 Activity: each ML row offers its own model (speech → whisper, photos → MobileCLIP)', async ({ page }) => {
  const app = await open(page, srv, { kind: 'web', caps: { serviceWorker: false }, models: [WEB_MODELS.speech(), WEB_MODELS.ocr(), WEB_MODELS.labels()], queue: blockedQueue() });
  await page.evaluate(() => __sift.store.set({ sheet: 'activity' }));
  await expect(row(page, 'speech')).toContainText('needs the speech model');
  await expect(row(page, 'speech').getByRole('button', { name: 'Download 65 MB' })).toBeVisible();
  await expect(row(page, 'labels')).toContainText('needs the photo model');
  await expect(row(page, 'labels').getByRole('img', { name: 'Waiting' })).toBeVisible();
  await row(page, 'speech').getByRole('button', { name: 'Download 65 MB' }).click();
  await expect.poll(async () => (await calls(page, 'downloadModels')).map((c) => c.args[0])).toEqual([['whisper-tiny.en']]);
  await row(page, 'labels').getByRole('button', { name: 'Download 45 MB' }).click();
  await expect.poll(async () => (await calls(page, 'downloadModels')).map((c) => c.args[0])).toEqual([['whisper-tiny.en'], ['mobileclip-s0']]);
  expect(app.errors).toEqual([]);
});

// ------------------------------------------------------------------------------------------------ UI-2
test('UI-2 trash from results: the trashed row, its count and its preview go away at once', async ({ page }) => {
  const app = await open(page, srv, { kind: 'mac' });
  await search(page, 'invoice');
  await expect(options(page)).toHaveCount(2);
  const first = options(page).first();
  const id = Number(await first.getAttribute('data-id'));
  await first.click();
  await expect.poll(() => page.evaluate(() => __sift.store.get('previewId'))).toBe(id);
  // one file: no selection bar (B11, V2-PLAN §4.1); trash it the way the preview / context menu does
  await page.evaluate((x) => __p12.actions.trash([x]), id);
  await page.locator('.popover').getByRole('button', { name: /Move 1 to/ }).click();
  await expect(page.locator('.toast').last()).toContainText('Moved 1 file to Trash', { timeout: 5000 });
  await expect(options(page)).toHaveCount(1, { timeout: 1500 });
  await expect(page.locator(`#results-list [data-id="${id}"]`)).toHaveCount(0);
  expect(await page.evaluate(() => __sift.store.get('result').total)).toBe(1);
  expect(await page.evaluate(() => __sift.store.get('previewId'))).toBeNull();
  expect(app.errors).toEqual([]);
});

test('UI-2 live refresh: a shown row the fresh search no longer returns is removed and the total follows', async ({ page }) => {
  const app = await open(page, srv, { kind: 'mac' });
  await search(page, 'invoice');
  await expect(options(page)).toHaveCount(2);
  const gone = Number(await options(page).first().getAttribute('data-id'));
  await page.evaluate((id) => {
    const e = __siftFake;
    e.state.files = e.state.files.filter((f) => f.id !== id);          // deleted on disk / trashed elsewhere
    e.emit('library', { added: 0, changed: 0, removed: 1, ids: [id] });
  }, gone);
  await expect(page.locator(`#results-list [data-id="${gone}"]`)).toHaveCount(0);
  await expect(options(page)).toHaveCount(1);
  expect(await page.evaluate(() => __sift.store.get('result').total)).toBe(1);
  await expect(page.locator('.res-count')).toContainText('1 file');
  expect(app.errors).toEqual([]);
});

// ------------------------------------------------------------------------------------------------ UI-3
test('UI-3 preview follows a rename or move of the previewed file (ids tick and null-ids tick)', async ({ page }) => {
  const app = await open(page, srv, { kind: 'mac' });
  await page.evaluate(() => __sift.store.set({ previewId: 17, selection: new Set([17]) }));
  await expect(page.locator('#pv-title')).toHaveText('notes.md');
  const rename = (id, rel, ids) => page.evaluate(([i, r, list]) => {
    const e = __siftFake;
    const f = e.state.files.find((x) => x.id === i);
    const name = r.split('/').pop();
    const base = f.path.slice(0, f.path.length - f.relPath.length);
    Object.assign(f, { name, relPath: r, path: base + r, folder: r.includes('/') ? base + r.split('/').slice(0, -1).join('/') : base.replace(/\/$/, '') });
    e.emit('library', { added: 0, changed: 1, removed: 0, ids: list });
  }, [id, rel, ids]);
  await rename(17, 'notes-renamed.md', [17]);
  await expect(page.locator('#pv-title')).toHaveText('notes-renamed.md');
  await rename(17, 'Archive/notes-moved.md', undefined);           // an event that names no ids
  await expect(page.locator('#pv-title')).toHaveText('notes-moved.md');
  await expect(page.locator('.pv-meta')).toContainText('Archive');
  expect(app.errors).toEqual([]);
});

// ------------------------------------------------------------------------------------------------ UI-4
test('UI-4 download progress: the total is fixed at the start, received never exceeds it (card and sheet)', async ({ page }) => {
  await open(page, srv, { kind: 'web', models: [WEB_MODELS.speech(), WEB_MODELS.ocr()] });
  const card = page.locator('.helpers-card');
  await expect(card).toContainText('could be searched');
  const m = WEB_MODELS.speech();
  // the browser model manager: downloadBytes = bytes still missing (shrinks), received = bytes read (grows)
  await emit(page, 'models', { ...m, state: 'downloading', received: 0, downloadBytes: 62e6 });
  await expect(card).toContainText('0 bytes of 62 MB');
  await emit(page, 'models', { ...m, state: 'downloading', received: 41e6, downloadBytes: 18e6 });
  await expect(card).toContainText('41 MB of 62 MB');
  expect(Number(await card.getByRole('progressbar').getAttribute('aria-valuenow'))).toBe(66);
  await page.evaluate(() => __sift.store.set({ sheet: 'helpers' }));
  const sheetRow = page.locator('.helpers-sheet [data-model="whisper-tiny.en"].model-row');
  await expect(sheetRow).toContainText('41 MB of 62 MB');
  // files that were already cached count as received too: the text still never says more than the total
  await emit(page, 'models', { ...m, state: 'downloading', received: 70e6, downloadBytes: 0 });
  await expect(sheetRow.locator('.model-state')).toHaveText('70 MB of 70 MB');
});

// ------------------------------------------------------------------------------------------------ UI-5
test('UI-5 Helpers card: only the photo model missing → it counts photos and never claims speech', async ({ page }) => {
  await open(page, srv, { kind: 'web', models: [WEB_MODELS.speech({ state: 'ready', downloadBytes: 0 }), WEB_MODELS.ocr(), WEB_MODELS.labels({ downloadBytes: 23e6 })] });
  const photos = await page.evaluate(async () => ((await __siftFake.facets('', {})).kinds.find((k) => k.value === 'photos') || {}).count || 0);
  expect(photos).toBeGreaterThan(1);
  const card = page.locator('.helpers-card');
  await expect(card).toContainText(`${photos} photos could be searched by what's in them.`);
  await expect(card).not.toContainText("what's said");
  await expect(card).not.toContainText('recording');
  await card.getByRole('button', { name: 'Download 23 MB' }).click();
  await expect.poll(async () => (await calls(page, 'downloadModels')).map((c) => c.args[0])).toEqual([['bundle']]);
});

test('UI-5 Helpers card: both models missing → speech for recordings, labels for photos', async ({ page }) => {
  await open(page, srv, { kind: 'web', models: [WEB_MODELS.speech(), WEB_MODELS.ocr(), WEB_MODELS.labels({ downloadBytes: 23e6 })] });
  const photos = await page.evaluate(async () => ((await __siftFake.facets('', {})).kinds.find((k) => k.value === 'photos') || {}).count || 0);
  await expect(page.locator('.helpers-card')).toContainText(`2 recordings and 2 videos could be searched by what's said, and ${photos} photos by what's in them.`);
  const rule = await page.evaluate(async () => {
    const { cardState } = await import(new URL('ui/views/helpers.js', document.baseURI).href);
    const r = { id: 1, state: 'ok', lastScanAt: 5 };
    const speech = { id: 'whisper-tiny.en', label: 'Speech (English)', bundle: true, state: 'absent', bytes: 1, host: 'this site' };
    const labels = { id: 'mobileclip-s0', label: 'Things in photos', bundle: true, state: 'absent', bytes: 1, host: 'this site' };
    const mode = (models, av) => { const s = cardState({ roots: [r], models, settings: {}, av, q: '' }); return s ? s.mode : null; };
    return {
      labelsOnlyWithPhotos: mode([{ ...speech, state: 'ready' }, labels], { audio: 0, video: 0, photos: 4 }),
      labelsOnlyNoPhotos: mode([{ ...speech, state: 'ready' }, labels], { audio: 3, video: 1, photos: 0 }),
      speechOnlyNoMedia: mode([speech, { ...labels, state: 'ready' }], { audio: 0, video: 0, photos: 9 }),
    };
  });
  expect(rule).toEqual({ labelsOnlyWithPhotos: 'offer', labelsOnlyNoPhotos: null, speechOnlyNoMedia: null });
});

// ------------------------------------------------------------------------------------------------ UI-6
test('UI-6 Tab leaves the search field without adding a filter; → at the end of the text accepts the first chip', async ({ page }) => {
  const app = await open(page, srv, { kind: 'mac' });
  await search(page, 'harbour');
  const chip = page.locator('#view-chips .chip[data-raw]').first();
  await expect(chip).toBeVisible();
  const raw = await chip.getAttribute('data-raw');
  await page.focus('#search-input');
  await page.keyboard.press('End');
  await page.keyboard.press('Tab');
  expect(await page.evaluate(() => __sift.store.get('q'))).toBe('harbour');
  expect(await page.evaluate(() => document.activeElement && document.activeElement.id)).not.toBe('search-input');
  await page.focus('#search-input');
  await page.keyboard.press('End');
  await page.keyboard.press('ArrowRight');
  await expect.poll(() => page.evaluate(() => __sift.store.get('q'))).toContain(raw);
  expect(app.errors).toEqual([]);
});

// ------------------------------------------------------------------------------------------------ UI-7
test('UI-7 Home: a preview opened from Recent closes with Esc in a wide window, and shows its × button', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  const app = await open(page, srv, { kind: 'mac' });
  const recent = page.locator('.home-recent [role=listitem], .home-recent > *').nth(2);
  await expect(recent).toBeVisible();
  await recent.click();
  await expect(page.locator('body')).toHaveClass(/preview-open/);
  await expect(page.locator('.view-preview .pv-close')).toBeVisible();
  await page.keyboard.press('Escape');
  await page.keyboard.press('Escape');
  await expect.poll(() => page.evaluate(() => __sift.store.get('previewId'))).toBeNull();
  await expect(page.locator('body')).not.toHaveClass(/preview-open/);
  // in results mode a wide preview stays docked: Esc clears the selection, not the preview
  await search(page, 'invoice');
  await options(page).first().click();
  await page.locator('#results-list').focus();
  await page.keyboard.press('Escape');
  expect(await page.evaluate(() => __sift.store.get('previewId'))).not.toBeNull();
  await expect(page.locator('.view-preview .pv-close')).toBeHidden();
  expect(app.errors).toEqual([]);
});

// ------------------------------------------------------------------------------------------------ UI-8
test('UI-8 status pill and rows: work blocked on a missing model is "needs a download", not "still reading"', async ({ page }) => {
  const q = blockedQueue();
  const s = statusPill({ paused: false, scanning: [], ...q }, [], 'web', fmt, 60000, 0);
  expect(s.text).toBe('Up to date · download needed');
  expect(s.text.length).toBeLessThanOrEqual(28);
  const downloading = statusPill({ paused: false, scanning: [], ...q }, [], 'web', fmt, 60000, 0, [WEB_MODELS.labels({ state: 'downloading', received: 1 })]);
  expect(downloading.text).toBe('Getting the photo helper');
  expect(statusPill({ paused: false, scanning: [], ...q, failed: 3 }, [], 'web', fmt, 60000, 0).text).toBe('Up to date · download needed');
  // pure: which stages wait only on a model, and which hits that leaves waiting
  expect(waitingOnModel(q)).toEqual({ labels: 'mobileclip-s0', speech: 'whisper-tiny.en' });
  expect(hitNeeds({ group: 'photos', pendingDeep: true }, q)).toBe('photo');
  expect(hitNeeds({ group: 'audio', pendingDeep: true }, q)).toBe('speech');
  expect(hitNeeds({ group: 'photos', pendingDeep: false }, q)).toBeNull();
  const busyOcr = { ...q, stages: { ...q.stages, ocr: lane({ queued: 3 }) } };
  expect(hitNeeds({ group: 'photos', pendingDeep: true }, busyOcr)).toBeNull();          // OCR still runs for it

  const app = await open(page, srv, { kind: 'web', caps: { serviceWorker: false }, models: [WEB_MODELS.speech(), WEB_MODELS.ocr(), WEB_MODELS.labels()], queue: q });
  await page.evaluate(() => {
    for (const f of __siftFake.state.files) if (f.kind === 'image') f.pendingDeep = true;
    const one = __siftFake.state.files.find((f) => f.kind === 'image');
    one.error = 'E_CORRUPT';
  });
  await expect(page.locator('#status-pill')).toContainText('Up to date · download needed');
  await search(page, 'type:photos');
  await expect(options(page).first()).toBeVisible();
  await expect(page.locator('#results-list [aria-label="Still reading this file"]')).toHaveCount(0);
  const n = await options(page).count();
  await expect(page.locator('#results-list [aria-label="Needs the photo helper"]')).toHaveCount(n - 1);   // not on the damaged one
  expect(app.errors).toEqual([]);
});

// ------------------------------------------------------------------------------------------------ UI-9
test('UI-9 toasts sit above the selection bar instead of covering its actions', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await open(page, srv, { kind: 'mac' });
  await search(page, 'invoice');
  await options(page).first().click();
  // the bar shows for 2+ files (B11): select both hits
  await page.evaluate(() => __sift.store.set({ selection: new Set(__sift.store.get('result').hits.slice(0, 2).map((x) => x.id)) }));
  const tagBtn = page.getByRole('toolbar', { name: 'Selected files' }).getByRole('button', { name: 'Tag' });
  await expect(tagBtn).toBeVisible();
  await page.evaluate(() => __p12.actions.toast('Finding files in Documents… this is a long message that takes room'));
  const toastEl = page.locator('.toast').last();
  await expect(toastEl).toBeVisible();
  await expect.poll(async () => {
    const a = await toastEl.boundingBox(); const b = await tagBtn.boundingBox();
    return a.y + a.height <= b.y;
  }).toBe(true);
  // without a selection the stack goes back to the bottom edge
  await page.getByRole('toolbar', { name: 'Selected files' }).getByRole('button', { name: /Clear selection|×/ }).first().click();
  await expect.poll(async () => { const a = await toastEl.boundingBox(); return Math.round(800 - (a.y + a.height)); }).toBeLessThan(30);
});

// ------------------------------------------------------------------------------------------------ UI-10
const playableMedia = (page) => page.evaluate(() => {
  const rate = 8000, secs = 10, n = rate * secs;
  const buf = new ArrayBuffer(44 + n * 2);
  const v = new DataView(buf);
  const str = (o, s) => { for (let i = 0; i < s.length; i++) v.setUint8(o + i, s.charCodeAt(i)); };
  str(0, 'RIFF'); v.setUint32(4, 36 + n * 2, true); str(8, 'WAVE'); str(12, 'fmt '); v.setUint32(16, 16, true);
  v.setUint16(20, 1, true); v.setUint16(22, 1, true); v.setUint32(24, rate, true); v.setUint32(28, rate * 2, true);
  v.setUint16(32, 2, true); v.setUint16(34, 16, true); str(36, 'data'); v.setUint32(40, n * 2, true);
  const url = URL.createObjectURL(new Blob([buf], { type: 'audio/wav' }));
  const e = __siftFake;
  const orig = e.mediaUrl.bind(e);
  e.mediaUrl = async (id) => (e.state.files.find((f) => f.id === id).kind === 'audio' ? url : orig(id));
});

test('UI-10 arrow keys on a focused media player stay with the player (narrow ← and wide ↓)', async ({ page }) => {
  await page.setViewportSize({ width: 820, height: 760 });
  const app = await open(page, srv, { kind: 'mac' });
  await playableMedia(page);
  await search(page, 'passport');
  const audioRow = page.locator('#results-list [role=option]', { hasText: /\.(m4a|mp3|wav|webm)|voice|memo/i }).first();
  await audioRow.click();
  const id = await page.evaluate(() => __sift.store.get('previewId'));
  expect(id).not.toBeNull();
  const player = page.locator('.view-preview audio').first();
  await expect(player).toBeAttached();
  await player.focus();
  await page.keyboard.press('ArrowLeft');
  expect(await page.evaluate(() => __sift.store.get('previewId'))).toBe(id);

  await page.setViewportSize({ width: 1280, height: 800 });
  await player.focus();
  const before = await page.evaluate(() => [...__sift.store.get('selection')]);
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('ArrowUp');
  expect(await page.evaluate(() => [...__sift.store.get('selection')])).toEqual(before);
  await expect(player).toBeFocused();
  expect(app.errors).toEqual([]);
});
