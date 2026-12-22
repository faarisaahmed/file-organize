// The app with its real engine on a real Windows disk. Owner: WINDOWS.
// Folders come from a drop over CDP (a live handle, as from the picker). Writing without a person to answer the
// browser's question works only in Playwright's headless Chromium with a switch; the same in Chrome's and Edge's own
// windows, with the real folder dialog and the real question, is tests/windows/desktop.spec.mjs.
import { test, expect, chromium } from 'playwright/test';
import fs from 'node:fs';
import path from 'node:path';
import { startServer } from '../web/lib.mjs';
import { FULL, LONG, addFolder, idOf, isWin, openElsewhere, openSift, organize, powershell, query, relPaths, scanned, shot, tempDir, tree } from './_win.mjs';

test.skip(!isWin, 'needs a real Windows disk');
test.describe.configure({ timeout: 4 * 60000 });

let srv; let tmp;
test.beforeAll(async () => { srv = await startServer(); });
test.afterAll(async () => { if (srv) await srv.close(); });
test.beforeEach(() => { tmp = tempDir('sift-disk-'); });
test.afterEach(() => { fs.rmSync(LONG + tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 }); });

function make(dir, files) {
  for (const [rel, body] of Object.entries(files)) {
    const p = path.join(dir, rel);
    fs.mkdirSync(LONG + path.dirname(p), { recursive: true });
    fs.writeFileSync(LONG + p, body);
  }
  return dir;
}
const settled = (page) => expect.poll(async () => (await query(page, 'SELECT count(*) AS n FROM tasks WHERE state IN (0, 1)'))[0].n, { timeout: 90000 }).toBe(0);
const find = (page, q) => page.evaluate(async (x) => (await __sift.engine.search(x, { limit: 20 })).hits.map((h) => h.relPath), q);
const notices = (page) => page.evaluate(async () => (await __sift.engine.status()).notices.map((n) => n.code));

test.describe('reading', () => {
  let context; let page;
  test.beforeEach(async () => {
    context = await chromium.launchPersistentContext(path.join(tmp, 'profile'), { channel: FULL, headless: true, viewport: { width: 1280, height: 800 } });
    page = context.pages()[0] || await context.newPage();
    await openSift(page, srv);
  });
  test.afterEach(async () => { if (context) await context.close().catch(() => {}); });

  test('Windows files are left out, a linked folder is read once, a locked file is found by name', async () => {
    const dir = make(path.join(tmp, 'Work'), { 'plan.txt': 'harbour lighthouse', 'Thumbs.db': 'x', 'desktop.ini': 'x', 'AppData/cache.txt': 'cachewords', '$RECYCLE.BIN/$R1.txt': 'binwords',
      'Projects/notes.md': '# Kestrel notes', 'Projects/open now.txt': 'secretwords' });
    fs.symlinkSync(dir, path.join(dir, 'Projects', 'Back to Work'), 'junction');
    fs.symlinkSync(path.join(dir, 'Projects'), path.join(dir, 'Projects', 'Again'), 'junction');
    const lock = await openElsewhere(path.join(dir, 'Projects', 'open now.txt'), 'None');
    try {
      await addFolder(page, dir);
      expect(await relPaths(page)).toEqual(['Projects/notes.md', 'Projects/open now.txt', 'plan.txt']);
      await expect.poll(() => find(page, 'kestrel')).toEqual(['Projects/notes.md']);
      expect(await find(page, 'lighthouse')).toEqual(['plan.txt']);
      expect(await find(page, 'name:open')).toEqual(['Projects/open now.txt']);
      expect(await notices(page)).toEqual([]);
    } finally { await lock.close(); }
  });

  test('folders deeper than Windows paths go are said, the rest is found', async () => {
    const deep = Array.from({ length: 7 }, (_, i) => `${i}`.repeat(40)).join('/');
    const dir = make(path.join(tmp, 'Deep'), { 'near.txt': 'nearby words', [`${deep}/far.txt`]: 'faraway words' });
    await addFolder(page, dir);
    expect(await relPaths(page)).toEqual(['near.txt']);
    expect(await notices(page)).toEqual(['folders_unread']);
    await expect(page.locator('.banner')).toContainText('a browser cannot use a path of more than 259 characters');
    await page.evaluate(() => __sift.store.set({ sheet: null }));
    await shot(page, 'folders-unread');
  });

  test('a OneDrive folder with online-only files is listed without downloading anything', async () => {
    const dir = path.join(tmp, 'OneDrive');
    const made = powershell('cloud-placeholders.ps1', ['create', dir]);
    expect(made.code, made.err).toBe(0);
    try {
      const names = fs.readdirSync(dir).sort();
      expect(names.length).toBeGreaterThan(0);
      const root = await addFolder(page, dir);
      expect((await relPaths(page)).sort()).toEqual(names);
      await page.waitForTimeout(5000);                     // time for anything that would read
      expect((await query(page, 'SELECT count(*) AS n FROM tasks'))[0].n).toBe(0);
      expect((await query(page, 'SELECT count(*) AS n FROM files WHERE quick_hash IS NOT NULL OR sensitivity <> 1'))[0].n).toBe(0);
      expect(await notices(page)).toEqual(['cloud_folder']);
      await page.evaluate(() => __sift.store.set({ sheet: null }));
      const banner = page.locator('.banner');
      await expect(banner).toContainText('Sift finds the files in OneDrive by name only.');
      await shot(page, 'onedrive');
      await banner.getByRole('button', { name: 'Read them too' }).click();
      await scanned(page, root.id);
      await expect.poll(async () => (await query(page, "SELECT count(*) AS n FROM tasks WHERE stage = 'meta'"))[0].n, { timeout: 30000 }).toBe(names.length);
      await expect(banner).toHaveCount(0);
    } finally { powershell('cloud-placeholders.ps1', ['remove', dir]); }
  });
});

test.describe('changing', () => {
  test.skip(Boolean(process.env.SIFT_PW_CHANNEL), 'a headless Edge cannot answer the question whether Sift may change files; see desktop.spec.mjs');
  let browser; let page;
  test.beforeEach(async () => {
    browser = await chromium.launch({ args: ['--enable-experimental-web-platform-features'] });
    page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
    await openSift(page, srv);
  });
  test.afterEach(async () => { if (browser) await browser.close(); });

  const add = async (dir) => { const r = await addFolder(page, dir); await page.evaluate(() => window.__dropped.requestPermission({ mode: 'readwrite' })); await settled(page); return r; };

  test('names Windows refuses: changed, said, made, and undone', async () => {
    const start = { 'a.txt': 'one', 'b.txt': 'two', 'c.txt': 'three', 'd.txt': 'four', 'Notes.txt': 'five', 'e.txt': 'six' };
    const dir = make(path.join(tmp, 'Names'), start);
    const root = await add(dir);
    const names = { 'a.txt': 'What: "this"?.txt', 'b.txt': 'con.txt', 'c.txt': 'NOTES.TXT', 'd.txt': 'dots. . .', 'e.txt': 'e~1.txt' };
    const items = [];
    for (const [f, newName] of Object.entries(names)) items.push({ id: await idOf(page, f), newName });
    const { plan, end, batchId } = await organize(page, { op: 'rename', items });
    expect(end.state).toBe('done');
    expect(plan.items.map((i) => i.dst)).toEqual(['What this.txt', 'con_.txt', 'NOTES (2).TXT', 'dots', 'e-1.txt']);
    expect(tree(dir)).toEqual({ 'What this.txt': 'one', 'con_.txt': 'two', 'NOTES (2).TXT': 'three', dots: 'four', 'Notes.txt': 'five', 'e-1.txt': 'six' });
    expect(plan.items.filter((i) => i.changedForWindows).length).toBeGreaterThanOrEqual(3);
    // a new folder, two levels
    const mv = await organize(page, { op: 'move', ids: [await idOf(page, 'Notes.txt')], dest: { rootId: root.id, rel: 'aux/What?' } });
    expect(mv.end.state).toBe('done');
    expect(tree(dir)['aux_/What/Notes.txt']).toBe('five');
    // back again, newest first
    expect((await organize(page, { op: 'undo', batchId: mv.batchId })).end.state).toBe('done');
    expect((await organize(page, { op: 'undo', batchId })).end.state).toBe('done');
    expect(tree(dir)).toEqual(start);
  });

  test('a file that is open in another program is left alone, the others move', async () => {
    const dir = make(path.join(tmp, 'Open'), { 'a.docx': 'one', 'open.docx': 'two', 'z.docx': 'three' });
    const root = await add(dir);
    const word = await openElsewhere(path.join(dir, 'open.docx'));
    try {
      const { end } = await organize(page, { op: 'move', ids: await Promise.all(['a.docx', 'open.docx', 'z.docx'].map((f) => idOf(page, f))), dest: { rootId: root.id, rel: 'Sorted' } });
      expect(end).toMatchObject({ state: 'partial', done: 2, failed: 1, openElsewhere: 1 });
    } finally { await word.close(); }
    expect(tree(dir)).toEqual({ 'Sorted/a.docx': 'one', 'Sorted/z.docx': 'three', 'open.docx': 'two' });
  });

  test('long paths: a name is shortened to fit, trash and undo work at the edge', async () => {
    const dir = path.join(tmp, 'Long');
    const room = 235 - dir.length - 1;                    // a folder path of 235 characters: a file name of 23 still fits
    const folder = `${'f'.repeat(Math.floor(room / 2))}/${'g'.repeat(room - Math.floor(room / 2) - 1)}`;
    make(dir, { [`${folder}/a.txt`]: 'one', 'b.txt': 'two' });
    const root = await add(dir);
    // the first change measures the limit
    expect((await organize(page, { op: 'rename', items: [{ id: await idOf(page, 'b.txt'), newName: 'c.txt' }] })).end.state).toBe('done');
    const id = await idOf(page, `${folder}/a.txt`);
    // no temp name fits beside this file: it goes through `_Sift Trash`, and back
    const tight = await organize(page, { op: 'rename', items: [{ id, newName: 'A long title about lighthouses and harbours.txt' }] });
    expect(tight.end.state).toBe('done');
    expect(tight.plan.items[0].note).toBe('Shortened: a whole path can have 259 characters on Windows.');
    expect(path.join(dir, tight.plan.items[0].dst).length).toBeLessThanOrEqual(259);
    expect(tree(dir)).toEqual({ [tight.plan.items[0].dst]: 'one', 'c.txt': 'two' });
    expect((await organize(page, { op: 'undo', batchId: tight.batchId })).end.state).toBe('done');
    // a new folder that Windows would not make is refused in the preview
    const deeper = await page.evaluate(([i, rootId, rel]) => __sift.engine.planOrganize({ op: 'move', ids: [i], dest: { rootId, rel } }), [await idOf(page, 'c.txt'), root.id, `${folder}/one more folder`]);
    expect(deeper.items[0]).toMatchObject({ status: 'skip', reason: 'the path would be too long for Windows' });
    const t = await organize(page, { op: 'trash', ids: [id] });
    expect(t.end.state).toBe('done');
    expect(Object.keys(tree(dir)).filter((p) => p.startsWith('_Sift Trash/'))).toEqual([`_Sift Trash/${t.batchId}/a.txt`]);
    expect((await organize(page, { op: 'undo', batchId: t.batchId })).end.state).toBe('done');
    expect(tree(dir)).toEqual({ [`${folder}/a.txt`]: 'one', 'c.txt': 'two' });
    // with a little more room the same title is cut instead
    const near = `${'h'.repeat(215 - dir.length - 1)}`;
    make(dir, { [`${near}/a.txt`]: 'three' });
    await page.evaluate(() => __sift.engine.rescan());
    await expect.poll(() => idOf(page, `${near}/a.txt`), { timeout: 30000 }).toBeTruthy();
    const cut = await organize(page, { op: 'rename', items: [{ id: await idOf(page, `${near}/a.txt`), newName: 'A long title about lighthouses and harbours.txt' }] });
    expect(cut.end.state).toBe('done');
    expect(cut.plan.items[0].note).toBe('Shortened: a whole path can have 259 characters on Windows.');
    expect(tree(dir)[cut.plan.items[0].dst]).toBe('three');
  });

  test('duplicates: a copy goes to the trash, the same file behind a link does not', async () => {
    const dir = make(path.join(tmp, 'Twice'), { 'Real/a.txt': 'the same words', 'Other/copy.txt': 'the same words' });
    fs.symlinkSync(path.join(dir, 'Real'), path.join(dir, 'Link'), 'junction');
    await add(dir);
    await expect.poll(async () => (await query(page, 'SELECT count(*) AS n FROM files WHERE content_hash IS NOT NULL'))[0].n, { timeout: 60000 }).toBe(3);
    await organize(page, { op: 'dedupe', keepId: await idOf(page, 'Real/a.txt') });
    const left = tree(dir);
    expect(left['Real/a.txt']).toBe('the same words');
    expect(left['Other/copy.txt']).toBeUndefined();
    expect(Object.keys(left).filter((p) => p.includes('.sift-'))).toEqual([]);
  });

  test('screens', async () => {
    const dir = make(path.join(tmp, 'Documents of mine'), { 'Invoices/2026-03 harbour.txt': 'Invoice for the harbour light', 'Invoices/scan 1.txt': 'Total 120', 'notes/ideas.md': '# Ideas\n\nA kestrel over the lighthouse.', 'letter.txt': 'Dear harbour master' });
    await shot(page, 'welcome');
    await add(dir);
    await page.evaluate(() => __sift.store.set({ sheet: null }));
    await shot(page, 'home');
    await page.locator('#search-input').fill('harbour');
    await page.locator('#search-input').press('Enter');
    await expect(page.locator('.hit-row, .tile').first()).toBeVisible();
    await shot(page, 'results');
    const ids = await Promise.all(['letter.txt', 'Invoices/scan 1.txt', 'notes/ideas.md'].map((f) => idOf(page, f)));
    await page.evaluate(async (x) => {
      const req = { op: 'rename', items: [{ id: x[0], newName: 'Dear harbour master?.txt' }, { id: x[1], newName: 'con.txt' }, { id: x[2], newName: 'Kestrel ideas.md' }] };
      __sift.store.set({ sheet: 'organize', sheetArgs: { plan: await __sift.engine.planOrganize(req), req } });
    }, ids);
    await expect(page.locator('.plan-warnings')).toContainText('Some names were changed because Windows does not allow them.');
    await shot(page, 'rename-preview');
    await page.evaluate(() => __sift.store.set({ sheet: 'shortcuts', sheetArgs: {} }));
    await shot(page, 'shortcuts');
    await page.evaluate(() => __sift.store.set({ sheet: 'settings', sheetArgs: { section: 'sources' } }));
    await shot(page, 'settings-sources');
    await page.emulateMedia({ colorScheme: 'dark' });
    await page.evaluate(() => __sift.store.set({ sheet: null }));
    await shot(page, 'results-dark');
    for (const [scheme, name] of [['dark', 'contrast-dark'], ['light', 'contrast-light']]) {
      await page.emulateMedia({ colorScheme: scheme, forcedColors: 'active' });
      await page.evaluate(() => __sift.store.set({ sheet: null }));
      await shot(page, `${name}-results`);
      await page.evaluate(() => __sift.store.set({ sheet: 'settings', sheetArgs: { section: 'privacy' } }));
      await page.keyboard.press('Tab');
      await shot(page, `${name}-settings`);
    }
  });
});
