// Folders in the browser engine, in Node (docs/progress/V2-W4-FOLDERS-ENGINE.md): browseFolder, folderFiles, suggestDestinations,
// createFolder and the auto-sort rules, through the leader's handlers and the real organizer (preview, journal, undo, crash
// recovery) over an in-memory folder. Owner: W4-FOLDERS-ENGINE. In a real browser: folders-opfs.spec.mjs. The Mac twin is tests/py/organize/test_organize_folders.py.
import { test, expect } from 'playwright/test';
import { world, planApply, mod } from '../organize/_env.mjs';

let W;
test.afterEach(() => { if (W) W.close(); W = null; });

const OLD = 1_600_000_000_000;
const NEW = 1_790_000_000_000;

/** A world whose ctx has what the folder handlers use besides: the scan's projects, listDir, the search service. */
async function setup(o = {}) {
  W = await world(o);
  const { createSearch } = await mod('engine/web/search.js');
  const H = await mod('engine/web/handlers/folders.js');
  const O = await mod('engine/web/organize/fsa-ops.js');
  W.projects = [];
  W.ctx.fs.projects = () => W.projects;
  W.ctx.fs.listDir = async (_id, rel) => {
    const out = [];
    for await (const [name, h] of (await O.dirAt(W.handle, rel)).entries()) if (h.kind === 'directory' && name !== O.TRASH_DIR) out.push({ name, rel: rel ? `${rel}/${name}` : name });
    return out;
  };
  W.ctx.search = createSearch({ db: W.db, flow: {}, shared: W.ctx.shared, writer: W.writer });
  W.call = (method, ...args) => H.handlers[method](W.ctx, ...args);
  return W;
}
const files = () => Object.keys(W.fs.files('Docs')).filter((p) => !p.startsWith('Docs/_Sift Trash/')).map((p) => p.slice(5)).sort();
const rule = (id = 'r1', match = { kinds: ['photos'] }, rel = 'Pictures', more = {}) => ({ id, name: id, enabled: true, match, dest: { rootId: W.rootId, rel }, ...more });

// ------------------------------------------------------------------ browseFolder / folderFiles
test('browseFolder: files in and below, empty folders from the disk, code projects, no permission', async () => {
  await setup({ files: { 'top.txt': 'x', 'In/a.txt': 'a', 'In/b.txt': 'b', 'In/Taxes/2024/c.pdf': 'c', 'Week 10/x.txt': 'x', 'Week 9/y.txt': 'y', 'In/gone.txt': 'g' } });
  W.fs.dir('Docs/Empty');
  await W.writer.submit((d) => d.run("UPDATE files SET status = 'missing' WHERE rel_path = 'In/gone.txt'"));
  W.projects = [{ root: 'In/Taxes', name: 'taxes', kind: 'git' }, { root: 'Week 9', name: 'w', kind: 'node' }];
  const v = await W.call('browseFolder', W.rootId);
  expect(v).toMatchObject({ rootId: W.rootId, rel: '', name: 'Docs', exists: true, query: 'in:/Docs', files: 1, total: 6 });
  expect(v.folders.map((f) => [f.name, f.files, f.total, f.hasFolders, f.project])).toEqual([['Empty', 0, 0, null, null], ['In', 2, 3, true, null],
    ['Week 9', 1, 1, false, 'node'], ['Week 10', 1, 1, false, null]]);
  expect(await W.call('browseFolder', W.rootId, 'In/')).toEqual({ rootId: W.rootId, rel: 'In', name: 'In', exists: true, query: 'in:/Docs/In', files: 2, total: 3,
    folders: [{ name: 'Taxes', rel: 'In/Taxes', files: 0, total: 1, hasFolders: true, project: 'git' }] });
  expect(await W.call('browseFolder', W.rootId, 'Nope')).toMatchObject({ exists: false, total: 0, folders: [] });
  W.fs.perm.read = 'prompt';                                              // after a reload: the index still answers
  const p = await W.call('browseFolder', W.rootId);
  expect([p.exists, p.total, p.folders.length]).toEqual([null, 6, 3]);
  for (const [args, code] of [[[W.rootId, '../x'], 'E_BAD_REQUEST'], [[W.rootId, 5], 'E_BAD_REQUEST'], [['1'], 'E_BAD_REQUEST'], [[99], 'E_NOT_FOUND']]) {
    await expect(W.call('browseFolder', ...args)).rejects.toMatchObject({ code });
  }
});

test('the folder queries never read the whole library (query plans)', async () => {
  await setup();
  const F = await mod('engine/core/folders.js');
  const steps = ([sql, p]) => W.db.all(`EXPLAIN QUERY PLAN ${sql}`, p).map((r) => r.detail);
  for (const base of ['/L', '/L/a/b']) {
    expect(steps(F.planFolderGone(base)).filter((s) => s.includes(' f '))).toEqual(['SCAN f USING INDEX files_status']);     // partial: not 'ok'
    for (const stmt of [F.planFolderCounts(base), F.planFolderTotal(base), F.planFolderFiles(base), F.planFolderFiles(base, 'name', 100, 0, true), F.planTotals([base])]) {
      const got = steps(stmt);
      expect(got.filter((s) => s.startsWith('SCAN f')), stmt[0]).toEqual([]);
      expect(got.some((s) => s.includes('files_folder')), stmt[0]).toBe(true);
    }
  }
  for (const [signal, sql, p] of F.planSimilar({ tags: ['a'], words: ['invoice'], cats: ['photo'], exts: ['pdf'] }, [1], [1])) {
    const got = steps([sql, p]);
    expect(got, signal).not.toContain('SCAN f');
    if (signal === 'category') expect(got).toContain('SCAN c USING COVERING INDEX files_cats');
  }
});

test('folderFiles: pages, sorts, deep, limits', async () => {
  await setup({ files: { 'in/b.txt': { body: 'xxxxxxxxxx', lastModified: NEW }, 'in/A.txt': { body: 'x', lastModified: NEW + 1000 }, 'in/c.txt': { body: 'xx', lastModified: NEW + 2000 },
    'in/d.txt': { body: 'xxx', lastModified: NEW + 3000 }, 'in/sub/z.txt': 'z' } });
  const names = async (o) => (await W.call('folderFiles', W.rootId, 'in', o)).hits.map((h) => h.name);
  const p = await W.call('folderFiles', W.rootId, 'in', { limit: 3 });
  expect(p).toMatchObject({ rel: 'in', sort: 'name', total: 4, offset: 0, limit: 3 });
  expect(p.hits.map((h) => h.name)).toEqual(['A.txt', 'b.txt', 'c.txt']);
  expect(p.hits[0]).toMatchObject({ rootId: W.rootId, folder: '/Docs/in', relPath: 'in/A.txt', kind: 'text', group: 'documents', reason: null });
  expect(await names({ limit: 3, offset: 3 })).toEqual(['d.txt']);
  expect((await names({ sort: 'newest' }))[0]).toBe('d.txt');
  expect((await names({ sort: 'largest' }))[0]).toBe('b.txt');
  expect((await names({ deep: true })).length).toBe(5);
  expect(await names({ offset: 99 })).toEqual([]);
  expect((await W.call('folderFiles', W.rootId, 'in', { limit: 9999 })).limit).toBe(200);
  for (const o of [{ sort: 'size' }, { sort: 'toString' }, { limit: 0 }, { offset: -1 }, { limit: '5' }]) {
    await expect(W.call('folderFiles', W.rootId, 'in', o)).rejects.toMatchObject({ code: 'E_BAD_REQUEST' });
  }
});

// ------------------------------------------------------------------ new folder
test('createFolder: journaled, a free name on collisions, undo and redo', async () => {
  await setup({ files: { 'In/a.txt': 'a', 'Trips/x.txt': 'x', notes: 'a file without extension' } });
  const org = W.organizer();
  const r = await org.createFolder(W.rootId, 'In', '  Trips: 2026 ');
  expect(r).toMatchObject({ rootId: W.rootId, rel: 'In/Trips 2026', name: 'Trips 2026' });
  expect(W.fs.node('Docs/In/Trips 2026').type).toBe('dir');
  expect(W.events).toContainEqual({ type: 'library', data: { added: 0, changed: 0, removed: 0, folders: true } });
  expect((await org.listBatches())[0]).toMatchObject({ op: 'newFolder', title: 'New folder \u201cTrips 2026\u201d', canUndo: true, counts: { total: 1, done: 1 } });
  const u = await planApply(org, { op: 'undo', batchId: r.batchId });
  expect(u.plan.items.map((i) => [i.kind, i.src, i.dst, i.id])).toEqual([['removeFolder', 'In/Trips 2026', null, null]]);
  expect(W.fs.exists('Docs/In/Trips 2026')).toBe(false);
  await planApply(org, { op: 'undo', batchId: u.batchId });               // redo
  expect(W.fs.exists('Docs/In/Trips 2026')).toBe(true);
  expect((await org.createFolder(W.rootId, '', 'trips')).name).toBe('trips (2)');
  expect((await org.createFolder(W.rootId, null, 'notes')).name).toBe('notes (2)');
  expect((await org.createFolder(W.rootId, '', 'v1.2')).name).toBe('v1.2');
  expect((await org.createFolder(W.rootId, '', 'v1.2')).name).toBe('v1.2 (2)');
  // the name is taken between the preview and the click
  const p = await org.plan({ op: 'newFolder', dest: { rootId: W.rootId, rel: '' }, name: 'New' });
  expect(p.items[0]).toMatchObject({ kind: 'newFolder', dst: 'New', status: 'ok', displayDst: 'Docs/New' });
  W.fs.write('Docs/new/mine.txt', 'mine');
  await (await org.apply(p.planId, p.planHash))._done;
  expect(W.fs.node('Docs/New (2)').children.size).toBe(0);
  expect(W.fs.read('Docs/new/mine.txt')).toBe('mine');
});

test('changes asked for at the same moment: one starts, the others are refused and leave nothing', async () => {
  await setup({ files: { 'a.txt': 'a', 'b.txt': 'b' } });
  const org = W.organizer();
  const dirs = () => [...W.fs.node('Docs').children.values()].filter((n) => n.type === 'dir' && n.name !== '_Sift Trash').map((n) => n.name).sort();
  const outcome = async (calls) => {
    const rs = await Promise.allSettled(calls);
    for (const r of rs) if (r.status === 'rejected') expect(r.reason).toMatchObject({ code: 'E_CONFLICT', details: { reason: 'batch_running' } });
    const ok = rs.filter((r) => r.status === 'fulfilled').map((r) => r.value);
    expect(ok.length).toBe(1);
    if (ok[0]._done) await ok[0]._done;
    return ok[0];
  };
  const batches = async () => (await org.listBatches()).length;
  const make = () => org.createFolder(W.rootId, '', 'X');
  const first = await outcome([make(), make(), make()]);                   // a double click
  expect([first.rel, dirs(), await batches()]).toEqual(['X', ['X'], 1]);
  expect((await make()).rel).toBe('X (2)');                                // free again afterwards
  // the same preview confirmed twice
  const p = await org.plan({ op: 'move', ids: [W.ids('a.txt')], dest: { rootId: W.rootId, rel: 'X' } });
  await outcome([org.apply(p.planId, p.planHash), org.apply(p.planId, p.planHash)]);
  expect([files(), await batches()]).toEqual([['X/a.txt', 'b.txt'], 3]);
  await expect(org.apply(p.planId, p.planHash)).rejects.toMatchObject({ code: 'E_PLAN_STALE' });
  // callers that wait together for a finished batch to be wrapped up do not all go on together
  const p1 = await org.plan({ op: 'newFolder', dest: { rootId: W.rootId }, name: 'Y' });
  const p2 = await org.plan({ op: 'newFolder', dest: { rootId: W.rootId }, name: 'Z' });
  const p3 = await org.plan({ op: 'newFolder', dest: { rootId: W.rootId }, name: 'W' });
  const { emit } = W.ctx;
  let waiting = null;
  W.ctx.emit = (type, data) => {
    emit(type, data);
    if (type !== 'batch' || data.state === 'applying' || waiting) return;
    expect(org.applying).toBe(data.batchId);
    waiting = outcome([org.apply(p2.planId, p2.planHash), org.apply(p3.planId, p3.planHash)]);
  };
  await (await org.apply(p1.planId, p1.planHash))._done;
  await waiting;
  expect(dirs().filter((d) => d === 'Z' || d === 'W').length).toBe(1);
});

test('a change that is refused before it starts leaves the next one free', async () => {
  await setup({ files: { 'a.txt': 'a' } });
  const org = W.organizer();
  W.fs.perm.readwrite = 'prompt';
  await expect(org.createFolder(W.rootId, '', 'x')).rejects.toMatchObject({ code: 'E_PERMISSION' });
  await expect(org.emptySiftTrash(W.rootId)).rejects.toMatchObject({ code: 'E_PERMISSION' });
  expect(org.applying).toBe(null);
  W.fs.perm.readwrite = 'granted';
  expect((await org.createFolder(W.rootId, '', 'x')).rel).toBe('x');
});

test('undo of a delete never starts while the Sift Trash is being emptied', async () => {
  await setup({ files: { 'a.txt': 'a' } });
  const org = W.organizer();
  const { batchId } = await planApply(org, { op: 'trash', ids: [W.ids('a.txt')] });
  const p = await org.plan({ op: 'undo', batchId });
  const emptied = org.emptySiftTrash(W.rootId);
  await expect(org.apply(p.planId, p.planHash)).rejects.toMatchObject({ code: 'E_CONFLICT', details: { reason: 'batch_running' } });
  expect((await emptied).removed).toBe(1);
  expect(org.applying).toBe(null);
});

test('undo never removes a folder that holds something', async () => {
  await setup({ files: { 'a.txt': 'a' } });
  const org = W.organizer();
  const r = await org.createFolder(W.rootId, '', 'New');
  W.fs.write('Docs/New/mine.txt', 'mine');
  const p = await org.plan({ op: 'undo', batchId: r.batchId });
  expect(p.items[0]).toMatchObject({ status: 'skip', reason: 'not empty' });
  expect(p.totals.count).toBe(0);
  await W.fs.dir('Docs/New').removeEntry('mine.txt');
  const p2 = await org.plan({ op: 'undo', batchId: r.batchId });
  expect(p2.totals.count).toBe(1);
  W.fs.write('Docs/New/late.txt', 'late');                                // filled between the preview and the click
  await (await org.apply(p2.planId, p2.planHash))._done;
  expect(W.fs.read('Docs/New/late.txt')).toBe('late');
  expect(org.journal.batchRow(r.batchId).state).not.toBe('undone');
});

test('new folder: refusals, Windows names, no permission', async () => {
  await setup({ files: { 'a.txt': 'a' } });
  const org = W.organizer();
  for (const [rel, name, code] of [['', '...', 'E_BAD_REQUEST'], ['', '', 'E_BAD_REQUEST'], ['', null, 'E_BAD_REQUEST'], ['..', 'x', 'E_BAD_REQUEST'],
    ['nope', 'x', 'E_NOT_FOUND'], ['_Sift Trash', 'x', 'E_BAD_REQUEST']]) {
    await expect(org.createFolder(W.rootId, rel, name), `${rel}/${name}`).rejects.toMatchObject({ code });
  }
  expect(files()).toEqual(['a.txt']);
  const p = await W.organizer({ windows: true }).plan({ op: 'newFolder', dest: { rootId: W.rootId }, name: 'a<b>' });
  expect(p.items[0]).toMatchObject({ dst: 'ab', changedForWindows: true });
  expect(p.warnings.map((w) => w.code)).toEqual(['windows_names']);
  W.fs.perm.readwrite = 'prompt';
  await expect(org.createFolder(W.rootId, '', 'x')).rejects.toMatchObject({ code: 'E_PERMISSION' });
});

for (const undo of [false, true]) {
  for (const phase of ['before_intent', 'after_intent', 'after_op', 'after_done']) {
    test(`crash ${undo ? 'undoing' : 'making'} a folder ${phase}: finish and undo end right`, async () => {
      await setup({ files: { 'a.txt': 'a' } });
      let req = { op: 'newFolder', dest: { rootId: W.rootId, rel: '' }, name: 'New' };
      if (undo) req = { op: 'undo', batchId: (await W.organizer().createFolder(W.rootId, '', 'New')).batchId };
      let reached;
      const hit = new Promise((r) => { reached = r; });
      const dead = W.organizer({ fault: async (_s, ph) => { if (ph === phase) { reached(); await new Promise(() => {}); } } });
      const p = await dead.plan(req);
      const { batchId } = await dead.apply(p.planId, p.planHash);
      await hit;
      dead.close();
      const org = W.organizer();
      await org.start();
      await org.tick();
      expect(org.journal.ops(batchId)[0].state).toBe(phase === 'before_intent' || phase === 'after_intent' ? 'pending' : 'done');
      if (org.journal.ops(batchId)[0].state === 'done') await org.recover(batchId, 'leave');       // nothing is left to finish
      else { const fin = await org.recover(batchId, 'finish'); await (await org.apply(fin.planId, fin.planHash))._done; }
      expect(W.fs.exists('Docs/New')).toBe(!undo);
      expect(W.fs.exists('Docs/New (2)')).toBe(false);
      await planApply(org, { op: 'undo', batchId });
      expect(W.fs.exists('Docs/New')).toBe(undo);
      expect(files()).toEqual(['a.txt']);
    });
  }
}

test('undo and the next change right when a batch says it is done wait for it; one that still runs is refused', async () => {
  await setup({ files: { 'a.txt': 'a', 'b.txt': 'b' } });
  const org = W.organizer();
  const next = await org.plan({ op: 'rename', items: [{ id: W.ids('b.txt'), newName: 'b2.txt' }] });
  const emit = W.ctx.emit;
  const got = [];
  W.ctx.emit = (type, data) => {
    emit(type, data);
    if (type !== 'batch' || data.state === 'applying' || got.length) return;
    const undo = org.plan({ op: 'undo', batchId: data.batchId });
    got.push(org.applying, undo, undo.then(() => org.apply(next.planId, next.planHash)));
  };
  const p = await org.plan({ op: 'move', ids: [W.ids('a.txt')], dest: { rootId: W.rootId, rel: 'x' } });
  const r = await org.apply(p.planId, p.planHash);
  await expect(org.plan({ op: 'undo', batchId: r.batchId })).rejects.toMatchObject({ code: 'E_CONFLICT', details: { reason: 'batch_running' } });
  await r._done;
  expect(got[0]).toBe(r.batchId);                                         // it was still wrapping up when asked
  expect((await got[1]).totals.count).toBe(1);
  await (await got[2])._done;
  expect(files()).toEqual(['b2.txt', 'x/a.txt']);
});

test('undo of a move removes the folders Sift made for it, and only those', async () => {
  await setup({ files: { 'a.txt': 'a', 'b.txt': 'b' } });
  W.fs.dir('Docs/there');
  const org = W.organizer();
  const m = await planApply(org, { op: 'move', ids: [W.ids('a.txt'), W.ids('b.txt')], dest: { rootId: W.rootId, rel: 'there/x/y' } });
  await planApply(org, { op: 'undo', batchId: m.batchId });
  expect(files()).toEqual(['a.txt', 'b.txt']);
  expect([W.fs.exists('Docs/there/x'), W.fs.exists('Docs/there')]).toEqual([false, true]);
  const m2 = await planApply(org, { op: 'move', ids: [W.ids('a.txt')], dest: { rootId: W.rootId, rel: 'there/x' } });
  W.fs.write('Docs/there/x/mine.txt', 'mine');
  await planApply(org, { op: 'undo', batchId: m2.batchId });
  expect(files()).toEqual(['a.txt', 'b.txt', 'there/x/mine.txt']);
});

// ------------------------------------------------------------------ suggested destinations
test('suggestDestinations: where similar files are, never in a code project or the same folder', async () => {
  const f = {};
  for (let i = 0; i < 6; i++) Object.assign(f, { [`In/Taxes/2024-${i}.pdf`]: { body: `${i}`, tags: ['Taxes'] }, [`Pictures/p${i}.jpg`]: `${i}`, [`code/app/doc${i}.pdf`]: `${i}` });
  await setup({ files: { ...f, 'Downloads/new.pdf': { body: 'n', tags: ['Taxes'] }, 'Downloads/other.pdf': 'o' } });
  W.projects = [{ root: 'code/app', name: 'app', kind: 'node' }];
  const id = W.ids('Downloads/new.pdf');
  const out = await W.call('suggestDestinations', [id]);
  expect(out.map((d) => d.rel)).toEqual(['In/Taxes']);
  expect(out[0]).toMatchObject({ rootId: W.rootId, name: 'Taxes', files: 6, count: 6, why: 'tag', reason: '6 files tagged \u201cTaxes\u201d here' });
  await planApply(W.organizer(), { op: 'move', ids: [id], dest: { rootId: out[0].rootId, rel: out[0].rel } });
  expect(W.fs.exists('Docs/In/Taxes/new.pdf')).toBe(true);
  // the folder was deleted outside Sift and the index does not know yet: a move would make it again
  const next = W.ids('Downloads/other.pdf');
  await W.writer.submit((d) => W.repo.tagFiles(d, [next], ['Taxes']));
  expect((await W.call('suggestDestinations', [next])).map((d) => d.rel)).toContain('In/Taxes');
  await W.fs.dir('Docs/In').removeEntry('Taxes', { recursive: true });
  expect((await W.call('suggestDestinations', [next])).map((d) => d.rel)).not.toContain('In/Taxes');
  W.fs.perm.read = 'prompt';                                              // Sift may not look: what the index knows
  expect((await W.call('suggestDestinations', [next])).map((d) => d.rel)).toContain('In/Taxes');
  expect(await W.call('suggestDestinations', [])).toEqual([]);
  expect(await W.call('suggestDestinations', [999])).toEqual([]);
  await expect(W.call('suggestDestinations', ['1'])).rejects.toMatchObject({ code: 'E_BAD_REQUEST' });
});

// ------------------------------------------------------------------ auto-sort rules
test('the rules setting is validated', async () => {
  await setup();
  const S = await mod('engine/web/storage.js');
  expect(S.settingsDefaults()['organize.rules']).toEqual([]);
  S.validateSettings({ 'organize.rules': [rule()] });
  for (const bad of [[{}], [rule(), rule()], [rule('a', { kinds: ['photos'] }, '')], [rule('a', { kinds: ['x'] })], null]) {
    expect(() => S.validateSettings({ 'organize.rules': bad })).toThrow();
  }
});

test('sort: only a plan until it is applied; collisions, a second run, undo', async () => {
  await setup({ files: { 'Downloads/a.jpg': { body: 'a', lastModified: OLD }, 'Downloads/x/a.jpg': { body: 'b', lastModified: NEW }, 'Pictures/A.jpg': 'already',
    'Pictures/Rome/r.jpg': 'kept where the user put it', 'Downloads/t.txt': 't' } });
  const start = files();
  const contents = W.fs.contents('Docs');
  W.settings['organize.rules'] = [rule('photos'), rule('off', { kinds: ['documents'] }, 'Papers', { enabled: false })];
  const org = W.organizer();
  const p = await org.plan({ op: 'sort' });
  expect(files()).toEqual(start);
  expect(p).toMatchObject({ op: 'sort', title: 'Sort 2 files', totals: { count: 2 }, warnings: [], rootId: W.rootId });
  expect(p.items.map((i) => [i.src, i.kind, i.rule, i.dst])).toEqual([['Downloads/a.jpg', 'move', 'photos', 'Pictures/a (2).jpg'], ['Downloads/x/a.jpg', 'move', 'photos', 'Pictures/a (3).jpg']]);
  const r = await org.apply(p.planId, p.planHash);
  await r._done;
  expect(files()).toEqual(['Downloads/t.txt', 'Pictures/A.jpg', 'Pictures/Rome/r.jpg', 'Pictures/a (2).jpg', 'Pictures/a (3).jpg']);
  expect((await org.plan({ op: 'sort' })).totals.count).toBe(0);
  await planApply(org, { op: 'undo', batchId: r.batchId });
  expect(files()).toEqual(start);
  expect(W.fs.contents('Docs').filter((c) => !c.includes('sift-journal'))).toEqual(contents);
  expect((await org.plan({ op: 'sort', ruleIds: ['off'] })).totals.count).toBe(1);
  expect((await org.plan({ op: 'sort', ruleIds: [] })).items).toEqual([]);
});

test('sort by tag, age and year: the first rule decides', async () => {
  await setup({ files: { 'in/a.txt': { body: 'a', lastModified: OLD, tags: ['Work'] }, 'in/b.txt': { body: 'b', lastModified: Date.now(), tags: ['Work'] }, 'in/c.txt': { body: 'c', lastModified: OLD } } });
  const org = W.organizer();
  const rules = [rule('tag', { tags: ['work'], olderThanDays: 30 }, 'Archive/Work'), rule('old', { olderThanDays: 30 }, 'Archive', { template: '{yyyy}/{mm}' })];
  const { plan, batchId } = await planApply(org, { op: 'sort', rules });
  expect(plan.items.map((i) => i.rule)).toEqual(['tag', 'old']);
  expect(files()).toEqual(['Archive/2020/09/c.txt', 'Archive/Work/a.txt', 'in/b.txt']);
  await planApply(org, { op: 'undo', batchId });
  expect(files()).toEqual(['in/a.txt', 'in/b.txt', 'in/c.txt']);
  expect(W.fs.exists('Docs/Archive')).toBe(false);
});

test('sort leaves code projects and private files alone, and says which rules were left out', async () => {
  await setup({ files: { 'code/app/img/logo.png': 'l', 'code/app/src/x.py': 'x', 'secret.png': { body: 's', sensitivity: 1 }, 'code/shot.png': 'o' } });
  W.projects = [{ root: 'code/app', name: 'App', kind: 'node' }];
  const org = W.organizer();
  const src = async (r) => (await org.plan({ op: 'sort', rules: [r] })).items.map((i) => i.src);
  expect(await src(rule('a', { kinds: ['photos', 'code'] }))).toEqual(['code/shot.png']);
  expect(await src(rule('a', { project: 'app' }, 'App files'))).toEqual(['code/app/img/logo.png']);
  const warned = async (...rules) => { const p = await org.plan({ op: 'sort', rules }); return [p.totals.count, ...p.warnings.map((w) => [w.code, w.count])]; };
  const other = W.db.get("INSERT INTO roots(kind, name, added_at) VALUES ('handle', 'Other', 0) RETURNING id").id;
  expect(await warned({ ...rule('a'), dest: { rootId: 99, rel: 'x' } })).toEqual([0, ['sort_folder_gone', 1]]);
  expect(await warned({ ...rule('a'), from: { rootId: other, rel: '' } })).toEqual([0, ['sort_other_folder', 1]]);
  W.projects = null;                                                      // never scanned: Sift can't tell the projects
  expect(await warned(rule())).toEqual([0, ['sort_not_ready', 1]]);
  for (const b of [{ rules: [{}] }, { rules: 'x' }, { rules: [rule(), rule()] }, { ruleIds: 'r1' }]) {
    await expect(org.plan({ op: 'sort', ...b })).rejects.toMatchObject({ code: 'E_BAD_REQUEST' });
  }
});
