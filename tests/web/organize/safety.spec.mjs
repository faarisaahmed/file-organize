// Review findings S1-S3 (browser organize safety, docs/SPEC.md §11.6-§11.8) in Node over the FakeFs:
//   S1: the two-step move (src -> temp -> final) rolls the file back to src when the final step fails; when even
//       that fails the op stays 'intent' / 'at_temp' (never 'failed' with the file hidden at its temp name) and the
//       batch stays interrupted, so finish / undo / leave still find it;
//   S2: "Leave as is" never makes an unjournaled temp name, and a crash between its moves is recoverable;
//   S3: the journal copy in `_Sift Trash/journal/` carries no Sift tags, star or other-root paths of dedupe ops.
import { test, expect } from 'playwright/test';
import { world, planApply, mod } from './_env.mjs';
import { FakeFs } from './_fakefs.mjs';

let W;
test.afterEach(() => { if (W) W.close(); W = null; });

const locked = () => new DOMException('locked', 'NoModificationAllowedError');
const tmpFiles = (fs) => Object.keys(fs.files('Docs')).filter((p) => p.includes('.sift-'));
const hang = () => new Promise(() => {});

test('S1 moveNoOverwrite: a failing final step moves the file back from its temp name to src', async () => {
  const F = await mod('engine/web/organize/fsa-ops.js');
  const fs = new FakeFs({ moveOverwrites: true });
  fs.write('Docs/docs/a.txt', 'alpha');
  const root = fs.dir('Docs');
  fs.beforeMove = async (from) => { if (from.includes('.sift-')) { fs.beforeMove = null; throw locked(); } };
  await expect(F.moveNoOverwrite(root, 'docs/a.txt', 'docs', 'b.txt', { overwrites: true, temp: '.b.txt.sift-X-1.tmp' }))
    .rejects.toMatchObject({ code: 'E_PERMISSION' });
  expect(fs.files('Docs')).toEqual({ 'Docs/docs/a.txt': 'alpha' });

  // the final name is taken after step 1 and no other name is allowed (nextName gives up): rolled back too
  fs.beforeMove = async (from, to) => { if (to.includes('.sift-')) fs.write('Docs/docs/b.txt', 'intruder'); };
  await expect(F.moveNoOverwrite(root, 'docs/a.txt', 'docs', 'b.txt', { overwrites: true, temp: '.b.txt.sift-X-2.tmp', onConflict: async () => null }))
    .rejects.toMatchObject({ code: 'E_CONFLICT' });
  fs.beforeMove = null;
  expect(fs.files('Docs')).toEqual({ 'Docs/docs/a.txt': 'alpha', 'Docs/docs/b.txt': 'intruder' });

  // cross-folder move: the file goes back to its source folder
  fs.write('Docs/in/c.txt', 'cee');
  fs.beforeMove = async (from) => { if (from.includes('.sift-')) { fs.beforeMove = null; throw new DOMException('gone', 'NotFoundError'); } };
  await expect(F.moveNoOverwrite(root, 'in/c.txt', 'out', 'c.txt', { overwrites: true, temp: '.c.txt.sift-X-3.tmp' }))
    .rejects.toMatchObject({ code: 'E_NOT_FOUND' });
  expect(fs.read('Docs/in/c.txt')).toBe('cee');
  expect(tmpFiles(fs)).toEqual([]);
});

test('S1 moveNoOverwrite: when the rollback fails too, the error says the file is at its temp name', async () => {
  const F = await mod('engine/web/organize/fsa-ops.js');
  const fs = new FakeFs({ moveOverwrites: true });
  fs.write('Docs/docs/a.txt', 'alpha');
  const root = fs.dir('Docs');
  fs.beforeMove = async (from) => { if (from.includes('.sift-')) throw locked(); };
  const e = await F.moveNoOverwrite(root, 'docs/a.txt', 'docs', 'b.txt', { overwrites: true, temp: '.b.txt.sift-X-1.tmp' }).catch((x) => x);
  expect(e).toMatchObject({ code: 'E_PERMISSION', details: { atTemp: true, temp: 'docs/.b.txt.sift-X-1.tmp' } });
  expect(fs.files('Docs')).toEqual({ 'Docs/docs/.b.txt.sift-X-1.tmp': 'alpha' });
});

test('S1 apply: the final step of a two-step rename fails -> file back at src, op failed, nothing hidden', async () => {
  W = await world({ files: { 'docs/a.txt': 'alpha', 'docs/c.txt': 'cee' }, fsOpts: { moveOverwrites: true } });
  const org = W.organizer();
  W.fs.beforeMove = async (from) => { if (from.startsWith('Docs/docs/.b.txt.sift-')) { W.fs.beforeMove = null; throw locked(); } };
  const { batchId, result } = await planApply(org, { op: 'rename', items: [{ id: W.ids('docs/a.txt'), newName: 'b.txt' }, { id: W.ids('docs/c.txt'), newName: 'd.txt' }] });
  expect(result.state).toBe('failed');
  expect(org.journal.ops(batchId).map((o) => [o.state, o.error])).toEqual([['failed', 'E_PERMISSION'], ['skipped', 'E_PERMISSION']]);
  expect(W.fs.read('Docs/docs/a.txt')).toBe('alpha');
  expect(tmpFiles(W.fs)).toEqual([]);
});

for (const action of ['leave', 'finish', 'undo']) {
  test(`S1 apply: final step AND rollback fail -> op stays at_temp, batch interrupted, ${action} recovers the file`, async () => {
    W = await world({ files: { 'in/one.txt': 'one', 'in/two.txt': 'two!', 'in/three.txt': 'three' }, fsOpts: { moveOverwrites: true } });
    const org = W.organizer();
    const ids = ['in/one.txt', 'in/two.txt', 'in/three.txt'].map(W.ids);
    // the second file is locked once it sits at its temp name (step 2 and the rollback both fail)
    let lockedNow = true;
    W.fs.beforeMove = async (from) => { if (lockedNow && /\/\.two\.txt\.sift-/.test(from)) throw locked(); };
    const { batchId, result } = await planApply(org, { op: 'move', ids, dest: { rootId: W.rootId, rel: 'dest' } });
    const ops = org.journal.ops(batchId);
    expect(ops.map((o) => [o.state, o.error])).toEqual([['done', null], ['intent', 'at_temp'], ['skipped', 'E_PERMISSION']]);
    expect(W.fs.read(`Docs/${ops[1].tempPath}`)).toBe('two!');
    expect(ops[1].tempPath).toMatch(/^dest\/\.two\.txt\.sift-/);
    // still discoverable: the batch is interrupted (not partial/failed) and the recovery notice is up
    expect(result.state).toBe('partial');
    expect(org.journal.batchRow(batchId).state).toBe('applying');
    expect(W.notices.get(`organize_interrupted:${batchId}`)).toMatchObject({ code: 'organize_interrupted', data: { batchId } });
    const doc = JSON.parse(W.fs.read(`Docs/_Sift Trash/journal/${batchId}.json`));
    expect(doc.ops[1]).toMatchObject({ state: 'intent', error: 'at_temp', tempPath: ops[1].tempPath });
    lockedNow = false;
    // a restart still finds it at its temp name
    const org2 = W.organizer();
    await org2.start();
    await org2.tick();
    expect(org2.journal.ops(batchId)[1]).toMatchObject({ state: 'intent', error: 'at_temp' });
    if (action === 'leave') {
      await org2.recover(batchId, 'leave');
      expect(W.fs.read('Docs/in/two.txt')).toBe('two!');
      expect(org2.journal.ops(batchId)[1]).toMatchObject({ state: 'skipped', error: 'left' });
    } else if (action === 'finish') {
      const fin = await org2.recover(batchId, 'finish');
      // seq 3 was skipped when E_PERMISSION stopped the batch; only the file at its temp name is left to finish
      expect(fin.items.map((i) => [i.seq, i.dst])).toEqual([[2, 'dest/two.txt']]);
      const fr = await org2.apply(fin.planId, fin.planHash);
      expect((await fr._done).state).toBe('partial');
      expect(org2.journal.batchRow(batchId).state).toBe('partial');
      expect(W.fs.read('Docs/dest/two.txt')).toBe('two!');
      expect(W.fs.read('Docs/in/three.txt')).toBe('three');
    } else {
      const u = await org2.recover(batchId, 'undo');
      const ur = await org2.apply(u.planId, u.planHash);
      await ur._done;
      expect(W.fs.read('Docs/in/one.txt')).toBe('one');
      expect(W.fs.read('Docs/in/two.txt')).toBe('two!');
    }
    expect(tmpFiles(W.fs)).toEqual([]);
  });
}

test('S1 finish from a temp name: a failing final step keeps the op at_temp (not failed)', async () => {
  W = await world({ files: { 'a.txt': 'aa', 'b.txt': 'bb' }, fsOpts: { moveOverwrites: true } });
  const ids = [W.ids('a.txt'), W.ids('b.txt')];
  // crash with b.txt at its temp name
  const org = W.organizer();
  W.fs.beforeMove = async (from) => { if (from.startsWith('Docs/.b.txt.sift-') || from.startsWith('Docs/.B1.txt.sift-')) await hang(); };
  const plan = await org.plan({ op: 'rename', items: [{ id: ids[0], newName: 'A1.txt' }, { id: ids[1], newName: 'B1.txt' }] });
  const r = await org.apply(plan.planId, plan.planHash);
  for (let i = 0; i < 100 && !tmpFiles(W.fs).length; i++) await new Promise((res) => setTimeout(res, 5));
  org.close();
  W.fs.beforeMove = null;
  const org2 = W.organizer();
  await org2.start();
  await org2.tick();
  const op = org2.journal.ops(r.batchId)[1];
  expect(op).toMatchObject({ state: 'intent', error: 'at_temp' });
  W.fs.beforeMove = async (from) => { if (from.includes('.sift-')) throw locked(); };
  const fin = await org2.recover(r.batchId, 'finish');
  const fr = await org2.apply(fin.planId, fin.planHash);
  await fr._done;
  expect(org2.journal.ops(r.batchId)[1]).toMatchObject({ state: 'intent', error: 'at_temp', tempPath: op.tempPath });
  expect(org2.journal.batchRow(r.batchId).state).toBe('applying');
  expect(W.fs.read(`Docs/${op.tempPath}`)).toBe('bb');
  W.fs.beforeMove = null;
  await org2.recover(r.batchId, 'leave');
  expect(W.fs.read('Docs/b.txt')).toBe('bb');
  expect(tmpFiles(W.fs)).toEqual([]);
});

/** A move batch on an overwriting fs that died with in/two.txt at dest/.two.txt.sift-*.tmp. */
async function crashAtTemp() {
  W = await world({ files: { 'in/one.txt': 'one', 'in/two.txt': 'two!' }, fsOpts: { moveOverwrites: true } });
  const org = W.organizer();
  W.fs.beforeMove = async (from) => { if (/^Docs\/dest\/\.two\.txt\.sift-/.test(from)) await hang(); };
  const plan = await org.plan({ op: 'move', ids: [W.ids('in/one.txt'), W.ids('in/two.txt')], dest: { rootId: W.rootId, rel: 'dest' } });
  const r = await org.apply(plan.planId, plan.planHash);
  for (let i = 0; i < 100 && !tmpFiles(W.fs).length; i++) await new Promise((res) => setTimeout(res, 5));
  org.close();
  W.fs.beforeMove = null;
  const org2 = W.organizer();
  await org2.start();
  await org2.tick();
  const op = org2.journal.ops(r.batchId)[1];
  expect(op).toMatchObject({ state: 'intent', error: 'at_temp' });
  return { batchId: r.batchId, op, org: org2 };
}

test('S2 leave: every temp name a move uses is journaled; a crash between its moves is recoverable', async () => {
  const { batchId, op, org } = await crashAtTemp();
  // the tab dies inside "Leave as is", after the file left its journaled temp name
  const moves = [];
  W.fs.beforeMove = async (from, to) => {
    if (from.includes('.sift-probe')) return;              // the R2 probe (Sift's own files)
    moves.push({ from, to, temp: org.journal.ops(batchId)[1].tempPath });
    if (moves.length === 2) await hang();
  };
  org.recover(batchId, 'leave').catch(() => {});
  for (let i = 0; i < 100 && moves.length < 2; i++) await new Promise((res) => setTimeout(res, 5));
  org.close();
  W.fs.beforeMove = null;
  // each move went from / to a path the journal named at that moment (or to the final source name)
  for (const m of moves) {
    for (const p of [m.from, m.to]) {
      if (p.includes('.sift-')) expect([op.tempPath, m.temp].map((x) => `Docs/${x}`)).toContain(p);
    }
  }
  const org2 = W.organizer();
  await org2.start();
  await org2.tick();
  const now = org2.journal.ops(batchId)[1];
  expect(now).toMatchObject({ state: 'intent', error: 'at_temp' });
  expect(W.fs.read(`Docs/${now.tempPath}`)).toBe('two!');
  await org2.recover(batchId, 'leave');
  expect(W.fs.read('Docs/in/two.txt')).toBe('two!');
  expect(tmpFiles(W.fs)).toEqual([]);
});

test('S2 leave: the file cannot go back (source name taken) -> op stays at_temp, batch interrupted, finish still works', async () => {
  const { batchId, op, org } = await crashAtTemp();
  W.fs.write('Docs/in/two.txt', 'new file by the user');
  await expect(org.recover(batchId, 'leave')).rejects.toMatchObject({ code: 'E_CONFLICT' });
  const now = org.journal.ops(batchId)[1];
  expect(now).toMatchObject({ state: 'intent', error: 'at_temp' });
  expect(W.fs.read(`Docs/${now.tempPath}`)).toBe('two!');
  expect(org.journal.batchRow(batchId).state).toBe('applying');
  expect(W.fs.read('Docs/in/two.txt')).toBe('new file by the user');
  const fin = await org.recover(batchId, 'finish');
  const fr = await org.apply(fin.planId, fin.planHash);
  await fr._done;
  expect(W.fs.read('Docs/dest/two.txt')).toBe('two!');
  expect(tmpFiles(W.fs)).toEqual([]);
  expect(op.tempPath).toMatch(/^dest\//);
});

const H = 'e'.repeat(64);
test('S3 the journal copy in the folder has no tags, star or other-root paths; the OPFS journal keeps them', async () => {
  W = await world({ files: {
    'keep/a.pdf': { body: 'same', contentHash: H, lastModified: 1500000000000 },
    'c1/a.pdf': { body: 'same', contentHash: H, lastModified: 1600000000000, tags: ['medical'] },
    'c2/a.pdf': { body: 'same', contentHash: H, lastModified: 1600000001000, tags: ['tax-2023'], favorite: true },
  } });
  const org = W.organizer();
  const { batchId } = await planApply(org, { op: 'dedupe', keepId: W.ids('keep/a.pdf') });
  const raw = W.fs.read(`Docs/_Sift Trash/journal/${batchId}.json`);
  expect(raw).not.toContain('medical');
  expect(raw).not.toContain('tax-2023');
  expect(raw).not.toContain('union');
  expect(raw).not.toContain('favorite');
  expect(raw).not.toContain(H);
  const doc = JSON.parse(raw);
  for (const o of doc.ops) expect(o.pre.keep).toEqual({ rel: 'keep/a.pdf', sameRoot: true });
  expect(org.journal.ops(batchId)[0].pre.keep.union).toEqual({ tags: ['medical', 'tax-2023'], favorite: true });

  // a kept file in another root: no location at all in the exported copy
  const J = org.journal;
  const id = '01HZZZZZZZZZZZZZZZZZZZZZZZ';
  J.insertBatch({ id, op: 'dedupe', planHash: 'x', title: 'Remove 1 duplicate', rootId: W.rootId }, [{ seq: 1, kind: 'trash', src: 'c/a.pdf',
    pre: { size: 4, mtime: 1, keep: { id: 9, rootId: 77, rel: 'Private/Health/scan.pdf', contentHash: H, union: { tags: ['medical'], favorite: true }, sameRoot: false } } }]);
  const out = J.exportDoc(id, 'Docs');
  expect(out.ops[0].pre).toEqual({ size: 4, mtime: 1, keep: { sameRoot: false } });
  expect(JSON.stringify(out)).not.toContain('Private');
  expect(J.ops(id)[0].pre.keep.rel).toBe('Private/Health/scan.pdf');
});
