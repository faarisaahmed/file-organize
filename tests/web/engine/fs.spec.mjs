// P07 fs.js with fake FileSystemDirectoryHandles in Node (docs/SPEC.md §7.6, §7.7, §10.5): permission states
// (prompt / denied -> needs_permission, never deletion), an unlistable sub-folder keeps its rows, bundles are one
// row and never walked, names-only rules, diffScan, relPath of dropped files, unique root names, listFolders.
import { test, expect } from 'playwright/test';
import { memoryDbs, coreDeps, sharedData, mod } from './_node.mjs';

let W; let F; let dbs; let deps; let shared;
test.beforeAll(async () => { [W, F] = await Promise.all([mod('engine/web/writer.js'), mod('engine/web/fs.js')]); deps = await coreDeps(); shared = sharedData(); });
test.beforeEach(async () => { dbs = await memoryDbs(); });
test.afterEach(() => dbs.close());

/** A fake directory handle over a plain object tree: {name: string(body) | {..}}; '!' marks an unlistable dir. */
function dirHandle(name, tree, state) {
  return {
    kind: 'directory', name,
    async queryPermission() { return state.perm; },
    async *entries() {
      if (tree['!']) throw Object.assign(new Error('denied'), { name: 'NotAllowedError' });
      if (state.gone && name === state.rootName) throw Object.assign(new Error('gone'), { name: 'NotFoundError' });
      for (const [k, v] of Object.entries(tree)) {
        if (k === '!') continue;
        yield [k, typeof v === 'string' ? fileHandle(k, v) : dirHandle(k, v, state)];
      }
    },
    keys() { const it = this.entries(); return { next: async () => { const r = await it.next(); return r.done ? r : { done: false, value: r.value[0] }; }, return: async () => ({ done: true }) }; },
    async getDirectoryHandle(n) { const v = tree[n]; if (!v || typeof v === 'string') throw Object.assign(new Error('nf'), { name: 'NotFoundError' }); return dirHandle(n, v, state); },
    async getFileHandle(n) { const v = tree[n]; if (typeof v !== 'string') throw Object.assign(new Error('nf'), { name: 'NotFoundError' }); return fileHandle(n, v); },
    async isSameEntry(o) { return o === this; },
    async resolve() { return null; },
  };
}
function fileHandle(name, body) {
  return { kind: 'file', name, async getFile() {
    if (body === '!locked') throw Object.assign(new Error('locked'), { name: 'NotReadableError' });
    return new File([body], name, { lastModified: 1700000000000 });
  } };
}

function mkFs(state, store = new Map(), sharedOverride = null) {
  const shared = sharedOverride || sharedData();
  const db = dbs.index;
  const repo = W.createRepo({ deps, shared });
  const writer = W.createWriter({ db, constants: shared.constants });
  const idb = { get: async (s, k) => store.get(`${s}:${k}`), put: async (s, k, v) => { store.set(`${s}:${k}`, v); }, delete: async (s, k) => { store.delete(`${s}:${k}`); } };
  const notices = [];
  const fs = F.createFs({ db, writer, repo, deps, shared, idb, emit: () => {}, settings: () => ({ 'privacy.sensitiveDefaults': true }), notice: (n) => notices.push(n) });
  return { db, fs, notices, store };
}

const TREE = {
  'a.txt': 'aaa', 'Keynote.app': { Contents: { 'x.bin': 'inside bundle' } }, '.ssh': { id_ed25519: 'key' },
  locked: { 'l1.txt': 'one', 'l2.txt': 'two' }, '.DS_Store': 'junk', 'notes.tmp': 'tmp',
};

test('walk: bundles are one row, names-only rules, always-skipped names; unlistable sub-folder keeps its rows', async () => {
  const state = { perm: 'granted', rootName: 'Docs' };
  const tree = structuredClone(TREE);
  const { db, fs } = mkFs(state);
  const root = await fs.addRoot({ source: 'handle', handle: dirHandle('Docs', tree, state) });
  await fs.idle();
  const rows = db.all('SELECT rel_path, sensitivity, status FROM files ORDER BY rel_path');
  expect(rows).toEqual([
    { rel_path: '.ssh/id_ed25519', sensitivity: 1, status: 'ok' },
    { rel_path: 'Keynote.app', sensitivity: 0, status: 'ok' },
    { rel_path: 'a.txt', sensitivity: 0, status: 'ok' },
    { rel_path: 'locked/l1.txt', sensitivity: 0, status: 'ok' },
    { rel_path: 'locked/l2.txt', sensitivity: 0, status: 'ok' },
  ]);
  expect(db.value("SELECT count(*) FROM tasks t JOIN files f ON f.id = t.file_id WHERE f.rel_path IN ('.ssh/id_ed25519', 'Keynote.app')")).toBe(0);
  // the folder becomes unlistable: its rows keep their state (not missing); a.txt vanishing is marked missing
  tree.locked['!'] = true;
  delete tree['a.txt'];
  await fs.rescan(root.id);
  await fs.idle();
  expect(db.all("SELECT rel_path, status FROM files WHERE rel_path LIKE 'locked/%' OR rel_path = 'a.txt' ORDER BY rel_path")).toEqual([
    { rel_path: 'a.txt', status: 'missing' }, { rel_path: 'locked/l1.txt', status: 'ok' }, { rel_path: 'locked/l2.txt', status: 'ok' }]);
});

test('permission prompt/denied and NotFoundError on the root -> needs_permission; rows are never marked missing', async () => {
  const state = { perm: 'granted', rootName: 'Docs' };
  const { db, fs } = mkFs(state);
  const root = await fs.addRoot({ source: 'handle', handle: dirHandle('Docs', { 'a.txt': 'a', 'b.txt': 'b' }, state) });
  await fs.idle();
  for (const perm of ['prompt', 'denied']) {
    state.perm = perm;
    await fs.rescan(root.id);
    await fs.idle();
    expect(fs.listRoots()[0].state).toBe('needs_permission');
    expect(await fs.probe(root.id)).toBe('needs_permission');
  }
  state.perm = 'granted';
  state.gone = true;
  await fs.rescan(root.id);
  await fs.idle();
  expect(fs.listRoots()[0].state).toBe('needs_permission');
  expect(db.value("SELECT count(*) FROM files WHERE status = 'ok'")).toBe(2);
  await expect(fs.getFile({ root_id: root.id, root_kind: 'handle', rel_path: 'zzz.txt', name: 'zzz.txt' })).rejects.toMatchObject({ code: 'E_NOT_FOUND' });
  state.gone = false;
  const r = await fs.reconnectRoot(root.id);
  await fs.idle();
  expect(r.id).toBe(root.id);
  expect(fs.listRoots()[0].state).toBe('ok');
});

test('unique root names, listFolders skips exclusions, root settings re-evaluate exclusions', async () => {
  const state = { perm: 'granted', rootName: 'Docs' };
  const { db, fs } = mkFs(state);
  const tree = { Taxes: { '2023': { 'x.pdf': 'x' } }, node_modules: { p: { 'i.js': 'i' } }, Photos: { 'p.jpg': 'p' } };
  const r1 = await fs.addRoot({ source: 'handle', handle: dirHandle('Docs', tree, state) });
  const r2 = await fs.addRoot({ source: 'files', files: [new File(['z'], 'z.txt')], paths: ['z.txt'], name: 'Docs' });
  await fs.idle();
  expect([r1.name, r2.name]).toEqual(['Docs', 'Docs 2']);
  expect(await fs.listDir(r1.id, '')).toEqual([{ name: 'Photos', rel: 'Photos' }, { name: 'Taxes', rel: 'Taxes' }]);
  expect(await fs.listDir(r1.id, 'Taxes')).toEqual([{ name: '2023', rel: 'Taxes/2023' }]);
  await fs.setRootSettings(r1.id, { exclude: ['Photos'], namesOnly: ['Taxes/**'] });
  await fs.idle();
  expect(db.all('SELECT rel_path, sensitivity FROM files WHERE root_id = ? ORDER BY rel_path', [r1.id])).toEqual([{ rel_path: 'Taxes/2023/x.pdf', sensitivity: 1 }]);
  await expect(fs.setRootSettings(r1.id, { exclude: 'nope' })).rejects.toMatchObject({ code: 'E_BAD_REQUEST' });
});

test('diffScan and relPathOf', () => {
  const known = [
    { id: 1, rel_path: 'a', size: 1, mtime: 10, status: 'ok', sensitivity: 0 },
    { id: 2, rel_path: 'b', size: 2, mtime: 10, status: 'ok', sensitivity: 0 },
    { id: 3, rel_path: 'sub/c', size: 3, mtime: 10, status: 'ok', sensitivity: 0 },
    { id: 4, rel_path: 'd', size: 4, mtime: 10, status: 'missing', sensitivity: 0 },
  ];
  const found = [{ rel: 'a', size: 1, mtime: 10, sens: 0 }, { rel: 'b', size: 5, mtime: 10, sens: 0 }, { rel: 'd', size: 4, mtime: 10, sens: 0 }, { rel: 'e', size: 1, mtime: 1, sens: 1 }];
  const d = F.diffScan(known, found, ['sub']);
  expect(d.added.map((x) => x.rel)).toEqual(['e']);
  expect(d.changed.map((x) => x.row.id)).toEqual([2]);
  expect(d.reappeared.map((x) => x.row.id)).toEqual([4]);
  expect(d.gone).toEqual([]);                                  // sub/c is under an unlistable folder
  expect(d.unchanged).toBe(2);
  expect(F.relPathOf({ name: 'x.txt', webkitRelativePath: 'Trip/day1/x.txt' })).toBe('day1/x.txt');
  expect(F.relPathOf({ name: 'x.txt', webkitRelativePath: '' })).toBe('x.txt');
  expect(F.relPathOf({ name: 'x.txt' }, '/a/b/x.txt')).toBe('a/b/x.txt');
});

test('Root.attention survives a restart (persisted with the root state); acceptMissing clears it', async () => {
  const state = { perm: 'granted', rootName: 'Docs' };
  const tree = {};
  for (let i = 0; i < 60; i++) tree[`f${i}.txt`] = `file ${i}`;
  const { db, fs, store } = mkFs(state);
  const root = await fs.addRoot({ source: 'handle', handle: dirHandle('Docs', tree, state) });
  await fs.idle();
  for (let i = 0; i < 55; i++) delete tree[`f${i}.txt`];
  await fs.rescan(root.id);
  await fs.idle();
  expect(fs.listRoots()[0]).toMatchObject({ state: 'needs_attention', attention: { vanished: 55, reason: 'many_vanished' } });
  fs.close();
  // a new session on the same index (no rescan yet): attention is read back, not null
  const again = mkFs(state, store).fs;
  expect(again.listRoots()[0]).toMatchObject({ state: 'needs_attention', attention: { vanished: 55, reason: 'many_vanished' } });
  await again.rescan(root.id, { acceptMissing: true });
  await again.idle();
  expect(again.listRoots()[0]).toMatchObject({ state: 'ok', attention: null });
  expect(mkFs(state, store).fs.listRoots()[0].attention).toBe(null);
  expect(db.value("SELECT count(*) FROM files WHERE status = 'missing'")).toBe(55);
});

test('a listed file that cannot be read (NotReadableError) keeps its row and state; the root does not need attention (§7.6)', async () => {
  const state = { perm: 'granted', rootName: 'Docs' };
  const tree = {};
  for (let i = 0; i < 60; i++) tree[`f${i}.txt`] = `file ${i}`;
  const { db, fs } = mkFs(state);
  const root = await fs.addRoot({ source: 'handle', handle: dirHandle('Docs', tree, state) });
  await fs.idle();
  expect(db.value("SELECT count(*) FROM files WHERE status = 'ok'")).toBe(60);
  // most files are locked by another app for this scan (more than the mass-missing share)
  for (let i = 0; i < 55; i++) tree[`f${i}.txt`] = '!locked';
  tree['new-locked.txt'] = '!locked';
  await fs.rescan(root.id);
  await fs.idle();
  expect(fs.listRoots()[0]).toMatchObject({ state: 'ok', attention: null });
  expect(db.value("SELECT count(*) FROM files WHERE status = 'ok'")).toBe(60);
  expect(db.value("SELECT count(*) FROM files WHERE rel_path = 'new-locked.txt'")).toBe(0);   // picked up once readable
  expect(F.diffScan([{ id: 1, rel_path: 'a', size: 1, mtime: 1, status: 'ok', sensitivity: 0 }], [], [], ['a']).gone).toEqual([]);
});

test('a walk truncated at web.maxFiles neither marks rows missing nor flags many vanished (§3.9, §7.6)', async () => {
  const state = { perm: 'granted', rootName: 'Docs' };
  const tree = {};
  for (let i = 0; i < 120; i++) tree[`f${String(i).padStart(3, '0')}.txt`] = `file ${i}`;
  const big = sharedData();
  const { db, fs } = mkFs(state, new Map(), big);
  const root = await fs.addRoot({ source: 'handle', handle: dirHandle('Docs', tree, state) });
  await fs.idle();
  expect(db.value("SELECT count(*) FROM files WHERE status = 'ok'")).toBe(120);
  fs.close();
  // the budget shrinks below what the index already holds: the walk stops after 40 files
  const small = sharedData();
  small.constants = { ...small.constants, web: { ...small.constants.web, maxFiles: 40 } };
  const again = mkFs(state, new Map([['handles:' + root.id, dirHandle('Docs', tree, state)]]), small);
  await again.fs.rescan(root.id);
  await again.fs.idle();
  expect(again.fs.listRoots()[0]).toMatchObject({ state: 'ok', attention: null });
  expect(db.value("SELECT count(*) FROM files WHERE status = 'missing'")).toBe(0);
  expect(again.notices.map((n) => n.code)).toContain('too_many_files');
});

/** In/r.txt ('new', body `body`) and Docs/r.txt ('old'), hashed; then `edit(tree)` and a rescan. Returns rows, tags and pending. */
async function movedOnto(steps, body = 'the new report') {
  const tree = { In: { 'r.txt': body }, Docs: { 'r.txt': 'old' }, 'keep.txt': 'k' };
  const { db, fs } = mkFs({ perm: 'granted' });
  const root = await fs.addRoot({ source: 'handle', handle: dirHandle('D', tree, { perm: 'granted' }) });
  await fs.idle();
  await fs.backfillQuickHashes();
  const id = (rel) => db.value('SELECT id FROM files WHERE rel_path = ?', [rel]);
  const [a, old] = [id('In/r.txt'), id('Docs/r.txt')];
  const repo = W.createRepo({ deps, shared });
  repo.tagFiles(db, [a], ['new']);
  repo.setFavorite(db, [a], true);
  repo.tagFiles(db, [old], ['old']);
  for (const step of steps) { step(tree); await fs.rescan(root.id); await fs.idle(); }
  const p = db.value("SELECT value FROM settings WHERE key = 'import.pending'");
  return { a, old, rows: Object.fromEntries(db.all('SELECT id, rel_path, status, favorite FROM files').map((r) => [r.rel_path, r])), pending: p ? JSON.parse(p) : [],
    tags: (x) => db.all('SELECT t.name FROM file_tags ft JOIN tags t ON t.id = ft.tag_id WHERE ft.file_id = ? ORDER BY t.name', [x]).map((r) => r.name) };
}
const drop = (dir) => (t) => { delete t[dir]['r.txt']; };
const move = (t) => { t.Docs['r.txt'] = t.In['r.txt']; delete t.In['r.txt']; };

test('a file moved onto the name of a gone file keeps its row and tags; onto a file that was there, both keep their tags', async () => {
  let r = await movedOnto([drop('Docs'), move]);
  expect(Object.keys(r.rows).sort()).toEqual(['Docs/r.txt', 'keep.txt']);
  expect(r.rows['Docs/r.txt']).toMatchObject({ id: r.a, status: 'ok', favorite: 1 });
  expect(r.tags(r.a)).toEqual(['new']);
  expect(r.pending).toEqual([expect.objectContaining({ relPath: null, rootName: null, size: 3, tags: ['old'], origin: 'import' })]);
  dbs.close(); dbs = await memoryDbs();
  r = await movedOnto([move]);
  expect(r.rows['Docs/r.txt']).toMatchObject({ id: r.old, status: 'ok', favorite: 1 });
  expect(r.rows['In/r.txt'].status).toBe('missing');
  expect([r.tags(r.old), r.pending]).toEqual([['new', 'old'], []]);
});

test('no proven move, no other row: the gone file came back, another file came, the file is still at its place', async () => {
  let r = await movedOnto([drop('Docs'), (t) => { t.Docs['r.txt'] = 'old'; delete t.In['r.txt']; }]);
  expect([r.rows['Docs/r.txt'].id, r.tags(r.old), r.tags(r.a), r.pending]).toEqual([r.old, ['old'], ['new'], []]);
  dbs.close(); dbs = await memoryDbs();
  r = await movedOnto([drop('Docs'), (t) => { t.Docs['r.txt'] = 'the New report'; delete t.In['r.txt']; }]);
  expect([r.rows['Docs/r.txt'].id, r.tags(r.old), r.tags(r.a), r.pending]).toEqual([r.old, ['old'], ['new'], []]);
  dbs.close(); dbs = await memoryDbs();
  r = await movedOnto([drop('Docs'), (t) => { t.Docs['r.txt'] = t.In['r.txt']; }]);
  expect([r.rows['Docs/r.txt'].id, r.rows['In/r.txt'].status, r.tags(r.old), r.tags(r.a)]).toEqual([r.old, 'ok', ['old'], ['new']]);
});
