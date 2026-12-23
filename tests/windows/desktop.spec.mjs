// Sift in the browser's own window on a Windows desktop: the real folder dialog, the real question whether Sift may
// change files, and the installed app. Windows UI Automation does what a person's hand does (desktop.ps1).
// Owner: WINDOWS.
import { test, expect, chromium } from 'playwright/test';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { startServer } from '../web/lib.mjs';
import { FULL, HERE, LONG, desktopShot, idOf, isWin, openSift, powershell, relPaths, scanned, tempDir, tree } from './_win.mjs';

test.skip(!isWin, 'needs a Windows desktop');
test.describe.configure({ timeout: 6 * 60000 });

let srv; let tmp;
test.beforeAll(async () => { srv = await startServer(); tmp = tempDir('sift-desk-'); });
test.afterAll(async () => {
  if (srv) await srv.close();
  try { fs.rmSync(LONG + tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 }); } catch (e) { console.log(`left behind: ${e.message}`); }
});
// closing a window of the test build of Chromium after its folder dialog can hang for good: the checks are done by then
const close = (context) => Promise.race([context.close().catch(() => {}), new Promise((r) => setTimeout(r, 20000))]);

const launch = (name) => chromium.launchPersistentContext(path.join(tmp, name), { channel: FULL, headless: false, viewport: { width: 1000, height: 600 } });
/** desktop.ps1 at the same time as the page waits for it. */
function desktop(...args) {
  const p = spawn('pwsh', ['-NoProfile', '-File', path.join(HERE, 'desktop.ps1'), ...args]);
  let out = '';
  p.stdout.on('data', (d) => { out += d; }); p.stderr.on('data', (d) => { out += d; });
  return new Promise((res) => p.once('exit', (code) => res({ code, out: out.trim() })));
}
const ALLOW = '^(Save changes|Edit files|Allow|Allow this time|Allow on every visit)$';

test('a folder from the Windows dialog, a rename allowed in the browser\u2019s question, and undo', async () => {
  const dir = path.join(tmp, 'Letters');
  fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir, 'letter.txt'), 'Dear harbour master');
  const old = new Date(Date.UTC(2024, 2, 3, 10));
  fs.utimesSync(path.join(dir, 'letter.txt'), old, old);
  const context = await launch('p1');
  try {
    const page = context.pages()[0] || await context.newPage();
    await openSift(page, srv);
    await page.bringToFront();
    const answered = desktop('pick', dir);
    await page.getByRole('button', { name: 'Choose a folder' }).first().click();
    const pick = await answered;
    console.log(`pick: ${pick.out}`);
    if (pick.code) { desktopShot('dialog-failed'); console.log(powershell('desktop.ps1', ['buttons']).out); }
    expect(pick.code, pick.out).toBe(0);
    // Chrome and Edge may ask once more before the page can read the folder
    const read = desktop('press', '^(View files|Allow)$', '-Seconds', '40');
    await expect.poll(() => relPaths(page), { timeout: 60000 }).toEqual(['letter.txt']);
    console.log(`reading: ${(await read).out}`);
    const [root] = await page.evaluate(async () => (await __sift.engine.status()).roots);
    await scanned(page, root.id);
    await page.evaluate(() => __sift.store.set({ sheet: null }));
    desktopShot('desktop-home');

    const id = await idOf(page, 'letter.txt');
    await page.evaluate(async (i) => { const a = await import(new URL('ui/actions.js', document.baseURI).href); a.rename([i]); }, id);
    const pop = page.locator('.pop-rename');
    await expect(pop.getByLabel('New name')).toBeEnabled();
    await pop.getByLabel('New name').fill('Is it done?.txt');
    await pop.getByRole('button', { name: 'Rename' }).click();
    await expect(pop.getByLabel('New name')).toHaveValue('Is it done.txt');
    desktopShot('desktop-rename');
    const allowed = desktop('press', ALLOW);
    await pop.getByRole('button', { name: 'Rename' }).click();
    await page.waitForTimeout(1500);
    desktopShot('desktop-question');
    const a = await allowed;
    console.log(`changing: ${a.out}`);
    if (a.code) console.log(powershell('desktop.ps1', ['buttons']).out);
    await expect.poll(() => tree(dir), { timeout: 30000 }).toEqual({ 'Is it done.txt': 'Dear harbour master' });
    // what the preview of several files and the rename box say about dates must be what this browser does
    const renamed = path.join(dir, 'Is it done.txt');
    const mark = fs.existsSync(`${renamed}:Zone.Identifier`);
    console.log(`FACT dates: modified ${fs.statSync(renamed).mtime.toISOString()}, marked as downloaded: ${mark}`);
    expect({ dated: Date.now() - fs.statSync(renamed).mtimeMs < 10 * 60000, mark }).toEqual({ dated: true, mark: true });
    await expect(page.locator('.toast', { hasText: 'Renamed to' })).toBeVisible();        // the change is finished: it can be undone
    // undo, through its preview
    await page.evaluate(async () => { const a = await import(new URL('ui/actions.js', document.baseURI).href); a.undoLast(); });
    await page.locator('.sheet [data-primary]').click();
    await expect.poll(() => tree(dir), { timeout: 30000 }).toEqual({ 'letter.txt': 'Dear harbour master' });
  } finally { await close(context); }
});

test('installed: offered in About, and its own window with the title bar in the colour of Sift', async () => {
  const context = await launch('p2');
  try {
    const page = context.pages()[0] || await context.newPage();
    await openSift(page, srv);
    await page.evaluate(() => __sift.store.set({ sheet: 'settings', sheetArgs: { section: 'about' } }));
    await expect(page.locator('[data-act="install"]')).toBeVisible({ timeout: 30000 });
    desktopShot('desktop-install-offer');
    const cdp = await context.newCDPSession(page);
    const { appId } = await cdp.send('Page.getAppId');
    expect(appId).toBe(srv.appUrl);
    expect((await cdp.send('Page.getInstallabilityErrors')).installabilityErrors).toEqual([]);
    await cdp.send('PWA.install', { manifestId: appId, installUrlOrBundleUrl: srv.appUrl });
    await cdp.send('PWA.changeAppUserSettings', { manifestId: appId, displayMode: 'standalone' });
    await page.goto('about:blank');                       // one Sift at a time
    await cdp.send('PWA.launch', { manifestId: appId });
    const standalone = async () => {
      for (const p of context.pages()) if (await p.evaluate(() => matchMedia('(display-mode: standalone)').matches).catch(() => false)) return p;
      return null;
    };
    await expect.poll(async () => Boolean(await standalone()), { timeout: 30000 }).toBe(true);
    const app = await standalone();
    // the tab before may not have let go of the index yet: then the window asks, like for any second Sift
    app.getByRole('button', { name: 'Use it here' }).click({ timeout: 60000 }).then(() => console.log('pressed: Use it here'), () => {});
    await app.waitForFunction(() => globalThis.__sift && globalThis.__sift.ready, null, { timeout: 60000 })
      .catch(async (e) => { desktopShot('desktop-installed-late'); console.log(`installed window: ${await app.evaluate(() => `${document.body.innerText.slice(0, 400)} | ${crossOriginIsolated} ${Boolean(navigator.serviceWorker.controller)} ${sessionStorage.getItem('sift.coiReload')}`).catch(String)}`); throw e; });
    desktopShot('desktop-installed');
    await app.evaluate(() => __sift.store.set({ sheet: 'settings', sheetArgs: { section: 'about' } }));
    await expect(app.locator('.settings-sheet')).toContainText('Sift runs in its own window.');
    await expect(app.locator('[data-act="install"]')).toHaveCount(0);
  } finally { await close(context); }
});
