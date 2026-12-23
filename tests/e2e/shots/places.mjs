// Screenshot set `places` (docs/progress/V2-PLACES.md): the sidebar with the standard folders. First start, one folder added, six
// added with every section, two missing, the question before one is added, the menu, a row under More folders, the home folder,
// the browser, a short window and a phone. The FakeEngine tells the folders of an invented home. Owner: PLACES.
// Dispatch: gh workflow run ci.yml --ref <branch> -f sets=places -f shots_only=true
import { openApp } from '../../web/lib.mjs';

export const set = { name: 'places', needs: 'fake', viewport: { width: 1440, height: 900 }, scale: 2, fake: { kind: 'mac', places: true, empty: true } };

const ALL = ['Desktop', 'Documents', 'Downloads', 'Pictures', 'Movies', 'Music'];
const SIDE = { x: 0, y: 0, width: 620, height: 900 };

export async function run(t) {
  let page = t.page;
  const row = (name) => page.locator('#view-sidebar .ft-row').filter({ has: page.locator('.ft-name', { hasText: new RegExp(`^${name}$`) }) });
  const shoot = (name, o = {}) => t.shoot(name, { page, clip: SIDE, ...o });
  /** A new page with other folders; counts as a library of some size has them. */
  const open = async (fake, { size = { width: 1440, height: 900 }, rich = true } = {}) => {
    if (page !== t.page) await page.close();
    page = await t.newPage();
    await page.setViewportSize(size);
    await openApp(page, t.env.srv, { fake: { kind: 'mac', places: true, ...fake } });
    if (rich) {
      await page.evaluate(async () => {
        const e = globalThis.__siftFake;
        const home = e.home.bind(e);
        const kinds = [['photos', 'Photos', 8412], ['videos', 'Videos', 326], ['audio', 'Audio', 1204], ['documents', 'Documents', 3917], ['code', 'Code', 2650]];
        e.home = async () => ({ ...(await home()), kinds: kinds.map(([value, label, count]) => ({ value, label, count, raw: `type:${value}` })),
          langs: [{ value: 'python', label: 'Python', count: 1210, raw: 'lang:python' }],
          shelves: [['favorite', 24], ['screenshot', 610], ['receipt', 88], ['scan', 143], ['recording', 57], ['screen-recording', 19], ['music', 940]].map(([c, count]) => ({ id: c, label: c, query: `is:${c}`, count })) });
        const sizes = { Desktop: 212, Documents: 3204, Downloads: 1876, Pictures: 8630, Movies: 341, Music: 1012, Code: 2650 };
        for (const r of e.state.roots) if (sizes[r.name]) r.fileCount = sizes[r.name];
        e.emit('roots', JSON.parse(JSON.stringify(e.state.roots)));
        await (await import(new URL('ui/homedata.js', document.baseURI).href)).refreshHome({ now: true });
      });
    }
    await page.waitForTimeout(700);
  };

  await t.step('first start', async () => {
    await page.evaluate(() => globalThis.__sift.store.set({ sheet: null }));
    await page.waitForTimeout(700);
    await shoot('first-start');
    await row('More folders').click();
    await page.waitForTimeout(300);
    await shoot('first-start-open');
  });
  await t.step('one added', async () => { await open({ added: ['Documents'] }); await shoot('one-added'); });
  await t.step('two missing', async () => { await open({ added: ['Desktop', 'Documents', 'Downloads', 'Pictures'] }); await shoot('two-missing'); });
  await t.step('question', async () => {
    await row('Movies').click();
    await page.waitForTimeout(400);
    await shoot('question');
    await page.locator('.add-place').getByRole('button', { name: 'Add' }).click();
    await page.waitForTimeout(700);
    await t.shoot('added', { page, themes: ['light'] });
  });
  await t.step('all six', async () => {
    await open({ added: [...ALL, 'Code'] });
    await shoot('all-six');
    await t.shoot('all-six-window', { page });
    await row('Pictures').locator('.ft-twist').click();
    await row('Documents').locator('.ft-twist').click();
    await row('Documents').click();
    await page.waitForTimeout(800);
    await t.shoot('folder-open', { page });
  });
  await t.step('menu and hiding', async () => {
    await row('Music').click({ button: 'right' });
    await page.waitForTimeout(300);
    await shoot('menu');
    await page.getByRole('menuitem', { name: 'Hide from sidebar' }).click();
    await row('More folders').click();
    await page.waitForTimeout(500);
    await t.shoot('hidden', { page });
  });
  await t.step('home folder', async () => { await open({}); await row('u').locator('.ft-twist').click(); await page.waitForTimeout(500); await shoot('home-folder'); });
  await t.step('Windows', async () => {
    await open({ places: 'windows', added: ['Desktop', 'Documents', 'Downloads', 'Pictures'] });
    await row('Videos').click();
    await page.waitForTimeout(400);
    await shoot('windows-question', { themes: ['light'] });
  });
  await t.step('short window', async () => { await open({ added: [...ALL, 'Code'] }, { size: { width: 1010, height: 640 } }); await t.shoot('short-window', { page, themes: ['light'] }); });
  await t.step('phone', async () => {
    await open({ added: ['Desktop', 'Documents', 'Downloads', 'Pictures'] }, { size: { width: 390, height: 844 } });
    await page.locator('#sidebar-toggle').click();
    await page.waitForTimeout(700);
    await t.shoot('drawer', { page });
    await row('Movies').click();
    await page.waitForTimeout(400);
    await t.shoot('drawer-question', { page, themes: ['light'] });
  });
}
