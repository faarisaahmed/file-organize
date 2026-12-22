// The page as a person on Windows sees it, on the FakeEngine (docs/progress/V2-WINDOWS.md): words, keys, the second look
// at a name Sift had to change, the install offer, high contrast. Owner: WINDOWS. The real engine on a real Windows disk:
// tests/windows/*.spec.mjs.
import { test, expect } from 'playwright/test';
import { startServer, open, calls, planReqs, onPlatform } from './sheets-util.mjs';

let srv;
test.beforeAll(async () => { srv = await startServer(); });
test.afterAll(async () => { await srv.close(); });

const web = async (page, fake = {}) => { await onPlatform(page, 'Windows'); return open(page, srv, { kind: 'web', ...fake }); };
const sheet = (page, name, args = {}) => page.evaluate(([n, a]) => __sift.store.set({ sheet: n, sheetArgs: a }), [name, args]);
const MAC_WORDS = /Finder|macOS|Mac app|whole-Mac|\u2318|\u2325|\u232b/;

test('Welcome: which folders open, what OneDrive does, and no way to the Mac app', async ({ page }) => {
  const app = await web(page, { empty: true });
  const w = page.locator('.welcome-sheet');
  await expect(w).toContainText('Browsers don\u2019t open all of Documents, Desktop or Downloads: pick a folder inside them.');
  await expect(w).toContainText('In OneDrive, files that are only online are downloaded when Sift reads them.');
  expect(await w.innerText()).not.toMatch(MAC_WORDS);
  expect(app.errors).toEqual([]);
});

test('Settings and shortcuts have no Mac words; the delete key is Del', async ({ page }) => {
  const app = await web(page);
  await sheet(page, 'settings');
  const s = page.locator('.settings-sheet');
  for (const t of await s.getByRole('tab').all()) {
    await t.click();
    expect(await s.innerText(), await t.innerText()).not.toMatch(MAC_WORDS);
  }
  await sheet(page, 'shortcuts');
  const k = page.locator('.shortcuts-sheet');
  await expect(k).toContainText('Move to Sift Trash (asks first)');
  await expect(k.locator('kbd', { hasText: /^Del$/ })).toBeVisible();
  expect(await k.innerText()).not.toMatch(MAC_WORDS);
  expect(app.errors).toEqual([]);
});

test('Delete asks before it moves the selected files to Sift Trash', async ({ page }) => {
  const app = await web(page);
  await page.evaluate(() => { __sift.store.set({ selection: new Set([1, 2]) }); });
  await page.evaluate(() => {
    const el = document.createElement('button');
    el.setAttribute('data-key-scope', 'list'); el.id = 'in-list'; document.getElementById('app').append(el); el.focus();
  });
  await page.keyboard.press('Delete');
  await expect(page.locator('.pop-trash')).toContainText('Move 2 files to the Sift Trash folder?');
  expect((await planReqs(page))[0]).toEqual({ op: 'trash', ids: [1, 2] });
  expect((await calls(page, 'applyPlan')).length).toBe(0);
  expect(app.errors).toEqual([]);
});

test('single rename: a name changed for Windows is shown with the reason, and used on the second OK', async ({ page }) => {
  const app = await web(page);
  await page.evaluate(() => {
    const e = __siftFake;
    const plan = e.planOrganize.bind(e);
    e.planOrganize = async (req) => {
      const p = await plan(req);
      if (req.op === 'rename' && /\?/.test(req.items[0].newName)) {
        const it = p.items[0];
        it.dst = it.dst.replace(/\?/g, ''); it.changedForWindows = true; it.note = 'Changed for Windows: names can\u2019t contain ?.';
      }
      return p;
    };
  });
  await page.evaluate(() => __p12.actions.rename([1]));
  const pop = page.locator('.pop-rename');
  const field = pop.getByLabel('New name');
  await expect(field).toBeEnabled();
  await field.fill('What is this?.png');
  await pop.getByRole('button', { name: 'Rename' }).click();
  await expect(field).toHaveValue('What is this.png');
  await expect(pop.locator('.pop-status')).toHaveText('Changed for Windows: names can\u2019t contain ?. Press Rename to use this name.');
  expect((await calls(page, 'applyPlan')).length).toBe(0);
  await pop.getByRole('button', { name: 'Rename' }).click();
  await expect.poll(async () => (await calls(page, 'applyPlan')).length).toBe(1);
  await expect(pop).toHaveCount(0);
  expect(app.errors).toEqual([]);
});

test('install: offered in About and among the commands only while the browser offers it', async ({ page }) => {
  const app = await web(page);
  await sheet(page, 'settings', { section: 'about' });
  const about = page.locator('.settings-sheet');
  await expect(about).toContainText('browser app');
  await expect(about.locator('[data-act="install"]')).toHaveCount(0);
  await page.evaluate(() => {
    const e = new Event('beforeinstallprompt', { cancelable: true });
    e.prompt = async () => { globalThis.__asked = (globalThis.__asked || 0) + 1; };
    e.userChoice = Promise.resolve({ outcome: 'accepted' });
    globalThis.__kept = !globalThis.dispatchEvent(e);
  });
  expect(await page.evaluate(() => __kept)).toBe(true);
  await expect(about).toContainText('Gives Sift its own window and a place in the Start menu.');
  await about.getByRole('button', { name: 'Install Sift' }).click();
  expect(await page.evaluate(() => __asked)).toBe(1);
  await page.evaluate(() => globalThis.dispatchEvent(new Event('appinstalled')));
  await expect(about).toContainText('Sift runs in its own window.');
  await expect(about.locator('[data-act="install"]')).toHaveCount(0);
  expect(app.errors).toEqual([]);
});

test('high contrast: focus, the selected section and a switch that is on can be seen', async ({ page }) => {
  await page.emulateMedia({ forcedColors: 'active' });
  const app = await web(page);
  await sheet(page, 'settings', { section: 'privacy' });
  const s = page.locator('.settings-sheet');
  const look = (l) => l.evaluate((el) => { const c = getComputedStyle(el); return { bg: c.backgroundColor, fg: c.color, outline: `${c.outlineStyle} ${c.outlineWidth}` }; });
  const on = await look(s.locator('.settings-tab[aria-selected="true"]'));
  const off = await look(s.locator('.settings-tab[aria-selected="false"]').first());
  expect(on.bg).not.toBe(off.bg);
  await s.getByRole('tab', { selected: true }).focus();
  await page.keyboard.press('ArrowDown');
  expect((await look(s.locator('.settings-tab:focus'))).outline).toBe('solid 2px');
  await sheet(page, 'settings', { section: 'privacy' });
  const sw = s.locator('input.switch');
  await expect(sw.first()).toBeVisible();
  const states = await sw.evaluateAll((els) => els.map((el) => [el.checked, getComputedStyle(el).backgroundColor]));
  const onBg = new Set(states.filter(([c]) => c).map(([, b]) => b));
  const offBg = new Set(states.filter(([c]) => !c).map(([, b]) => b));
  for (const b of onBg) expect(offBg.has(b)).toBe(false);
  await test.info().attach('high-contrast', { body: await page.screenshot(), contentType: 'image/png' });
  expect(app.errors).toEqual([]);
});
