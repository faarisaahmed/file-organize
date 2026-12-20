// P10 recovery in Node (docs/SPEC.md §11.8, §14.5): the executor "dies" at every phase of an op (before_intent,
// after_intent, after_op, after_done; plus inside the two-step move and with a suffix chosen at execution); a new
// organizer over the same journal/index/files resolves intents by (size, lastModified), raises
// organize_interrupted, and finish / undo / leave keep the invariants: no file lost (multiset of contents of the
// root incl. _Sift Trash unchanged), nothing overwritten, no unrelated file moved, journal states consistent, index
// rows matching the disk. Also "Restore from _Sift Trash" with an empty journal and index, emptySiftTrash, pruning.
import { test, expect } from 'playwright/test';
import { world, planApply } from './_env.mjs';

let W;
test.afterEach(() => { if (W) W.close(); W = null; });

const FILES = { 'in/one.txt': 'one', 'in/two.txt': 'two!', 'in/three.txt': 'three', 'other/bystander.txt': 'stay' };
const userFiles = (fs) => Object.entries(fs.files('Docs')).filter(([p]) => !p.startsWith('Docs/_Sift Trash/journal/')).map(([, c]) => c).sort();
const BASE = Object.values(FILES).sort();

function reqFor(kind, W) {
  const ids = ['in/one.txt', 'in/two.txt', 'in/three.txt'].map(W.ids);
  if (kind === 'rename') return { op: 'rename', items: ids.map((id, i) => ({ id, newName: `renamed-${i}.txt` })) };
  if (kind === 'move') return { op: 'move', ids, dest: { rootId: W.rootId, rel: 'dest' } };
  return { op: 'trash', ids };
}

/** Apply `req` with an organizer that never returns from `fault(seq, phase)` (the tab died there). */
async function crashRun(req, { seq = 2, phase = null, onMove = null } = {}) {
  let reached;
  const hit = new Promise((r) => { reached = r; });
  const org = W.organizer({ fault: async (s, p) => { if (phase && s === seq && p === phase) { reached(); await new Promise(() => {}); } } });
  if (onMove) W.fs.beforeMove = async (from, to) => { if (onMove(from, to)) { reached(); await new Promise(() => {}); } };
  const plan = await org.plan(req);
  const r = await org.apply(plan.planId, plan.planHash);
  await hit;
  org.close();
  W.fs.beforeMove = null;
  return { batchId: r.batchId, plan };
}

/** "Restart": a fresh organizer on the same databases and files, started like the leader does. */
async function restart() {
  const org = W.organizer();
  await org.start();
  await org.tick();
  await W.writer.flush();
  return org;
}

/** Every index row of the batch's files matches the disk. */
function rowsMatchDisk(org, batchId) {
  for (const o of org.journal.ops(batchId)) {
    if (o.fileId == null) continue;
    const row = W.row(o.fileId);
    if (!row) continue;
    const onDisk = W.fs.exists(`Docs/${row.rel_path}`);
    expect({ id: o.fileId, rel: row.rel_path, onDisk }).toEqual({ id: o.fileId, rel: row.rel_path, onDisk: true });
  }
}

const WANT = {
  rename: ['in/renamed-0.txt', 'in/renamed-1.txt', 'in/renamed-2.txt'],
  move: ['dest/one.txt', 'dest/two.txt', 'dest/three.txt'],
};

for (const kind of ['rename', 'move', 'trash']) {
  for (const phase of ['before_intent', 'after_intent', 'after_op', 'after_done']) {
    test(`crash ${kind} at seq 2 ${phase}: notice, identity resolution, finish then undo keep every file`, async () => {
      W = await world({ files: FILES });
      const { batchId } = await crashRun(reqFor(kind, W), { seq: 2, phase });
      expect(userFiles(W.fs)).toEqual(BASE);
      const org = await restart();
      const n = W.notices.get(`organize_interrupted:${batchId}`);
      const doneBefore = phase === 'after_op' || phase === 'after_done' ? 2 : 1;
      expect(n).toMatchObject({ code: 'organize_interrupted', level: 'warn', data: { batchId, done: doneBefore, total: 3 } });
      expect(n.actions.map((a) => [a.method, a.args])).toEqual([['recoverBatch', [batchId, 'undo']], ['recoverBatch', [batchId, 'finish']], ['recoverBatch', [batchId, 'leave']]]);
      const states = org.journal.ops(batchId).map((o) => o.state);
      expect(states).toEqual(doneBefore === 2 ? ['done', 'done', 'pending'] : ['done', 'pending', 'pending']);
      rowsMatchDisk(org, batchId);
      // finish the remaining ops
      const fin = await org.recover(batchId, 'finish');
      expect(fin.title).toMatch(/^Finish /);
      expect(fin.items.map((i) => i.seq)).toEqual(doneBefore === 2 ? [3] : [2, 3]);
      expect(W.notices.has(`organize_interrupted:${batchId}`)).toBe(true);   // until the user applies the preview
      const fr = await org.apply(fin.planId, fin.planHash);
      expect(W.notices.has(`organize_interrupted:${batchId}`)).toBe(false);
      expect(fr.batchId).toBe(batchId);
      expect((await fr._done).state).toBe('done');
      expect(org.journal.ops(batchId).map((o) => o.state)).toEqual(['done', 'done', 'done']);
      expect(userFiles(W.fs)).toEqual(BASE);
      expect(W.fs.read('Docs/other/bystander.txt')).toBe('stay');
      if (kind !== 'trash') for (const [i, rel] of WANT[kind].entries()) expect(W.fs.read(`Docs/${rel}`)).toBe(['one', 'two!', 'three'][i]);
      else for (const n2 of ['one', 'two', 'three']) expect(W.fs.exists(`Docs/_Sift Trash/${batchId}/in/${n2}.txt`)).toBe(true);
      rowsMatchDisk(org, batchId);
      // and the whole batch can be undone
      const u = await org.plan({ op: 'undo', batchId });
      const ur = await org.apply(u.planId, u.planHash);
      expect((await ur._done).state).toBe('done');
      for (const [rel, c] of Object.entries(FILES)) expect(W.fs.read(`Docs/${rel}`)).toBe(c);
      expect(userFiles(W.fs)).toEqual(BASE);
      expect(org.journal.batchRow(batchId).state).toBe('undone');
    });
  }
}

test('crash then "undo": only the finished part is reversed; the batch becomes undone', async () => {
  W = await world({ files: FILES });
  const { batchId } = await crashRun(reqFor('move', W), { seq: 3, phase: 'after_op' });
  const org = await restart();
  expect(W.notices.get(`organize_interrupted:${batchId}`).data).toEqual({ batchId, done: 3, total: 3 });
  const u = await org.recover(batchId, 'undo');
  expect(u.op).toBe('undo');
  expect(u.items.map((i) => [i.src, i.dst])).toEqual([['dest/three.txt', 'in/three.txt'], ['dest/two.txt', 'in/two.txt'], ['dest/one.txt', 'in/one.txt']]);
  const ur = await org.apply(u.planId, u.planHash);
  expect(W.notices.has(`organize_interrupted:${batchId}`)).toBe(false);
  await ur._done;
  for (const [rel, c] of Object.entries(FILES)) expect(W.fs.read(`Docs/${rel}`)).toBe(c);
  expect(org.journal.batchRow(batchId).state).toBe('undone');
  rowsMatchDisk(org, ur.batchId);
});

test('crash then "leave": pending ops are skipped, the batch is partial and still undoable', async () => {
  W = await world({ files: FILES });
  const { batchId } = await crashRun(reqFor('rename', W), { seq: 2, phase: 'after_intent' });
  const org = await restart();
  expect(await org.recover(batchId, 'leave')).toBeNull();
  expect(org.journal.ops(batchId).map((o) => [o.state, o.error])).toEqual([['done', null], ['skipped', 'left'], ['skipped', 'left']]);
  const [b] = await org.listBatches();
  expect(b).toMatchObject({ id: batchId, state: 'partial', canUndo: true, counts: { total: 3, done: 1, skipped: 2, failed: 0 } });
  expect(W.notices.has(`organize_interrupted:${batchId}`)).toBe(false);
  expect(userFiles(W.fs)).toEqual(BASE);
});

test('suffix chosen at execution, crash after the op: recovery finds the file at the journaled suffixed name', async () => {
  W = await world({ files: FILES });
  let reached;
  const hit = new Promise((r) => { reached = r; });
  const org = W.organizer({ fault: async (s, p) => { if (s === 2 && p === 'after_op') { reached(); await new Promise(() => {}); } } });
  const plan = await org.plan(reqFor('move', W));
  expect(plan.items[1].dst).toBe('dest/two.txt');
  W.fs.write('Docs/dest/two.txt', 'squatter');                 // created between plan and apply
  const r = await org.apply(plan.planId, plan.planHash);
  await hit;
  org.close();
  expect(W.fs.read('Docs/dest/two (2).txt')).toBe('two!');
  const org2 = await restart();
  const ops = org2.journal.ops(r.batchId);
  expect(ops[1]).toMatchObject({ state: 'done', resultPath: 'dest/two (2).txt', post: { size: 4 } });
  const fin = await org2.recover(r.batchId, 'finish');
  const fr = await org2.apply(fin.planId, fin.planHash);
  await fr._done;
  expect(W.fs.read('Docs/dest/two.txt')).toBe('squatter');
  expect(W.fs.read('Docs/dest/three.txt')).toBe('three');
  expect(W.row(ops[1].fileId)).toMatchObject({ rel_path: 'dest/two (2).txt' });
});

test('crash inside the two-step move (file at its temp name): finish moves it to the journaled name; leave puts it back', async () => {
  for (const action of ['finish', 'leave', 'undo']) {
    W = await world({ files: { 'a.txt': 'aa', 'b.txt': 'bb' }, fsOpts: { moveOverwrites: true } });
    const ids = [W.ids('a.txt'), W.ids('b.txt')];
    const { batchId } = await crashRun({ op: 'rename', items: [{ id: ids[0], newName: 'A1.txt' }, { id: ids[1], newName: 'B1.txt' }] },
      { onMove: (from, to) => from.startsWith('Docs/.b.txt.sift-') || from.startsWith('Docs/.B1.txt.sift-') });
    const org = await restart();
    const op = org.journal.ops(batchId)[1];
    expect(op).toMatchObject({ state: 'intent', error: 'at_temp', resultPath: 'B1.txt' });
    expect(W.fs.read(`Docs/${op.tempPath}`)).toBe('bb');
    if (action === 'finish') {
      const fin = await org.recover(batchId, 'finish');
      expect(fin.items).toEqual([expect.objectContaining({ seq: 2, src: op.tempPath, dst: 'B1.txt', status: 'ok' })]);
      const fr = await org.apply(fin.planId, fin.planHash);
      await fr._done;
      expect(W.fs.read('Docs/B1.txt')).toBe('bb');
      expect(W.row(ids[1]).rel_path).toBe('B1.txt');
    } else if (action === 'leave') {
      await org.recover(batchId, 'leave');
      expect(W.fs.read('Docs/b.txt')).toBe('bb');
      expect(W.fs.exists(`Docs/${op.tempPath}`)).toBe(false);
    } else {
      const u = await org.recover(batchId, 'undo');
      expect(u.items.map((i) => [i.src, i.dst])).toEqual([[op.tempPath, 'b.txt'], ['A1.txt', 'a.txt']]);
      const ur = await org.apply(u.planId, u.planHash);
      await ur._done;
      expect(W.fs.read('Docs/a.txt')).toBe('aa');
      expect(W.fs.read('Docs/b.txt')).toBe('bb');
    }
    expect(Object.keys(W.fs.files('Docs')).filter((p) => p.includes('.sift-'))).toEqual([]);
    W.close();
    W = null;
  }
});

test('an interrupted batch on a root without read permission waits for the reconnect, then resolves', async () => {
  W = await world({ files: FILES });
  const { batchId } = await crashRun(reqFor('move', W), { seq: 2, phase: 'after_op' });
  W.fs.perm.read = 'prompt';
  W.fs.perm.readwrite = 'prompt';
  const org = await restart();
  expect(W.notices.get(`organize_interrupted:${batchId}`).data).toEqual({ batchId, done: 1, total: 3 });
  expect(org.journal.ops(batchId)[1].state).toBe('intent');
  await expect(org.recover(batchId, 'finish')).rejects.toMatchObject({ code: 'E_PERMISSION' });
  W.fs.perm.read = 'granted';
  W.fs.perm.readwrite = 'granted';
  await org.tick();
  expect(W.notices.get(`organize_interrupted:${batchId}`).data).toEqual({ batchId, done: 2, total: 3 });
});

const H = 'e'.repeat(64);
const DUPES = {
  'keep/a.pdf': { body: 'same', contentHash: H, lastModified: 1500000000000 },
  'c1/a.pdf': { body: 'same', contentHash: H, lastModified: 1600000000000, tags: ['one'] },
  'c2/a.pdf': { body: 'same', contentHash: H, lastModified: 1600000001000, tags: ['two'] },
  'c3/a.pdf': { body: 'same', contentHash: H, lastModified: 1600000002000, favorite: true },
  'other/bystander.txt': 'stay',
};
const removeFromDisk = (rel) => {
  const n = W.fs.node(rel);
  for (const [k, v] of n.parent.children) if (v === n) n.parent.children.delete(k);
};

test('crash in a dedupe batch, then finish: the remaining copies are re-hashed against the kept file; union written', async () => {
  W = await world({ files: DUPES });
  const keepId = W.ids('keep/a.pdf');
  const { batchId } = await crashRun({ op: 'dedupe', keepId }, { seq: 1, phase: 'after_done' });
  const org = await restart();
  const ops = org.journal.ops(batchId);
  expect(ops.map((o) => o.state)).toEqual(['done', 'pending', 'pending']);
  // the kept file and the union are in the journal, so a finish does not depend on the lost plan
  for (const o of ops) expect(o.pre.keep).toMatchObject({ id: keepId, rel: 'keep/a.pdf', contentHash: H, union: { tags: ['one', 'two'], favorite: true } });
  // crash between "done" and the index update: recovery fixed the row and wrote the union
  expect(W.row(ops[0].fileId).status).toBe('trashed');
  expect(W.tagsOf(keepId)).toEqual(['one', 'two']);
  expect(W.row(keepId).favorite).toBe(1);
  // the last copy's bytes change behind Sift's back (same size and lastModified): only a re-hash can see it
  const last = ops[2].src;
  W.fs.node(`Docs/${last}`).bytes = new TextEncoder().encode('SAME');
  const fin = await org.recover(batchId, 'finish');
  expect(fin.items.map((i) => [i.seq, i.status])).toEqual([[2, 'ok'], [3, 'ok']]);
  const fr = await org.apply(fin.planId, fin.planHash);
  expect((await fr._done).state).toBe('partial');
  expect(org.journal.ops(batchId).map((o) => [o.state, o.error])).toEqual([['done', null], ['done', null], ['skipped', 'E_FILE_CHANGED']]);
  expect(W.fs.read(`Docs/${last}`)).toBe('SAME');                     // the changed "copy" was not trashed
  expect(W.fs.read('Docs/keep/a.pdf')).toBe('same');
  expect(W.fs.exists(`Docs/_Sift Trash/${batchId}/${ops[1].src}`)).toBe(true);
  expect(W.tagsOf(keepId)).toEqual(['one', 'two']);
});

test('crash in a dedupe batch, kept file gone before finish: every remaining copy is skipped, nothing trashed', async () => {
  W = await world({ files: DUPES });
  const keepId = W.ids('keep/a.pdf');
  const { batchId } = await crashRun({ op: 'dedupe', keepId }, { seq: 2, phase: 'before_intent' });
  const org = await restart();
  expect(org.journal.ops(batchId).map((o) => o.state)).toEqual(['done', 'pending', 'pending']);
  removeFromDisk('Docs/keep/a.pdf');                                    // the user deleted the file Sift was keeping
  const fin = await org.recover(batchId, 'finish');
  const fr = await org.apply(fin.planId, fin.planHash);
  await fr._done;
  const ops = org.journal.ops(batchId);
  expect(ops.map((o) => [o.state, o.error])).toEqual([['done', null], ['skipped', 'E_FILE_CHANGED'], ['skipped', 'E_FILE_CHANGED']]);
  for (const o of ops.slice(1)) expect(W.fs.read(`Docs/${o.src}`)).toBe('same');
});

test('undo of a batch still "applying" resolves its intents first: a moved-but-not-done file is undone too', async () => {
  W = await world({ files: FILES });
  const { batchId } = await crashRun(reqFor('move', W), { seq: 2, phase: 'after_op' });
  // a new leader, before its 3 s tick resolved anything
  const org = W.organizer();
  expect(org.journal.ops(batchId).map((o) => o.state)).toEqual(['done', 'intent', 'pending']);
  const u = await org.plan({ op: 'undo', batchId });
  expect(u.items.map((i) => [i.src, i.dst, i.status])).toEqual([['dest/two.txt', 'in/two.txt', 'ok'], ['dest/one.txt', 'in/one.txt', 'ok']]);
  const ur = await org.apply(u.planId, u.planHash);
  await ur._done;
  for (const [rel, c] of Object.entries(FILES)) expect(W.fs.read(`Docs/${rel}`)).toBe(c);
  expect(org.journal.batchRow(batchId).state).toBe('undone');
  expect(org.journal.ops(batchId).map((o) => o.state)).toEqual(['undone', 'undone', 'skipped']);
  // no readable root: refused instead of planning without the resolution
  const { batchId: b2 } = await crashRun(reqFor('trash', W), { seq: 2, phase: 'after_op' });
  W.fs.perm.read = 'prompt';
  await expect(W.organizer().plan({ op: 'undo', batchId: b2 })).rejects.toMatchObject({ code: 'E_PERMISSION' });
});

test('import from _Sift Trash: appliedAt kept as written (null stays null); dedupe keep ids dropped, same-root path kept', async () => {
  W = await world({ files: DUPES });
  const org = W.organizer();
  const { batchId } = await planApply(org, { op: 'dedupe', keepId: W.ids('keep/a.pdf') });
  const doc = JSON.parse(W.fs.read(`Docs/_Sift Trash/journal/${batchId}.json`));
  expect(doc.ops[0].pre.keep).toMatchObject({ rel: 'keep/a.pdf', sameRoot: true });
  const fs = W.fs;
  W.close();
  W = await world({ fs, files: {}, index: false });
  const J = W.organizer().journal;
  expect(J.importDoc(doc, W.rootId)).toBe(true);
  expect(J.ops(batchId).map((o) => o.pre.keep)).toEqual(doc.ops.map((o) => ({ ...o.pre.keep, id: null, rootId: W.rootId })));
  expect(J.batchRow(batchId).applied_at).toBe(doc.batch.appliedAt);
  const ULID = '01HZZZZZZZZZZZZZZZZZZZZZZZ';
  const other = { ...doc, batch: { ...doc.batch, id: ULID, appliedAt: null },
    ops: doc.ops.map((o) => ({ ...o, pre: { ...o.pre, keep: { ...o.pre.keep, sameRoot: false } } })) };
  expect(J.importDoc(other, W.rootId)).toBe(true);
  expect(J.batchRow(ULID).applied_at).toBeNull();
  expect(J.toBatch(J.batchRow(ULID)).appliedAt).toBeNull();
  expect(J.ops(ULID)[0].pre.keep).toMatchObject({ id: null, rootId: null });
});

test('Restore from _Sift Trash with an empty journal and index (eviction): import, notice, undo by path', async () => {
  W = await world({ files: { 'a.txt': 'apple', 'sub/b.txt': 'banana', 'c.txt': 'cherry' } });
  const org = W.organizer();
  const t = await planApply(org, { op: 'trash', ids: [W.ids('a.txt'), W.ids('sub/b.txt')] });
  const rn = await planApply(org, { op: 'rename', items: [{ id: W.ids('c.txt'), newName: 'cherry.txt' }] });
  const fs = W.fs;
  W.close();
  // the browser evicted everything: new databases, the same folder; a rescan indexed what it can see
  W = await world({ fs, files: {}, index: false });
  W.files = { 'cherry.txt': {} };
  await W.indexFiles(['cherry.txt']);
  expect(await W.organizer().listBatches()).toEqual([]);
  const org2 = W.organizer();
  await org2.start();
  await org2.tick();
  const n = W.notices.get(`sift_trash_found:${W.rootId}`);
  expect(n).toMatchObject({ code: 'sift_trash_found', level: 'warn', data: { rootId: W.rootId } });
  expect(n.message).toContain('Found 2 earlier Sift changes');
  expect(n.actions[0]).toMatchObject({ method: 'recoverBatch', args: [rn.batchId, 'undo'] });
  expect(n.actions[1]).toMatchObject({ method: 'recoverBatch', args: [t.batchId, 'undo'] });
  const list = await org2.listBatches();
  expect(list.map((b) => [b.id, b.state, b.canUndo])).toEqual([[rn.batchId, 'done', true], [t.batchId, 'done', true]]);
  const u = await org2.recover(t.batchId, 'undo');
  expect(u.items.map((i) => [i.kind, i.id, i.src, i.dst, i.status])).toEqual([
    ['restore', null, `_Sift Trash/${t.batchId}/sub/b.txt`, 'sub/b.txt', 'ok'], ['restore', null, `_Sift Trash/${t.batchId}/a.txt`, 'a.txt', 'ok']]);
  const ur = await org2.apply(u.planId, u.planHash);
  await ur._done;
  expect(W.fs.read('Docs/a.txt')).toBe('apple');
  expect(W.fs.read('Docs/sub/b.txt')).toBe('banana');
  expect(W.rescans).toContain(W.rootId);               // restored files without rows come back through a rescan
  // the rename is undone by path (its row was re-created by the scan)
  const cid = W.ids('cherry.txt');
  const u2 = await org2.recover(rn.batchId, 'undo');
  expect(u2.items[0]).toMatchObject({ id: cid, src: 'cherry.txt', dst: 'c.txt' });
  const ur2 = await org2.apply(u2.planId, u2.planHash);
  await ur2._done;
  expect(W.row(cid).rel_path).toBe('c.txt');
});

test('emptySiftTrash removes batch folders only, purges trashed rows, drops undo of those trash batches', async () => {
  W = await world({ files: { 'a.txt': 'aaaa', 'b.txt': 'bb', 'c.txt': 'c' } });
  const org = W.organizer();
  const t = await planApply(org, { op: 'trash', ids: [W.ids('a.txt'), W.ids('b.txt')] });
  const aId = org.journal.ops(t.batchId)[0].fileId;
  const rn = await planApply(org, { op: 'rename', items: [{ id: W.ids('c.txt'), newName: 'd.txt' }] });
  const out = await org.emptySiftTrash(W.rootId);
  expect(out).toEqual({ removed: 2, bytes: 6 });
  expect(W.fs.exists(`Docs/_Sift Trash/${t.batchId}`)).toBe(false);
  expect(W.fs.exists(`Docs/_Sift Trash/journal/${t.batchId}.json`)).toBe(false);
  expect(W.fs.exists(`Docs/_Sift Trash/journal/${rn.batchId}.json`)).toBe(true);
  expect(W.fs.read('Docs/d.txt')).toBe('c');
  expect(W.row(aId)).toBeUndefined();
  const list = await org.listBatches();
  expect(list.find((b) => b.id === t.batchId).canUndo).toBe(false);
  expect(list.find((b) => b.id === rn.batchId).canUndo).toBe(true);
  expect(await org.emptySiftTrash(W.rootId)).toEqual({ removed: 0, bytes: 0 });
  W.fs.perm.readwrite = 'prompt';
  await expect(org.emptySiftTrash(W.rootId)).rejects.toMatchObject({ code: 'E_PERMISSION' });
  await expect(org.emptySiftTrash(999)).rejects.toMatchObject({ code: 'E_NOT_FOUND' });
});

test('history keeps history.keepDays: older batches are pruned at start with the index rows they trashed', async () => {
  W = await world({ files: { 'a.txt': 'a', 'b.txt': 'b' } });
  const org = W.organizer();
  const t = await planApply(org, { op: 'trash', ids: [W.ids('a.txt')] });
  const aId = org.journal.ops(t.batchId)[0].fileId;
  expect(W.row(aId).status).toBe('trashed');
  W.clock.offset = 91 * 86400;
  const org2 = W.organizer();
  await org2.start();
  await W.writer.flush();
  expect(org2.journal.batchRow(t.batchId)).toBeNull();
  expect(W.row(aId)).toBeUndefined();
  expect(W.fs.exists(`Docs/_Sift Trash/${t.batchId}/a.txt`)).toBe(true);   // files are never touched by pruning
  expect(await org2.listBatches()).toEqual([]);
});
