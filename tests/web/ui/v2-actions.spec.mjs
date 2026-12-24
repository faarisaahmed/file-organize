// W3-ACTIONS (docs/V2-PLAN.md §3.5.13): the selection capsule (2+ files, never over a row, icons only when narrow), the
// file menu by mouse, keyboard and touch with the right items per capability, Undo and Redo straight from the toast, the
// size on the dedupe button, renames edited in place.
import { test, expect } from 'playwright/test';
import { startServer, open, calls, planReqs } from './sheets-util.mjs';
import { menuItems, similarQuery, folderQuery, pathOf, targetIds } from '../../../site/app/ui/views/contextmenu.js';
import { doneMessage, primaryLabel, trashedIds } from '../../../site/app/ui/views/organize.js';

let srv;
test.beforeAll(async () => { srv = await startServer(); });
test.afterAll(async () => { if (srv) await srv.close(); });

const SNAPSHOT = { organize: false, renameFiles: false, moveFiles: false, directoryPicker: false, snapshotRoots: true };
const toast = (page) => page.locator('.toast').last();
const capsule = (page) => page.getByRole('toolbar', { name: 'Selected files' });
const menu = (page) => page.locator('.ctx-menu');
const labels = async (page) => (await page.locator('.ctx-menu .menu-item:visible .menu-text').allTextContents())
  .map((t) => (t === 'Quick view' ? 'Quick Look' : t));                 // its name on Windows (tests/js/ui/windows.test.mjs)
const select = (page, ids) => page.evaluate((x) => __sift.store.set({ selection: new Set(x) }), ids);
const row = (page, id) => page.locator(`#results-list #hit-${id}`);
const get = (page, key) => page.evaluate((k) => { const v = __sift.store.get(k); return v instanceof Set ? [...v] : v; }, key);
async function search(page, text) {
  while (await page.locator('.qpill .qpill-x').count()) await page.locator('.qpill .qpill-x').first().click();
  await page.fill('#search-input', text);
  await page.press('#search-input', 'Enter');
  await expect(page.locator('#results-list [role=option]').first()).toBeVisible();
}
const boot = async (page, fake = {}, size = { width: 1440, height: 900 }) => {
  await page.setViewportSize(size);
  return open(page, srv, { kind: 'mac', ...fake });
};
const plain = (page) => page.evaluate(() => __sift.store.set({ previewId: null, selection: new Set() }));

// ---------------------------------------------------------------------------------------------------- pure
test('menu items: names, order and capabilities', () => {
  const mac = { openWithDefaultApp: true, revealInFileManager: true, organize: true, renameFiles: true, moveFiles: true, systemTrash: true };
  const pdf = { id: 4, name: 'Invoice_March_2026.pdf', kind: 'pdf', ext: 'pdf', folder: '/Users/u/Documents/Invoices' };
  const acts = (list) => list.map((i) => (i.sep ? '-' : i.act));
  expect(acts(menuItems([4], mac, pdf))).toEqual(['open', 'quicklook', 'reveal', '-', 'tag', 'rename', 'move', 'trash', '-', 'copypath', 'folder', 'similar']);
  expect(menuItems([4], mac, pdf).find((i) => i.act === 'folder').label).toBe('Show everything in Invoices');
  expect(menuItems([4], { siftTrash: true, organize: true }, pdf).find((i) => i.act === 'trash').label).toBe('Move to Sift Trash');
  expect(menuItems([4], {}, pdf)[0].label).toBe('Open in new tab');
  expect(menuItems([9], {}, { name: 'a.zip', kind: 'archive', ext: 'zip', folder: 'x' })[0]).toMatchObject({ label: 'Download', icon: 'download' });
  expect(menuItems([1, 2], mac)[0].label).toBe('Open 2 files');
  expect(acts(menuItems([1, 2], {}))).toEqual(['reveal', '-', 'tag', 'rename', 'move', 'trash', '-', 'copypath']);
});

test('what a menu acts on, and the searches behind its items', () => {
  expect(targetIds(new Set([1, 2]), 2)).toEqual([1, 2]);
  expect(targetIds(new Set([1, 2]), 3)).toEqual([3]);
  expect(targetIds(new Set([3]), 3)).toEqual([3]);
  expect(similarQuery('Invoice_March_2026.pdf')).toBe('name:invoice OR name:march');
  expect(similarQuery('IMG_4821 copy.JPG')).toBe('name:img');
  expect(similarQuery('quarterlyReport-final.docx')).toBe('name:quarterly OR name:report');
  expect(similarQuery('2026-03-01.txt')).toBe('name:2026');
  expect(similarQuery('.env')).toBe('name:env');
  expect(similarQuery('')).toBe('');
  expect(folderQuery('/Users/u/Trip "Photos"')).toEqual({ name: 'Trip "Photos"', q: 'in:"Trip ""Photos"""' });
  expect(folderQuery('/')).toBeNull();
  expect(pathOf({ folder: '/Users/u/Documents', name: 'a.pdf' })).toBe('/Users/u/Documents/a.pdf');
  expect(pathOf({ folder: 'Documents', name: 'a.pdf' })).toBe('');
});

test('what the toast says after an undo and a redo; a redo of a Trash batch takes the files out of the results', () => {
  const plan = (kind, n = 2) => ({ op: 'undo', items: Array.from({ length: n }, (_, i) => ({ id: i + 1, kind, status: 'ok' })), totals: { count: n, bytes: 0, skipped: 0 } });
  const b = { state: 'done', done: 2, total: 2, failed: 0 };
  expect(doneMessage(plan('restore'), b, {})).toBe('Put back 2 files');
  expect(doneMessage(plan('trash'), b, {}, { redo: true })).toBe('Moved 2 files to Trash again');
  expect(doneMessage(plan('trash'), b, { siftTrash: true }, { redo: true })).toBe('Moved 2 files to the Sift Trash folder again');
  expect(doneMessage(plan('rename'), b, {}, { redo: true })).toBe('Renamed 2 files again');
  expect(trashedIds(plan('trash'), b)).toEqual([1, 2]);
  expect(trashedIds(plan('restore'), b)).toEqual([]);
  expect(primaryLabel({ op: 'dedupe', totals: { count: 1 } }, {})).toBe('Move 1 duplicate to Trash');
  expect(primaryLabel({ op: 'dedupe', totals: { count: 1 } }, { siftTrash: true })).toBe('Move 1 duplicate to Sift Trash');
});

test('the toast counts files left alone once, whether or not the batch counts what the plan skipped', () => {
  const plan = { op: 'undo', items: [{ id: 1, kind: 'restore', status: 'ok' }, { id: 2, kind: 'restore', status: 'skip', reason: 'changed since' }], totals: { count: 1, bytes: 0, skipped: 1 } };
  // browser: skipped files are not part of the batch; Mac: they are
  expect(doneMessage(plan, { state: 'done', done: 1, total: 1, failed: 0 }, {})).toBe('Put back 1 file · 1 left alone');
  expect(doneMessage(plan, { state: 'partial', done: 1, total: 2, failed: 0 }, {})).toBe('Put back 1 file · 1 left alone');
  // one more file changed while the batch ran
  const three = { ...plan, totals: { count: 2, bytes: 0, skipped: 1 } };
  expect(doneMessage(three, { state: 'partial', done: 1, total: 2, failed: 0 }, {})).toBe('Put back 1 file · 2 left alone');
  expect(doneMessage(three, { state: 'partial', done: 1, total: 3, failed: 0 }, {})).toBe('Put back 1 file · 2 left alone');
  expect(doneMessage(three, { state: 'partial', done: 1, total: 2, failed: 1 }, {})).toBe('Put back 1 file · 1 failed · 1 left alone');
  expect(doneMessage(three, { state: 'partial', done: 1, total: 3, failed: 1 }, {})).toBe('Put back 1 file · 1 failed · 1 left alone');
});

// ---------------------------------------------------------------------------------------------------- capsule
test('capsule: only for 2+ files, centred 16 px above the bottom, and keeps the focus while it changes', async ({ page }) => {
  const app = await boot(page);
  await search(page, 'type:photos');
  await plain(page);
  await select(page, [2]);
  await expect(capsule(page)).toBeHidden();
  await select(page, [2, 19]);
  await expect(capsule(page)).toBeVisible();
  await expect(capsule(page).locator('.selbar-count')).toContainText('2');
  const geo = () => page.evaluate(() => {
    const c = document.querySelector('#view-selection').getBoundingClientRect();
    const l = document.querySelector('.res-scroll').getBoundingClientRect();
    return { h: Math.round(c.height), gap: Math.round(innerHeight - c.bottom), off: Math.round(Math.abs(c.left + c.width / 2 - (l.left + l.width / 2))) };
  });
  await expect.poll(async () => { const g = await geo(); return g.h === 44 && g.gap >= 14 && g.gap <= 30 && g.off <= 8; }).toBe(true);
  const star = capsule(page).getByRole('button', { name: 'Star', exact: true });
  await star.focus();
  await star.press('Enter');
  await expect(star).toHaveAttribute('aria-pressed', 'true');
  await expect(star).toBeFocused();
  await star.press('Enter');
  await expect(star).toHaveAttribute('aria-pressed', 'false');
  expect((await calls(page, 'setFavorite')).map((c) => c.args)).toEqual([[[2, 19], true], [[2, 19], false]]);
  await page.keyboard.press('Escape');
  await expect(capsule(page)).toBeHidden();
  expect(app.errors).toEqual([]);
});

test('capsule: the last row can be scrolled above it, and a row picked under it moves up', async ({ page }) => {
  await boot(page, {}, { width: 1280, height: 480 });
  await search(page, 'type:photos');
  await page.evaluate(() => __sift.store.set({ layout: 'list', previewId: null }));
  const ids = await page.evaluate(() => __sift.store.get('result').hits.map((h) => h.id));
  await select(page, ids.slice(0, 2));
  await expect(capsule(page)).toBeVisible();
  await page.evaluate(() => { const s = document.querySelector('.res-scroll'); s.scrollTop = s.scrollHeight; });
  const last = ids[ids.length - 1];
  await expect(row(page, last)).toBeVisible();
  await expect.poll(() => page.evaluate((id) => {
    const r = document.getElementById(`hit-${id}`).getBoundingClientRect();
    return r.bottom <= document.querySelector('#view-selection').getBoundingClientRect().top;
  }, last)).toBe(true);
});

test('capsule: its popovers open clear of it', async ({ page }) => {
  await boot(page);
  await search(page, 'type:photos');
  await select(page, [1, 2]);
  for (const act of ['tag', 'trash']) {
    await page.locator(`.selbar [data-act="${act}"]`).click();
    const pop = page.locator('.popover');
    await expect(pop).toBeVisible();
    // the entrance animation scales the box, so wait for it to settle
    await expect.poll(async () => { const [b, c] = [await pop.boundingBox(), await capsule(page).boundingBox()]; return Math.round(c.y - (b.y + b.height)); }).toBe(8);
    await page.evaluate(() => __sift.store.set({ popover: null }));
  }
});

test('capsule: a popover opened while it is still springing in stands clear of it too', async ({ page }) => {
  await boot(page);
  await search(page, 'type:photos');
  await select(page, [1, 2]);
  // hold the entrance at its first frame, 12 px too low, and open the popover then
  const held = await page.evaluate(() => {
    const [a] = document.getElementById('view-selection').getAnimations();
    if (!a) return false;
    a.pause(); a.currentTime = 0;
    document.querySelector('.selbar [data-act="tag"]').click();
    return true;
  });
  expect(held).toBe(true);
  const pop = page.locator('.popover');
  await expect(pop).toBeVisible();
  await page.evaluate(() => { for (const a of document.getElementById('view-selection').getAnimations()) a.finish(); });
  await expect.poll(async () => { const [b, c] = [await pop.boundingBox(), await capsule(page).boundingBox()]; return Math.round(c.y - (b.y + b.height)); }).toBe(8);
});

for (const width of [390, 360, 320]) {
  test(`capsule: every button is inside the pill on a ${width} px phone`, async ({ browser }) => {
    const context = await browser.newContext({ viewport: { width, height: 780 }, hasTouch: true, isMobile: true });
    const page = await context.newPage();
    try {
      await open(page, srv, { kind: 'web' });
      await search(page, 'type:photos');
      await plain(page);
      await select(page, [2, 19]);
      await expect(capsule(page)).toContainText('2 files selected');
      const over = () => page.evaluate(() => {
        const pill = document.getElementById('view-selection').getBoundingClientRect();
        const kids = [...document.querySelectorAll('.selbar > *')].map((e) => e.getBoundingClientRect()).filter((r) => r.width);
        return { left: pill.left >= 0, right: pill.right <= innerWidth, first: kids[0].left >= pill.left + 8, last: kids.at(-1).right <= pill.right - 4, buttons: kids.length };
      });
      await expect.poll(over).toEqual({ left: true, right: true, first: true, last: true, buttons: 7 });
    } finally { await context.close(); }
  });
}

test('capsule: icons with names below 600 px', async ({ page }) => {
  await boot(page, { kind: 'web' }, { width: 390, height: 844 });
  await search(page, 'type:photos');
  await plain(page);
  await select(page, [2, 19]);
  const tag = capsule(page).getByRole('button', { name: 'Tag', exact: true });
  await expect(tag).toBeVisible();
  await expect(capsule(page).locator('.selbar-label').first()).toBeHidden();
  const box = await page.locator('#view-selection').boundingBox();
  expect(box.x).toBeGreaterThanOrEqual(0);
  expect(box.x + box.width).toBeLessThanOrEqual(390);
});

// ---------------------------------------------------------------------------------------------------- context menu
test('file menu by mouse: Mac items; a selected file stands for the selection; a click beside it only closes it', async ({ page }) => {
  const app = await boot(page);
  await search(page, 'invoice');
  await plain(page);
  await row(page, 4).click({ button: 'right' });
  await expect(menu(page)).toBeVisible();
  expect(await labels(page)).toEqual(['Open', 'Open with', 'Quick Look', 'Show in Finder', 'Tag…', 'Rename…', 'Move…', 'Move to Trash', 'Copy path', 'Show everything in Invoices', 'Find similar names']);
  await expect(menu(page).locator('.menu-sep:visible')).toHaveCount(2);
  await expect(row(page, 4)).toHaveAttribute('data-context', '');
  // inside the window
  const box = await menu(page).boundingBox();
  expect(box.x >= 0 && box.y >= 0 && box.x + box.width <= 1440 && box.y + box.height <= 900).toBe(true);
  // the click that closes it does not reach the search field
  await page.locator('#search-input').click({ force: true });
  await expect(menu(page)).toHaveCount(0);
  await expect(page.locator('[data-context]')).toHaveCount(0);
  await expect(page.locator('#search-input')).not.toBeFocused();

  const two = await page.evaluate(() => __sift.store.get('result').hits.slice(0, 2).map((h) => h.id));
  await select(page, two);
  await row(page, two[1]).click({ button: 'right' });
  await expect(menu(page).locator('.menu-label')).toHaveText('2 files');
  expect(await labels(page)).toEqual(['Open 2 files', 'Open with', 'Show in Finder', 'Tag…', 'Rename…', 'Move…', 'Move to Trash', 'Copy 2 paths']);
  await menu(page).getByRole('menuitem', { name: 'Tag…' }).click();
  await expect(page.locator('.popover').getByRole('heading', { name: 'Tag 2 files' })).toBeVisible();
  expect(app.errors).toEqual([]);
});

test('file menu items: Show in Finder, Show everything in the folder, Find similar names', async ({ page }) => {
  const app = await boot(page);
  await search(page, 'invoice');
  await row(page, 4).click({ button: 'right' });
  await menu(page).getByRole('menuitem', { name: 'Show in Finder' }).click();
  await expect.poll(async () => (await calls(page, 'reveal')).map((c) => c.args[0])).toEqual([4]);
  await row(page, 4).click({ button: 'right' });
  await menu(page).getByRole('menuitem', { name: 'Show everything in Invoices' }).click();
  await expect.poll(() => get(page, 'q')).toBe('in:/Users/u/Documents/Invoices');
  await expect.poll(async () => (await calls(page, 'folderFiles')).at(-1).args).toMatchObject([1, 'Documents/Invoices', { deep: true }]);
  await search(page, 'invoice');
  await row(page, 4).click({ button: 'right' });
  await menu(page).getByRole('menuitem', { name: 'Find similar names' }).click();
  await expect.poll(async () => JSON.stringify((await calls(page, 'search')).at(-1).args)).toContain('name:invoice OR name:march');
  expect(app.errors).toEqual([]);
});

test('file menu by keyboard: Shift+F10 and the Menu key, arrows, first letters, Escape gives the focus back', async ({ page }) => {
  const app = await boot(page);
  await search(page, 'invoice');
  await row(page, 4).click();
  await expect.poll(() => get(page, 'previewId')).toBe(4);
  await page.locator('#results-list').focus();
  await page.keyboard.press('Shift+F10');
  await expect(menu(page)).toBeVisible();
  await expect(menu(page).getByRole('menuitem', { name: 'Open', exact: true })).toBeFocused();
  await page.keyboard.press('ArrowDown');
  await expect(menu(page).getByRole('menuitem', { name: 'Open with' })).toBeFocused();
  await page.keyboard.press('ArrowDown');
  await expect(menu(page).getByRole('menuitem', { name: /^Quick (Look|view)$/ })).toBeFocused();
  await page.keyboard.press('End');
  await expect(menu(page).getByRole('menuitem', { name: 'Find similar names' })).toBeFocused();
  await page.keyboard.press('t');
  await expect(menu(page).getByRole('menuitem', { name: 'Tag…' })).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(menu(page)).toHaveCount(0);
  await expect(page.locator('#results-list')).toBeFocused();
  await page.keyboard.press('ContextMenu');
  await expect(menu(page)).toBeVisible();
  await page.keyboard.press('Escape');
  expect(app.errors).toEqual([]);
});

test('file menu on a tile and on the inspector; inside a text field the browser keeps its own', async ({ page }) => {
  await boot(page);
  await search(page, 'type:photos');
  await page.evaluate(() => __sift.store.set({ layout: 'grid' }));
  await page.locator('#results-list #hit-2.tile').click({ button: 'right' });
  await expect(menu(page)).toBeVisible();
  expect(await get(page, 'popover')).toMatchObject({ kind: 'context', args: { ids: [2] } });
  await page.keyboard.press('Escape');
  await page.locator('#results-list #hit-2.tile').click();
  await expect(page.locator('#view-preview .pv-head')).toBeVisible();
  await page.locator('#view-preview .pv-head').click({ button: 'right', position: { x: 4, y: 4 } });
  await expect(menu(page)).toBeVisible();
  expect(await get(page, 'popover')).toMatchObject({ args: { ids: [2] } });
  await page.keyboard.press('Escape');
  await page.locator('#search-input').click({ button: 'right' });
  await expect(menu(page)).toHaveCount(0);
});

test('file menu in the browser: Open in new tab, no Finder, no path; a snapshot folder cannot change files', async ({ page }) => {
  await boot(page, { kind: 'web' });
  await search(page, 'invoice');
  await row(page, 4).click({ button: 'right' });
  await expect(menu(page)).toBeVisible();
  const web = await labels(page);
  expect(web.slice(0, 5)).toEqual(['Open in new tab', 'Quick Look', 'Tag…', 'Rename…', 'Move…']);
  expect(web).not.toContain('Show in Finder');
  expect(web).not.toContain('Copy path');
  await page.keyboard.press('Escape');
});

test('file menu in the browser with copied-in files', async ({ page }) => {
  await boot(page, { kind: 'web', caps: SNAPSHOT });
  await search(page, 'invoice');
  await row(page, 4).click({ button: 'right' });
  await expect(menu(page)).toBeVisible();
  expect(await labels(page)).toEqual(['Open in new tab', 'Quick Look', 'Tag…', 'Show everything in Invoices', 'Find similar names']);
  await expect(menu(page).locator('.menu-sep:visible')).toHaveCount(2);
});

test('file menu by touch: a long press opens it, lifting the finger keeps it, moving scrolls instead', async ({ browser }) => {
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
  const page = await context.newPage();
  try {
    const app = await open(page, srv, { kind: 'web' });
    await search(page, 'invoice');
    await plain(page);
    const cdp = await context.newCDPSession(page);
    const box = await row(page, 4).boundingBox();
    const p = { x: Math.round(box.x + box.width / 3), y: Math.round(box.y + box.height / 2) };
    const touch = (type, pts) => cdp.send('Input.dispatchTouchEvent', { type, touchPoints: pts });
    await touch('touchStart', [p]);
    await page.waitForTimeout(150);
    await touch('touchMove', [{ x: p.x, y: p.y - 40 }]);
    await page.waitForTimeout(600);
    await touch('touchEnd', []);
    await expect(menu(page)).toHaveCount(0);
    await page.evaluate(() => { document.querySelector('.res-scroll').scrollTop = 0; });
    await plain(page);
    await touch('touchStart', [p]);
    await expect(menu(page)).toBeVisible();
    await touch('touchEnd', []);
    await page.waitForTimeout(400);
    await expect(menu(page)).toBeVisible();
    expect(await get(page, 'previewId')).toBeNull();                 // the press did not also open the file
    await menu(page).getByRole('menuitem', { name: 'Tag…' }).tap();
    await expect(page.locator('.popover')).toBeVisible();
    expect(app.errors).toEqual([]);
  } finally { await context.close(); }
});

// ---------------------------------------------------------------------------------------------------- Undo
test('Undo in the toast applies the undo plan at once; Redo does it again; neither opens a sheet', async ({ page }) => {
  const app = await boot(page);
  await page.evaluate(() => __p12.actions.trash([2]));
  await page.locator('.popover').getByRole('button', { name: 'Move 1 to Trash' }).click();
  await expect(toast(page)).toContainText('Moved 1 file to Trash');
  const batch = (n) => page.evaluate((i) => __siftFake.state.batches[i].id, n);
  const first = await batch(0);
  await toast(page).getByRole('button', { name: 'Undo' }).click();
  await expect(toast(page)).toContainText('Put back 1 file');
  expect((await planReqs(page)).at(-1)).toEqual({ op: 'undo', batchId: first });
  // the plan that was applied is the undo plan
  const applied = (await calls(page, 'applyPlan')).map((c) => c.args[0]);
  expect(applied).toHaveLength(2);
  expect(applied[1]).not.toBe(applied[0]);
  expect(await page.evaluate(() => __siftFake.state.batches[0].op)).toBe('undo');
  const second = await batch(0);
  await toast(page).getByRole('button', { name: 'Redo' }).click();
  await expect(toast(page)).toContainText('again');
  await expect(toast(page).getByRole('button', { name: 'Undo' })).toBeVisible();
  expect((await planReqs(page)).at(-1)).toEqual({ op: 'undo', batchId: second });
  await expect(page.locator('.organize-sheet')).toHaveCount(0);
  expect(await get(page, 'sheet')).toBeNull();
  expect(app.errors).toEqual([]);
});

test('Undo: a stale plan is planned once more; nothing to put back and a failure are said in a toast', async ({ page }) => {
  const app = await boot(page);
  await page.evaluate(async () => {
    const e = __siftFake;
    const p = await e.planOrganize({ op: 'rename', items: [{ id: 1, newName: 'A.png' }] });
    globalThis.__b = (await e.applyPlan(p.planId, p.planHash)).batchId;
    const real = e.applyPlan.bind(e);
    let n = 0;
    e.applyPlan = async (...a) => { n += 1; if (n === 1) throw e._err('E_PLAN_STALE', 'stale'); return real(...a); };
  });
  await expect.poll(() => page.evaluate(() => __siftFake.state.batches[0].canUndo)).toBe(true);
  await page.evaluate(() => __p12.actions.undoBatch(__b));
  await expect(toast(page)).toContainText('Put back 1 file');
  expect((await planReqs(page)).filter((r) => r.op === 'undo')).toHaveLength(2);
  await page.evaluate(() => {
    __siftFake.planOrganize = async () => ({ planId: 'x', planHash: 'y', op: 'undo', title: 'Undo', items: [], totals: { count: 0, bytes: 0, skipped: 1 }, warnings: [] });
    return __p12.actions.undoBatch(__b);
  });
  await expect(toast(page)).toContainText('Nothing was put back');
  await page.evaluate(() => { __siftFake.planOrganize = async () => { throw __siftFake._err('E_INTERNAL', 'boom'); }; return __p12.actions.undoBatch(__b); });
  await expect(page.locator('.toast')).toHaveCount(3);
  expect(app.errors).toEqual([]);
});

// ---------------------------------------------------------------------------------------------------- organize sheet
test('dedupe: the button says how much it frees, per strategy, and reuses that plan', async ({ page }) => {
  await boot(page);
  await page.evaluate(() => __p12.actions.dedupe({}));
  const sheet = page.locator('.organize-sheet');
  const go = sheet.locator('[data-primary]');
  await expect(go).toHaveText(/^Preview · frees 3(\.\d)? MB$/);
  await expect(go).toBeEnabled();
  await expect(sheet.locator('.sheet-status')).toContainText('1 copy');
  await go.click();
  await expect(go).toHaveText(/^Move 1 duplicate to Trash · frees 3(\.\d)? MB$/);
  expect(await planReqs(page)).toEqual([{ op: 'dedupe', strategy: 'oldest' }]);
  await go.click();
  await expect(toast(page)).toContainText('Moved 1 file to Trash');
  // no copies left: nothing to press
  await page.evaluate(() => __p12.actions.dedupe({}));
  await expect(go).toHaveText('Nothing to remove');
  await expect(go).toBeDisabled();
});

/** The rename sheet with every suggestion ticked (it opens with none ticked). */
const renameAll = async (page, ids) => {
  await page.evaluate((x) => __p12.actions.rename(x), ids);
  await page.locator('.organize-sheet').getByRole('button', { name: 'Tick all' }).click();
};

test('rename preview: old name struck through, new name beside it; typing survives a new plan; a late edit is applied', async ({ page }) => {
  const app = await boot(page);
  await renameAll(page, [1, 2, 3]);
  const sheet = page.locator('.organize-sheet');
  const rows = sheet.locator('.plan-row');
  await expect(rows).toHaveCount(3);
  await expect(rows.nth(0).locator('.plan-old')).toBeVisible();
  await rows.nth(2).getByRole('checkbox').uncheck();
  await rows.nth(1).getByRole('textbox').click();
  await expect(sheet.getByRole('button', { name: 'Rename 2 files' })).toBeEnabled();
  await expect(rows.nth(1).getByRole('textbox')).toBeFocused();
  await rows.nth(2).getByRole('checkbox').check();
  await expect(sheet.getByRole('button', { name: 'Rename 3 files' })).toBeEnabled();
  // edit a name and press the button right away: the edited name is what gets applied
  await rows.nth(0).getByRole('textbox').fill('Router label.png');
  await sheet.getByRole('button', { name: 'Rename 3 files' }).click();
  await expect(toast(page)).toContainText('Renamed 3 files');
  expect(await page.evaluate(() => __siftFake.state.files.find((f) => f.id === 1).name)).toBe('Router label.png');
  expect(app.errors).toEqual([]);
});

const fileName = (page, id) => page.evaluate((i) => __siftFake.state.files.find((f) => f.id === i).name, id);
/** Type in a row's name field and press the button in the same moment, before the preview can follow. */
const typeAndPress = (page, i, text) => page.evaluate(([n, t]) => {
  const sheet = document.querySelector('.organize-sheet');
  const input = sheet.querySelectorAll('.name-input')[n];
  input.focus();
  input.value = t;
  input.dispatchEvent(new Event('input', { bubbles: true }));
  sheet.querySelector('[data-primary]').click();
}, [i, text]);

test('rename preview: the name in the field is the one applied, also when it is typed back after Enter', async ({ page }) => {
  const app = await boot(page);
  await renameAll(page, [1, 2, 3]);
  const sheet = page.locator('.organize-sheet');
  const field = sheet.locator('.name-input').first();
  const go = sheet.getByRole('button', { name: 'Rename 3 files' });
  await expect(go).toBeEnabled();
  const first = await field.inputValue();
  await field.fill('Other name.png');
  await field.press('Enter');
  await expect.poll(async () => JSON.stringify((await planReqs(page)).at(-1))).toContain('Other name.png');
  await expect(go).toBeEnabled();
  await field.fill(first);
  await go.click();
  await expect(toast(page)).toContainText('Renamed 3 files');
  expect(await fileName(page, 1)).toBe(first);
  expect(app.errors).toEqual([]);
});

test('rename preview: opens with nothing ticked; typing a name ticks that file only', async ({ page }) => {
  const app = await boot(page);
  await page.evaluate(() => __p12.actions.rename([1, 2, 3]));
  const sheet = page.locator('.organize-sheet');
  await expect(sheet.locator('.plan-row')).toHaveCount(3);
  await expect(sheet.getByRole('checkbox', { checked: true })).toHaveCount(0);
  await expect(sheet.locator('[data-primary]')).toBeDisabled();
  const before = await fileName(page, 1);
  await sheet.locator('.name-input').nth(1).fill('My own name.png');
  await expect(sheet.getByRole('checkbox', { checked: true })).toHaveCount(1);
  await sheet.getByRole('button', { name: 'Rename 1 file' }).click();
  await expect(toast(page)).toContainText('Renamed to “My own name.png”');
  expect(await fileName(page, 2)).toBe('My own name.png');
  expect(await fileName(page, 1)).toBe(before);
  expect(app.errors).toEqual([]);
});

test('rename preview: a name typed while the preview is being made is not lost', async ({ page }) => {
  await boot(page);
  await renameAll(page, [1, 2, 3]);
  const sheet = page.locator('.organize-sheet');
  const field = sheet.locator('.name-input').first();
  const go = sheet.getByRole('button', { name: 'Rename 3 files' });
  await expect(go).toBeEnabled();
  await page.evaluate(() => {
    const real = __siftFake.planOrganize.bind(__siftFake);
    __siftFake.planOrganize = async (r) => { __siftFake.planOrganize = real; await new Promise((ok) => { globalThis.__go = ok; }); return real(r); };
  });
  await field.fill('First try.png');
  await field.press('Enter');
  await expect(go).toBeDisabled();
  await field.fill('Second try.png');
  await page.evaluate(() => __go());
  await expect(go).toBeEnabled();
  await expect(field).toHaveValue('Second try.png');
  await go.click();
  await expect(toast(page)).toContainText('Renamed 3 files');
  expect(await fileName(page, 1)).toBe('Second try.png');
});

test('rename preview: a late edit is applied at once beside a refused row; when the files change, the sheet says so', async ({ page }) => {
  const app = await boot(page);
  const sheet = page.locator('.organize-sheet');
  const go = sheet.locator('[data-primary]');
  const refuseThird = async (ids) => {
    await renameAll(page, ids);
    await expect(go).toHaveText('Rename 3 files');
    const third = sheet.locator('.name-input').nth(2);
    await third.fill(await fileName(page, ids[2]));       // the name it has already: skipped
    await third.press('Enter');
    await expect(go).toHaveText('Rename 2 files');
    await expect(go).toBeEnabled();
  };
  await refuseThird([1, 2, 3]);
  await typeAndPress(page, 2, 'Now it has one.png');
  await expect(sheet.locator('.sheet-status')).toContainText('The preview changed');
  await expect(go).toHaveText('Rename 3 files');
  await expect(go).toBeFocused();
  expect(await calls(page, 'applyPlan')).toHaveLength(0);
  await page.evaluate(() => __sift.store.set({ sheet: null }));
  await refuseThird([1, 2, 3]);
  await typeAndPress(page, 0, 'Late edit.png');
  await expect(toast(page)).toContainText('Renamed 2 files · 1 left alone');
  await expect(sheet).toHaveCount(0);
  expect(await fileName(page, 1)).toBe('Late edit.png');
  expect(app.errors).toEqual([]);
});

test('rename preview is still with reduced motion', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await boot(page);
  await renameAll(page, [1, 2, 3]);
  const first = page.locator('.organize-sheet .plan-row').first();
  await expect(first).toBeVisible();
  await expect(first.locator('.plan-new')).toHaveCSS('animation-name', 'none');
  await expect(first.locator('.plan-new')).toHaveCSS('opacity', '1');
});

// ---------------------------------------------------------------------------------------------------- toasts
test('toasts: bottom centre over the results, above the capsule', async ({ page }) => {
  await boot(page);
  await search(page, 'type:photos');
  await plain(page);
  await page.evaluate(() => __p12.actions.toast('Saved', { label: 'Undo', run() {} }));
  const off = () => page.evaluate(() => {
    const t = document.querySelector('.toast').getBoundingClientRect();
    const l = document.querySelector('.res-scroll').getBoundingClientRect();
    return Math.abs(t.left + t.width / 2 - (l.left + l.width / 2));
  });
  await expect.poll(off).toBeLessThan(10);
  await expect(toast(page)).toHaveCSS('border-radius', '12px');
  await select(page, [2, 19]);
  await expect(capsule(page)).toBeVisible();
  await expect.poll(() => page.evaluate(() => document.querySelector('.toast').getBoundingClientRect().bottom <= document.querySelector('#view-selection').getBoundingClientRect().top)).toBe(true);
});
