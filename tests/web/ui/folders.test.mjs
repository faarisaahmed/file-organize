// The folder views without a page: which query is a folder, crumbs, when a dropped move may run at once, rules in words,
// and the search controller while a folder is open. Owner: W4-FOLDERS-UI.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createStore } from '../../../site/app/ui/store.js';
import { controller, cleanFolder } from '../../../site/app/ui/views/preview/_search.js';
import { folderQuery, ruleProblem } from '../../../site/app/engine/core/folders.js';
import { crumbsOf, dropProblem, foldCrumbs, folderFromQuery, folderSub, isCleanMove, matchWords, newRuleId, placeWords, rootNote } from '../../../site/app/ui/views/folders/_model.js';
import { skipRule } from '../../../site/app/ui/views/folders/_menu.js';
import { accessAction } from '../../../site/app/ui/words.js';
import { doneMessage, keptFolder, primaryLabel } from '../../../site/app/ui/views/organize.js';
import { FakeEngine } from '../lib.mjs';

const ROOTS = [{ id: 1, name: 'u', path: '/Users/u', state: 'ok' }, { id: 2, name: 'My files', path: null, state: 'ok' }, { id: 3, name: 'old', path: '/Users/u/old', state: 'ok' }];

test('a search for the full path of a folder is that folder', () => {
  assert.deepEqual(folderFromQuery('in:/Users/u', ROOTS), { rootId: 1, rel: '' });
  assert.deepEqual(folderFromQuery(' in:"/Users/u/My Docs/2026" ', ROOTS), { rootId: 1, rel: 'My Docs/2026' });
  assert.deepEqual(folderFromQuery('in:"/My files/Pictures"', ROOTS), { rootId: 2, rel: 'Pictures' });
  assert.deepEqual(folderFromQuery(folderQuery('/Users/u/5" disks/27"'), ROOTS), { rootId: 1, rel: '5" disks/27"' });
  assert.deepEqual(folderFromQuery(folderQuery('/My "files"/a'), [{ id: 9, name: 'My "files"', path: null, state: 'ok' }]), { rootId: 9, rel: 'a' });
  assert.deepEqual(folderFromQuery('in:/Users/u/old/a', ROOTS), { rootId: 3, rel: 'a' }, 'the added folder closest to it');
  for (const q of ['', 'in:Invoices', 'in:"Invoices"', 'in:/Users/u type:pdf', 'in:/Users/uma', '-in:/Users/u', 'in:/Users/u in:/Users/u/old']) assert.equal(folderFromQuery(q, ROOTS), null, q);
});

test('crumbs: the way to a folder, and the middle of a long one goes into a menu', () => {
  const c = crumbsOf(1, 'a/b/c/d', 'Home');
  assert.deepEqual(c.map((x) => x.rel), ['', 'a', 'a/b', 'a/b/c', 'a/b/c/d']);
  assert.deepEqual(c.map((x) => x.name), ['Home', 'a', 'b', 'c', 'd']);
  const f = foldCrumbs(c, 3);
  assert.deepEqual([f.head, f.hidden, f.tail].map((l) => l.map((x) => x.name)), [['Home'], ['a', 'b', 'c'], ['d']]);
  assert.deepEqual(foldCrumbs(c, 5).hidden, []);
});

test('a dropped move runs at once only when there is nothing to decide', () => {
  const plan = (p) => ({ op: 'move', totals: { count: 1, skipped: 0 }, items: [{ status: 'ok' }], warnings: [], ...p });
  assert.equal(isCleanMove(plan({})), true);
  assert.equal(isCleanMove(plan({ warnings: [{ code: 'demo' }] })), true);
  assert.equal(isCleanMove(plan({ warnings: [{ code: 'names_only' }] })), false);
  assert.equal(isCleanMove(plan({ items: [{ status: 'renamed' }] })), false);
  assert.equal(isCleanMove(plan({ items: [{ status: 'ok', note: 'x' }] })), false);
  assert.equal(isCleanMove(plan({ totals: { count: 1, skipped: 1 } })), false);
  assert.equal(isCleanMove(plan({ totals: { count: 2000, skipped: 0 } })), false);
  assert.equal(isCleanMove(plan({ op: 'trash' })), false);
  assert.equal(isCleanMove(null), false);
});

test('files cannot be dropped where they are, nor into another added folder in the browser', () => {
  const at = [{ rootId: 1, rel: 'a' }];
  assert.equal(dropProblem(at, { rootId: 1, rel: 'a' }), 'here');
  assert.equal(dropProblem(at, { rootId: 1, rel: '' }), null);
  assert.equal(dropProblem(at, { rootId: 2, rel: 'a' }), 'other-root');
  assert.equal(dropProblem(at, { rootId: 2, rel: 'a' }, { across: true }), null);
  assert.equal(dropProblem([...at, { rootId: 1, rel: 'b' }], { rootId: 1, rel: 'a' }), null);
  assert.equal(dropProblem([], { rootId: 1, rel: 'a' }), 'unknown');
});

test('rules and folders in words', () => {
  assert.equal(matchWords({ kinds: ['photos', 'videos'], tags: ['holiday'], olderThanDays: 365 }), 'Photos and Videos tagged holiday, older than 1 year');
  assert.equal(matchWords({ olderThanDays: 45 }), 'Files older than 45 days');
  assert.equal(placeWords({ rootId: 1, rel: 'a/b' }, ROOTS), 'u / a / b');
  assert.equal(placeWords({ rootId: 9, rel: '' }, ROOTS), null);
  const id = newRuleId([]);
  assert.equal(ruleProblem({ id, name: '', enabled: true, match: { kinds: ['photos'] }, dest: { rootId: 1, rel: 'a' }, from: null, template: null }), null);
  assert.equal(folderSub({ total: 3 }), '3 files');
  assert.equal(folderSub({ total: 0, hasFolders: false }), 'Empty');
  assert.match(folderSub({ total: 1, project: 'git' }), /^Code project · 1 file$/);
  assert.equal(rootNote({ state: 'ok' }), null);
  assert.equal(rootNote({ state: 'needs_permission' }).action, 'Reconnect');
  // the same words as in Settings and the banner (words.js accessAction)
  const says = (info) => [rootNote({ state: 'needs_permission' }, { info }).action, accessAction(info)];
  assert.deepEqual(says({ engine: 'mac' }), ['Open Privacy Settings', 'Open Privacy Settings']);
  assert.deepEqual(says({ engine: 'mac', platform: 'windows' }), ['Check again', 'Check again']);
  assert.deepEqual(says({ engine: 'web' }), ['Reconnect', 'Reconnect']);
  assert.equal(skipRule('Old'), 'Old/**');
  assert.equal(skipRule('a/Old'), 'a/Old');
});

test('the words of folder and sort changes', () => {
  const made = { op: 'newFolder', totals: { count: 1 }, items: [{ kind: 'newFolder', status: 'ok', src: 'a/Trips', dst: 'a/Trips' }] };
  assert.equal(doneMessage(made, { done: 1, total: 1 }, {}), 'Made the folder “Trips”');
  assert.equal(doneMessage({ ...made, op: 'undo', items: [{ kind: 'removeFolder', status: 'ok', src: 'a/Trips', dst: null }] }, { done: 1, total: 1 }, {}), 'Removed the folder “Trips”');
  assert.match(keptFolder({ items: [{ kind: 'removeFolder', status: 'skip', src: 'a/Trips' }] }), /“Trips”/);
  assert.equal(keptFolder({ items: [] }), null);
  assert.equal(primaryLabel({ op: 'sort', totals: { count: 3 } }, {}), 'Sort 3 files');
  assert.equal(doneMessage({ op: 'sort', totals: { count: 3 }, items: [{ kind: 'move', status: 'ok' }] }, { done: 3, total: 3, failed: 0 }, {}), 'Sorted 3 files');
});

// ---------------------------------------------------------------------------------------------- the controller
const nap = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(cond) { for (let i = 0; !cond(); i++) { assert.ok(i < 2000, `waited for ${cond}`); await nap(2); } }
function setup() {
  const engine = new FakeEngine({ kind: 'mac' });
  engine.capabilities = {};
  const store = createStore();
  store.set({ roots: engine.state.roots, settings: {} });
  const ctl = controller({ engine, store });
  engine.on('library', () => ctl.libraryChanged && ctl.libraryChanged());
  const names = () => store.get('result').hits.map((x) => x.name);
  return { engine, store, ctl, names, count: (m) => engine.calls.filter((c) => c.method === m).length };
}

test('opening a folder lists its own files by name; words search inside it; taking them back shows it again', async () => {
  const { store, ctl, names, count, engine } = setup();
  await ctl.openFolder({ rootId: 1, rel: 'Documents' });
  assert.equal(store.get('q'), 'in:/Users/u/Documents');
  assert.deepEqual(store.get('pills').map((p) => p.label), ['In Documents']);
  assert.deepEqual(names(), ['Budget 2026.xlsx', 'locked.pdf', 'Pelican Project Plan.odt', 'Trip Notes.docx']);
  assert.equal(store.get('layout'), 'grid');
  assert.deepEqual(store.get('folder').listing.folders.map((f) => f.name), ['Invoices', 'Receipts', 'Scans', 'Voice Memos', 'Work']);
  assert.equal(count('search'), 0);
  ctl.input('lighthouse');
  await until(() => store.get('result') && !store.get('result').folder);
  assert.equal(engine.calls.filter((c) => c.method === 'search').at(-1).args[0], 'in:/Users/u/Documents lighthouse');
  assert.ok(store.get('folder'), 'the crumbs stay during a search inside the folder');
  assert.equal(ctl.folderOpen(), false);
  // a crumb during the search: the same words in the folder above
  await ctl.openFolder({ rootId: 1, rel: '' }, { keep: true });
  assert.equal(store.get('q'), 'in:/Users/u lighthouse');
  assert.equal(store.get('text'), 'lighthouse');
  ctl.input('');
  await until(() => store.get('result') && store.get('result').folder);
  assert.deepEqual(names(), ['notes.md']);
  ctl.removePill(0);
  assert.equal(store.get('folder'), null);
  ctl.goHome();
});

test('all files inside, sorting, back and forward', async () => {
  const { store, ctl, names, engine } = setup();
  await ctl.openFolder({ rootId: 1, rel: 'Pictures' });
  assert.deepEqual(names(), []);
  await ctl.setFolderDeep(true);
  assert.deepEqual(names(), ['IMG_4821.JPG', 'IMG_4822.HEIC']);
  await ctl.setSort('largest');
  assert.deepEqual(engine.calls.filter((c) => c.method === 'folderFiles').at(-1).args, [1, 'Pictures', { sort: 'largest', offset: 0, limit: 100, deep: true }]);
  await ctl.openFolder({ rootId: 1, rel: 'Movies' });
  assert.equal(store.get('folder').rel, 'Movies');
  ctl.back();
  await until(() => store.get('folder') && store.get('folder').rel === 'Pictures' && store.get('result') && store.get('result').total === 2);
  assert.equal(store.get('folder').deep, true);
  ctl.forward();
  await until(() => store.get('folder') && store.get('folder').rel === 'Movies');
  ctl.goHome();
  assert.equal(store.get('folder'), null);
});

test('a folder whose files take long: the rows before it go, a late answer of another mode is dropped, changes are not missed', async () => {
  const { store, ctl, names, engine } = setup();
  const ask = engine.folderFiles.bind(engine);
  let slow = 0;
  engine.folderFiles = async (...a) => { const ms = slow; const p = await ask(...a); if (ms) await nap(ms); return p; };
  const seen = [];
  store.on('result', (r) => seen.push(r && r.folder ? `${r.folder.rel}${r.folder.deep ? '/**' : ''}` : r));
  await ctl.openFolder({ rootId: 1, rel: 'Desktop' });
  await ctl.openFolder({ rootId: 1, rel: 'Pictures' });
  assert.deepEqual(seen, ['Desktop', 'Pictures'], 'a fast engine: one page gives way to the next');
  slow = 400;
  const deep = ctl.setFolderDeep(true);
  assert.equal(await ctl.loadMore(), null, 'no further rows of the page before');
  await until(() => store.get('result') === null);
  assert.equal(store.get('layout'), 'grid');
  await deep;
  assert.deepEqual(seen.slice(2), [null, 'Pictures/**']);
  assert.equal(names().length, 2);
  // sorting the open folder keeps its rows on screen until the new order is there
  await ctl.setSort('largest');
  assert.ok(!seen.slice(4).includes(null));
  // "All inside" of another folder, and back before it answers
  await ctl.openFolder({ rootId: 1, rel: 'Documents' });
  const late = ctl.setFolderDeep(true);
  slow = 0;
  await ctl.setFolderDeep(false);
  assert.equal(await late, null);
  assert.equal(store.get('result').folder.deep, false);
  assert.equal(store.get('result').total, 4);
  // a file that goes while the first rows are on the way
  slow = 300;
  const opened = ctl.openFolder({ rootId: 1, rel: 'Desktop' });
  await until(() => store.get('result') === null);
  engine.state.files = engine.state.files.filter((f) => f.id !== 20);
  ctl.libraryChanged();
  await opened;
  await until(() => store.get('result').total === 1);
  ctl.goHome();
});

test('a saved search of a folder opens the folder; one that is gone stays a search', async () => {
  const { store, ctl, count } = setup();
  await ctl.setQuery('in:/Users/u/Code');
  assert.equal(store.get('folder').rel, 'Code');
  await ctl.setQuery('in:/Users/u/Nowhere');
  assert.equal(store.get('folder'), null);
  assert.equal(store.get('q'), 'in:/Users/u/Nowhere');
  assert.ok(count('search') > 0);
  await assert.rejects(ctl.openFolder({ rootId: 1, rel: 'Nowhere' }), { code: 'E_NOT_FOUND' });
  ctl.goHome();
});

test('files that leave the open folder leave the list in place', async () => {
  const { store, ctl, names, engine } = setup();
  await ctl.openFolder({ rootId: 1, rel: 'Desktop' });
  assert.deepEqual(names(), ['Screenshot 2026-11-02 at 14.03.11.png', 'Untitled.txt']);
  store.set({ selection: new Set([20]) });
  engine.state.files = engine.state.files.filter((f) => f.id !== 20);
  await ctl.refreshFolder();
  assert.deepEqual(names(), ['Screenshot 2026-11-02 at 14.03.11.png']);
  assert.equal(store.get('selection').size, 0);
  assert.equal(store.get('result').__derived, true, 'the list keeps its place');
  // nothing changed: the same list; one file changed: only its row is new
  const before = store.get('result');
  await ctl.refreshFolder();
  assert.equal(store.get('result'), before);
  await ctl.openFolder({ rootId: 1, rel: 'Documents' });
  const rows = store.get('result').hits;
  engine.state.files.find((f) => f.id === rows[1].id).favorite = true;
  await ctl.refreshFolder();
  assert.deepEqual(store.get('result').hits.map((x, i) => x === rows[i]), rows.map((_, i) => i !== 1));
  ctl.goHome();
});

test('the filter buttons count what is left when files leave the open folder', async () => {
  const { store, ctl, engine, count } = setup();
  await ctl.openFolder({ rootId: 1, rel: 'Documents' });
  await until(() => store.get('facets'));
  const total = store.get('facets').total;
  const kind = (v) => (store.get('facets').kinds.find((k) => k.value === v) || { count: 0 }).count;
  const docs = kind('documents');
  assert.ok(docs > 1 && total >= docs);
  const seen = [];
  const off = store.on('facets', (f) => seen.push(f));
  const asked = count('facets');
  engine.state.files.find((f) => f.id === 13).relPath = 'Archive/Budget 2026.xlsx';
  engine.state.files.find((f) => f.id === 13).folder = '/Users/u/Archive';
  engine.state.files.find((f) => f.id === 13).path = '/Users/u/Archive/Budget 2026.xlsx';
  await ctl.refreshFolder();
  await until(() => seen.length);
  assert.equal(count('facets'), asked + 1);
  assert.equal(store.get('facets').total, total - 1);
  assert.equal(kind('documents'), docs - 1);
  // a refresh that fails or takes long leaves the counts on screen: no flicker while Sift reads files
  const ask = engine.facets;
  engine.facets = async () => { await nap(400); throw Object.assign(new Error('busy'), { code: 'E_INTERNAL' }); };
  await ctl.refreshFolder();
  await nap(500);
  engine.facets = ask;
  assert.equal(store.get('facets').total, total - 1);
  assert.ok(seen.every(Boolean));
  off();
  ctl.goHome();
});

test('a folder whose files cannot be read: the error is of that folder only, and a change in the library tries again', async () => {
  const { store, ctl, names, engine, count } = setup();
  const errors = [];
  ctl.on((type, e) => { if (type === 'error') errors.push(e.code); });
  await ctl.openFolder({ rootId: 1, rel: 'Desktop' });
  engine.opts.fail = { folderFiles: 'E_INTERNAL' };
  await ctl.openFolder({ rootId: 1, rel: 'Documents' });
  assert.deepEqual(errors, ['E_INTERNAL']);
  assert.equal(ctl.folderError.code, 'E_INTERNAL');
  assert.equal(store.get('result'), null, 'not the rows of the folder before');
  assert.deepEqual(store.get('folder').listing.folders.map((f) => f.name), ['Invoices', 'Receipts', 'Scans', 'Voice Memos', 'Work']);
  // still broken: told again, and asked no more often than a folder is refreshed
  const asked = count('folderFiles');
  ctl.libraryChanged();
  ctl.libraryChanged();
  await until(() => errors.length === 2);
  assert.equal(count('folderFiles'), asked + 1);
  engine.opts.fail = null;
  ctl.libraryChanged();
  await until(() => store.get('result'));
  assert.equal(names().length, 4);
  assert.equal(ctl.folderError, null);
  // another folder or a search has no part in it, not even before it has an answer
  engine.opts.fail = { folderFiles: 'E_INTERNAL' };
  await ctl.openFolder({ rootId: 1, rel: 'Pictures' });
  assert.ok(ctl.folderError);
  engine.opts.fail = null;
  const next = ctl.openFolder({ rootId: 1, rel: 'Desktop' });
  await until(() => store.get('folder').rel === 'Desktop');
  assert.equal(ctl.folderError, null);
  await next;
  // an error that comes when another folder is open already is nobody's
  const before = errors.length;
  engine.folderFiles = async (r, rel) => { if (rel === 'Movies') { await nap(60); throw Object.assign(new Error('late'), { code: 'E_INTERNAL' }); } return { total: 0, hits: [] }; };
  const late = ctl.openFolder({ rootId: 1, rel: 'Movies' });
  await until(() => store.get('folder').rel === 'Movies');
  await ctl.openFolder({ rootId: 1, rel: 'Desktop' });
  await late;
  assert.equal(errors.length, before);
  assert.equal(ctl.folderError, null);
  ctl.goHome();
});

test('a folder from history is checked before it is believed', () => {
  assert.equal(cleanFolder(null), null);
  assert.equal(cleanFolder({ rootId: '1', rel: '', query: 'in:/a' }), null);
  assert.equal(cleanFolder({ rootId: 1, rel: '', query: 'type:pdf' }), null);
  assert.deepEqual(cleanFolder({ rootId: 1, rel: 'a', query: 'in:/a', extra: 1 }), { rootId: 1, rel: 'a', name: '', query: 'in:/a', deep: false });
});
