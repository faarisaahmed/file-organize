// Organizing on Windows, in Node (no browser): the organizer with `windows: true` over a File System Access fake that acts
// like Chromium on a Windows disk. The same things on a real disk: tests/windows/*.spec.mjs. Owner: WINDOWS.
import { test, expect } from 'playwright/test';
import { world, planApply, mod } from './_env.mjs';

let W;
test.afterEach(() => { if (W) W.close(); W = null; });

const PREFIX = 30;                                     // C:\Users\someone\Some folder\
const winWorld = (files, o = {}) => world({ files, fsOpts: { moveOverwrites: true, windows: { prefix: PREFIX }, ...o } });
const tmpFiles = (fs) => Object.keys(fs.files('Docs')).filter((p) => p.includes('.sift-'));
const userFiles = (fs) => Object.keys(fs.files('Docs')).filter((p) => !p.includes('/journal/')).map((p) => p.slice(5)).sort();

test('rename: a name Windows refuses becomes one it takes, the preview says why, and it is what ends up on the disk', async () => {
  W = await winWorld({ 'a.txt': 'aa', 'b.txt': 'bb', 'c.txt': 'cc', 'd.txt': 'dd', 'e.txt': 'ee', 'con_.txt': 'there' });
  const org = W.organizer({ windows: true });
  const names = { 'a.txt': 'What is this?.txt', 'b.txt': 'con.txt', 'c.txt': 'Ends with a dot.', 'd.txt': 'Plain name.txt', 'e.txt': '???.txt' };
  const { plan, result } = await planApply(org, { op: 'rename', items: Object.entries(names).map(([f, newName]) => ({ id: W.ids(f), newName })) });
  expect(plan.items.map((i) => [i.dst, i.status, i.note || i.reason || null])).toEqual([
    ['What is this.txt', 'ok', 'Changed for Windows: names can\u2019t contain ?.'],
    ['con_ (2).txt', 'renamed', 'Changed for Windows: \u201ccon.txt\u201d is a name Windows keeps for itself.'],
    ['Ends with a dot', 'ok', null],
    ['Plain name.txt', 'ok', null],
    [null, 'skip', 'empty name'],
  ]);
  expect(plan.items.map((i) => Boolean(i.changedForWindows))).toEqual([true, true, false, false, false]);
  expect(plan.warnings).toContainEqual({ code: 'windows_names', count: 2, message: 'Some names were changed because Windows does not allow them. Each one says why.' });
  expect(result.state).toBe('done');
  expect(userFiles(W.fs)).toEqual(['Ends with a dot', 'Plain name.txt', 'What is this.txt', 'con_ (2).txt', 'con_.txt', 'e.txt']);
});

test('elsewhere the same names stay as they are, without a word about Windows', async () => {
  W = await world({ files: { 'a.txt': 'aa', 'b.txt': 'bb' } });
  const { plan } = await planApply(W.organizer({ windows: false }), { op: 'rename', items: [{ id: W.ids('a.txt'), newName: 'What is this?.txt' }, { id: W.ids('b.txt'), newName: 'con.txt' }] });
  expect(plan.items.map((i) => [i.dst, i.note])).toEqual([['What is this?.txt', undefined], ['con.txt', undefined]]);
  expect(plan.warnings).toEqual([]);
});

test('suggested names are valid for Windows', async () => {
  W = await winWorld({ 'IMG_0001.txt': 'aa' });
  const id = W.ids('IMG_0001.txt');
  await W.writer.submit((d) => d.run("UPDATE files SET junk_name = 1, smart_title = 'Is \"this\" it? <draft>' WHERE id = ?", [id]), { urgent: true });
  const name = async (windows) => (await W.organizer({ windows }).suggestNames([id]))[0].suggested.replace(/^\S+ /, '');
  expect(await name(true)).toBe('Is this it draft.txt');
  expect(await name(false)).toBe('Is "this" it? <draft>.txt');
  expect((await W.organizer({ windows: true }).suggestNames([id]))[0].note).toContain('modified date');
  expect((await W.organizer({ windows: false }).suggestNames([id]))[0].note).toBeUndefined();
});

test('move: a new folder gets a name Windows takes; extensions no browser can make are refused with the reason', async () => {
  W = await winWorld({ 'a.txt': 'aa', 'b.txt': 'bb', 'Taxes/x.txt': 'x' });
  const org = W.organizer({ windows: true });
  const { plan, result } = await planApply(org, { op: 'move', ids: [W.ids('a.txt')], dest: { rootId: W.rootId, rel: 'Taxes/aux/What?' } });
  expect(plan.items[0]).toMatchObject({ dst: 'Taxes/aux_/What/a.txt', changedForWindows: true });
  expect(result.state).toBe('done');
  expect(W.fs.read('Docs/Taxes/aux_/What/a.txt')).toBe('aa');
  const p = await org.plan({ op: 'rename', items: [{ id: W.ids('b.txt'), newName: 'link.LNK' }] });
  expect(p.items[0]).toMatchObject({ status: 'skip', reason: 'browsers can\u2019t make .lnk files' });
});

test('undo of a change made on a Mac: a name Windows refuses comes back as one it takes, and the preview says so', async () => {
  // the folder came over with its _Sift Trash journal (a USB drive, a synced folder)
  W = await world({ files: { 'notes/Why?.txt': 'why' } });
  const first = await planApply(W.organizer({ windows: false }), { op: 'rename', items: [{ id: W.ids('notes/Why?.txt'), newName: 'Because.txt' }] });
  W.fs.windows = { prefix: PREFIX };
  const org = W.organizer({ windows: true });
  const { plan, result } = await planApply(org, { op: 'undo', batchId: first.batchId });
  expect(plan.items[0]).toMatchObject({ dst: 'notes/Why.txt', note: 'Changed for Windows: names can\u2019t contain ?.' });
  expect(result.state).toBe('done');
  expect(userFiles(W.fs)).toEqual(['notes/Why.txt']);
});

test('long paths: the limit is measured, a name that does not fit is shortened, an impossible one is refused before anything happens', async () => {
  const deep = 'd'.repeat(80) + '/' + 'e'.repeat(90);                                  // 171 characters
  W = await winWorld({ [`${deep}/a.txt`]: 'aa', 'b.txt': 'bb', 'c.txt': 'cc' });
  const { probePathLimit } = await mod('engine/web/organize/fsa-ops.js');
  expect(await probePathLimit(W.handle)).toBe(259 - PREFIX - 1);                       // "\" between the folder and the path
  expect(W.fs.files('Docs/_Sift Trash')).toEqual({});
  const org = W.organizer({ windows: true });
  // before the first change nothing is measured: a path is trusted as far as the longest one that is there (177)
  const long = `${'A long title about lighthouses '.repeat(3)}.txt`;
  const plan = await org.plan({ op: 'rename', items: [{ id: W.ids(`${deep}/a.txt`), newName: long }] });
  expect(plan.items[0]).toMatchObject({ status: 'skip', reason: 'the path would be too long for Windows' });
});

test('long paths: shortened once the real limit is known', async () => {
  const deep = 'd'.repeat(80) + '/' + 'e'.repeat(90);
  W = await winWorld({ [`${deep}/a.txt`]: 'aa', 'b.txt': 'bb' });
  const org = W.organizer({ windows: true });
  await planApply(org, { op: 'rename', items: [{ id: W.ids('b.txt'), newName: 'c.txt' }] });     // Sift may write: measured
  const long = `${'A long title about lighthouses '.repeat(3)}end.txt`;
  const { plan, result } = await planApply(org, { op: 'rename', items: [{ id: W.ids(`${deep}/a.txt`), newName: long }] });
  expect(plan.items[0].note).toBe('Shortened: a whole path can have 259 characters on Windows.');
  expect(plan.items[0].dst.length).toBeLessThanOrEqual(228);
  expect(plan.items[0].dst).toMatch(/\/A long title about lighthouses .*\.txt$/);
  expect(result.state).toBe('done');
  expect(W.fs.read(`Docs/${plan.items[0].dst}`)).toBe('aa');
  // trash: the folders inside _Sift Trash would make the path too long, so the file goes straight into the batch folder
  const id = W.ids(plan.items[0].dst);
  const t = await planApply(org, { op: 'trash', ids: [id] });
  expect(t.result.state).toBe('done');
  const [op] = org.journal.ops(t.batchId);
  expect(op.resultPath).toMatch(new RegExp(`^_Sift Trash/${t.batchId}/A long title[^/]*\\.txt$`));
  expect(op.resultPath.length).toBeLessThanOrEqual(228);
  const u = await planApply(org, { op: 'undo', batchId: t.batchId });
  expect(u.result.state).toBe('done');
  expect(W.fs.read(`Docs/${plan.items[0].dst}`)).toBe('aa');
  expect(tmpFiles(W.fs)).toEqual([]);
});

test('long paths: trash and undo of a file so deep that no temp name fits beside it', async () => {
  const deep = 'd'.repeat(100) + '/' + 'e'.repeat(110);                                 // 211 characters: room for 16
  W = await winWorld({ [`${deep}/a.txt`]: 'aa', 'b.txt': 'bb' });
  const org = W.organizer({ windows: true });
  const t = await planApply(org, { op: 'trash', ids: [W.ids(`${deep}/a.txt`)] });
  expect(t.result.state).toBe('done');
  expect(org.journal.ops(t.batchId)[0].resultPath).toBe(`_Sift Trash/${t.batchId}/a.txt`);
  const u = await planApply(org, { op: 'undo', batchId: t.batchId });
  expect(u.result.state).toBe('done');
  expect(userFiles(W.fs)).toEqual(['b.txt', `${deep}/a.txt`]);
  // the final step fails: the file goes back from the temp name in _Sift Trash
  W.fs.beforeMove = async (from) => { if (from.startsWith('Docs/_Sift Trash/.')) { W.fs.beforeMove = null; throw new DOMException('', 'NotFoundError'); } };
  const r = await planApply(org, { op: 'rename', items: [{ id: W.ids(`${deep}/a.txt`), newName: 'short.txt' }] });
  expect(r.result.state).toBe('failed');
  expect(userFiles(W.fs)).toEqual(['b.txt', `${deep}/a.txt`]);
  // a new folder that Windows would not make is refused in the preview
  const m = await org.plan({ op: 'move', ids: [W.ids('b.txt')], dest: { rootId: W.rootId, rel: `${deep}/more of it` } });
  expect(m.items[0]).toMatchObject({ status: 'skip', reason: 'the path would be too long for Windows' });
});

test('long paths: a crash with the file at a temp name in _Sift Trash is recovered', async () => {
  const deep = 'd'.repeat(100) + '/' + 'e'.repeat(110);
  for (const action of ['finish', 'undo', 'leave']) {
    W = await winWorld({ [`${deep}/a.txt`]: 'aa' });
    const org = W.organizer({ windows: true });
    W.fs.beforeMove = async (from) => { if (from.startsWith('Docs/_Sift Trash/.') && !from.includes('.sift-probe')) await new Promise(() => {}); };
    const plan = await org.plan({ op: 'rename', items: [{ id: W.ids(`${deep}/a.txt`), newName: 'short.txt' }] });
    const { batchId } = await org.apply(plan.planId, plan.planHash);
    await expect.poll(() => tmpFiles(W.fs).length).toBe(1);
    org.close();
    W.fs.beforeMove = null;
    const org2 = W.organizer({ windows: true });
    await org2.start();
    await org2.tick();
    const p = await org2.recover(batchId, action);
    if (p && p.planId) await (await org2.apply(p.planId, p.planHash))._done;
    expect(userFiles(W.fs), action).toEqual([`${deep}/${action === 'finish' ? 'short.txt' : 'a.txt'}`]);
    W.close();
  }
  W = null;
});

test('dates: the browser dates a moved file now; the preview says so, and a crash is still recovered', async () => {
  for (const phase of ['temp', 'moved']) for (const action of ['finish', 'undo', 'leave']) {
    const old = Date.UTC(2024, 2, 3, 10);
    W = await winWorld({ 'a.txt': { body: 'aa', lastModified: old }, 'b.txt': { body: 'bb', lastModified: old } });
    const org = W.organizer({ windows: true });
    const hang = () => new Promise(() => {});
    if (phase === 'temp') W.fs.beforeMove = async (from) => { if (from.startsWith('Docs/.a2.txt.sift-')) await hang(); };
    else W.fs.beforeMove = async (from) => { if (from === 'Docs/b.txt') await hang(); };
    const plan = await org.plan({ op: 'rename', items: [{ id: W.ids('a.txt'), newName: 'a2.txt' }, { id: W.ids('b.txt'), newName: 'b2.txt' }] });
    expect(plan.warnings).toContainEqual({ code: 'windows_dates', count: 2, message: expect.stringContaining('modified date') });
    const { batchId } = await org.apply(plan.planId, plan.planHash);
    if (phase === 'temp') await expect.poll(() => tmpFiles(W.fs).length).toBe(1);
    else {
      await expect.poll(() => org.journal.ops(batchId).map((o) => o.state)).toEqual(['done', 'intent']);
      // the tab closed right after the move: the journal has not heard of it yet
      org.journal.setIntent(batchId, 1, 'a2.txt', org.journal.ops(batchId)[0].tempPath);
    }
    org.close();
    W.fs.beforeMove = null;
    const org2 = W.organizer({ windows: true });
    await org2.start();
    await org2.tick();
    expect(org2.journal.ops(batchId).map((o) => [o.state, o.error]), `${phase} ${action}`)
      .toEqual(phase === 'temp' ? [['intent', 'at_temp'], ['pending', null]] : [['done', null], ['pending', null]]);
    const p = await org2.recover(batchId, action);
    if (p && p.planId) await (await org2.apply(p.planId, p.planHash))._done;
    expect(userFiles(W.fs), `${phase} ${action}`).toEqual(action === 'finish' ? ['a2.txt', 'b2.txt'] : phase === 'moved' && action === 'leave' ? ['a2.txt', 'b.txt'] : ['a.txt', 'b.txt']);
    W.close();
  }
  W = null;
});

test('a file that is open in another program stays where it is, the others go on, and the result says how many', async () => {
  W = await winWorld({ 'a.docx': 'aa', 'open.docx': 'oo', 'c.docx': 'cc' });
  W.fs.openElsewhere.add('Docs/open.docx');
  const org = W.organizer({ windows: true });
  const { batchId, result } = await planApply(org, { op: 'move', ids: ['a.docx', 'open.docx', 'c.docx'].map(W.ids), dest: { rootId: W.rootId, rel: 'Sorted' } });
  expect(result.state).toBe('partial');
  expect(org.journal.ops(batchId).map((o) => [o.state, o.error])).toEqual([['done', null], ['failed', 'E_IO'], ['done', null]]);
  expect(userFiles(W.fs)).toEqual(['Sorted/a.docx', 'Sorted/c.docx', 'open.docx']);
  expect(W.events.filter((e) => e.type === 'batch').pop().data).toMatchObject({ failed: 1, openElsewhere: 1 });
});

test('a virus scanner that holds the file for a moment does not stop a rename half way', async () => {
  W = await winWorld({ 'a.txt': 'aa' });
  let n = 0;
  W.fs.beforeMove = async (from) => { if (from.includes('/.b.txt.sift-') && n++ < 2) throw new DOMException('', 'InvalidStateError'); };
  const { result } = await planApply(W.organizer({ windows: true }), { op: 'rename', items: [{ id: W.ids('a.txt'), newName: 'b.txt' }] });
  expect(result.state).toBe('done');
  expect(userFiles(W.fs)).toEqual(['b.txt']);
});

test('a virus scanner that holds Sift\u2019s own journal file for a moment does not refuse the change', async () => {
  W = await winWorld({ 'a.txt': 'aa' });
  let n = 0;
  W.fs.beforeWrite = async (p) => { if (p.includes('/journal/') && n++ < 2) throw new DOMException('', 'InvalidStateError'); };
  const { result } = await planApply(W.organizer({ windows: true }), { op: 'rename', items: [{ id: W.ids('a.txt'), newName: 'b.txt' }] });
  expect(result.state).toBe('done');
  expect(n).toBeGreaterThan(2);
  expect(userFiles(W.fs)).toEqual(['b.txt']);
});

test('duplicates that are one file seen through a linked folder are never trashed', async () => {
  const H = 'h'.repeat(64);
  W = await winWorld({ 'Real/a.txt': { body: 'same', contentHash: H }, 'Link/a.txt': { body: 'same', contentHash: H } });
  // Link is a junction to Real: one folder under two names
  const top = W.fs.top.children.get('docs');
  top.children.set('link', top.children.get('real'));
  const org = W.organizer({ windows: true });
  const hash = (await import('node:crypto')).createHash('sha256').update('same').digest('hex');
  W.db.run('UPDATE files SET content_hash = ?', [hash]);
  const { batchId, result } = await planApply(org, { op: 'dedupe', keepId: W.ids('Real/a.txt') });
  expect(result.state).not.toBe('done');
  expect(org.journal.ops(batchId).map((o) => o.state)).toEqual(['skipped']);
  expect(W.fs.read('Docs/Real/a.txt')).toBe('same');
  expect(tmpFiles(W.fs)).toEqual([]);
});
