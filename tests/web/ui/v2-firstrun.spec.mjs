// W2-FIRSTRUN (docs/V2-PLAN.md §3.5.11, §3.5.12, §4.3): the splash, the Welcome steps (folder, helper switches, "Here's
// what Sift is doing"), Home (first-run card → All set, examples, story shelves, saved searches, tags, tidy up,
// folders) and the window-wide folder drop, on the FakeEngine. The folder step itself: sheets-welcome.spec.mjs.
import { test, expect } from 'playwright/test';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startServer, open, calls } from './sheets-util.mjs';
import { visibleShelves, stableOrder, comingShelves, captionLine, maskSecret, maskName, firstSentence } from '../../../site/app/ui/views/home.js';
import { examplesVisible, queueIdle, firstRunStages, firstRunCounts } from '../../../site/app/ui/homedata.js';
import { featureChoices, downloadLine, helpersDefaultOn, addSources, addedText, failedText, saidByDemo, sourcesFromDrop } from '../../../site/app/ui/views/welcome.js';

let srv;
test.beforeAll(async () => { srv = await startServer(); });
test.afterAll(async () => { await srv.close(); });

const sheet = (page) => page.locator('.welcome-sheet');
const home = (page) => page.locator('.view-home .home');
const card = (page) => page.locator('.home-first');
const args = async (page, method) => (await calls(page, method)).map((c) => c.args);
const M = (id, feature, mb, over = {}) => ({ id, label: id, purpose: 'p', bytes: mb * 1e6, downloadBytes: mb * 1e6, host: 'this site',
  licence: 'MIT', bundle: true, state: 'absent', feature, auto: false, role: 'primary', ...over });
const MODELS = [M('whisper-tiny.en', 'speech', 41), M('silero-vad', 'speech', 2), M('tinyclip', 'photos', 39),
  M('potion', 'meaning', 8, { bundle: false, auto: true }), M('whisper-old', 'speech', 90, { role: 'legacy' })];
const lane = (queued, running, done, blocked = 0) => ({ queued, running, done, failed: 0, blocked, ratePerMin: null, etaSec: null });
const queue = (stages = {}, over = {}) => ({ paused: false, pauseReason: null, pausedUntil: null, throttled: false,
  lanes: { light: lane(0, 0, 0), heavy: lane(0, 0, 0) },
  stages: { text: lane(0, 0, 0), ocr: lane(0, 0, 0), speech: lane(0, 0, 0), video: lane(0, 0, 0), ...stages },
  coverage: { files: 25, text: 20, ocr: 5, speech: 2, video: 1, labels: 4 }, failed: 0, failedByReason: {}, blockedByReason: {},
  current: null, scanning: [], keptPrivate: 0, ...over });
const IDLE = queue({ text: lane(0, 0, 20), ocr: lane(0, 0, 5), speech: lane(0, 0, 2), video: lane(0, 0, 1) });
const emit = (page, type, data) => page.evaluate(([t, d]) => __sift.engine.emit(t, d), [type, data]);
/** Scanning is over: every folder is ok and has a scan date. */
const scanned = (page) => page.evaluate(() => {
  for (const r of __siftFake.state.roots) Object.assign(r, { state: 'ok', lastScanAt: 1797700000, fileCount: 25 });
  __sift.engine.emit('roots', JSON.parse(JSON.stringify(__siftFake.state.roots)));
});
/** What the fake engine lacks: v2 Home fields (kinds, langs, added, counts) and has:ocr. */
async function v2Home(page, over = {}) {
  await page.evaluate(async (o) => {
    const e = __siftFake;
    const orig = e.home.bind(e);
    const ok = e._filterOk.bind(e);
    e._filterOk = (f, flt) => (flt.key === 'has' && flt.value === 'ocr' ? Boolean(f.text.ocr) : ok(f, flt));
    e.home = async () => {
      const h = await orig();
      return { ...h, added: h.recent, saved: h.saved.map((s) => ({ ...s, count: 2, newCount: 1 })),
        kinds: h.shelves.filter((s) => /^type:/.test(s.query)).map((s) => ({ value: s.id, label: s.label, count: s.count, raw: s.query })),
        langs: [{ value: 'python', label: 'Python', count: 1, raw: 'lang:python' }, { value: 'go', label: 'Go', count: 1, raw: 'lang:go' }], ...o };
    };
    const m = await import(new URL('ui/homedata.js', document.baseURI).href);
    await m.refreshHome({ now: true });
  }, over);
}
/** Dispatch a drag event with files (or text) on the element. */
const drag = (page, type, { selector = '.view-home', kind = 'file' } = {}) => page.locator(selector).first().evaluate((el, [t, k]) => {
  const dt = new DataTransfer();
  if (k === 'file') dt.items.add(new File(['hello'], 'notes.txt', { type: 'text/plain' })); else dt.setData('text/plain', 'words');
  el.dispatchEvent(new DragEvent(t, { dataTransfer: dt, bubbles: true, cancelable: true }));
}, [type, kind]);

// ------------------------------------------------------------------------------------------------ pure helpers
test('helpers: shelves never move while busy, card order is stable, captions keep secrets, idle and examples rules', () => {
  const order = ['added', 'names', 'shots', 'said'];
  const all = () => true;
  expect([...visibleShelves(order, new Set(['added', 'said']), all, true)]).toEqual(['added', 'said']);           // nothing pushed in above "said"
  expect([...visibleShelves(order, new Set(['added', 'names']), all, true)]).toEqual(order);                       // below is fine
  expect([...visibleShelves(order, new Set(['added', 'names']), (id) => id === 'added', true)]).toEqual(['added', 'names']);   // stays while busy
  expect([...visibleShelves(order, new Set(['added', 'names']), (id) => id === 'added', false)]).toEqual(['added']);
  expect(stableOrder([3, 1], [9, 1, 2, 3], true)).toEqual([3, 1, 9, 2]);
  expect(stableOrder([3, 1], [9, 1, 2, 3], false)).toEqual([9, 1, 2, 3]);
  expect(captionLine('9:41\nWiFi Password: lighthouse4821\nNetwork')).toBe('WiFi Password');
  expect(captionLine('Password\nlighthouse 4821 blue\nNetwork name')).toBe('Network name');                         // a value on its own line is skipped
  expect(maskSecret('Screenshot: WiFi Password: lighthouse4821')).toBe('Screenshot: WiFi Password');
  expect(maskSecret('The PIN is 4821')).toBe('The PIN');
  expect(maskSecret('hunter2 is my password')).toBe('Password');
  expect(maskSecret('correct horse battery staple is the passphrase')).toBe('Passphrase');
  expect(maskSecret('Secretary of the club, pinned notes')).toBe('Secretary of the club, pinned notes');
  expect(maskName('Screenshot WiFi Password lighthouse4821.png')).toBe('Screenshot WiFi Password….png');
  expect(maskName('2026-11-02 Screenshot- WiFi Password- lighthouse4821.png')).toBe('2026-11-02 Screenshot- WiFi Password….png');
  expect(maskSecret('4821-99 is my PIN')).toBe('PIN');
  expect(maskName('Reset password.pdf')).toBe('Reset password.pdf');
  expect(maskName('Dog on the beach, Aug 21, 2026.jpg')).toBe('Dog on the beach, Aug 21, 2026.jpg');
  expect(captionLine('  \n12\nQuota exceeded for project')).toBe('Quota exceeded for project');
  expect(firstSentence('The passport is in the blue drawer. Then more.')).toBe('The passport is in the blue drawer.');
  expect(firstSentence('word '.repeat(60)).length).toBeLessThanOrEqual(90);

  // the shelves of the first index are decided together, and not before text in pictures is queued
  const lib = { unnamed: { files: 3 }, shelves: [{ query: 'is:screenshot', count: 2 }] };
  const st = (ocr, speech) => [{ id: 'ocr', state: ocr }, { id: 'speech', state: speech }];
  expect(comingShelves(lib, st('wait', 'helper'))).toBe(null);
  expect(comingShelves(lib, st('run', 'helper'))).toEqual({ names: true, shots: true, said: true });
  expect(comingShelves({ unnamed: { files: 0 }, shelves: [] }, st('done', 'off'))).toEqual({ names: false, shots: false, said: false });
  expect(comingShelves(lib, st('off', 'run'))).toEqual({ names: true, shots: false, said: true });

  const roots = [{ id: 1, state: 'ok', lastScanAt: 5 }];
  expect(queueIdle(IDLE, roots, [])).toBe(true);
  expect(queueIdle(IDLE, [], [])).toBe(false);
  expect(queueIdle(IDLE, [{ id: 1, state: 'scanning', lastScanAt: null }], [])).toBe(false);
  expect(queueIdle(IDLE, roots, [{ id: 'm', state: 'downloading' }])).toBe(false);
  expect(queueIdle(queue({ ocr: lane(2, 0, 1) }), roots, [])).toBe(false);
  expect(queueIdle(queue({ speech: lane(0, 0, 0, 4) }), roots, [])).toBe(true);                                    // blocked on a helper nobody asked for
  expect(firstRunStages(queue({ ocr: lane(3, 1, 4), speech: lane(0, 0, 0, 2) }), roots, []).map((s) => s.state)).toEqual(['wait', 'run', 'off', 'wait']);   // batches: not yet
  expect(firstRunStages(queue({ ocr: lane(3, 1, 4) }), roots, [], { kinds: [{ value: 'photos', count: 8 }] }).map((s) => s.state)).toEqual(['none', 'run', 'none', 'none']);
  expect(firstRunStages(IDLE, roots, []).map((s) => s.state)).toEqual(['done', 'done', 'done', 'done']);
  expect(firstRunStages(queue(), roots, []).map((s) => s.state)).toEqual(['none', 'none', 'none', 'none']);
  expect(firstRunStages(queue({ ocr: lane(3, 1, 4) }), roots, [])[1].frac).toBe(0.5);
  expect(firstRunCounts(queue({}, { scanning: [{ rootId: 1, found: 900 }] }), { kinds: [{ value: 'audio', count: 3 }], langs: [{ count: 1 }, { count: 0 }] }))
    .toEqual({ files: 900, photos: 5, audio: 3, languages: 1 });

  const h = { examples: [{ kind: 'code', label: 'l', query: 'q' }] };
  expect(examplesVisible(h, { 'ui.firstRunAt': null }, 0)).toBe(true);                                             // B1
  expect(examplesVisible(h, {}, 4)).toBe(true);
  expect(examplesVisible(h, {}, 5)).toBe(false);
  expect(examplesVisible(h, { 'home.examplesDismissed': true }, 0)).toBe(false);
  expect(examplesVisible({ examples: [] }, {}, 0)).toBe(false);
});

test('helpers: the switches come from listModels by feature, bundle and role', () => {
  const cs = featureChoices(MODELS);
  expect(cs.map((c) => [c.id, c.label, c.ids])).toEqual([
    ['speech', "What's said in recordings and videos", ['whisper-tiny.en', 'silero-vad']], ['photos', "What's in your photos", ['tinyclip']]]);
  expect(downloadLine(cs, (n) => `${n / 1e6} MB`)).toBe('Downloads in the background from this site · 82 MB · nothing is uploaded');
  expect(featureChoices(MODELS.map((m) => ({ ...m, state: 'ready' })))).toEqual([]);
  expect(featureChoices(MODELS, { caps: { transcribeAudio: false } }).map((c) => c.id)).toEqual(['photos']);
  // Mac: one switch for the whole bundle
  expect(featureChoices([M('whisper-base', 'speech', 148)], { mac: true }).map((c) => c.ids)).toEqual([['bundle']]);
  expect(helpersDefaultOn({ connection: { saveData: true } })).toBe(false);
  expect(helpersDefaultOn({})).toBe(true);
});

test('helpers: a folder that cannot be added does not stop the others; dropped folders keep their handles', async () => {
  const err = (code, details = {}) => Object.assign(new Error(code), { code, details });
  const engine = { tried: [], async addRoot(s) {
    this.tried.push(s.name);
    if (s.name === 'Full') throw err('E_NO_SPACE');
    if (s.name === 'Twice') throw err('E_CONFLICT', { reason: 'same_root' });
    return { id: this.tried.length, name: s.name, state: 'scanning' };
  } };
  const src = (...names) => names.map((name) => ({ source: 'files', files: [], name }));
  const r = await addSources(engine, src('Trips', 'Full', 'Twice', 'Work'));
  expect(engine.tried).toEqual(['Trips', 'Full', 'Twice', 'Work']);
  expect(r.added.map((x) => x.name)).toEqual(['Trips', 'Work']);
  expect(r.already).toEqual(['Twice']);
  expect(failedText(r.failed)).toBe("Couldn't add Full. The disk is full.");
  expect(addedText(r)).toContain('Finding files in 2 folders');
  expect(failedText([])).toBe('');
  await expect(addSources(engine, src('Full'))).rejects.toMatchObject({ code: 'E_NO_SPACE' });                      // nothing added: an error
  // the sample library refuses every folder with a notice of its own: asked once, no second message
  const demo = { info: { demo: true }, n: 0, async addRoot() { this.n += 1; throw err('E_UNSUPPORTED'); } };
  await expect(addSources(demo, src('Trips', 'Work'))).rejects.toMatchObject({ code: 'E_UNSUPPORTED' });
  expect(demo.n).toBe(1);
  expect(saidByDemo(demo, err('E_UNSUPPORTED'))).toBe(true);
  expect(saidByDemo({ info: {} }, err('E_UNSUPPORTED'))).toBe(false);

  const handle = { kind: 'directory', name: 'Trips' };
  const loose = { name: 'notes.txt' };
  const items = [{ kind: 'file', getAsFile: () => null, getAsFileSystemHandle: async () => handle },
    { kind: 'file', getAsFile: () => loose, getAsFileSystemHandle: async () => ({ kind: 'file', name: 'notes.txt' }) }, { kind: 'string' }];
  const got = await sourcesFromDrop({ items }, { directoryPicker: true });
  expect(got[0]).toEqual({ source: 'handle', handle });
  expect(got[1]).toMatchObject({ source: 'files', files: [loose] });
  expect(got.length).toBe(2);
});

// ------------------------------------------------------------------------------------------------ splash
test('splash: the app mark, one line of text and a progress bar; the first install says what it waits for', async ({ page }) => {
  const app = await open(page, srv, { kind: 'web' });
  await page.evaluate(() => { document.getElementById('splash').hidden = false; });
  const mark = page.locator('#splash .splash-mark');
  await expect(mark).toHaveJSProperty('offsetWidth', 64);
  await expect(page.locator('#splash .progress.indeterminate')).toBeVisible();
  await expect(page.locator('#splash-text')).toHaveText('Starting Sift…');
  expect(await page.evaluate(async () => (await import(new URL('boot.js', document.baseURI).href)).FIRST_INSTALL_TEXT))
    .toBe('Getting Sift ready for offline use. This happens once.');
  expect(app.errors).toEqual([]);
});

test('splash: a real first visit says what it waits for while the service worker installs', async ({ page }) => {
  const root = fileURLToPath(new URL('../../../', import.meta.url));
  const dist = mkdtempSync(path.join(os.tmpdir(), 'sift-firstrun-dist-'));
  let real = null;
  try {
    execFileSync(process.execPath, [path.join(root, 'tools/build-site.mjs'), '--out', dist], { cwd: root, stdio: 'pipe' });
    real = await startServer({ root: dist });
    // every text the splash shows, kept across the one reload into the isolated app
    await page.addInitScript(() => {
      const note = () => {
        const el = document.getElementById('splash-text');
        if (!el || document.getElementById('splash').hidden) return;
        const seen = JSON.parse(sessionStorage.getItem('test.splash') || '[]');
        const now = { text: el.textContent, mark: Boolean(document.querySelector('#splash .splash-mark')), bar: Boolean(document.querySelector('#splash .progress')) };
        if (!seen.length || seen.at(-1).text !== now.text) sessionStorage.setItem('test.splash', JSON.stringify([...seen, now]));
      };
      new MutationObserver(note).observe(document, { subtree: true, childList: true, characterData: true });
    });
    await page.goto(real.appUrl);
    await page.waitForFunction(() => globalThis.crossOriginIsolated === true && globalThis.__sift && globalThis.__sift.ready === true, null, { timeout: 30000 });
    const seen = await page.evaluate(() => JSON.parse(sessionStorage.getItem('test.splash') || '[]'));
    expect(seen).toContainEqual({ text: 'Getting Sift ready for offline use. This happens once.', mark: true, bar: true });
    expect(seen.map((s) => s.text).filter((t) => !/^(Starting Sift…|Getting Sift ready .*)$/.test(t))).toEqual([]);
    await expect(page.locator('#splash')).toBeHidden();
  } finally {
    if (real) await real.close();
    rmSync(dist, { recursive: true, force: true });
  }
});

// ------------------------------------------------------------------------------------------------ Welcome
test('Welcome step 1: headline, four glyphs, a 160 px drop target, the sample link and one switch', async ({ page }) => {
  const app = await open(page, srv, { kind: 'web', empty: true, models: MODELS });
  const w = sheet(page);
  await expect(w.getByRole('heading', { name: "Find any file by what's in it" })).toBeVisible();
  await expect(w.locator('.welcome-glyphs .wg')).toHaveCount(4);
  await expect.poll(async () => Math.round((await w.boundingBox()).width)).toBe(560);
  expect((await w.locator('.drop-zone').boundingBox()).height).toBeGreaterThanOrEqual(160);
  await expect(w.getByRole('link', { name: /Look around with sample files/ })).toHaveAttribute('href', './?demo');
  await expect(w.getByRole('checkbox')).toHaveCount(1);
  await expect(w.getByRole('checkbox', { name: /Also understand speech and photos/ })).toBeChecked();
  await expect(w).toContainText('Downloads in the background from this site · 82 MB · nothing is uploaded');
  await expect(w.getByRole('button', { name: /Restore tags/ })).toBeVisible();
  expect(app.errors).toEqual([]);
});

test('Welcome steps 2 and 3: a switch per feature downloads its models, the last step follows the queue and closes', async ({ page }) => {
  const app = await open(page, srv, { kind: 'web', empty: true, models: MODELS, downloadMs: 60000 });
  const w = sheet(page);
  await w.getByRole('button', { name: 'Choose a folder' }).click();
  await expect(w.getByRole('heading', { name: 'What should Sift understand?' })).toBeVisible();
  await expect.poll(() => args(page, 'downloadModels')).toEqual([[['whisper-tiny.en', 'silero-vad', 'tinyclip']]]);
  const speech = w.getByRole('checkbox', { name: /What's said in recordings and videos/ });
  const photos = w.getByRole('checkbox', { name: /What's in your photos/ });
  await expect(speech).toBeChecked();
  await expect(photos).toBeChecked();
  await expect(w.locator('.welcome-feature[data-feature="photos"]')).toContainText('39 MB');
  await expect(w.locator('.welcome-total')).toContainText('82 MB');
  await photos.uncheck();
  await expect(w.locator('.welcome-total')).toContainText('43 MB');
  await expect.poll(() => args(page, 'cancelDownload')).toEqual([['tinyclip']]);
  await photos.check();
  await expect.poll(async () => (await args(page, 'downloadModels')).at(-1)).toEqual([['tinyclip']]);
  await w.getByRole('button', { name: 'Continue' }).click();

  await expect(w.getByRole('heading', { name: "Here's what Sift is doing" })).toBeVisible();
  await expect(w).toContainText('Finding files in Projects');
  await scanned(page);
  await emit(page, 'queue', queue({ text: lane(0, 0, 20), ocr: lane(3, 1, 4) }));
  await expect(w.locator('li[data-stage="scan"]')).toHaveClass(/is-done/);
  await expect(w.locator('li[data-stage="text"]')).toHaveClass(/is-done/);
  await expect(w.locator('li[data-stage="ocr"]')).toHaveClass(/is-run/);
  await expect(w.locator('li[data-stage="ocr"]')).toContainText('4 of 8');
  // busy: it closes by itself after 8 s at the latest
  await expect(w).toHaveCount(0, { timeout: 12000 });
  await expect(home(page)).toBeVisible();
  expect(app.errors).toEqual([]);
});

test('Welcome: unticking the switch downloads nothing and skips the choice; data saver starts unticked', async ({ page }) => {
  await page.addInitScript(() => Object.defineProperty(navigator, 'connection', { configurable: true, value: { saveData: true, addEventListener() {}, removeEventListener() {} } }));
  await open(page, srv, { kind: 'web', empty: true, models: MODELS });
  const w = sheet(page);
  const box = w.getByRole('checkbox', { name: /Also understand/ });
  await expect(box).not.toBeChecked();
  await expect(w).toContainText('Nothing is downloaded');
  await box.check();
  await box.uncheck();
  await w.getByRole('button', { name: 'Choose a folder' }).click();
  await expect(w.getByRole('heading', { name: "Here's what Sift is doing" })).toBeVisible();
  await w.getByRole('button', { name: 'Start searching' }).click();
  await expect(w).toHaveCount(0);
  expect(await args(page, 'downloadModels')).toEqual([]);
});

test('Welcome: when one of several folders cannot be added, it goes on with the others and says which one', async ({ page }) => {
  const app = await open(page, srv, { kind: 'web', empty: true, models: [] });
  await page.evaluate(() => {
    const e = __siftFake;
    const orig = e.addRoot.bind(e);
    e.pickFolders = async () => ['Trips', 'Broken', 'Work'].map((name) => ({ source: 'files', files: [], name }));
    e.addRoot = async (s) => { if (s.name === 'Broken') throw e._err('E_NO_SPACE'); return orig(s); };
  });
  await sheet(page).getByRole('button', { name: 'Choose a folder' }).click();
  await expect(sheet(page).getByRole('heading', { name: "Here's what Sift is doing" })).toBeVisible();
  await expect(sheet(page)).toContainText('Finding files in 2 folders');
  await expect(page.locator('.toast')).toContainText("Couldn't add Broken. The disk is full.");
  expect(app.errors).toEqual([]);
});

test('Mac Welcome: a dropped folder that cannot be added leaves the list, the others are added', async ({ page }) => {
  await open(page, srv, { kind: 'mac', empty: true });
  await page.evaluate(() => {
    const e = __siftFake;
    const orig = e.addRoot.bind(e);
    e.droppedPaths = async () => ['Trips', 'Broken'].map((n) => ({ source: 'path', path: `/Volumes/Photos/${n}` }));
    e.addRoot = async (s) => { if (/Broken/.test(s.path)) throw e._err('E_OFFLINE'); return orig(s); };
  });
  await drag(page, 'drop', { selector: '.welcome-sheet' });
  await expect(sheet(page).locator('.sheet-status')).toHaveText("Added Trips. Couldn't add Broken. The drive with these files is not connected.");
  await expect(sheet(page).locator('[data-folder="Trips"]')).toHaveClass(/is-added/);
  await expect(sheet(page).locator('[data-folder="Broken"]')).toHaveCount(0);
});

// ------------------------------------------------------------------------------------------------ first run on Home
/** A real first session: Welcome, one folder, everything read. Leaves Home with the first-run card at its end. */
async function firstSession(page) {
  const app = await open(page, srv, { kind: 'web', empty: true, models: [], queue: IDLE });
  await v2Home(page, { examples: [{ kind: 'screenshot_text', label: 'Text in screenshots', query: 'wifi password' }, { kind: 'code', label: 'Functions in your code', query: 'parse_invoice' }] });
  await sheet(page).getByRole('button', { name: 'Choose a folder' }).click();
  await sheet(page).getByRole('button', { name: 'Start searching' }).click();
  await expect(card(page)).toHaveAttribute('data-phase', 'indexing');
  await scanned(page);
  await emit(page, 'queue', IDLE);
  return app;
}
const stored = (page) => page.evaluate(() => [localStorage.getItem('sift.searches'), localStorage.getItem('sift.firstRunDone')]);

test('searches in the sample library do not use up the examples of the real one', async ({ page }) => {
  await open(page, srv, {}, { engine: 'demo', query: 'demo' });
  expect(await page.evaluate(() => __sift.engine.info.demo)).toBe(true);
  const count = () => page.evaluate(async () => (await import(new URL('ui/homedata.js', document.baseURI).href)).searchCount({}));
  let n = 0;
  for (const q of ['invoice', 'passport', 'wifi', 'beach', 'contract']) {
    await page.fill('#search-input', q);
    await expect.poll(count).toBe(++n);                                    // the sample library's own examples still go after five
  }
  await page.fill('#search-input', '');
  await expect(card(page)).toBeHidden();
  expect(await stored(page)).toEqual([null, null]);

  const app = await firstSession(page);
  await expect(card(page).getByRole('heading', { name: 'All set' })).toBeVisible();
  await expect(card(page).locator('.home-try-item')).toHaveCount(2);
  expect(app.errors).toEqual([]);
});

test('the first folder starts the count of searches again (one left over from an earlier visit)', async ({ page }) => {
  await page.addInitScript(() => { if (!localStorage.getItem('sift.searches')) localStorage.setItem('sift.searches', '7'); });
  await firstSession(page);
  await expect(card(page).getByRole('heading', { name: 'All set' })).toBeVisible();
  await expect(card(page).locator('.home-try-item')).toHaveCount(2);
  expect((await stored(page))[0]).toBe('0');
});

test('Home: the first-run card counts up from the queue and becomes All set with examples; hiding it sticks', async ({ page }) => {
  const app = await open(page, srv, { kind: 'web', queue: IDLE, settings: { 'ui.firstRunAt': null } });
  // a first session: no folders, then one is added
  await page.evaluate(() => { __siftFake.__roots = __siftFake.state.roots; __siftFake.state.roots = []; __sift.engine.emit('roots', []); __sift.store.set({ sheet: null }); });
  await v2Home(page);
  await page.evaluate(() => {
    __siftFake.state.roots = __siftFake.__roots;
    Object.assign(__siftFake.state.roots[0], { name: 'Projects', state: 'scanning', lastScanAt: null });
    __sift.engine.emit('roots', JSON.parse(JSON.stringify(__siftFake.state.roots)));
  });
  await emit(page, 'queue', queue({ text: lane(10, 1, 9) }, { scanning: [{ rootId: 1, found: 12 }] }));
  const c = card(page);
  await expect(c).toHaveAttribute('data-phase', 'indexing');
  await expect(c.getByRole('heading', { name: 'Sift is reading Projects' })).toBeVisible();
  await expect(c.locator('.hf-hint')).not.toBeEmpty();
  await scanned(page);
  await emit(page, 'queue', queue({ text: lane(0, 0, 20), ocr: lane(3, 1, 4), speech: lane(0, 0, 0, 2) }, { coverage: { files: 1240, text: 20, ocr: 1, speech: 2, video: 1, labels: 4 } }));
  await expect(c.locator('[data-stat="files"]')).toContainText('1,240');
  await expect(c.locator('[data-stat="files"] dt')).toHaveText('files');
  await expect(c.locator('[data-stat="audio"]')).toContainText('audio files2');                                  // music is not a "recording"
  await expect(c.locator('[data-stat="photos"] dt')).toHaveText('photo with text');                              // one: singular
  await expect(c.locator('[data-stat="languages"] dd')).toHaveText('2');
  await expect(c.locator('li[data-stage="text"]')).toHaveClass(/is-done/);
  await expect(c.locator('li[data-stage="ocr"]')).toContainText('4 of 8');
  const height = (await c.boundingBox()).height;
  await emit(page, 'queue', queue({ text: lane(0, 0, 20), ocr: lane(1, 1, 6), speech: lane(1, 0, 1) }));
  await expect(c.locator('li[data-stage="ocr"]')).toContainText('6 of 8');
  expect((await c.boundingBox()).height).toBe(height);                                                             // a fixed size while counting

  await emit(page, 'queue', IDLE);
  await expect(c.getByRole('heading', { name: 'All set' })).toBeVisible();
  await expect(c.locator('.hf-check')).toBeVisible();
  await expect(c.locator('.home-try-item')).toHaveCount(4);
  await c.locator('.home-try-item', { hasText: 'wifi password' }).click();
  await expect(page.locator('#results-list [role=option]').first()).toBeVisible();
  await page.fill('#search-input', '');
  await expect(c).toBeVisible();
  await c.getByRole('button', { name: 'Hide these examples' }).click();
  await expect(c).toBeHidden();
  await expect.poll(async () => (await args(page, 'setSettings')).some((a) => a[0]['home.examplesDismissed'] === true)).toBe(true);
  expect(app.errors).toEqual([]);
});

test('Home: examples show although ui.firstRunAt is null, and go after five searches', async ({ page }) => {
  await open(page, srv, { kind: 'web', queue: IDLE, settings: { 'ui.firstRunAt': null } });
  await expect(card(page)).toHaveAttribute('data-phase', 'try');
  await expect(card(page).getByRole('heading', { name: 'Try searching' })).toBeVisible();
  await expect(card(page).locator('.home-try-item')).toHaveCount(4);
  await emit(page, 'settings', { 'search.recent': ['a', 'b', 'c', 'd', 'e'] });
  await expect(card(page)).toBeHidden();
});

// ------------------------------------------------------------------------------------------------ shelves
test('Home shelves: fixed order, 120 × 90 pictures, captions without secrets, and Rename these opens the preview', async ({ page }) => {
  const app = await open(page, srv, { kind: 'web', queue: IDLE });
  await v2Home(page);
  const shelf = (id) => page.locator(`.home-shelf[data-shelf="${id}"]`);
  await expect(shelf('said')).toBeVisible();
  await expect(page.locator('.home-shelf:visible .home-title')).toHaveText(['Recently added', 'Names Sift fixed', 'Screenshots with text', 'Things you said']);
  const media = await shelf('added').locator('.hc-media').first().boundingBox();
  expect([Math.round(media.width), Math.round(media.height)]).toEqual([120, 90]);
  // names: the old one struck through, the suggested one below
  const names = shelf('names').locator('.hcard');
  await expect(names.filter({ hasText: 'IMG_4821.JPG' }).first().locator('s')).toHaveText('IMG_4821.JPG');
  await expect(names.filter({ hasText: 'IMG_4821.JPG' }).first().locator('.hc-title')).toContainText('Dog on the beach');
  await expect(shelf('shots').locator('.hc-title')).toHaveText(['WiFi Password']);
  // the same screenshot in the other shelves: a label, never the password (text, tooltip and screen-reader name)
  await expect(names.filter({ hasText: 'WiFi Password….png' })).toHaveCount(1);
  expect(await page.locator('.home-shelf').evaluateAll((els) => els.filter((e) => /lighthouse4821/.test(e.outerHTML)).map((e) => e.dataset.shelf))).toEqual([]);
  await expect(shelf('said').locator('.hc-title').filter({ hasText: 'The passport is in the blue drawer' })).toHaveCount(1);
  // opening one shows its preview
  await shelf('added').locator('.hcard').first().click();
  await expect.poll(() => page.evaluate(() => __sift.store.get('previewId'))).not.toBeNull();
  await page.evaluate(() => __sift.store.set({ previewId: null }));
  const n = await names.count();
  await shelf('names').getByRole('button', { name: `Rename these ${n}` }).click();
  await expect(page.locator('.organize-sheet')).toBeVisible();
  const reqs = await args(page, 'planOrganize');
  expect(reqs[0][0].op).toBe('rename');
  expect(reqs[0][0].items.length).toBe(n);
  expect(app.errors).toEqual([]);
});

test('Home shelves never move while files are being read', async ({ page }) => {
  await open(page, srv, { kind: 'web', queue: queue({ ocr: lane(5, 1, 1) }) });
  await v2Home(page);
  const said = page.locator('.home-shelf[data-shelf="said"]');
  await expect(said).toBeVisible();
  const ids = () => page.locator('.home-shelf[data-shelf="added"] .hcard').evaluateAll((els) => els.map((e) => e.dataset.id));
  const before = await ids();
  const y = (await said.boundingBox()).y;
  // a new file arrives and an old shelf empties
  await page.evaluate(async () => {
    const e = __siftFake;
    const h0 = await e.home();
    e.home = async () => ({ ...h0, added: [{ ...h0.added[0], id: 24, name: 'fresh.pdf' }, ...h0.added], unnamed: { files: 0, query: 'is:unnamed' } });
    __sift.engine.emit('library', { added: 1, changed: 0, removed: 0, ids: [24] });
    const m = await import(new URL('ui/homedata.js', document.baseURI).href);
    await m.refreshHome({ now: true });
  });
  await expect.poll(async () => (await ids()).at(-1)).toBe('24');
  expect((await ids()).slice(0, before.length)).toEqual(before);
  expect((await said.boundingBox()).y).toBe(y);
});

test('the first index: a helper download that ends in the middle moves nothing, and the shelves come together', async ({ page }) => {
  // no story shelf before the first index: the look-ups fail until the folder is listed
  await open(page, srv, { kind: 'web', models: MODELS, queue: queue({ text: lane(5, 1, 4) }), fail: { search: 'E_NOT_IMPLEMENTED' } });
  await v2Home(page);
  await scanned(page);
  await emit(page, 'models', { ...MODELS[0], state: 'downloading', received: 1e6 });
  await expect(page.locator('.helpers-card')).toBeVisible();                                                       // a later session: it has its place
  // speech waits for its helper, text in pictures is not queued yet: too early to say which shelves will come
  await page.evaluate(() => { __siftFake.opts.fail = {}; __sift.store.set({ firstRun: { phase: 'indexing', at: Date.now() } }); });
  await emit(page, 'queue', queue({ text: lane(5, 1, 4), speech: lane(0, 0, 0, 2) }));
  await expect(card(page)).toHaveAttribute('data-phase', 'indexing');
  await expect(page.locator('.helpers-card')).toBeHidden();
  await expect(card(page)).toContainText('Helpers are downloading in the background');
  const top = (await card(page).boundingBox()).y;
  await page.evaluate(async () => {
    __sift.store.set({ libraryTick: { n: 99 } });
    await (await import(new URL('ui/homedata.js', document.baseURI).href)).refreshHome({ now: true });
  });
  await emit(page, 'queue', queue({ text: lane(4, 1, 5), speech: lane(0, 0, 0, 2) }));
  await expect.poll(async () => (await args(page, 'suggestNames')).length).toBeGreaterThan(0);                     // the cards are known…
  await page.waitForTimeout(300);                                                                                  // …and still held back
  await expect(page.locator('.home-shelf:visible .home-title')).toHaveText(['Recently added']);
  await emit(page, 'queue', queue({ text: lane(4, 1, 5), ocr: lane(5, 1, 0), speech: lane(0, 0, 0, 2) }));
  await expect(page.locator('.home-shelf:visible .home-title')).toHaveText(['Recently added', 'Names Sift fixed', 'Screenshots with text', 'Things you said']);
  const ys = () => page.locator('.home-shelf:visible, .home-first').evaluateAll((els) => els.map((e) => e.getBoundingClientRect().top));
  const before = await ys();
  // the download ends while files are still being read
  await emit(page, 'models', { ...MODELS[0], state: 'ready', downloadBytes: 0 });
  await emit(page, 'queue', queue({ text: lane(1, 1, 8), ocr: lane(2, 1, 3), speech: lane(1, 1, 0) }));
  await expect(card(page)).toContainText('More turns up as it reads');
  expect((await card(page).boundingBox()).y).toBe(top);
  expect(await ys()).toEqual(before);
});

test('Things you said: a card opens the preview and plays from where it is said', async ({ page }) => {
  const app = await open(page, srv, { kind: 'web', queue: IDLE });
  await v2Home(page);
  // a silent 10 s WAV for every recording and video (blob: is allowed by media-src)
  await page.evaluate(() => {
    const n = 80000;
    const v = new DataView(new ArrayBuffer(44 + n * 2));
    const str = (o, t) => { for (let i = 0; i < t.length; i++) v.setUint8(o + i, t.charCodeAt(i)); };
    str(0, 'RIFF'); v.setUint32(4, 36 + n * 2, true); str(8, 'WAVEfmt '); v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true);
    v.setUint32(24, 8000, true); v.setUint32(28, 16000, true); v.setUint16(32, 2, true); v.setUint16(34, 16, true); str(36, 'data'); v.setUint32(40, n * 2, true);
    const url = URL.createObjectURL(new Blob([v.buffer], { type: 'audio/wav' }));
    __siftFake.mediaUrl = async () => url;
  });
  const said = page.locator('.home-shelf[data-shelf="said"]');
  const media = () => page.evaluate(() => [...document.querySelectorAll('#view-preview audio, #view-preview video')].map((m) => ({ on: !m.paused, t: m.currentTime })));
  await said.getByRole('button', { name: /^Play from .*passport is in the blue drawer/ }).click();
  await expect.poll(() => page.evaluate(() => __sift.store.get('previewId'))).toBe(9);
  await expect.poll(async () => { const [m] = await media(); return Boolean(m && m.on && m.t >= 0.4); }).toBe(true);
  // another card: the first player stops, the new one starts at its own time (2 s)
  await said.getByRole('button', { name: /deploy the staging server/ }).click();
  await expect.poll(() => page.evaluate(() => __sift.store.get('previewId'))).toBe(11);
  await expect.poll(async () => { const l = await media(); return l.filter((m) => m.on).length === 1 && l.some((m) => m.on && m.t >= 2); }).toBe(true);
  expect(app.errors).toEqual([]);
});

// ------------------------------------------------------------------------------------------------ browse, saved, tags, tidy up, folders
test('Home: browse chips, tidy-up cards and folders, with correct plurals', async ({ page }) => {
  await open(page, srv, { kind: 'web', queue: IDLE });
  await v2Home(page, { duplicates: { files: 1, bytes: 3145728, query: 'is:duplicate' }, unnamed: { files: 1, query: 'is:unnamed' } });
  const browse = page.locator('[data-section="browse"]');
  await expect(browse.locator('.chip').filter({ hasText: 'Python' })).toBeVisible();
  const tidy = page.locator('[data-section="cleanup"]');
  await expect(tidy).toContainText('1 duplicate · 3');
  await expect(tidy).toContainText('1 file has an unclear name');
  await v2Home(page, { duplicates: { files: 63, bytes: 1.2e9, query: 'is:duplicate' }, unnamed: { files: 12, query: 'is:unnamed' } });
  await expect(tidy).toContainText('63 duplicates · 1.2 GB');
  await expect(tidy).toContainText('12 files have unclear names');
  await expect(tidy.getByRole('button', { name: 'Name them for me' })).toBeVisible();
  const folders = page.locator('[data-section="folders"]');
  await expect(folders).toContainText('My files');
  await folders.getByRole('button', { name: /Add folder/ }).click();
  await expect.poll(() => args(page, 'addRoot')).toEqual([['files']]);
  await expect(page.locator('.toast').last()).toContainText('Finding files in Projects');
  await browse.locator('.chip').filter({ hasText: 'Python' }).click();
  await expect(page.locator('#results-list [role=option]')).toHaveCount(1);
});

test('Home: saved searches and tags can be renamed and deleted', async ({ page }) => {
  const app = await open(page, srv, { kind: 'web', queue: IDLE });
  await v2Home(page);
  const saved = page.locator('[data-section="saved"]');
  await expect(saved).toContainText('2 files');
  await expect(saved).toContainText('1 new');
  await saved.getByRole('button', { name: 'More for Tax receipts' }).click();
  await page.getByRole('menuitem', { name: 'Rename…' }).click();
  await saved.getByRole('textbox', { name: 'Saved search name' }).fill('Taxes');
  await page.keyboard.press('Enter');
  await expect.poll(() => args(page, 'renameSaved')).toEqual([[1, 'Taxes']]);
  await expect(saved.locator('.saved-name')).toHaveText('Taxes');
  await saved.getByRole('button', { name: 'More for Taxes' }).click();
  await page.getByRole('menuitem', { name: 'Delete…' }).click();
  await page.getByRole('alertdialog').getByRole('button', { name: 'Delete' }).click();
  await expect.poll(() => args(page, 'deleteSaved')).toEqual([[1]]);
  await expect(saved).toBeHidden();

  const tags = page.locator('[data-section="tags"]');
  await tags.getByRole('button', { name: 'More for receipts' }).click();
  await page.getByRole('menuitem', { name: 'Rename…' }).click();
  const field = tags.getByRole('textbox', { name: 'Tag name' });
  await field.press('Escape');                                             // Esc keeps the name
  await expect(tags.locator('[data-tag="receipts"]')).toBeVisible();
  expect(await args(page, 'renameTag')).toEqual([]);
  await tags.getByRole('button', { name: 'More for receipts' }).click();
  await page.getByRole('menuitem', { name: 'Rename…' }).click();
  await field.fill('bills');
  await field.press('Enter');
  await expect.poll(() => args(page, 'renameTag')).toEqual([['receipts', 'bills']]);
  await tags.getByRole('button', { name: 'More for bills' }).click();
  await page.getByRole('menuitem', { name: 'Delete…' }).click();
  await page.getByRole('alertdialog').getByRole('button', { name: 'Delete' }).click();
  await expect.poll(() => args(page, 'deleteTag')).toEqual([['bills']]);
  await expect(tags.locator('[data-tag="bills"]')).toHaveCount(0);
  expect(app.errors).toEqual([]);
});

test('Home on an engine without v2 Home fields and without rename: still complete, nothing it cannot do', async ({ page }) => {
  const app = await open(page, srv, { kind: 'mac', queue: IDLE, caps: { renameFiles: false } });
  await expect(page.locator('[data-section="browse"] .chip').first()).toBeVisible();
  await expect(page.locator('.home-shelf[data-shelf="added"] .hcard').first()).toBeVisible();
  await expect(page.locator('.home-rename, .home-rename-these')).toHaveCount(0);
  await expect(page.locator('[data-section="cleanup"]').getByRole('button', { name: 'Show' })).toBeVisible();
  expect(app.errors).toEqual([]);
});

test('Home in dark mode has no white surfaces', async ({ page }) => {
  await page.emulateMedia({ colorScheme: 'dark' });
  await open(page, srv, { kind: 'web', queue: IDLE });
  await v2Home(page);
  await expect(page.locator('.home-shelf[data-shelf="said"]')).toBeVisible();
  const white = await page.evaluate(() => [...document.querySelectorAll('.view-home *')].filter((el) => {
    const m = /rgba?\(([\d.]+), ([\d.]+), ([\d.]+)(?:, ([\d.]+))?\)/.exec(getComputedStyle(el).backgroundColor);
    return m && Number(m[4] ?? 1) > 0.5 && Math.min(m[1], m[2], m[3]) > 200 && el.offsetWidth > 12;
  }).map((el) => el.className));
  expect(white).toEqual([]);
});

// ------------------------------------------------------------------------------------------------ drop anywhere
test('dropping on Home shows the overlay and adds the folder; dragged text does nothing', async ({ page }) => {
  const app = await open(page, srv, { kind: 'web', queue: IDLE });
  const overlay = page.locator('.dzo');
  await drag(page, 'dragover', { kind: 'text' });
  await expect(overlay).toBeHidden();
  await drag(page, 'dragover');
  await expect(overlay).toBeVisible();
  await expect(overlay).toContainText('Drop to add to Sift');
  await expect(overlay).toBeHidden();                                      // the drag went away without an event
  await drag(page, 'dragover');
  await drag(page, 'drop');
  await expect(overlay).toBeHidden();
  await expect.poll(() => args(page, 'addRoot')).toEqual([['files']]);
  await expect(page.locator('.toast').last()).toContainText('Finding files in Dropped files');
  // over another sheet a drop is refused
  await page.evaluate(() => __sift.store.set({ sheet: 'settings', sheetArgs: {} }));
  await drag(page, 'dragover', { selector: '.sheet' });
  await expect(overlay).toBeHidden();
  await drag(page, 'drop', { selector: '.sheet' });
  expect((await args(page, 'addRoot')).length).toBe(1);
  expect(app.errors).toEqual([]);
});

test('Mac: dropping only loose files says what to drop instead', async ({ page }) => {
  await open(page, srv, { kind: 'mac', queue: IDLE });
  await page.evaluate(() => { __siftFake.droppedPaths = async () => []; });
  await drag(page, 'dragover');
  await drag(page, 'drop');
  await expect(page.locator('.toast').last()).toContainText('Drop a folder to add it');
  expect(await args(page, 'addRoot')).toEqual([]);
});

test('Mac: a drop on the window asks the shell for the paths', async ({ page }) => {
  await open(page, srv, { kind: 'mac', queue: IDLE });
  await page.evaluate(() => { __siftFake.droppedPaths = async () => [{ source: 'path', path: '/Volumes/Photos/Trips' }]; });
  await drag(page, 'dragover');
  await drag(page, 'drop');
  await expect.poll(() => page.evaluate(() => __siftFake.state.roots.map((r) => r.path))).toContain('/Volumes/Photos/Trips');
  await expect(page.locator('.toast').last()).toContainText('Finding files in Trips');
});

test('dropping on the sample library: its own notice, no second message', async ({ page }) => {
  await open(page, srv, {}, { engine: 'demo', query: 'demo' });
  await drag(page, 'dragover');
  await drag(page, 'drop');
  const said = () => page.evaluate(() => [...(__sift.store.get('notices') || []), ...(__sift.store.get('toasts') || [])].map((m) => m.message));
  await expect.poll(async () => (await said()).filter((m) => /Adding folders is turned off/.test(m)).length).toBeGreaterThan(0);
  await page.waitForTimeout(300);
  expect((await said()).filter((m) => /Couldn't add/.test(m))).toEqual([]);
});

test('a drag inside the page is not a drop; one whose card was rebuilt meanwhile does not block the next real drop', async ({ page }) => {
  await open(page, srv, { kind: 'web', queue: IDLE });
  const overlay = page.locator('.dzo');
  const inside = () => page.evaluate(() => {
    const el = document.querySelector('.view-home').appendChild(document.createElement('div'));
    el.dispatchEvent(new DragEvent('dragstart', { bubbles: true }));
    globalThis.__dragged = el;
  });
  const isShown = async () => { await drag(page, 'dragover'); const v = await overlay.isVisible(); await page.evaluate(() => document.dispatchEvent(new DragEvent('dragleave'))); return v; };
  await inside();
  expect(await isShown()).toBe(false);                                     // a dragged picture also says "Files"
  // the card is gone: dragend reaches only the removed element
  await page.evaluate(() => { __dragged.remove(); __dragged.dispatchEvent(new DragEvent('dragend', { bubbles: true })); });
  expect(await isShown()).toBe(true);
  // no dragend at all: the next move of the pointer ends it
  await inside();
  await page.evaluate(() => { document.body.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, buttons: 1 })); });
  expect(await isShown()).toBe(false);
  await page.evaluate(() => { document.body.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, buttons: 0 })); });
  expect(await isShown()).toBe(true);
  // no dragend, and the pointer left the window
  await inside();
  await page.evaluate(() => { __dragged.remove(); document.dispatchEvent(new DragEvent('dragleave')); });
  expect(await isShown()).toBe(true);
  await drag(page, 'drop');
  await expect.poll(() => args(page, 'addRoot')).toEqual([['files']]);
});
