// Reading folders on Windows, in Node (no browser), over fake folder handles that act like Chromium on a Windows disk
// (measured, tests/windows/facts.spec.mjs): links (junctions) are followed without a word, a folder whose path is too
// long cannot be listed, a file that is only online reads like any other. Owner: WINDOWS.
import { test, expect } from 'playwright/test';
import { memoryDbs, coreDeps, sharedData, mod } from './_node.mjs';

let W; let F; let P; let dbs; let deps; let shared;
test.beforeAll(async () => {
  [W, F, P] = await Promise.all([mod('engine/web/writer.js'), mod('engine/web/fs.js'), mod('engine/web/platform.js')]);
  deps = await coreDeps(); shared = sharedData();
});
test.beforeEach(async () => { dbs = await memoryDbs(); });
test.afterEach(() => dbs.close());

const err = (name) => Object.assign(new Error(name), { name });

/** A folder handle over {name: 'body' | {...} | link}; a link is a function that returns the folder it leads to. */
function folder(name, tree, st = {}, path = name) {
  const child = (k) => {
    const v = tree()[k];
    if (v === undefined) throw err('NotFoundError');
    const at = `${path}\\${k}`;
    if (typeof v === 'string') return { kind: 'file', name: k, async getFile() { return file(k, v, st, at); } };
    return folder(k, typeof v === 'function' ? v : () => v, st, at);
  };
  return {
    kind: 'directory', name,
    async queryPermission() { return 'granted'; },
    async *entries() {
      if (path.length > (st.maxPath || 247)) throw err('NotFoundError');
      for (const k of Object.keys(tree())) yield [k, child(k)];
    },
    async *keys() { for await (const [k] of this.entries()) yield k; },
    async getDirectoryHandle(k) { const c = child(k); if (c.kind !== 'directory') throw err('TypeMismatchError'); return c; },
    async getFileHandle(k) { const c = child(k); if (c.kind !== 'file') throw err('TypeMismatchError'); return c; },
    async isSameEntry(o) { return o === this; },
    async resolve() { return null; },
  };
}
function file(name, body, st, path) {
  const f = new File([body], name, { lastModified: 1700000000000 });
  const slice = f.slice.bind(f);
  f.slice = (...a) => { (st.read ||= []).push(path); return slice(...a); };
  const text = f.text.bind(f);
  f.text = () => { (st.read ||= []).push(path); return text(); };
  f.arrayBuffer = () => { (st.read ||= []).push(path); return slice().arrayBuffer(); };
  return f;
}

function mkFs(windows) {
  const db = dbs.index;
  const repo = W.createRepo({ deps, shared });
  const writer = W.createWriter({ db, constants: shared.constants });
  const store = new Map();
  const idb = { get: async (s, k) => store.get(`${s}:${k}`), put: async (s, k, v) => { store.set(`${s}:${k}`, v); }, delete: async (s, k) => { store.delete(`${s}:${k}`); } };
  const notices = new Map();
  const fs = F.createFs({ db, writer, repo, deps, shared, idb, emit: () => {}, settings: () => ({ 'privacy.sensitiveDefaults': true }), windows,
    notice: (n) => notices.set(n.id, n), clearNotice: (id) => notices.delete(id) });
  const rels = () => db.all("SELECT rel_path FROM files WHERE status = 'ok' ORDER BY rel_path").map((r) => r.rel_path);
  const add = async (handle) => { const r = await fs.addRoot({ source: 'handle', handle }); await fs.idle(); return r; };
  return { db, fs, notices, rels, add };
}

test('a folder that links back to a folder above it is read once', async () => {
  const work = { 'plan.txt': 'plan', notes: { 'n.txt': 'n' } };
  work.notes.back = () => work;                         // Work\notes\back -> Work
  const { rels, add, notices } = mkFs(true);
  await add(folder('Work', () => work));
  expect(rels()).toEqual(['notes/n.txt', 'plan.txt']);
  expect([...notices.keys()]).toEqual([]);
});

test('a link to its own folder, without any file beside it, ends too', async () => {
  const work = {};
  work.again = () => work;
  work.docs = { 'a.txt': 'a' };
  const { rels, add } = mkFs(true);
  await add(folder('Work', () => work));
  expect(rels()).toEqual(['docs/a.txt']);
});

test('real copies of a folder inside itself are all read', async () => {
  const inner = { 'plan.txt': 'plan', backup: { 'plan.txt': 'plan', backup: { 'plan.txt': 'plan' } } };
  const { rels, add } = mkFs(true);
  await add(folder('Work', () => ({ 'plan.txt': 'plan', backup: inner })));
  expect(rels()).toEqual(['backup/backup/backup/plan.txt', 'backup/backup/plan.txt', 'backup/plan.txt', 'plan.txt']);
});

test('the files Windows keeps for itself are left out on Windows only', async () => {
  const tree = () => ({ 'a.txt': 'a', 'Thumbs.db': 'x', '$RECYCLE.BIN': { 'old.txt': 'x' }, AppData: { Local: { 'cache.json': '{}' } }, 'NTUSER.DAT': 'x' });
  const win = mkFs(true);
  await win.add(folder('D', tree));
  expect(win.rels()).toEqual(['a.txt']);
});

test('elsewhere such names are ordinary files', async () => {
  const mac = mkFs(false);
  await mac.add(folder('D', () => ({ 'a.txt': 'a', AppData: { 'x.json': '{}' } })));
  expect(mac.rels()).toEqual(['AppData/x.json', 'a.txt']);
});

test('a folder whose path is too long is said, and the rest is read', async () => {
  const { rels, add, notices, fs } = mkFs(true);
  let deep = { 'lost.txt': 'x' };
  for (let i = 0; i < 6; i++) deep = { [`${i}`.repeat(50)]: deep };
  const tree = { 'a.txt': 'a', deep };
  const root = await add(folder('Work', () => tree));
  expect(rels()).toEqual(['a.txt']);
  const n = notices.get(`folders_unread:${root.id}`);
  expect(n).toMatchObject({ level: 'warn', code: 'folders_unread' });
  expect(n.message).toContain('in Work. Windows protects some folders, and a browser cannot use a path of more than 259 characters.');
  delete tree.deep;
  await fs.rescan(root.id);
  await fs.idle();
  expect([...notices.keys()]).toEqual([]);
});

test('a OneDrive folder starts with names only, nothing is read until the person asks for it', async () => {
  const st = {};
  const { db, fs, rels, add, notices } = mkFs(true);
  const root = await add(folder('OneDrive - Contoso', () => ({ 'a.txt': 'online', 'b.txt': 'ONLINE' }), st));
  expect(rels()).toEqual(['a.txt', 'b.txt']);
  expect(db.value('SELECT count(*) FROM tasks')).toBe(0);
  await fs.backfillQuickHashes(100);
  expect(st.read || []).toEqual([]);
  const n = notices.get(`cloud_folder:${root.id}`);
  expect(n.message).toContain('by name only');
  expect(n.actions).toEqual([{ label: 'Read them too', method: 'setRootSettings', args: [root.id, { namesOnly: [] }] }]);
  await fs[n.actions[0].method](...n.actions[0].args);
  await fs.idle();
  expect(db.value("SELECT count(DISTINCT file_id) FROM tasks WHERE stage = 'meta'")).toBe(2);
  expect([...notices.keys()]).toEqual([]);
});

test('a file moved inside a OneDrive folder is not read to recognize it', async () => {
  const st = {};
  const { fs, add, db } = mkFs(true);
  const tree = { 'a.txt': 'same size' };
  const root = await add(folder('OneDrive', () => tree, st));
  db.run("UPDATE files SET quick_hash = 'known'");
  delete tree['a.txt'];
  tree['b.txt'] = 'same size';
  await fs.rescan(root.id);
  await fs.idle();
  expect(st.read || []).toEqual([]);
});

test('a OneDrive folder: no ignore file is read before the person asks for the contents, then its rules count', async () => {
  const st = {};
  const { fs, rels, add, notices } = mkFs(true);
  const root = await add(folder('OneDrive', () => ({ '.gitignore': 'out/\n', 'a.txt': 'a', out: { 'b.txt': 'b' } }), st));
  expect(st.read || []).toEqual([]);
  expect(rels()).toEqual(['.gitignore', 'a.txt', 'out/b.txt']);
  const n = notices.get(`cloud_folder:${root.id}`);
  await fs[n.actions[0].method](...n.actions[0].args);
  await fs.idle();
  expect(st.read).toEqual(['OneDrive\\.gitignore']);
  expect(rels()).toEqual(['.gitignore', 'a.txt']);
});

test('a OneDrive folder that takes in a folder added before stays names only; one that is taken in does too', async () => {
  const st = {};
  const docs = folder('Docs', () => ({ 'a.txt': 'a' }), st);
  const drive = folder('OneDrive', () => ({ Docs: { 'a.txt': 'a' }, 'b.txt': 'b' }), st);
  const home = folder('me', () => ({ OneDrive: { '.gitignore': 'x', Docs: { 'a.txt': 'a' }, 'b.txt': 'b' }, 'c.txt': 'c' }), st);
  drive.resolve = async (h) => (h === docs ? ['Docs'] : null);
  home.resolve = async (h) => (h === drive ? ['OneDrive'] : null);
  const { db, fs, add, notices } = mkFs(true);
  await add(docs);
  const root = await add(drive);
  expect(fs.settingsOf(root.id).namesOnly).toEqual(['*']);
  expect(db.all('SELECT DISTINCT sensitivity FROM files').map((r) => r.sensitivity)).toEqual([1]);
  st.read = [];
  const all = await add(home);
  expect(fs.settingsOf(all.id).namesOnly).toEqual(['OneDrive/**/*']);
  expect(db.all('SELECT rel_path FROM files WHERE sensitivity = 0').map((r) => r.rel_path)).toEqual(['c.txt']);
  expect(st.read).toEqual([]);
  expect([...notices.keys()]).toEqual([]);              // the question was about a folder that is no longer one of its own
});

test('packages that link to each other inside a skipped folder are counted once', async () => {
  const app = { 'app.js': '1' }; const lib = { 'lib.js': '2' };
  app.node_modules = { lib: () => lib };
  lib.node_modules = { app: () => app };
  const { fs, rels, add } = mkFs(true);
  const root = await add(folder('Work', () => ({ 'package.json': '{}', app })));
  expect(rels()).toEqual(['app/app.js', 'package.json']);
  let s = await fs.rootSkipSummary(root.id, { countMs: 2000 });
  for (let i = 0; i < 5 && s.skipped.uncounted; i++) s = await fs.rootSkipSummary(root.id, { countMs: 2000 });
  expect(s.skipped.uncounted).toBe(0);
  expect(s.byReason).toEqual([expect.objectContaining({ reason: 'deps', folders: 1 })]);
  expect(s.byReason[0].files).toBeLessThanOrEqual(4);
});

test('the folders and files Windows keeps for itself: hard skips, also for a path nobody listed', async () => {
  const [S, X] = await Promise.all([mod('engine/web/scan.js'), mod('engine/core/exclusions.js')]);
  const include = ['/AppData', 'Thumbs.db'];
  expect(X.classifyWhy('AppData/x.txt', false, { windows: true, include })).toEqual(['skip', 'system']);
  expect(X.classifyWhy('Photos/Thumbs.db', false, { windows: true, include })).toEqual(['skip', 'junk']);
  expect(new S.RootFilter({ windows: true }).skips('AppData/x.txt', false)).toBe(true);
  expect(new S.RootFilter({}).skips('AppData/x.txt', false)).toBe(false);
});

test('elsewhere a folder called OneDrive is read like any other', async () => {
  const { db, add, notices } = mkFs(false);
  await add(folder('OneDrive', () => ({ 'a.txt': 'x' })));
  expect(db.value("SELECT count(*) FROM tasks WHERE stage = 'meta'")).toBe(1);
  expect(notices.size).toBe(0);
});

test('platform: Windows by what the browser says, cloud folders by their name', () => {
  expect([{ userAgentData: { platform: 'Windows' }, platform: 'Win32' }, { platform: 'Win32' }, { userAgentData: { platform: 'macOS' }, platform: 'MacIntel' },
    { platform: 'Linux x86_64' }, { userAgentData: { platform: 'Darwin' } }, null].map((n) => P.isWindows(n))).toEqual([true, true, false, false, false, false]);
  expect(['OneDrive', 'OneDrive - Contoso', 'iCloudDrive', 'Dropbox', 'Dropbox (Personal)', 'Google Drive', 'My Drive', 'Boxes', 'Drive', 'My OneDrive notes'].map(P.isCloudFolderName))
    .toEqual([true, true, true, true, true, true, true, false, false, false]);
});
