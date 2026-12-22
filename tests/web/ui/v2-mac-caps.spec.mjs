// W3-MAC (docs/V2-PLAN.md §7.1, §8): the shared UI on the Mac engine's real capability set and model catalogue. What only
// the browser needs (its helpers, "in this browser", the in-app Quick Look) must not show; what only the Mac has (native
// Quick Look, Reveal, Copy path) must. The flags and the models are read from the Mac's own files, so a change there is
// tested here.
import { test, expect } from 'playwright/test';
import { readFileSync } from 'node:fs';
import { startServer, open, calls } from './sheets-util.mjs';

const read = (p) => readFileSync(new URL(`../../../${p}`, import.meta.url), 'utf8');

/** MAC_STATIC of mac/sift/capabilities.py; the ffmpeg flags are on, as with ffmpeg installed. */
function macCaps() {
  const block = read('mac/sift/capabilities.py').match(/^MAC_STATIC = \{([\s\S]*?)^\}/m)[1].replace(/#.*$/gm, '');
  const caps = Object.fromEntries([...block.matchAll(/"(\w+)": (True|False)/g)].map((m) => [m[1], m[2] === 'True']));
  return { ...caps, videoText: true, transcribeAudio: true, frameExtraction: true };
}
/** ModelState[] as mac/sift/media/models.py lists them. */
function macModels(over = {}) {
  return JSON.parse(read('site/app/shared/models-mac.json')).models.map((m) => {
    const bytes = m.files.reduce((n, f) => n + f.bytes, 0);
    return { id: m.id, label: m.label, purpose: m.purpose, bytes, downloadBytes: bytes, host: m.host, licence: m.licence, bundle: m.bundle,
      auto: false, role: m.role || 'primary', feature: m.feature, state: 'absent', ...(over[m.id] || {}) };
  });
}

let srv;
test.beforeAll(async () => { srv = await startServer(); });
test.afterAll(async () => { if (srv) await srv.close(); });

async function boot(page, fake = {}, size = { width: 1440, height: 900 }) {
  await page.setViewportSize(size);
  return open(page, srv, { kind: 'mac', models: macModels(), ...fake, caps: { ...macCaps(), ...(fake.caps || {}) },
    settings: { 'search.meaning': true, 'search.rememberRecent': true, 'search.recent': [], ...(fake.settings || {}) } });
}
async function search(page, q) {
  await page.locator('#search-input').fill(q);
  await page.press('#search-input', 'Enter');
  await expect(row(page, 4)).toBeVisible();
}
const row = (page, id) => page.locator(`#results-list [role=option][data-id="${id}"]`);
const settings = (page, section) => page.evaluate((s) => __sift.store.set({ sheet: 'settings', sheetArgs: { section: s } }), section);

test('pure: the Mac flags are the whole contract, and its catalogue is meaning and speech in one consented bundle', () => {
  const caps = macCaps();
  const flags = [...read('site/app/engine/contract.js').match(/CAPABILITY_FLAGS = Object\.freeze\(\[([\s\S]*?)\]/)[1].matchAll(/'(\w+)'/g)].map((m) => m[1]);
  expect(Object.keys(caps).sort()).toEqual([...flags].sort());
  expect(caps).toMatchObject({ quickLook: true, revealInFileManager: true, siftTrash: false, semanticSearch: false, imageSearch: false });
  const models = macModels();
  expect(models.map((m) => [m.id, m.feature, m.bundle, m.auto])).toEqual([['whisper-base', 'speech', true, false], ['potion-base-8M', 'meaning', true, false]]);
});

test('the sidebar says "on this Mac"', async ({ page }) => {
  const app = await boot(page);
  await expect(page.locator('#view-sidebar .sb-lock')).toHaveText('Private · on this Mac');
  await expect(page.locator('body')).not.toContainText('in this browser');
  expect(app.errors).toEqual([]);
});

test('Space opens the native Quick Look, never the in-app one', async ({ page }) => {
  const app = await boot(page);
  await search(page, 'invoice');
  await row(page, 4).click();
  await expect(page.locator('#results-list')).toBeFocused();
  await page.keyboard.press('Space');
  await expect.poll(async () => (await calls(page, 'quickLook')).map((c) => c.args[0])).toEqual([4]);
  await row(page, 4).click({ button: 'right' });
  await page.getByRole('menuitem', { name: 'Quick Look' }).click();
  await expect.poll(async () => (await calls(page, 'quickLook')).map((c) => c.args[0])).toEqual([4, 4]);
  await expect(page.locator('#view-quicklook [role=dialog]')).toHaveCount(0);
  expect(await page.evaluate(() => __sift.store.get('quicklook') ?? null)).toBeNull();
  expect(app.errors).toEqual([]);
});

test('Reveal and Copy path are offered in the inspector and the file menu', async ({ page }) => {
  const app = await boot(page);
  await search(page, 'invoice');
  await row(page, 4).click();
  const inspector = page.locator('#view-preview');
  await inspector.locator('.pv-reveal').click();
  await expect.poll(async () => (await calls(page, 'reveal')).length).toBe(1);
  await inspector.locator('.pv-more').click();
  await expect(page.getByRole('menuitem', { name: 'Copy path' })).toBeVisible();
  await page.keyboard.press('Escape');
  await row(page, 4).click({ button: 'right' });
  for (const name of ['Show in Finder', 'Copy path', 'Move to Trash']) await expect(page.getByRole('menuitem', { name })).toBeVisible();
  await expect(page.getByRole('menuitem', { name: 'Open in new tab' })).toHaveCount(0);
  expect(app.errors).toEqual([]);
});

test('Helpers lists the Mac models only: meaning and speech, from their host, none installed by itself', async ({ page }) => {
  const app = await boot(page);
  await settings(page, 'helpers');
  const cards = page.locator('.model-row');
  await expect(cards).toHaveCount(2);
  expect(await cards.evaluateAll((els) => els.map((e) => e.dataset.model).sort())).toEqual(['potion-base-8M', 'whisper-base']);
  const meaning = page.locator('.model-row[data-model="potion-base-8M"]');
  await expect(meaning).toContainText('Meaning search');
  await expect(meaning).toContainText('from huggingface.co');
  await expect(meaning).not.toContainText('Built in');
  await expect(meaning.getByRole('button', { name: /^Download 3\d MB$/ })).toBeVisible();
  const text = await page.getByRole('tabpanel').innerText();
  for (const word of [/this site/i, /photo search/i, /moonshine/i, /text in photos/i]) expect(text).not.toMatch(word);
  expect((await calls(page, 'downloadModels')).length).toBe(0);
  expect(app.errors).toEqual([]);
});

for (const installed of [false, true]) {
  test(`Settings: the similar-meaning switch ${installed ? 'is there once the helper is installed' : 'is hidden without the helper'}`, async ({ page }) => {
    const app = await boot(page, { caps: { semanticSearch: installed }, models: macModels(installed ? { 'potion-base-8M': { state: 'ready' } } : {}) });
    await settings(page, 'search');
    const panel = page.getByRole('tabpanel');
    await expect(panel.getByRole('switch', { name: /Remember recent searches/ })).toBeVisible();
    await expect(panel.getByRole('switch', { name: /similar meaning/ })).toHaveCount(installed ? 1 : 0);
    expect(app.errors).toEqual([]);
  });
}

/** The script mac/sift/shell/window.py adds to the page when the window has real vibrancy. */
function vibrancyScript() {
  const py = read('mac/sift/shell/window.py');
  const css = [...py.match(/^VIBRANCY_CSS = \(\n([\s\S]*?)^\)/m)[1].matchAll(/"(.*)"/g)].map((m) => m[1]).join('');
  return py.match(/^VIBRANCY_JS = """([\s\S]*?)"""/m)[1].replace('%s', () => JSON.stringify(css));
}
for (const scheme of ['light', 'dark']) {
  test(`window material (${scheme}): the page is see-through behind the sidebar only, and the drawer keeps its own background`, async ({ page }) => {
    await page.emulateMedia({ colorScheme: scheme });
    const app = await boot(page);
    const look = () => page.evaluate(() => {
      const of = (el) => { const s = getComputedStyle(el); return { color: s.backgroundColor, image: s.backgroundImage, blur: s.backdropFilter || s.webkitBackdropFilter }; };
      return { html: of(document.documentElement), body: of(document.body), sidebar: of(document.querySelector('#view-sidebar')),
        content: of(document.querySelector('.app-window')) };
    });
    const clear = 'rgba(0, 0, 0, 0)';
    const before = await look();
    expect(before.body.color).not.toBe(clear);
    await page.evaluate(vibrancyScript());
    await expect(page.locator('html')).toHaveClass(/mac-vibrancy/);
    const wide = await look();
    expect([wide.html.color, wide.body.color, wide.body.image]).toEqual([clear, clear, 'none']);
    expect(wide.sidebar).toMatchObject({ color: clear, blur: 'none' });
    expect(wide.content.color).toMatch(/^rgb\(/);                          // opaque: text never sits on the desktop
    await page.setViewportSize({ width: 900, height: 700 });
    const narrow = await look();
    expect(narrow.sidebar.color).not.toBe(clear);
    expect(narrow.sidebar.blur).toContain('blur');
    expect(narrow.content.color).toMatch(/^rgb\(/);
    expect(app.errors).toEqual([]);
  });
}

test('the smallest window of the app (760 x 480) has no sideways scrolling', async ({ page }) => {
  const app = await boot(page, {}, { width: 760, height: 480 });
  await search(page, 'invoice');
  await expect(row(page, 4)).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(0);
  expect(app.errors).toEqual([]);
});
