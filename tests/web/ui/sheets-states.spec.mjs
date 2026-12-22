// P12 (docs/SPEC.md §3.9, §14.1): every blocked or denied state P12 renders has one explanation and one primary
// action — banners, Activity rows, the recovery dialog from Notice.data/actions, the Helpers card rule and the
// helpers download flow (progress, cancel, failure). (No results / too short / can't play / file missing are P11's
// panes; backend gone / second tab / old browser are P00's full-window states.)
import { test, expect } from 'playwright/test';
import { startServer, open, calls, root } from './sheets-util.mjs';

let srv;
test.beforeAll(async () => { srv = await startServer(); });
test.afterAll(async () => { await srv.close(); });

const banner = (page) => page.locator('.banner');
const toast = (page) => page.locator('.toast').last();
const emit = (page, type, data) => page.evaluate(([t, d]) => __sift.engine.emit(t, d), [type, data]);
const openActivity = (page) => page.evaluate(() => __sift.store.set({ sheet: 'activity' }));
const row = (page, key) => page.locator(`.activity-sheet [data-row="${key}"]`);

test('Mac folder denied (TCC): banner with the System Settings path and Open Privacy Settings', async ({ page }) => {
  const app = await open(page, srv, { kind: 'mac' });
  await emit(page, 'roots', [root({ state: 'needs_permission' })]);
  await expect(banner(page)).toContainText('Sift can’t read Documents because access was turned off. Open System Settings → Privacy & Security → Files and Folders → Sift');
  await expect(banner(page)).toContainText('Files already found stay searchable.');
  await banner(page).getByRole('button', { name: 'Open Privacy Settings' }).click();
  await expect.poll(async () => (await calls(page, 'reconnectRoot')).map((c) => c.args[0])).toEqual([1]);
  expect(app.errors).toEqual([]);
});

test('root needs attention: Check again and They were deleted', async ({ page }) => {
  await open(page, srv, { kind: 'mac' });
  await emit(page, 'roots', [root({ state: 'needs_attention', attention: { vanished: 900, reason: 'many_vanished' } })]);
  await expect(banner(page)).toContainText('Most of Documents seems to be gone. Was it moved, or is a drive missing?');
  await expect(banner(page).getByRole('button', { name: 'Check again' })).toHaveClass(/primary/);
  await banner(page).getByRole('button', { name: 'They were deleted' }).click();
  await expect.poll(async () => (await calls(page, 'rescan')).map((c) => c.args)).toEqual([[1, { acceptMissing: true }]]);
});

test('browser reconnect needed / permission refused: Reconnect', async ({ page }) => {
  await open(page, srv, { kind: 'web' });
  await emit(page, 'roots', [root({ kind: 'handle', path: null, state: 'needs_permission' })]);
  await expect(banner(page)).toContainText('Reconnect Documents to see changes and open files.');
  await banner(page).getByRole('button', { name: 'Reconnect' }).click();
  await expect.poll(async () => (await calls(page, 'reconnectRoot')).length).toBe(1);
});

test('storage nearly full → Manage storage opens Settings → Privacy; Mac disk low banner', async ({ page, browser }) => {
  await open(page, srv, { kind: 'web' });
  await emit(page, 'storage', { usage: 900e6, quota: 1000e6, persisted: true });
  await expect(banner(page)).toContainText('90% full');
  await banner(page).getByRole('button', { name: 'Manage storage' }).click();
  await expect(page.locator('.settings-sheet')).toBeVisible();
  await expect(page.getByRole('tab', { name: 'Privacy' })).toHaveAttribute('aria-selected', 'true');

  const p2 = await browser.newPage();
  await open(p2, srv, { kind: 'mac' });
  await p2.evaluate(() => __sift.engine.emit('queue', { ...__sift.store.get('queue'), paused: true, pauseReason: 'disk' }));
  await expect(banner(p2)).toContainText('Indexing paused: less than 5 GB free.');
  await p2.close();
});

test('export reminder (browser): tags exist, auto backup off, no export for 7 days → Export tags', async ({ page }) => {
  await open(page, srv, { kind: 'web', settings: { 'ui.firstRunAt': 1797700000 - 30 * 86400 } });
  await page.evaluate(() => { localStorage.removeItem('sift.lastExportAt'); localStorage.removeItem('sift.ui'); });
  await page.evaluate(() => __sift.store.set({ settings: { ...__sift.store.get('settings') } }));
  await expect(banner(page)).toContainText('Export your tags and saved searches');
  const dl = page.waitForEvent('download');
  await banner(page).getByRole('button', { name: 'Export tags' }).click();
  expect((await dl).suggestedFilename()).toMatch(/^Sift tags \d{4}-\d{2}-\d{2}\.sift\.json$/);
  await expect(banner(page)).toHaveCount(0);
  expect(await page.evaluate(() => Number(localStorage.getItem('sift.lastExportAt')))).toBeGreaterThan(0);
});

test('warn/error notices become banners with their action; info notices become one toast', async ({ page }) => {
  await open(page, srv, { kind: 'web' });
  await emit(page, 'notice', { id: 'large:1', level: 'warn', code: 'web_large_folder', at: 1, message: '58,000 files: this may get slow in a browser. The Mac app handles 200k+.' });
  await expect(banner(page)).toContainText('58,000 files');
  await emit(page, 'notice', { id: 'cap:1', level: 'error', code: 'web_too_many_files', at: 2, message: 'Sift stopped at 100,000 files. Pick a smaller folder or use the Mac app.', action: { label: 'Choose another folder', method: 'pickFolders', args: [] } });
  await expect(banner(page)).toContainText('Sift stopped at 100,000 files');            // error outranks warn
  await expect(banner(page)).toHaveAttribute('role', 'alert');
  await banner(page).getByRole('button', { name: 'Choose another folder' }).click();
  await expect.poll(async () => (await calls(page, 'pickFolders')).length).toBe(1);
  await expect(banner(page)).toContainText('58,000 files');                            // the next one
  await banner(page).getByRole('button', { name: 'Dismiss' }).click();
  await expect.poll(async () => (await calls(page, 'dismissNotice')).map((c) => c.args[0])).toContain('large:1');
  await emit(page, 'notice', { id: 'bg:1', level: 'info', code: 'close_hint', at: 3, message: 'Sift keeps reading in the background. Quit from the Dock or press ⌘Q.' });
  await expect(toast(page)).toContainText('Sift keeps reading in the background');
  await expect(banner(page)).toHaveCount(0);
  // an action naming a destructive method is never offered from a notice
  await emit(page, 'notice', { id: 'evil:1', level: 'warn', code: 'x', at: 4, message: 'Something', action: { label: 'Wipe', method: 'wipeAll', args: ['DELETE'] } });
  await expect(banner(page)).toContainText('Something');
  await expect(banner(page).getByRole('button', { name: 'Wipe' })).toHaveCount(0);
});

test('update ready: the Reload toast waits while a batch is applying', async ({ page }) => {
  await open(page, srv, { kind: 'web' });
  await emit(page, 'batch', { batchId: 'B1', state: 'applying', done: 1, total: 9, failed: 0 });
  await emit(page, 'update', { version: '0.2.0' });
  await page.waitForTimeout(300);
  await expect(page.locator('.toast', { hasText: 'A new version of Sift is ready.' })).toHaveCount(0);
  await emit(page, 'batch', { batchId: 'B1', state: 'done', done: 9, total: 9, failed: 0 });
  await expect(toast(page)).toContainText('A new version of Sift is ready.');
  await expect(toast(page).getByRole('button', { name: 'Reload' })).toBeVisible();
});

test('Activity: indexing rows, model needed → Download, couldn’t read → Retry, kept private → Show', async ({ page }) => {
  const app = await open(page, srv, { kind: 'mac' });
  await openActivity(page);
  await expect(page.getByRole('heading', { name: 'Reading your files' })).toBeVisible();
  await expect(row(page, 'names')).toContainText('25 files');
  await expect(row(page, 'ocr').getByRole('img', { name: 'In progress' })).toBeVisible();
  await expect(row(page, 'ocr')).toContainText('5 of 6');
  await expect(row(page, 'speech')).toContainText('needs the speech model');
  await row(page, 'speech').getByRole('button', { name: 'Download 148 MB' }).click();
  await expect.poll(async () => (await calls(page, 'downloadModels')).map((c) => c.args[0])).toEqual([['whisper-base']]);
  await expect(row(page, 'speech')).toContainText('downloading the speech model');
  await expect(row(page, 'speech').getByRole('progressbar', { name: 'Speech model download' })).toBeVisible();
  await expect(row(page, 'labels')).toHaveCount(0);                                    // the Mac's queue has no such stage
  await expect(row(page, 'failed')).toContainText('password-protected');
  await row(page, 'failed').getByRole('button', { name: 'Retry' }).click();
  await expect.poll(async () => (await calls(page, 'retry')).length).toBe(1);
  await row(page, 'private').getByRole('button', { name: 'Show' }).click();
  await expect(page.locator('.activity-sheet')).toHaveCount(0);
  await expect.poll(() => page.evaluate(() => __sift.store.get('q'))).toBe('is:private');
  await expect.poll(() => page.evaluate(() => __sift.store.get('result') != null)).toBe(true);   // the search ran
  expect(app.errors).toEqual([]);
});

test('Activity: ffmpeg missing shows the copyable command (Mac)', async ({ page }) => {
  await open(page, srv, { kind: 'mac', caps: { videoText: false } });
  await openActivity(page);
  for (const k of ['speech', 'video']) {
    await expect(row(page, k)).toContainText('needs ffmpeg: brew install ffmpeg');
    await expect(row(page, k).getByRole('button', { name: 'Copy' })).toBeVisible();
  }
});

test('Activity: browser ML needs reload → Reload', async ({ page }) => {
  await open(page, srv, { kind: 'web' });
  const controlled = await page.evaluate(() => Boolean(navigator.serviceWorker && navigator.serviceWorker.controller));
  test.skip(controlled, 'page is controlled by a service worker');
  await openActivity(page);
  await expect(row(page, 'ocr')).toContainText('Text in photos: reload Sift to enable');
  await expect(row(page, 'ocr').getByRole('button', { name: 'Reload' })).toBeVisible();
});

test('Activity: Pause menu and Resume (paused state)', async ({ page }) => {
  await open(page, srv, { kind: 'mac' });
  await openActivity(page);
  await page.locator('.activity-sheet').getByRole('button', { name: /Pause/ }).click();
  await page.getByRole('menuitem', { name: 'For 1 hour' }).click();
  await expect.poll(async () => (await calls(page, 'pause')).length).toBe(1);
  const until = (await calls(page, 'pause'))[0].args[0].until;
  expect(until).toBeGreaterThan(Date.now() / 1000 + 3500);
  await expect(page.locator('.activity-sheet')).toContainText('Paused until');
  await page.locator('.activity-sheet').getByRole('button', { name: 'Resume' }).click();
  await expect.poll(async () => (await calls(page, 'resume')).length).toBe(1);
  await expect(page.locator('.activity-sheet').getByRole('button', { name: /Pause/ })).toBeVisible();
});

test('Activity: sources show snapshot / not connected / blocked states', async ({ page }) => {
  await open(page, srv, { kind: 'web' });
  await emit(page, 'roots', [root({ kind: 'snapshot', path: null, snapshotAt: 1797700000 - 86400 * 3 }), root({ id: 2, name: 'Backup SSD', state: 'offline' })]);
  await openActivity(page);
  await expect(page.locator('.activity-sources')).toContainText(/Snapshot · \d+ \w+/);
  await expect(page.locator('.activity-sources')).toContainText('Not connected');
});

test('recovery dialog is built from Notice.data and Notice.actions', async ({ page }) => {
  const notice = { id: 'organize_interrupted:B1', level: 'warn', code: 'organize_interrupted', at: 1, message: 'Organizing was interrupted.',
    data: { batchId: 'B1', done: 211, total: 412 },
    actions: [{ label: 'Undo the 211', method: 'recoverBatch', args: ['B1', 'undo'] }, { label: 'Finish the remaining 201', method: 'recoverBatch', args: ['B1', 'finish'] }, { label: 'Leave as is', method: 'recoverBatch', args: ['B1', 'leave'] }] };
  const app = await open(page, srv, { kind: 'mac', notices: [notice] });
  await page.evaluate(() => __siftFake.state.batches.push({ id: 'B1', op: 'move', state: 'interrupted', title: 'Move 412 files', createdAt: 1, appliedAt: 1, counts: { total: 412, done: 211, skipped: 0, failed: 0 }, canUndo: false }));
  const dlg = page.locator('.recovery-dialog');
  await expect(dlg.getByRole('heading', { name: 'Organizing was interrupted' })).toBeVisible();
  await expect(dlg).toContainText('Sift stopped after 211 of 412 files. Nothing was lost.');
  await expect(banner(page)).toHaveCount(0);                    // not also a banner
  await expect(dlg.getByRole('button', { name: 'Undo the 211' })).toBeFocused();
  await page.keyboard.press('Escape');                          // not dismissable
  await expect(dlg).toBeVisible();
  await dlg.getByRole('button', { name: 'Finish the remaining 201' }).click();
  await expect(dlg).toHaveCount(0);
  await expect(page.locator('.organize-sheet')).toContainText('Finish: Move 412 files');
  expect((await calls(page, 'recoverBatch')).map((c) => c.args)).toEqual([['B1', 'finish']]);
  expect(app.errors).toEqual([]);
});

test('recovery dialog: Leave as is dismisses the notice; defaults come from data when actions are missing', async ({ page }) => {
  await open(page, srv, { kind: 'mac', notices: [{ id: 'organize_interrupted:B2', level: 'warn', code: 'organize_interrupted', at: 1, message: 'x', data: { batchId: 'B2', done: 3, total: 10 } }] });
  await page.evaluate(() => __siftFake.state.batches.push({ id: 'B2', op: 'rename', state: 'interrupted', title: 'Rename 10 files', createdAt: 1, appliedAt: 1, counts: { total: 10, done: 3, skipped: 0, failed: 0 }, canUndo: false }));
  const dlg = page.locator('.recovery-dialog');
  await expect(dlg.getByRole('button', { name: 'Undo the 3' })).toBeVisible();
  await expect(dlg.getByRole('button', { name: 'Finish the remaining 7' })).toBeVisible();
  await dlg.getByRole('button', { name: 'Leave as is' }).click();
  await expect(dlg).toHaveCount(0);
  expect((await calls(page, 'recoverBatch')).map((c) => c.args)).toEqual([['B2', 'leave']]);
  expect((await calls(page, 'dismissNotice')).map((c) => c.args[0])).toEqual(['organize_interrupted:B2']);
  await expect(toast(page)).toContainText('Left as is.');
});

test('Helpers card trigger rule (pure) and on Home', async ({ page }) => {
  await open(page, srv, { kind: 'mac' });
  const rule = await page.evaluate(async () => {
    const { cardState } = await import(new URL('ui/views/helpers.js', document.baseURI).href);
    const m = (state, bundle = true) => ({ id: 'whisper-base', label: 'Speech recognition', bundle, state, bytes: 148e6, downloadBytes: 148e6, host: 'huggingface.co' });
    const r = { id: 1, state: 'ok', lastScanAt: 5 };
    const base = { roots: [r], models: [m('absent')], settings: {}, av: { audio: 2, video: 1 }, q: '' };
    const mode = (o) => { const s = cardState({ ...base, ...o }); return s ? s.mode : null; };
    return {
      offer: mode({}),
      firstScanNotDone: mode({ roots: [{ ...r, lastScanAt: null }] }),
      scanning: mode({ roots: [{ ...r, state: 'scanning' }] }),
      noRoots: mode({ roots: [] }),
      noMedia: mode({ av: { audio: 0, video: 0 } }),
      dismissed: mode({ settings: { 'helpers.cardDismissed': true } }),
      ready: mode({ models: [m('ready')] }),
      notBundle: mode({ models: [m('absent', false)] }),
      searching: mode({ q: 'invoice' }),
      downloading: mode({ models: [m('downloading')] }),
      verifying: mode({ models: [m('verifying')] }),
      preparing: mode({ models: [m('preparing')] }),
      failed: mode({ models: [m('failed')] }),
    };
  });
  expect(rule).toEqual({ offer: 'offer', firstScanNotDone: null, scanning: null, noRoots: null, noMedia: null, dismissed: null, ready: null,
    notBundle: null, searching: null, downloading: 'downloading', verifying: 'verifying', preparing: 'preparing', failed: 'failed' });
  const card = page.locator('.helpers-card');
  await expect(card).toContainText('2 recordings and 2 videos could be searched by what\'s said.');
  await expect(card).toContainText('148 MB from huggingface.co');
  await card.getByRole('button', { name: 'Not now' }).click();
  await expect(card).toBeHidden();
  expect((await calls(page, 'setSettings')).map((c) => c.args[0])).toEqual([{ 'helpers.cardDismissed': true }]);
});

test('helpers download flow on the card: progress, cancel, failure → Try again', async ({ page }) => {
  await open(page, srv, { kind: 'mac', downloadMs: 60000 });
  const card = page.locator('.helpers-card');
  await card.getByRole('button', { name: 'Download 148 MB' }).click();
  expect((await calls(page, 'downloadModels')).map((c) => c.args[0])).toEqual([['bundle']]);
  await expect(card).toContainText('Getting speech recognition');
  await expect(card.getByRole('progressbar')).toBeVisible();
  await expect(card).toContainText(/\d+ MB of 148 MB/, { timeout: 15000 });
  await card.getByRole('button', { name: 'Cancel' }).click();
  await expect.poll(async () => (await calls(page, 'cancelDownload')).map((c) => c.args[0])).toEqual(['whisper-base']);
  await expect(card).toContainText('2 recordings and 2 videos');           // back to the offer
  // verifying / preparing / failed come from model events
  const m = { id: 'whisper-base', label: 'Speech recognition', purpose: 'p', bytes: 147951465, downloadBytes: 147951465, host: 'huggingface.co', licence: 'MIT', bundle: true };
  await emit(page, 'models', { ...m, state: 'verifying' });
  await expect(card).toContainText('Checking download…');
  await emit(page, 'models', { ...m, state: 'preparing' });
  await expect(card).toContainText('Preparing speech model (first time only, ~30 s)');
  await emit(page, 'models', { ...m, state: 'failed', received: 62e6, error: 'E_DOWNLOAD' });
  await expect(card).toContainText('Download stopped at 62 MB: connection lost.');
  await emit(page, 'models', { ...m, state: 'failed', error: 'E_HASH_MISMATCH' });
  await expect(card).toContainText("The download didn't match the expected file, so it was discarded.");
  await card.getByRole('button', { name: 'Try again' }).click();
  await expect.poll(async () => (await calls(page, 'downloadModels')).length).toBe(2);
});

test('helpers sheet: per-model Download / Cancel / Remove with progress; errors inline', async ({ page }) => {
  await open(page, srv, { kind: 'web', downloadMs: 60000, fail: { removeModel: 'E_BUSY' } });
  await page.evaluate(() => __sift.store.set({ sheet: 'helpers' }));
  const s = page.locator('.helpers-sheet');
  const speech = s.locator('[data-model="whisper-tiny.en"].model-row');
  await expect(speech).toContainText('Not downloaded');
  await speech.getByRole('button', { name: 'Download 65 MB' }).click();
  await expect(speech.getByRole('progressbar')).toBeVisible();
  await expect(speech.getByRole('button', { name: 'Cancel' })).toBeFocused();
  await speech.getByRole('button', { name: 'Cancel' }).click();
  await expect(speech).toContainText('Not downloaded');
  const ocr = s.locator('[data-model="tesseract-eng"].model-row');
  await expect(ocr).toContainText('Ready');
  await ocr.getByRole('button', { name: 'Remove' }).click();
  await expect(ocr.locator('.model-state')).toHaveClass(/is-failed/);
  await expect(s.getByRole('button', { name: 'Download 45 MB' })).toBeVisible();   // a model outside the bundle
});
