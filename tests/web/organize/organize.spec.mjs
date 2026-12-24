// P10 browser organize in Node (docs/SPEC.md §11.4–§11.8, §14.1, §14.5) over the real P07 writer/repo, the real
// journal/index schema on sqlite-wasm and an in-memory File System Access fake (case-insensitive like APFS):
// plans and conflicts, journal before files, final name journaled before move(), rename/move/trash/restore,
// undo with the post_json check, dedupe, R2 two-step moves, recovery by (size, lastModified) after a crash at every
// phase, "Restore from _Sift Trash" with an empty journal and index, emptySiftTrash, history, validation.
import { test, expect } from 'playwright/test';
import { world, planApply, mod } from './_env.mjs';

let W;
test.afterEach(() => { if (W) W.close(); W = null; });

const TXT = (s) => ({ body: s });

test('rename: plan, journal JSON before any file op, final name journaled before move(), index row moved', async () => {
  W = await world({ files: { 'notes/IMG_0001.txt': TXT('alpha'), 'notes/b.txt': TXT('beta'), 'notes/Taken.txt': TXT('x') } });
  const org = W.organizer();
  const a = W.ids('notes/IMG_0001.txt');
  const b = W.ids('notes/b.txt');
  const plan = await org.plan({ op: 'rename', items: [{ id: a, newName: 'taken.txt' }, { id: b, newName: 'b.txt' }] });
  expect(plan.title).toBe('Rename 1 file');
  expect(plan.planHash).toMatch(/^[0-9a-f]{64}$/);
  expect(plan.items).toEqual([
    { seq: 1, id: a, kind: 'rename', src: 'notes/IMG_0001.txt', dst: 'notes/taken (2).txt', displaySrc: 'Docs/notes/IMG_0001.txt', displayDst: 'Docs/notes/taken (2).txt', status: 'renamed' },
    { seq: 2, id: b, kind: 'rename', src: 'notes/b.txt', dst: null, displaySrc: 'Docs/notes/b.txt', displayDst: 'Docs/notes/b.txt', status: 'skip', reason: 'already named that' },
  ]);
  expect(plan.totals).toEqual({ count: 1, bytes: 5, skipped: 1 });
  expect(plan.rootId).toBe(W.rootId);
  expect(plan.expiresAt - Date.now() / 1000).toBeGreaterThan(1790);
  const seen = [];
  W.fs.beforeMove = async (from, to) => {
    if (from.includes('.sift-probe')) return;              // the R2 probe (Sift's own files)
    const ops = org.journal.ops(org.journal.list()[0].id);
    seen.push({ from, to, state: ops[0].state, result: ops[0].resultPath, temp: ops[0].tempPath });
  };
  const r = await org.apply(plan.planId, plan.planHash);
  expect(r.batchId).toMatch(/^[0-9A-HJKMNP-TV-Z]{26}$/);
  const res = await r._done;
  expect(res.state).toBe('done');
  // the journal copy is the first mutation of the folder
  const firstWrite = W.fs.log.findIndex((l) => l.op === 'write' && l.path === `Docs/_Sift Trash/journal/${r.batchId}.json`);
  const firstMove = W.fs.log.findIndex((l) => l.op === 'move');
  expect(firstWrite).toBeGreaterThanOrEqual(0);
  expect(firstWrite).toBeLessThan(firstMove);
  // every move() happened with the op already in 'intent' and its exact final path journaled
  expect(seen.length).toBeGreaterThan(0);
  for (const s of seen) {
    expect(s.state).toBe('intent');
    expect(s.result).toBe('notes/taken (2).txt');
    expect([s.result, s.temp].map((p) => `Docs/${p}`)).toContain(s.to);
  }
  expect(W.fs.read('Docs/notes/taken (2).txt')).toBe('alpha');
  expect(W.fs.exists('Docs/notes/IMG_0001.txt')).toBe(false);
  expect(W.fs.read('Docs/notes/Taken.txt')).toBe('x');
  const op = org.journal.ops(r.batchId)[0];
  expect(op).toMatchObject({ state: 'done', resultPath: 'notes/taken (2).txt', kind: 'rename', fileId: a });
  expect(op.post).toEqual({ size: 5, lastModified: W.fs.node('Docs/notes/taken (2).txt').lastModified });
  expect(W.row(a)).toMatchObject({ rel_path: 'notes/taken (2).txt', name: 'taken (2).txt', path: '/Docs/notes/taken (2).txt', status: 'ok' });
  const doc = JSON.parse(W.fs.read(`Docs/_Sift Trash/journal/${r.batchId}.json`));
  expect(doc).toMatchObject({ format: 'sift-journal', version: 1, root: { name: 'Docs' }, batch: { id: r.batchId, op: 'rename', state: 'done' } });
  expect(doc.ops[0]).toMatchObject({ state: 'done', resultPath: 'notes/taken (2).txt' });
  const [batch] = await org.listBatches();
  expect(batch).toEqual({ id: r.batchId, op: 'rename', state: 'done', title: 'Rename 1 file', createdAt: expect.any(Number),
    appliedAt: expect.any(Number), counts: { total: 1, done: 1, skipped: 1, failed: 0 }, undoOf: null, undoneBy: null, canUndo: true });
  const evs = W.events.filter((e) => e.type === 'batch').map((e) => e.data);
  expect(evs[evs.length - 1]).toEqual({ batchId: r.batchId, state: 'done', done: 1, total: 1, failed: 0 });
});

test('conflicts: case-insensitive NFC/NFD keys, names claimed by earlier items, case-only rename in two steps', async () => {
  const nfd = 'Cafe\u0301.txt';
  W = await world({ files: { 'a.txt': TXT('a'), 'b.txt': TXT('b'), 'c.txt': TXT('c'), [nfd]: TXT('cafe'), 'readme.TXT': TXT('r') } });
  const org = W.organizer();
  const plan = await org.plan({ op: 'rename', items: [
    { id: W.ids('a.txt'), newName: 'Caf\u00e9.txt' },          // NFC vs NFD on disk -> taken
    { id: W.ids('b.txt'), newName: 'new.txt' },
    { id: W.ids('c.txt'), newName: 'NEW.txt' },                 // claimed by the previous item
    { id: W.ids('readme.TXT'), newName: 'README.txt' },         // case-only
  ] });
  expect(plan.items.map((i) => [i.dst, i.status])).toEqual([
    ['Caf\u00e9 (2).txt', 'renamed'], ['new.txt', 'ok'], ['NEW (2).txt', 'renamed'], ['README.txt', 'ok']]);
  const { result } = await (async () => { const r = await org.apply(plan.planId, plan.planHash); return { result: await r._done }; })();
  expect(result.state).toBe('done');
  expect(W.fs.nameAt('Docs/readme.txt')).toBe('README.txt');
  expect(W.fs.read('Docs/README.txt')).toBe('r');
  expect(W.fs.read('Docs/Caf\u00e9 (2).txt')).toBe('a');
  expect(W.fs.read('Docs/NEW (2).txt')).toBe('c');
  expect(W.fs.contents('Docs').filter((c) => !c.startsWith('{'))).toEqual(['a', 'b', 'c', 'cafe', 'r'].sort());
  // case-only rename went through a temp name (two moves for that file)
  const moves = W.fs.log.filter((l) => l.op === 'move' && (l.path.includes('readme') || l.to.includes('README')));
  expect(moves.length).toBe(2);
  expect(moves[0].to).toMatch(/^Docs\/\.readme|^Docs\/\.README/i);
});

test('stale plans, wrong hash, expiry, one batch at a time, too big, validation, read-only index', async () => {
  W = await world({ files: { 'a.txt': TXT('a'), 'b.txt': TXT('b') } });
  const org = W.organizer();
  const p = await org.plan({ op: 'trash', ids: [W.ids('a.txt')] });
  await expect(org.apply(p.planId, 'f'.repeat(64))).rejects.toMatchObject({ code: 'E_PLAN_STALE' });
  await expect(org.apply('nope', p.planHash)).rejects.toMatchObject({ code: 'E_PLAN_STALE' });
  W.clock.offset = 1801;
  await expect(org.apply(p.planId, p.planHash)).rejects.toMatchObject({ code: 'E_PLAN_STALE' });
  W.clock.offset = 0;
  // one batch at a time
  let release;
  const gate = new Promise((r) => { release = r; });
  const slow = W.organizer({ fault: async (seq, phase) => { if (phase === 'before_intent') await gate; } });
  const p1 = await slow.plan({ op: 'trash', ids: [W.ids('a.txt')] });
  const p2 = await slow.plan({ op: 'trash', ids: [W.ids('b.txt')] });
  const r1 = await slow.apply(p1.planId, p1.planHash);
  await expect(slow.apply(p2.planId, p2.planHash)).rejects.toMatchObject({ code: 'E_CONFLICT', details: { reason: 'batch_running' } });
  await expect(slow.emptySiftTrash(W.rootId)).rejects.toMatchObject({ code: 'E_CONFLICT' });
  release();
  await r1._done;
  const r2 = await slow.apply(p2.planId, p2.planHash);
  expect((await r2._done).state).toBe('done');
  // too big, validation
  const many = Array.from({ length: 5001 }, (_, i) => i + 1);
  await expect(org.plan({ op: 'trash', ids: many })).rejects.toMatchObject({ code: 'E_PLAN_TOO_BIG' });
  for (const bad of [null, {}, { op: 'shred', ids: [1] }, { op: 'rename', items: [{ id: 'x', newName: 'y' }] },
    { op: 'move', ids: [1] }, { op: 'move', ids: [1], dest: { rootId: W.rootId, rel: '' }, template: '{weird}' },
    { op: 'dedupe' }, { op: 'undo' }, { op: 'move', ids: [1], dest: { rootId: W.rootId, rel: '../x' } }]) {
    await expect(org.plan(bad)).rejects.toMatchObject({ code: 'E_BAD_REQUEST' });
  }
  await expect(org.plan({ op: 'move', ids: [1], dest: { rootId: W.rootId, rel: '_Sift Trash/x' } })).rejects.toMatchObject({ code: 'E_BAD_REQUEST' });
  await expect(org.recover('nope', 'undo')).rejects.toMatchObject({ code: 'E_NOT_FOUND' });
  await expect(org.recover('x', 'explode')).rejects.toMatchObject({ code: 'E_BAD_REQUEST' });
  await expect(org.listBatches({ limit: 0 })).rejects.toMatchObject({ code: 'E_BAD_REQUEST' });
  W.ctx.readonly = true;
  await expect(org.plan({ op: 'trash', ids: [1] })).rejects.toMatchObject({ code: 'E_READONLY_INDEX' });
});

test('preflight: a file changed between plan and apply is skipped (E_FILE_CHANGED), the batch is partial', async () => {
  W = await world({ files: { 'a.txt': TXT('aaa'), 'b.txt': TXT('bbb') } });
  const org = W.organizer();
  const plan = await org.plan({ op: 'trash', ids: [W.ids('a.txt'), W.ids('b.txt')] });
  W.fs.write('Docs/a.txt', 'changed!');
  const r = await org.apply(plan.planId, plan.planHash);
  const res = await r._done;
  expect(res.state).toBe('partial');
  const ops = org.journal.ops(r.batchId);
  expect(ops.map((o) => [o.src, o.state, o.error])).toEqual([['a.txt', 'skipped', 'E_FILE_CHANGED'], ['b.txt', 'done', null]]);
  expect(W.fs.read('Docs/a.txt')).toBe('changed!');
  expect(W.fs.read(`Docs/_Sift Trash/${r.batchId}/b.txt`)).toBe('bbb');
});

test('move with {yyyy}/{mm}, suffix chosen at execution, other roots skipped, outside_root keeps user data', async () => {
  const t = Date.UTC(2024, 2, 3, 12) / 1000;
  W = await world({ files: { 'in/p1.jpg': { body: 'p1', takenAt: t }, 'in/p2.jpg': { body: 'p2', takenAt: t }, 'in/keep.txt': { body: 'k', tags: ['work'], favorite: true } } });
  const org = W.organizer();
  const p1 = W.ids('in/p1.jpg');
  const plan = await org.plan({ op: 'move', ids: [p1, W.ids('in/p2.jpg')], dest: { rootId: W.rootId, rel: 'Sorted' }, template: '{yyyy}/{mm}' });
  expect(plan.items.map((i) => i.dst)).toEqual(['Sorted/2024/03/p1.jpg', 'Sorted/2024/03/p2.jpg']);
  expect(plan.title).toBe('Move 2 files');
  // a file appears at the destination after planning: the name is decided at execution -> p1 (2).jpg
  W.fs.write('Docs/Sorted/2024/03/p1.jpg', 'intruder');
  const r = await org.apply(plan.planId, plan.planHash);
  await r._done;
  expect(W.fs.read('Docs/Sorted/2024/03/p1.jpg')).toBe('intruder');
  expect(W.fs.read('Docs/Sorted/2024/03/p1 (2).jpg')).toBe('p1');
  expect(org.journal.ops(r.batchId)[0]).toMatchObject({ state: 'done', resultPath: 'Sorted/2024/03/p1 (2).jpg' });
  expect(W.row(p1)).toMatchObject({ rel_path: 'Sorted/2024/03/p1 (2).jpg', folder: '/Docs/Sorted/2024/03' });
  // outside_root: destination excluded by the root's settings -> warning; row deleted, user data in import.pending
  W.db.run("UPDATE roots SET settings = ? WHERE id = ?", [JSON.stringify({ exclude: ['Archive'], namesOnly: [] }), W.rootId]);
  const keep = W.ids('in/keep.txt');
  const p2 = await org.plan({ op: 'move', ids: [keep], dest: { rootId: W.rootId, rel: 'Archive' } });
  expect(p2.warnings).toEqual([{ code: 'outside_root', message: expect.stringContaining("leave Sift's search"), count: 1 }]);
  const r2 = await org.apply(p2.planId, p2.planHash);
  await r2._done;
  expect(W.fs.read('Docs/Archive/keep.txt')).toBe('k');
  expect(W.row(keep)).toBeUndefined();
  const pending = W.repo.getSetting(W.db, 'import.pending', []);
  expect(pending).toEqual([expect.objectContaining({ relPath: 'Archive/keep.txt', rootName: 'Docs', tags: ['work'], favorite: true, origin: 'organize' })]);
  // a second root's files are skipped
  const other = W.db.run("INSERT INTO roots(kind, path, name, state, added_at) VALUES ('handle', NULL, 'Other', 'ok', 0)").lastId;
  const oid = await W.writer.submit((d) => W.repo.upsertFile(d, { root_id: other, rel_path: 'x.txt', path: '/Other/x.txt', name: 'x.txt', ext: 'txt', kind: 'text', size: 1, mtime: 1, status: 'ok' }));
  const p3 = await org.plan({ op: 'move', ids: [W.ids('in/p2.jpg') ?? W.ids('Sorted/2024/03/p2.jpg'), oid], dest: { rootId: W.rootId, rel: 'Sorted' } });
  expect(p3.items[1]).toMatchObject({ id: oid, status: 'skip', reason: 'in another folder: organize one folder at a time' });
});

test('trash keeps the row (status trashed) with tags; undo restores it in place; redo trashes again', async () => {
  W = await world({ files: { 'docs/report.pdf': { body: 'pdf!', tags: ['taxes'], favorite: true }, 'docs/x.txt': TXT('x') } });
  const org = W.organizer();
  const id = W.ids('docs/report.pdf');
  const { batchId, plan } = await planApply(org, { op: 'trash', ids: [id] });
  expect(plan.title).toBe('Move 1 file to Sift Trash');
  expect(plan.items[0]).toMatchObject({ kind: 'trash', dst: null, displayDst: null });
  expect(W.fs.read(`Docs/_Sift Trash/${batchId}/docs/report.pdf`)).toBe('pdf!');
  expect(W.row(id)).toMatchObject({ status: 'trashed', rel_path: `_Sift Trash/${batchId}/docs/report.pdf`, favorite: 1 });
  expect(W.tagsOf(id)).toEqual(['taxes']);
  // undo -> restore (index row back to ok with its tags)
  const undo = await org.plan({ op: 'undo', batchId });
  expect(undo.title).toBe('Undo \u201cMove 1 file to Sift Trash\u201d');
  expect(undo.items[0]).toMatchObject({ kind: 'restore', id, src: `_Sift Trash/${batchId}/docs/report.pdf`, dst: 'docs/report.pdf', displaySrc: 'Sift Trash/docs/report.pdf', status: 'ok' });
  const u = await org.apply(undo.planId, undo.planHash);
  await u._done;
  expect(W.fs.read('Docs/docs/report.pdf')).toBe('pdf!');
  expect(W.row(id)).toMatchObject({ status: 'ok', rel_path: 'docs/report.pdf' });
  expect(W.tagsOf(id)).toEqual(['taxes']);
  const list = await org.listBatches();
  expect(list.map((b) => [b.op, b.state, b.canUndo, b.undoOf, b.undoneBy])).toEqual([
    ['undo', 'done', true, batchId, null], ['trash', 'undone', false, null, u.batchId]]);
  await expect(org.plan({ op: 'undo', batchId })).rejects.toMatchObject({ code: 'E_CONFLICT', details: { reason: 'already_undone' } });
  // redo = undo of the undo
  const redo = await org.plan({ op: 'undo', batchId: u.batchId });
  expect(redo.items[0]).toMatchObject({ kind: 'trash', id, src: 'docs/report.pdf' });
  const rd = await org.apply(redo.planId, redo.planHash);
  await rd._done;
  expect(W.row(id).status).toBe('trashed');
  expect(W.fs.exists('Docs/docs/report.pdf')).toBe(false);
});

test('undo checks post_json: a file edited or replaced at result_path since is left alone', async () => {
  W = await world({ files: { 'a.txt': TXT('one'), 'b.txt': TXT('two'), 'c.txt': TXT('three') } });
  const org = W.organizer();
  const ids = ['a.txt', 'b.txt', 'c.txt'].map(W.ids);
  const { batchId } = await planApply(org, { op: 'move', ids, dest: { rootId: W.rootId, rel: 'moved' } });
  W.fs.write('Docs/moved/a.txt', 'one edited');                                    // edited (size + mtime)
  const node = W.fs.node('Docs/moved/b.txt');
  W.fs.write('Docs/moved/b.txt', 'two', { lastModified: node.lastModified + 5000 }); // replaced: same size, new mtime
  const undo = await org.plan({ op: 'undo', batchId });
  expect(undo.items.map((i) => [i.src, i.status, i.note || null])).toEqual([
    ['moved/c.txt', 'ok', null],
    ['moved/b.txt', 'skip', 'changed since, will not be undone'],
    ['moved/a.txt', 'skip', 'changed since, will not be undone']]);
  const u = await org.apply(undo.planId, undo.planHash);
  await u._done;
  expect(W.fs.read('Docs/c.txt')).toBe('three');
  expect(W.fs.read('Docs/moved/a.txt')).toBe('one edited');
  expect(W.fs.read('Docs/moved/b.txt')).toBe('two');
  expect(W.row(ids[2]).rel_path).toBe('c.txt');
});

test('dedupe: strategies, keepId, tag/star union onto the kept file, re-hash before trashing each copy', async () => {
  const H = 'h'.repeat(64);
  const G = 'g'.repeat(64);
  W = await world({ files: {
    'Downloads/a.pdf': { body: 'same', contentHash: H, lastModified: 1600000000000, tags: ['home'] },
    'docs/a.pdf': { body: 'same', contentHash: H, lastModified: 1700000000000, favorite: true },
    'old/a copy.pdf': { body: 'same', contentHash: H, lastModified: 1500000000000, tags: ['work'] },
    'x/1.txt': { body: 'dup2', contentHash: G, lastModified: 1600000000000 },
    'y/2.txt': { body: 'dup2', contentHash: G, lastModified: 1600000001000 },
  } });
  const org = W.organizer();
  const plan = async (req) => org.plan(req);
  const kept = (p) => p.items.map((i) => i.src).sort();
  expect(kept(await plan({ op: 'dedupe', strategy: 'oldest' }))).toEqual(['Downloads/a.pdf', 'docs/a.pdf', 'y/2.txt']);
  expect(kept(await plan({ op: 'dedupe', strategy: 'newest' }))).toEqual(['Downloads/a.pdf', 'old/a copy.pdf', 'x/1.txt']);
  expect(kept(await plan({ op: 'dedupe', strategy: 'notDownloads' }))).toEqual(['Downloads/a.pdf', 'docs/a.pdf', 'y/2.txt']);
  const keepId = W.ids('docs/a.pdf');
  const p = await plan({ op: 'dedupe', keepId });
  expect(p.title).toBe('Move 2 duplicates to Sift Trash');
  expect(p.items.map((i) => [i.src, i.note])).toEqual([
    ['old/a copy.pdf', 'tag work moves to the kept file'], ['Downloads/a.pdf', 'tag home moves to the kept file']]);
  // the old copy's bytes change behind Sift's back (same size and mtime): the re-hash catches it
  const n = W.fs.node('Docs/old/a copy.pdf');
  n.bytes = new TextEncoder().encode('SAME');
  const r = await org.apply(p.planId, p.planHash);
  const res = await r._done;
  expect(res.state).toBe('partial');
  expect(org.journal.ops(r.batchId).map((o) => [o.src, o.state, o.error])).toEqual([['old/a copy.pdf', 'skipped', 'E_FILE_CHANGED'], ['Downloads/a.pdf', 'done', null]]);
  expect(W.tagsOf(keepId)).toEqual(['home', 'work']);
  expect(W.row(keepId).favorite).toBe(1);
  // undo restores the copy with its own tags and leaves the union on the kept file
  const u = await org.plan({ op: 'undo', batchId: r.batchId });
  const ur = await org.apply(u.planId, u.planHash);
  await ur._done;
  expect(W.fs.read('Docs/Downloads/a.pdf')).toBe('same');
  expect(W.tagsOf(W.ids('Downloads/a.pdf'))).toEqual(['home']);
  expect(W.tagsOf(keepId)).toEqual(['home', 'work']);
});

test('E_PLAN_TOO_BIG counts the built plan: dedupe over > 5,000 copies, undo and finish plans over the limit', async () => {
  W = await world({ files: { 'a.txt': TXT('a'), 'b.txt': TXT('b'), 'c.txt': TXT('c'), 'd.txt': TXT('d') } });
  const H = 'd'.repeat(64);
  // 5,002 rows sharing one content hash (index rows only: the limit is checked before any disk access)
  await W.writer.submit((d) => {
    for (let i = 0; i < 5002; i++) {
      W.repo.upsertFile(d, { root_id: W.rootId, rel_path: `dups/${i}.bin`, path: `/Docs/dups/${i}.bin`, name: `${i}.bin`, ext: 'bin',
        kind: 'other', size: 4, mtime: 1700000000, status: 'ok', content_hash: H });
    }
  }, { urgent: true });
  const org = W.organizer();
  for (const req of [{ op: 'dedupe', strategy: 'oldest' }, { op: 'dedupe', strategy: 'notDownloads' }, { op: 'dedupe', keepId: W.ids('dups/7.bin') }]) {
    await expect(org.plan(req)).rejects.toMatchObject({ code: 'E_PLAN_TOO_BIG', details: { count: 5001, max: 5000 } });
  }
  expect(W.fs.log).toEqual([]);                                            // nothing touched the disk
  // exactly at the limit is fine (5,000 copies)
  await W.writer.submit((d) => W.repo.deleteFiles(d, [W.ids('dups/5001.bin')]), { urgent: true });
  const ok = await org.plan({ op: 'dedupe', keepId: W.ids('dups/7.bin') });
  expect(ok.totals.count + ok.totals.skipped).toBe(5000);
  await W.writer.submit((d) => W.repo.deleteFiles(d, W.db.all("SELECT id FROM files WHERE rel_path LIKE 'dups/%'").map((r) => r.id)), { urgent: true });
  // undo and finish plans: the same check on what was built (limit lowered for the test)
  const four = ['a.txt', 'b.txt', 'c.txt', 'd.txt'].map(W.ids);
  const { batchId } = await planApply(org, { op: 'move', ids: four, dest: { rootId: W.rootId, rel: 'm' } });
  const sh = W.ctx.shared;
  W.ctx.shared = { ...sh, constants: { ...sh.constants, limits: { ...sh.constants.limits, organizeMaxOps: 3 } } };
  await expect(org.plan({ op: 'undo', batchId })).rejects.toMatchObject({ code: 'E_PLAN_TOO_BIG', details: { count: 4, max: 3 } });
  W.ctx.shared = sh;
  let reached;
  const hit = new Promise((r) => { reached = r; });
  const crash = W.organizer({ fault: async (s, ph) => { if (s === 1 && ph === 'before_intent') { reached(); await new Promise(() => {}); } } });
  const p2 = await crash.plan({ op: 'move', ids: four.map((id) => id), dest: { rootId: W.rootId, rel: 'n' } });
  const r2 = await crash.apply(p2.planId, p2.planHash);
  await hit;
  crash.close();
  const again = W.organizer();
  W.ctx.shared = { ...sh, constants: { ...sh.constants, limits: { ...sh.constants.limits, organizeMaxOps: 3 } } };
  await expect(again.recover(r2.batchId, 'finish')).rejects.toMatchObject({ code: 'E_PLAN_TOO_BIG', details: { count: 4, max: 3 } });
  W.ctx.shared = sh;
  const fin = await again.recover(r2.batchId, 'finish');
  expect(fin.items).toHaveLength(4);
});

test('move to dest {path}: a root name shared by two roots picks the root of the files, or is refused', async () => {
  W = await world({ files: { 'a.txt': TXT('a') } });
  const { addRoot } = await import('../engine/_node.mjs');
  const twin = addRoot(W.db, 'Docs', 'handle');               // another root with the same name
  const org = W.organizer();
  const p = await org.plan({ op: 'move', ids: [W.ids('a.txt')], dest: { path: '/Docs/sorted' } });
  expect(p.rootId).toBe(W.rootId);
  expect(p.items[0]).toMatchObject({ dst: 'sorted/a.txt', status: 'ok' });
  // the twin holds the files → the twin is the destination (and the source root's files are "in another folder")
  await W.writer.submit((d) => W.repo.upsertFile(d, { root_id: twin, rel_path: 'z.txt', path: '/Docs/z.txt', name: 'z.txt', ext: 'txt',
    kind: 'text', size: 1, mtime: 1, status: 'ok' }), { urgent: true });
  const z = W.db.get('SELECT id FROM files WHERE root_id = ? AND rel_path = ?', [twin, 'z.txt']).id;
  await expect(org.plan({ op: 'move', ids: [z], dest: { path: '/Docs/sorted' } })).rejects.toMatchObject({ code: 'E_PERMISSION' });
  // one file in each: no way to tell → refused, never an arbitrary root
  await expect(org.plan({ op: 'move', ids: [W.ids('a.txt'), z], dest: { path: '/Docs/sorted' } }))
    .rejects.toMatchObject({ code: 'E_BAD_REQUEST', details: { reason: 'ambiguous_root' } });
  await expect(org.plan({ op: 'move', ids: [987654], dest: { path: '/Docs' } })).rejects.toMatchObject({ code: 'E_BAD_REQUEST', details: { reason: 'ambiguous_root' } });
  // a removed root does not count
  W.db.run("UPDATE roots SET state = 'removed' WHERE id = ?", [twin]);
  expect((await org.plan({ op: 'move', ids: [W.ids('a.txt'), z], dest: { path: '/Docs/s' } })).rootId).toBe(W.rootId);
});

test('R2: move() that overwrites is detected and never used directly; a name taken between probe and move gets the next suffix', async () => {
  W = await world({ files: { 'a.txt': TXT('mine'), 'dest/other.txt': TXT('o') }, fsOpts: { moveOverwrites: true } });
  const F = await mod('engine/web/organize/fsa-ops.js');
  expect(await F.probeMoveOverwrites(W.handle)).toBe(true);
  expect(W.fs.exists('Docs/_Sift Trash')).toBe(true);
  expect(Object.keys(W.fs.files('Docs/_Sift Trash'))).toEqual([]);     // probe files removed
  const org = W.organizer();
  const plan = await org.plan({ op: 'move', ids: [W.ids('a.txt')], dest: { rootId: W.rootId, rel: 'dest' } });
  expect(plan.items[0].dst).toBe('dest/a.txt');
  // race: another program creates dest/a.txt while Sift's file moves to its temp name (before the re-probe)
  W.fs.beforeMove = async (from, to) => { if (/^Docs\/dest\/\.a\.txt\.sift-/.test(to)) W.fs.write('Docs/dest/a.txt', 'theirs'); };
  const r = await org.apply(plan.planId, plan.planHash);
  await r._done;
  expect(W.fs.read('Docs/dest/a.txt')).toBe('theirs');
  expect(W.fs.read('Docs/dest/a (2).txt')).toBe('mine');
  expect(org.journal.ops(r.batchId)[0]).toMatchObject({ state: 'done', resultPath: 'dest/a (2).txt', tempPath: expect.stringMatching(/^dest\/\.a\.txt\.sift-.*\.tmp$/) });
  // a file system whose move() refuses to overwrite: probe false, one direct move
  const W2 = await world({ files: { 'z.txt': TXT('z') }, fsOpts: { moveOverwrites: false } });
  try {
    expect(await F.probeMoveOverwrites(W2.handle)).toBe(false);
    const o2 = W2.organizer();
    const { result } = await planApply(o2, { op: 'rename', items: [{ id: W2.ids('z.txt'), newName: 'y.txt' }] });
    expect(result.state).toBe('done');
    expect(W2.fs.log.filter((l) => l.op === 'move' && !l.path.includes('.sift-probe'))).toEqual([{ op: 'move', path: 'Docs/z.txt', to: 'Docs/y.txt' }]);
  } finally { W2.close(); }
  // no move() at all: the op fails, nothing is copied or deleted
  const W3 = await world({ files: { 'q.txt': TXT('q') }, fsOpts: { noMove: true } });
  try {
    const o3 = W3.organizer();
    const { result, batchId } = await planApply(o3, { op: 'trash', ids: [W3.ids('q.txt')] });
    expect(result.state).toBe('failed');
    expect(o3.journal.ops(batchId)[0]).toMatchObject({ state: 'failed', error: 'E_UNSUPPORTED' });
    expect(W3.fs.read('Docs/q.txt')).toBe('q');
  } finally { W3.close(); }
});

test('suggestNames: junk names get "YYYY-MM-DD title.ext"; good names none', async () => {
  W = await world({ files: { 'IMG_4821.jpg': TXT('img'), 'Quarterly plan.txt': TXT('q') } });
  const org = W.organizer();
  const a = W.ids('IMG_4821.jpg');
  W.db.run("UPDATE files SET smart_title = 'WiFi Password lighthouse', junk_name = 1, has_ocr = 1, best_date = ? WHERE id = ?", [Date.UTC(2024, 2, 3) / 1000, a]);
  const out = await org.suggestNames([a, W.ids('Quarterly plan.txt')]);
  expect(out).toEqual([
    { id: a, current: 'IMG_4821.jpg', suggested: '2024-03-03 WiFi Password lighthouse.jpg', reason: 'From the text in the image' },
    { id: W.ids('Quarterly plan.txt'), current: 'Quarterly plan.txt', suggested: null, reason: 'The name already describes the file' }]);
  await expect(org.suggestNames([999])).rejects.toMatchObject({ code: 'E_NOT_FOUND' });
  await expect(org.suggestNames('x')).rejects.toMatchObject({ code: 'E_BAD_REQUEST' });
});

test('a file that takes the name of a gone file keeps its own row; the gone file\'s tags wait for its content, not for the name', async () => {
  W = await world({ files: { 'Docs/report.txt': { body: 'other content', tags: ['old'] }, 'In/report.txt': { body: 'mine', tags: ['mine'] } } });
  const [gone, a] = [W.ids('Docs/report.txt'), W.ids('In/report.txt')];
  await (await W.handle.getDirectoryHandle('Docs')).removeEntry('report.txt');
  await W.writer.submit((d) => d.run("UPDATE files SET status = 'missing', missing_since = 5, quick_hash = 'q1' WHERE id = ?", [gone]));
  const { plan, result } = await planApply(W.organizer(), { op: 'move', ids: [a], dest: { rootId: W.rootId, rel: 'Docs' } });
  expect(plan.items.map((i) => [i.dst, i.status])).toEqual([['Docs/report.txt', 'ok']]);
  expect(result.state).toBe('done');
  expect(W.row(a)).toMatchObject({ rel_path: 'Docs/report.txt', status: 'ok' });
  expect(W.tagsOf(a)).toEqual(['mine']);
  expect(W.row(gone) ?? null).toBe(null);
  expect(JSON.parse(W.db.value("SELECT value FROM settings WHERE key = 'import.pending'"))).toEqual([{ relPath: null, rootName: null, size: 13,
    quickHash: 'q1', contentHash: null, tags: ['old'], favorite: false, dismissedLabels: [], origin: 'import', at: 5 }]);
});
