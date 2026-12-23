// P07 end-to-end in Chromium through the real WebEngine + leader worker + sqlite-wasm/sahpool, with fake stages and
// clients (§6.7 shapes) and OPFS directory handles standing in for picked folders (they are real
// FileSystemDirectoryHandles): FSA walk + exclusions + names-only, stages through the writer rule, search via
// core/search_flow, FileDetail, render cache, export, changes/moves (§7.6), mass-missing guard, NotFoundError on the
// root -> needs_permission -> reconnect, overlapping handles, maxFiles, snapshot roots + needs_redrop, persistence
// across reloads, user data, no external requests.
import { test, expect } from 'playwright/test';
import { startServer, requestLog } from '../lib.mjs';
import { routeFixtures, openHarness, startEngine } from './_browser.mjs';

let srv;
test.beforeAll(async () => { srv = await startServer(); });
test.afterAll(async () => { if (srv) await srv.close(); });
test.beforeEach(async ({ context }) => { await routeFixtures(context); });

async function waitTasks(page, sql, want, ms = 20000) {
  const end = Date.now() + ms;
  let last;
  for (;;) {
    const r = await page.evaluate((q) => window.__p07.q(q), sql);
    last = r[0] ? Object.values(r[0])[0] : undefined;
    if (last === want) return last;
    if (Date.now() > end) throw new Error(`waitTasks: ${sql} = ${last}, want ${want}`);
    await new Promise((res) => setTimeout(res, 100));
  }
}

const TREE = {
  'notes/lighthouse.txt': 'The lighthouse keeper wrote about harbour storms.',
  'notes/todo.md': 'buy milk',
  'pics/IMG_0001.png': 'not really a png',
  'node_modules/pkg/index.js': 'skipped',
  '.env': 'SECRET=1',
  'a/b/c/deep.txt': 'deep text',
  'same1.bin': 'xxxxxxxx',
  'same2.bin': 'xxxxxxxx',
};

test('scan with exclusions, stages through the writer rule, search, getFile, thumbnails, export', async ({ page }) => {
  const reqs = requestLog(page, srv.origin);
  const h = await openHarness(page, srv);
  const info = await startEngine(page);
  expect(info.engine).toBe('web');
  expect(info.limits).toEqual({ maxFiles: 100000, rankCap: 20000 });
  const root = await page.evaluate(async (tree) => {
    // §10.8: persist() is requested (in the page, window-only) when the first root is added
    window.__persistCalls = 0;
    Object.defineProperty(navigator.storage, 'persist', { configurable: true, value: async () => { window.__persistCalls++; return true; } });
    const dir = await window.__p07.tree('Docs', tree);
    return window.__p07.engine.addRoot({ source: 'handle', handle: dir });
  }, TREE);
  expect(root).toMatchObject({ kind: 'handle', name: 'Docs', path: null });
  await page.evaluate(() => window.__p07.flush());
  expect(await page.evaluate(() => window.__persistCalls)).toBe(1);
  const rows = await page.evaluate(() => window.__p07.q('SELECT rel_path, path, sensitivity, kind FROM files ORDER BY rel_path'));
  expect(rows.map((r) => r.rel_path)).toEqual(['.env', 'a/b/c/deep.txt', 'notes/lighthouse.txt', 'notes/todo.md', 'pics/IMG_0001.png', 'same1.bin', 'same2.bin']);
  expect(rows.find((r) => r.rel_path === '.env').sensitivity).toBe(1);
  expect(rows.find((r) => r.rel_path === 'notes/lighthouse.txt').path).toBe('/Docs/notes/lighthouse.txt');
  // meta for every non-private row; text and ocr follow from the writer rule; hash only for the size collision
  await waitTasks(page, "SELECT count(*) FROM tasks WHERE stage = 'text' AND state = 2", 3);
  await waitTasks(page, "SELECT count(*) FROM tasks WHERE stage = 'hash' AND state = 2", 3);   // same1, same2, todo.md (8 bytes)
  await waitTasks(page, "SELECT count(*) FROM tasks WHERE stage = 'ocr' AND state = 2", 1);
  const priv = await page.evaluate(() => window.__p07.q("SELECT count(*) AS n FROM tasks t JOIN files f ON f.id = t.file_id WHERE f.rel_path = '.env'"));
  expect(priv[0].n).toBe(0);
  const hashes = await page.evaluate(() => window.__p07.q("SELECT DISTINCT content_hash FROM files WHERE rel_path LIKE 'same%'"));
  expect((await page.evaluate(() => window.__p07.q("SELECT count(*) AS n FROM tasks WHERE stage = 'hash'")))[0].n).toBe(3);
  expect(hashes).toHaveLength(1);
  expect(hashes[0].content_hash).toMatch(/^[0-9a-f]{64}$/);

  const r = await page.evaluate(async () => {
    const e = window.__p07.engine;
    let search = null;
    try { search = await e.search('lighthouse', { mode: 'submit' }); } catch (x) { search = { error: x.code, message: x.message }; }
    const st = await e.status();
    const id = (await window.__p07.q("SELECT id FROM files WHERE rel_path = 'pics/IMG_0001.png'"))[0].id;
    const tid = (await window.__p07.q("SELECT id FROM files WHERE rel_path = 'notes/lighthouse.txt'"))[0].id;
    const detail = await e.getFile(tid);
    const text = await e.getText(tid, { col: 'content' }).catch((x) => ({ error: x.code }));
    const thumb = await e.thumbnailUrl(id, { size: 256 });
    const thumbBytes = thumb ? (await (await fetch(thumb)).arrayBuffer()).byteLength : 0;
    const thumb2 = await e.thumbnailUrl(id, { size: 256 });
    const media = await e.mediaUrl(tid);
    const mediaText = media ? await (await fetch(media)).text() : null;
    const exp = await e.exportIndex();
    const head = new TextDecoder().decode(new Uint8Array(await (await fetch(exp.blobUrl)).arrayBuffer()).slice(0, 15));
    let unsupported = null;
    try { await e.reveal(tid); } catch (x) { unsupported = x.code; }
    return { search, st, detail, text, thumbBytes, thumbs: globalThis.__thumbs, thumb2: Boolean(thumb2), mediaText, exp: exp.name, head, unsupported };
  });
  expect(r.search.error).toBeUndefined();                              // the real core/search_flow (P01)
  expect(r.search.total).toBe(1);
  expect(r.search.hits[0].relPath).toBe('notes/lighthouse.txt');
  expect(r.st.roots).toHaveLength(1);
  expect(r.st.queue.coverage.files).toBe(7);
  expect(r.st.storage.quota).toBeGreaterThan(0);
  expect(r.st.settings['ui.sort']).toBe('relevance');
  expect(r.detail).toMatchObject({ path: '/Docs/notes/lighthouse.txt', available: true, stages: { meta: 'done', text: 'done' } });
  expect(r.detail.textStats.content).toBe(TREE['notes/lighthouse.txt'].length);
  if (!r.text.error) expect(r.text.text).toBe(TREE['notes/lighthouse.txt']);
  expect(r.thumbBytes).toBeGreaterThan(50);
  expect(r.thumb2).toBe(true);
  expect(await page.evaluate(() => window.__p07.q('SELECT count(*) AS n FROM sqlite_master'))).toBeTruthy();
  expect(r.mediaText).toBe(TREE['notes/lighthouse.txt']);
  expect(r.exp).toMatch(/^Sift index \d{4}-\d\d-\d\d\.sqlite3$/);
  expect(r.head).toBe('SQLite format 3');
  expect(r.unsupported).toBe('E_UNSUPPORTED');
  expect(reqs.external()).toEqual([]);
  expect(h.errors).toEqual([]);
});

test('changes, moves (ids kept), mass-missing guard and acceptMissing (§7.6)', async ({ page }) => {
  await openHarness(page, srv);
  await startEngine(page);
  const tree = { 'keep/a.txt': 'alpha text here', 'keep/b.txt': 'bravo text here!' };
  for (let i = 0; i < 60; i++) tree[`bulk/f${i}.txt`] = `file number ${i}`;
  await page.evaluate(async (t) => {
    window.__dir = await window.__p07.tree('Docs', t);
    await window.__p07.engine.addRoot({ source: 'handle', handle: window.__dir });
    await window.__p07.flush();
  }, tree);
  await waitTasks(page, "SELECT count(*) FROM tasks WHERE stage = 'text' AND state = 2", 62);
  await page.evaluate(() => window.__p07.maintain());             // quick_hash backfill for move pairing
  const ids = await page.evaluate(() => window.__p07.q("SELECT id, rel_path FROM files WHERE rel_path LIKE 'keep/%' ORDER BY rel_path"));
  // modify a.txt (content changes) and move b.txt
  await page.evaluate(async () => {
    const d = window.__dir;
    await new Promise((r) => setTimeout(r, 20));
    await window.__p07.write(d, 'keep/a.txt', 'alpha text changed to something longer');
    await window.__p07.write(d, 'moved/b-renamed.txt', 'bravo text here!');
    await window.__p07.remove(d, 'keep/b.txt');
    globalThis.__textRuns = 0;
    await window.__p07.engine.rescan(null);
    await window.__p07.flush();
  });
  const after = await page.evaluate(() => window.__p07.q("SELECT id, rel_path, status FROM files WHERE rel_path LIKE 'keep/%' OR rel_path LIKE 'moved/%' ORDER BY rel_path"));
  expect(after).toEqual([
    { id: ids[0].id, rel_path: 'keep/a.txt', status: 'ok' },
    { id: ids[1].id, rel_path: 'moved/b-renamed.txt', status: 'ok' },
  ]);
  await waitTasks(page, `SELECT count(*) FROM doc_text WHERE file_id = ${ids[0].id} AND content LIKE '%changed%'`, 1);
  // delete 55 of 62 files: more than 20% and more than 50 -> needs_attention, nothing marked missing
  await page.evaluate(async () => {
    for (let i = 0; i < 55; i++) await window.__p07.remove(window.__dir, `bulk/f${i}.txt`);
    await window.__p07.engine.rescan(null);
    await window.__p07.flush();
  });
  const st = await page.evaluate(() => window.__p07.engine.status());
  expect(st.roots[0].state).toBe('needs_attention');
  expect(st.roots[0].attention).toEqual({ vanished: 55, reason: 'many_vanished' });
  expect((await page.evaluate(() => window.__p07.q("SELECT count(*) AS n FROM files WHERE status = 'missing'")))[0].n).toBe(0);
  await page.evaluate(async () => { await window.__p07.engine.rescan(null, { acceptMissing: true }); await window.__p07.flush(); });
  expect((await page.evaluate(() => window.__p07.q("SELECT count(*) AS n FROM files WHERE status = 'missing'")))[0].n).toBe(55);
  const st2 = await page.evaluate(() => window.__p07.engine.status());
  expect(st2.roots[0]).toMatchObject({ state: 'ok', attention: null, fileCount: 7 });
});

test('did-you-mean vocab is rebuilt after extraction updates existing rows, not only when rows are added (§7.8)', async ({ page }) => {
  await openHarness(page, srv);
  // count path only: rebuild after >= 3 changed docs; the 10 min idle path is pushed out of the way
  await startEngine(page, { constants: { web: { maintenance: { vocabDocs: 3, vocabIdleSec: 86400 } } } });
  const tree = { 'a.txt': 'harbour storms', 'b.txt': 'harbour lights', 'c.txt': 'harbour walls' };
  await page.evaluate(async (t) => {
    window.__dir = await window.__p07.tree('Docs', t);
    await window.__p07.engine.addRoot({ source: 'handle', handle: window.__dir });
    await window.__p07.flush();
  }, tree);
  await waitTasks(page, "SELECT count(*) FROM tasks WHERE stage = 'text' AND state = 2", 3);
  await page.waitForTimeout(1300);                              // the writer's change counter is read with the library event
  await page.evaluate(() => window.__p07.maintain());
  await waitTasks(page, "SELECT count(*) FROM vocab WHERE term LIKE 'harbour%'", 1);
  // same rows, new content: count(doc_text) does not change, the rebuild must still happen
  const before = (await page.evaluate(() => window.__p07.q('SELECT count(*) AS n FROM doc_text')))[0].n;
  await page.evaluate(async () => {
    await new Promise((r) => setTimeout(r, 20));
    for (const n of ['a', 'b', 'c']) await window.__p07.write(window.__dir, `${n}.txt`, `zephyr gusts number ${n} over the bay`);
    await window.__p07.engine.rescan(null);
    await window.__p07.flush();
  });
  await waitTasks(page, "SELECT count(*) FROM doc_text WHERE content LIKE 'zephyr%'", 3);
  expect((await page.evaluate(() => window.__p07.q('SELECT count(*) AS n FROM doc_text')))[0].n).toBe(before);
  await page.waitForTimeout(1300);
  await page.evaluate(() => window.__p07.maintain());
  await waitTasks(page, "SELECT count(*) FROM vocab WHERE term LIKE 'zephyr%'", 1);
  expect((await page.evaluate(() => window.__p07.q("SELECT count(*) AS n FROM vocab WHERE term LIKE 'harbour%'")))[0].n).toBe(0);
});

test('NotFoundError on the root handle -> needs_permission, never deletion; reconnect with a new handle', async ({ page }) => {
  await openHarness(page, srv);
  await startEngine(page);
  await page.evaluate(async () => {
    const dir = await window.__p07.tree('Gone', { 'x.txt': 'x marks', 'y.txt': 'y' });
    window.__root = await window.__p07.engine.addRoot({ source: 'handle', handle: dir });
    await window.__p07.flush();
    const top = await window.__p07.dirAt('p07');
    await top.removeEntry('Gone', { recursive: true });
    await window.__p07.engine.rescan(window.__root.id);
    await window.__p07.flush();
  });
  const st = await page.evaluate(() => window.__p07.engine.status());
  expect(st.roots[0].state).toBe('needs_permission');
  expect((await page.evaluate(() => window.__p07.q("SELECT count(*) AS n FROM files WHERE status = 'ok'")))[0].n).toBe(2);
  const r = await page.evaluate(async () => {
    const dir = await window.__p07.tree('Gone2', { 'x.txt': 'x marks', 'y.txt': 'y', 'z.txt': 'new' });
    const root = await window.__p07.engine.reconnectRoot(window.__root.id, { source: 'handle', handle: dir });
    await window.__p07.flush();
    return { root, n: (await window.__p07.q("SELECT count(*) AS n FROM files WHERE status = 'ok'"))[0].n };
  });
  expect(r.root.id).toBe(1);
  expect(r.n).toBe(3);
});

test('Reconnect without a handle (the UI path) re-picks a deleted root folder; a present folder is only re-checked (§7.6, §10.5)', async ({ page }) => {
  await openHarness(page, srv);
  await startEngine(page);
  const r = await page.evaluate(async () => {
    const p = window.__p07;
    const dir = await p.tree('Del', { 'x.txt': 'x marks', 'y.txt': 'y' });
    const root = await p.engine.addRoot({ source: 'handle', handle: dir });
    await p.flush();
    // a folder that still exists: Reconnect does not open the picker
    let picks = 0;
    window.showDirectoryPicker = async () => { picks++; return p.tree('Del3', { 'x.txt': 'x marks' }); };
    await p.engine.reconnectRoot(root.id);
    await p.flush();
    const picksWhilePresent = picks;
    // the folder is deleted; queryPermission still says 'granted' for its handle
    await (await p.dirAt('p07')).removeEntry('Del', { recursive: true });
    const stillGranted = await dir.queryPermission({ mode: 'read' });
    await p.engine.rescan(root.id);
    await p.flush();
    const before = (await p.engine.status()).roots[0].state;
    // the user cancels the picker: the root stays waiting, nothing is deleted
    window.showDirectoryPicker = async () => { picks++; throw new DOMException('cancelled', 'AbortError'); };
    const cancelled = await p.engine.reconnectRoot(root.id);
    // the user picks the folder again
    window.showDirectoryPicker = async () => { picks++; return p.tree('Del2', { 'x.txt': 'x marks', 'y.txt': 'y', 'z.txt': 'new' }); };
    const after = await p.engine.reconnectRoot(root.id);
    await p.flush();
    return { picksWhilePresent, stillGranted, before, cancelled: cancelled.state, picks, id: after.id,
      state: (await p.engine.status()).roots[0].state,
      ok: (await p.q("SELECT count(*) AS n FROM files WHERE status = 'ok'"))[0].n,
      ids: (await p.q("SELECT id FROM files WHERE rel_path IN ('x.txt', 'y.txt') ORDER BY id")).map((x) => x.id) };
  });
  expect(r.picksWhilePresent).toBe(0);
  expect(r.stillGranted).toBe('granted');
  expect(r.before).toBe('needs_permission');
  expect(r.cancelled).toBe('needs_permission');
  expect(r.picks).toBe(2);
  expect(r.id).toBe(1);
  expect(r.state).toBe('ok');
  expect(r.ok).toBe(3);
  expect(r.ids).toEqual([1, 2]);
});

test('overlapping handles: inside_root and same_root refused, a parent absorbs its child roots keeping ids', async ({ page }) => {
  await openHarness(page, srv);
  await startEngine(page);
  const r = await page.evaluate(async () => {
    const parent = await window.__p07.tree('Parent', { 'top.txt': 't', 'Child/c.txt': 'c', 'Child/private/p.txt': 'p', 'Child/.git/HEAD': 'x',
      'Child/.gitignore': 'data/\n*.log\n', 'Child/data/d.txt': 'd', 'Child/a.log': 'l', 'private/top.txt': 't2' });
    const child = await parent.getDirectoryHandle('Child');
    const e = window.__p07.engine;
    const c = await e.addRoot({ source: 'handle', handle: child });
    await e.setRootSettings(c.id, { exclude: ['private'], include: ['/data'] });
    await window.__p07.flush();
    const cid = (await window.__p07.q("SELECT id FROM files WHERE rel_path = 'c.txt'"))[0].id;
    let same = null;
    try { await e.addRoot({ source: 'handle', handle: child }); } catch (x) { same = { code: x.code, ...x.details }; }
    const p = await e.addRoot({ source: 'handle', handle: parent });
    await window.__p07.flush();
    let inside = null;
    try { await e.addRoot({ source: 'handle', handle: child }); } catch (x) { inside = { code: x.code, ...x.details }; }
    const rows = await window.__p07.q('SELECT id, root_id, rel_path, path FROM files ORDER BY rel_path');
    const all = (await e.status()).roots;
    return { c, p, cid, same, inside, rows, roots: all.map((x) => x.name), settings: all[0].settings };
  });
  expect(r.same).toMatchObject({ code: 'E_CONFLICT', reason: 'same_root' });
  expect(r.inside).toMatchObject({ code: 'E_CONFLICT', reason: 'inside_root', name: 'Parent' });
  expect(r.roots).toEqual(['Parent']);
  // what the child was told goes on for the child only
  expect(r.settings).toEqual({ exclude: ['Child/**/private'], namesOnly: [], include: ['Child/data'], respectGitignore: true });
  expect(r.rows).toEqual([
    { id: expect.any(Number), root_id: r.p.id, rel_path: 'Child/.gitignore', path: '/Parent/Child/.gitignore' },
    { id: r.cid, root_id: r.p.id, rel_path: 'Child/c.txt', path: '/Parent/Child/c.txt' },
    { id: expect.any(Number), root_id: r.p.id, rel_path: 'Child/data/d.txt', path: '/Parent/Child/data/d.txt' },
    { id: expect.any(Number), root_id: r.p.id, rel_path: 'private/top.txt', path: '/Parent/private/top.txt' },
    { id: expect.any(Number), root_id: r.p.id, rel_path: 'top.txt', path: '/Parent/top.txt' },
  ]);
});

test('scan stops at web.maxFiles with a notice; a root added with no slot left adds no file; removing the big root clears the notices', async ({ page }) => {
  await openHarness(page, srv);
  await startEngine(page, { constants: { web: { maxFiles: 10, warnFiles: 5 } } });
  const r = await page.evaluate(async () => {
    const t = {};
    for (let i = 0; i < 25; i++) t[`f${i}.txt`] = String(i);
    const dir = await window.__p07.tree('Big', t);
    const other = await window.__p07.tree('Big2', { 'x.txt': 'x' });
    const e = window.__p07.engine;
    const big = await e.addRoot({ source: 'handle', handle: dir });
    await window.__p07.flush();
    const n = (await window.__p07.q('SELECT count(*) AS n FROM files'))[0].n;
    const notices = (await e.status()).notices.map((x) => x.code);
    // no slot left: the second root's walk is truncated before its first file
    const second = await e.addRoot({ source: 'handle', handle: other });
    await window.__p07.flush();
    const n2 = (await window.__p07.q('SELECT count(*) AS n FROM files'))[0].n;
    const secondFiles = (await window.__p07.q('SELECT count(*) AS n FROM files WHERE root_id = ?', [second.id]))[0].n;
    await e.removeRoot(big.id);
    await window.__p07.flush();
    const after = (await e.status()).notices.map((x) => x.code);
    return { n, notices, n2, secondFiles, after };
  });
  expect(r.n).toBe(10);
  expect(r.notices).toContain('too_many_files');
  expect(r.n2).toBe(10);
  expect(r.secondFiles).toBe(0);
  expect(r.after).not.toContain('too_many_files');
  expect(r.after).not.toContain('large_folder');
});

test('snapshot roots: rows persist across a reload, tasks wait as needs_redrop, a re-drop requeues them', async ({ page }) => {
  await openHarness(page, srv);
  await startEngine(page);
  const root = await page.evaluate(async () => {
    const files = [new File(['snap one text'], 'one.txt', { type: 'text/plain', lastModified: 1000 }),
      new File(['snap two text'], 'two.txt', { type: 'text/plain', lastModified: 2000 })];
    const r = await window.__p07.engine.addRoot({ source: 'files', files, paths: ['Trip/one.txt', 'two.txt'], name: 'Holiday' });
    await window.__p07.flush();
    return r;
  });
  expect(root).toMatchObject({ kind: 'snapshot', name: 'Holiday' });
  await waitTasks(page, "SELECT count(*) FROM tasks WHERE stage = 'text' AND state = 2", 2);
  await page.evaluate(async () => {
    // pending work at the reload: pause, then force ocr for both files (prioritize include ignores applies())
    const ids = (await window.__p07.q('SELECT id FROM files')).map((r) => r.id);
    await window.__p07.engine.pause();
    await window.__p07.engine.prioritize(ids, { include: ['ocr'] });
  });
  await page.reload();
  await page.waitForFunction(() => window.__p07ready === true);
  await startEngine(page);
  const blocked = await page.evaluate(async () => {
    await window.__p07.flush();
    const st = await window.__p07.engine.status();
    const id = (await window.__p07.q("SELECT id FROM files WHERE rel_path = 'Trip/one.txt'"))[0].id;
    const d = await window.__p07.engine.getFile(id);
    await window.__p07.engine.resume();
    return { roots: st.roots.map((r) => [r.name, r.kind]), files: st.queue.coverage.files, available: d.available, reason: d.unavailableReason,
      media: await window.__p07.engine.mediaUrl(id), blocked: st.queue.blockedByReason };
  });
  expect(blocked).toMatchObject({ roots: [['Holiday', 'snapshot']], files: 2, available: false, reason: 'needs_redrop', media: null,
    blocked: { needs_redrop: 2 } });
  const r = await page.evaluate(async () => {
    const files = [new File(['snap one text'], 'one.txt', { type: 'text/plain', lastModified: 1000 }),
      new File(['snap two text CHANGED'], 'two.txt', { type: 'text/plain', lastModified: 3000 }),
      new File(['three'], 'three.txt', { type: 'text/plain', lastModified: 3000 })];
    await window.__p07.engine.reconnectRoot(1, { source: 'files', files, paths: ['Trip/one.txt', 'two.txt', 'three.txt'] });
    await window.__p07.flush();
    return window.__p07.q('SELECT rel_path, size FROM files ORDER BY rel_path');
  });
  expect(r).toEqual([{ rel_path: 'Trip/one.txt', size: 13 }, { rel_path: 'three.txt', size: 5 }, { rel_path: 'two.txt', size: 21 }]);
  await waitTasks(page, "SELECT count(*) FROM tasks WHERE stage = 'text' AND state = 2", 3);
  // one.txt (unchanged) runs its requeued ocr; two.txt changed, so its tasks were reset to meta (§7.2)
  await waitTasks(page, "SELECT count(*) FROM tasks WHERE stage = 'ocr' AND state = 2", 1);
  await waitTasks(page, "SELECT count(*) FROM tasks WHERE state = 5", 0);
});

test('tags and favorites persist across a reload; the userdata row is rewritten; settings validate', async ({ page }) => {
  await openHarness(page, srv);
  await startEngine(page);
  await page.evaluate(async () => {
    const dir = await window.__p07.tree('Docs', { 'a.txt': 'aaa', 'b.txt': 'bbbb' });
    await window.__p07.engine.addRoot({ source: 'handle', handle: dir });
    await window.__p07.flush();
    const e = window.__p07.engine;
    const a = (await window.__p07.q("SELECT id FROM files WHERE rel_path = 'a.txt'"))[0].id;
    await e.tagFiles([1, 2], ['tax 2024']);
    await e.setFavorite([a], true);
    await e.saveSearch('Taxes', 'tag:"tax 2024"');
    await e.setSettings({ 'ui.sort': 'newest' });
    await e._rpc.call('_snapshot', []);
  });
  const bad = await page.evaluate(async () => {
    const e = window.__p07.engine;
    const out = [];
    for (const f of [() => e.tagFiles([1], ['#bad']), () => e.setSettings({ 'nope': 1 }), () => e.saveSearch('Taxes', 'x'), () => e.wipeAll('yes')]) {
      try { await f(); out.push(null); } catch (x) { out.push(x.code); }
    }
    return out;
  });
  expect(bad).toEqual(['E_BAD_REQUEST', 'E_BAD_REQUEST', 'E_CONFLICT', 'E_BAD_REQUEST']);
  await page.reload();
  await page.waitForFunction(() => window.__p07ready === true);
  await startEngine(page);
  const r = await page.evaluate(async () => {
    const e = window.__p07.engine;
    const ex = await e.exportUserData();
    return { tags: await e.listTags(), saved: await e.listSaved(), settings: await e.getSettings(), ex };
  });
  expect(r.tags).toEqual([{ id: 1, name: 'tax 2024', count: 2 }]);
  expect(r.saved).toEqual([{ id: 1, name: 'Taxes', query: 'tag:"tax 2024"', pinned: true }]);
  expect(r.settings['ui.sort']).toBe('newest');
  expect(r.ex.files.map((f) => [f.relPath, f.favorite]).sort()).toEqual([['a.txt', true], ['b.txt', false]]);
  // Chromium auto backup (§10.8): the chosen file handle (here an OPFS file) is rewritten from the leader
  const backup = await page.evaluate(async () => {
    const { idbPut } = await window.__p07.mod('engine/web/fs.js');
    const dir = await window.__p07.tree('Backup', {});
    const fh = await dir.getFileHandle('Sift tags.sift.json', { create: true });
    await idbPut('backup', 'file', fh);
    const res = await window.__p07.engine._rpc.call('_writeBackup', []);
    const doc = JSON.parse(await (await fh.getFile()).text());
    return { res, format: doc.format, tags: doc.tags.map((t) => t.name) };
  });
  expect(backup).toEqual({ res: 'written', format: 'sift-userdata', tags: ['tax 2024'] });
});
