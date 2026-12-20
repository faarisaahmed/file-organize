// P10 organize robustness in Node (docs/SPEC.md §7.5, §11.4, §11.6-§11.8) over the same world as organize.spec.mjs:
// emptySiftTrash removes only `_Sift Trash/<batch>` folders Sift made; a stat that fails right after a move leaves
// an undoable op (post_json unknown -> verified by name + size); while a batch is starting no other batch-level
// operation can touch it; one unreadable file skips only its own plan item; and file hashes are streamed (a file is
// never read whole into memory) with the same result as a one-shot SHA-256.
import { test, expect } from 'playwright/test';
import { createHash } from 'node:crypto';
import { world, planApply, mod, until } from './_env.mjs';

let W;
test.afterEach(() => { if (W) W.close(); W = null; });

const unreadable = () => new DOMException('the file could not be read', 'NotReadableError');

test('emptySiftTrash removes only batch folders Sift made: user folders and unknown ids in _Sift Trash survive', async () => {
  W = await world({ files: { 'a.txt': 'aaaa', 'b.txt': 'bb' } });
  const org = W.organizer();
  const t = await planApply(org, { op: 'trash', ids: [W.ids('a.txt')] });
  // things that are not Sift's batches, inside _Sift Trash
  W.fs.write('Docs/_Sift Trash/mine/keep.txt', 'user data');
  W.fs.write('Docs/_Sift Trash/Photos 2024/p.jpg', 'jpeg');
  W.fs.write('Docs/_Sift Trash/01ARZ3NDEKTSV4RRFFQ69G5FAV/x.txt', 'ulid-like, but no journal knows it');
  W.fs.write('Docs/_Sift Trash/01arz3ndektsv4rrffq69g5fav-not/y.txt', 'not a ulid');
  W.fs.write('Docs/_Sift Trash/loose.txt', 'a loose file');
  const out = await org.emptySiftTrash(W.rootId);
  expect(out).toEqual({ removed: 1, bytes: 4 });
  expect(W.fs.exists(`Docs/_Sift Trash/${t.batchId}`)).toBe(false);
  expect(W.fs.read('Docs/_Sift Trash/mine/keep.txt')).toBe('user data');
  expect(W.fs.read('Docs/_Sift Trash/Photos 2024/p.jpg')).toBe('jpeg');
  expect(W.fs.exists('Docs/_Sift Trash/01ARZ3NDEKTSV4RRFFQ69G5FAV/x.txt')).toBe(true);
  expect(W.fs.exists('Docs/_Sift Trash/01arz3ndektsv4rrffq69g5fav-not/y.txt')).toBe(true);
  expect(W.fs.read('Docs/_Sift Trash/loose.txt')).toBe('a loose file');
  expect(W.fs.log.filter((l) => l.op === 'remove' && !l.path.includes('.sift-probe-')).map((l) => l.path).sort())
    .toEqual([`Docs/_Sift Trash/${t.batchId}`, `Docs/_Sift Trash/journal/${t.batchId}.json`].sort());
  // a batch folder known only from its journal file on disk (the browser journal was evicted) is Sift's too
  const t2 = await planApply(org, { op: 'trash', ids: [W.ids('b.txt')] });
  org.journal.prune(Date.now() / 1000 + 10 * 86400);                    // forget every batch in the browser journal
  expect(org.journal.batchRow(t2.batchId)).toBeFalsy();
  expect(W.fs.exists(`Docs/_Sift Trash/journal/${t2.batchId}.json`)).toBe(true);
  expect(await org.emptySiftTrash(W.rootId)).toEqual({ removed: 1, bytes: 2 });
  expect(W.fs.exists(`Docs/_Sift Trash/${t2.batchId}`)).toBe(false);
  expect(W.fs.read('Docs/_Sift Trash/mine/keep.txt')).toBe('user data');
  // the primitive itself refuses non-batch names whoever asks
  const F = await mod('engine/web/organize/fsa-ops.js');
  expect(await F.removeTrashFolders(W.handle, ['mine', 'journal', '../x', ''])).toEqual([]);
  expect(W.fs.exists('Docs/_Sift Trash/mine')).toBe(true);
  expect([...(await F.trashFolders(W.handle)).keys()]).toEqual(['01ARZ3NDEKTSV4RRFFQ69G5FAV']);
});

test('stat failing right after a move: retried once; then post_json is unknown and undo verifies by name + size', async () => {
  W = await world({ files: { 'a.txt': 'alpha', 'b.txt': 'beta!', 'c.txt': 'gamma' } });
  const org = W.organizer();
  // fail getFile() of a moved file `n` times right after its move
  const failAfterMove = (target, n) => {
    let left = 0;
    W.fs.beforeMove = async (from, to) => { if (to === target) left = n; };
    W.fs.onGetFile = (p) => { if (p === target && left > 0) { left--; throw unreadable(); } };
  };
  failAfterMove('Docs/moved/a.txt', 1);                                   // one failure: the retry gets it
  const ids = ['a.txt', 'b.txt', 'c.txt'].map(W.ids);
  let r = await planApply(org, { op: 'move', ids: [ids[0]], dest: { rootId: W.rootId, rel: 'moved' } });
  expect(r.result.state).toBe('done');
  expect(org.journal.ops(r.batchId)[0].post).toEqual({ size: 5, lastModified: W.fs.node('Docs/moved/a.txt').lastModified });
  failAfterMove('Docs/moved/b.txt', 99);                                  // never readable while the batch runs
  r = await planApply(org, { op: 'move', ids: [ids[1], ids[2]], dest: { rootId: W.rootId, rel: 'moved' } });
  expect(r.result.state).toBe('done');                                    // the move happened: the op is done
  const ops = org.journal.ops(r.batchId);
  expect(ops[0]).toMatchObject({ state: 'done', resultPath: 'moved/b.txt', post: { size: 5, lastModified: null, unknown: true } });
  expect(ops[1].post).toEqual({ size: 5, lastModified: W.fs.node('Docs/moved/c.txt').lastModified });
  W.fs.onGetFile = null;
  W.fs.beforeMove = null;
  // undo: the unknown-post file is accepted by name + size (not "changed since" forever)
  const u = await org.plan({ op: 'undo', batchId: r.batchId });
  expect(u.items.map((i) => [i.src, i.status])).toEqual([['moved/c.txt', 'ok'], ['moved/b.txt', 'ok']]);
  const ur = await org.apply(u.planId, u.planHash);
  expect((await ur._done).state).toBe('done');
  expect(W.fs.read('Docs/b.txt')).toBe('beta!');
  expect(W.fs.read('Docs/c.txt')).toBe('gamma');
  // ... but a file of another size at that name is still left alone
  failAfterMove('Docs/moved/b.txt', 99);
  r = await planApply(org, { op: 'move', ids: [ids[1]], dest: { rootId: W.rootId, rel: 'moved' } });
  W.fs.onGetFile = null;
  W.fs.write('Docs/moved/b.txt', 'beta! edited');
  const u2 = await org.plan({ op: 'undo', batchId: r.batchId });
  expect(u2.items.map((i) => [i.src, i.status, i.reason])).toEqual([['moved/b.txt', 'skip', 'changed since, will not be undone']]);
});

test('a batch that is starting is busy: finish plans block recover/undo/tick on that batch until it runs', async () => {
  W = await world({ files: { 'in/one.txt': 'one', 'in/two.txt': 'two!', 'in/three.txt': 'three' } });
  const ids = ['in/one.txt', 'in/two.txt', 'in/three.txt'].map(W.ids);
  // an interrupted batch: the tab "died" before op 2
  let reached;
  const hit = new Promise((r) => { reached = r; });
  const dead = W.organizer({ fault: async (s, p) => { if (s === 2 && p === 'before_intent') { reached(); await new Promise(() => {}); } } });
  const p0 = await dead.plan({ op: 'move', ids, dest: { rootId: W.rootId, rel: 'dest' } });
  const { batchId } = await dead.apply(p0.planId, p0.planHash);
  await hit;
  dead.close();
  const org = W.organizer();
  await org.start();
  await org.tick();
  await W.writer.flush();
  const fin = await org.recover(batchId, 'finish');
  // hold the finish inside startBatch (the journal copy is being written)
  let release;
  const gate = new Promise((r) => { release = r; });
  let held = false;
  W.fs.beforeWrite = async (path) => { if (path === `Docs/_Sift Trash/journal/${batchId}.json` && !held) { held = true; await gate; } };
  const applying = org.apply(fin.planId, fin.planHash);
  await until(() => held);
  expect(org.applying).toBe(batchId);                                    // the busy marker is the batch id already
  await expect(org.recover(batchId, 'undo')).rejects.toMatchObject({ code: 'E_CONFLICT', details: { reason: 'batch_running' } });
  await expect(org.recover(batchId, 'leave')).rejects.toMatchObject({ code: 'E_CONFLICT' });
  await expect(org.plan({ op: 'undo', batchId })).rejects.toMatchObject({ code: 'E_CONFLICT', details: { reason: 'batch_running' } });
  // a background tick that re-checks the root does not resolve the batch about to run
  W.notices.delete(`organize_interrupted:${batchId}`);
  W.db.run("UPDATE roots SET state = 'needs_permission' WHERE id = ?", [W.rootId]);
  await org.tick();
  W.db.run("UPDATE roots SET state = 'ok' WHERE id = ?", [W.rootId]);
  await org.tick();
  expect(W.notices.has(`organize_interrupted:${batchId}`)).toBe(false);
  expect(org.journal.ops(batchId).map((o) => o.state)).toEqual(['done', 'pending', 'pending']);
  release();
  W.fs.beforeWrite = null;
  const r = await applying;
  expect(r.batchId).toBe(batchId);
  expect((await r._done).state).toBe('done');
  expect(org.journal.ops(batchId).map((o) => o.state)).toEqual(['done', 'done', 'done']);
  expect(W.fs.read('Docs/dest/three.txt')).toBe('three');
  expect(org.journal.batchRow(batchId).state).toBe('done');
});

test('a NEW batch that is starting blocks undo/recover of any batch until its id is known', async () => {
  W = await world({ files: { 'a.txt': 'a', 'b.txt': 'b' } });
  const org = W.organizer();
  const plan = await org.plan({ op: 'trash', ids: [W.ids('a.txt'), W.ids('b.txt')] });
  let release;
  const gate = new Promise((r) => { release = r; });
  let held = null;
  W.fs.beforeWrite = async (path) => { if (!held && /_Sift Trash\/journal\/[0-9A-Z]{26}\.json$/.test(path)) { held = path; await gate; } };
  const applying = org.apply(plan.planId, plan.planHash);
  await until(() => held);
  expect(org.applying).toBe('starting');
  const newId = held.split('/').pop().replace('.json', '');
  expect(org.journal.batchRow(newId).state).toBe('applying');              // journaled, but not running yet
  await expect(org.plan({ op: 'undo', batchId: newId })).rejects.toMatchObject({ code: 'E_CONFLICT' });
  await expect(org.recover(newId, 'leave')).rejects.toMatchObject({ code: 'E_CONFLICT' });
  release();
  W.fs.beforeWrite = null;
  const r = await applying;
  expect(r.batchId).toBe(newId);
  expect((await r._done).state).toBe('done');
});

test('planning: one unreadable file (E_IO) skips only its item ("could not be read"); permission still fails the plan', async () => {
  W = await world({ files: { 'a.txt': 'a', 'locked.txt': 'l', 'c.txt': 'c' } });
  const org = W.organizer();
  W.fs.onGetFile = (p) => { if (p === 'Docs/locked.txt') throw unreadable(); };
  const plan = await org.plan({ op: 'trash', ids: ['a.txt', 'locked.txt', 'c.txt'].map(W.ids) });
  expect(plan.items.map((i) => [i.src, i.status, i.reason || null])).toEqual([
    ['a.txt', 'ok', null], ['locked.txt', 'skip', 'could not be read'], ['c.txt', 'ok', null]]);
  expect(plan.totals).toMatchObject({ count: 2, skipped: 1 });
  const r = await org.apply(plan.planId, plan.planHash);
  expect((await r._done).state).toBe('done');
  expect(W.fs.read('Docs/locked.txt')).toBe('l');
  W.fs.onGetFile = (p) => { if (p === 'Docs/locked.txt') throw new DOMException('denied', 'NotAllowedError'); };
  await expect(org.plan({ op: 'rename', items: [{ id: W.ids('locked.txt'), newName: 'x.txt' }] }))
    .rejects.toMatchObject({ code: 'E_PERMISSION', details: { reason: 'needs_permission' } });
});

test('hashing is streamed: multi-chunk files hash like one-shot SHA-256 without ever being read whole', async () => {
  const { fullHash } = await mod('engine/web/organize/executor.js');
  const H = await mod('engine/web/stages/hash.js');
  // a Blob that refuses whole-file reads (its slices are plain Blobs): only streaming can hash it
  class NoWhole extends Blob { async arrayBuffer() { throw new Error('read whole into memory'); } }
  const bytes = new Uint8Array(H.HASH_WHOLE_MAX + 3 * H.HASH_CHUNK + 12345);
  let x = 2463534242;
  for (let i = 0; i < bytes.length; i++) { x ^= x << 13; x ^= x >>> 17; x ^= x << 5; bytes[i] = x & 255; }
  const want = createHash('sha256').update(bytes).digest('hex');
  expect(await fullHash(new NoWhole([bytes]))).toBe(want);
  expect(await H.hashBlob(new NoWhole([bytes]))).toEqual({ hex: want, producer: 'js-sha256' });
  // many small chunks, and the one-read path for small files, agree with node:crypto
  const small = bytes.subarray(0, 100003);
  const wantSmall = createHash('sha256').update(small).digest('hex');
  expect((await H.hashBlob(new NoWhole([small]), { chunk: 4096, wholeMax: 0 })).hex).toBe(wantSmall);
  expect(await H.hashBlob(new Blob([small]))).toEqual({ hex: wantSmall, producer: 'subtle-sha256' });
  // the hash stage streams too
  const r = await H.stage.run({ size: bytes.length, sensitivity: 0 },
    { limits: { hashMaxBytesWeb: 268435456 }, getFile: async () => new NoWhole([bytes]), settings: {} });
  expect(r).toEqual({ files: { content_hash: want }, producer: 'js-sha256' });
  // dedupe's re-hash: two equal multi-chunk files match, a one-byte difference does not
  W = await world({ files: {}, index: false });
  const other = bytes.slice();
  other[other.length - 1] ^= 1;
  W.fs.write('Docs/keep.bin', bytes);
  W.fs.write('Docs/copy.bin', bytes.slice());
  W.fs.write('Docs/near.bin', other);
  await W.indexFiles(['keep.bin', 'copy.bin', 'near.bin']);
  const E = await mod('engine/web/organize/executor.js');
  const env = { db: W.db, roots: { handle: async () => W.handle } };
  const keep = { id: W.ids('keep.bin') };
  expect(await E.verifyDuplicate(env, W.handle, W.rootId, 'copy.bin', keep)).toBe(true);
  expect(await E.verifyDuplicate(env, W.handle, W.rootId, 'near.bin', keep)).toBe(false);
});
