// Code-folder scans of the browser engine (docs/progress/CODEFOLDERS-WEB.md), Node side: ignore files read while walking,
// skipped folders never opened, counts by reason and folder, the review and preview shapes (contract.js SkipSummary /
// ScanPreview), include / respectGitignore, the large-folder confirmation, snapshots under the same rules, generated files.
import { test, expect } from 'playwright/test';
import { memoryDbs, coreDeps, sharedData, mod } from './_node.mjs';
import { FakeFs } from '../organize/_fakefs.mjs';

let W; let F; let X; let S; let T; let dbs; let deps; let shared;
test.beforeAll(async () => {
  [W, F, X, S, T] = await Promise.all(['engine/web/writer.js', 'engine/web/fs.js', 'engine/core/exclusions.js', 'engine/web/scan.js', 'engine/web/stages/text.js'].map(mod));
  deps = await coreDeps();
  shared = sharedData();
});
test.beforeEach(async () => { dbs = await memoryDbs(); });
test.afterEach(() => dbs.close());

/** A fake directory handle that records every folder that is listed and how many getFile() run at once. */
function dirHandle(name, tree, log = { listed: [], reads: 0, now: 0, most: 0 }, rel = '') {
  const at = (n) => (rel ? `${rel}/${n}` : n);
  const file = (n) => ({ kind: 'file', name: n, async getFile() {
    log.reads++; log.now++; log.most = Math.max(log.most, log.now);
    await new Promise((r) => { setImmediate(r); });
    log.now--;
    return new File([tree[n]], n, { lastModified: log.mtimes?.[at(n)] ?? 1700000000000 });
  } });
  const nf = () => Object.assign(new Error('nf'), { name: 'NotFoundError' });
  const kid = (n) => (typeof tree[n] === 'string' ? file(n) : dirHandle(n, tree[n], log, at(n)));
  return {
    kind: 'directory', name, log,
    async queryPermission() { return 'granted'; },
    async *entries() {
      log.listed.push(rel);
      if (log.listed.length > (log.denyAfter ?? Infinity)) throw Object.assign(new Error('denied'), { name: 'NotAllowedError' });
      for (const n of Object.keys(tree)) yield [n, kid(n)];
    },
    keys() { return { next: async () => ({ done: true }), return: async () => ({ done: true }) }; },
    async getDirectoryHandle(n) { if (typeof tree[n] !== 'object') throw nf(); return kid(n); },
    async getFileHandle(n) { if (typeof tree[n] !== 'string') throw nf(); return kid(n); },
    async isSameEntry(o) { return o === this; },
    async resolve() { return null; },
  };
}

function flat(tree, prefix = '') {
  return Object.entries(tree).flatMap(([n, v]) => (typeof v === 'string' ? [[prefix + n, v]] : flat(v, `${prefix}${n}/`)));
}

function mkFs({ constants = shared.constants, store = new Map() } = {}) {
  const sh = { ...shared, constants };
  const db = dbs.index;
  const repo = W.createRepo({ deps, shared: sh });
  const writer = W.createWriter({ db, constants });
  const idb = { get: async (s, k) => store.get(`${s}:${k}`), put: async (s, k, v) => { store.set(`${s}:${k}`, v); }, delete: async (s, k) => { store.delete(`${s}:${k}`); } };
  const fs = F.createFs({ db, writer, repo, deps, shared: sh, idb, emit: () => {}, settings: () => ({ 'privacy.sensitiveDefaults': true }), notice: () => {} });
  return { db, repo, writer, fs, store };
}
const small = (n) => ({ ...shared.constants, scan: { ...shared.constants.scan, confirmFiles: n } });
const rels = (db) => db.all('SELECT rel_path FROM files ORDER BY rel_path').map((r) => r.rel_path);

const WEB = () => ({
  '.git': { HEAD: 'ref: refs/heads/main\n', config: '[core]\n', info: { exclude: 'secret.txt\n' }, objects: { aa: { bb: 'x' } } },
  '.gitignore': '*.log\n!keep.log\n/data/\n/dist/\n', 'package.json': '{}', 'package-lock.json': '{}',
  'secret.txt': 's', 'a.log': 'l', 'keep.log': 'k',
  src: { 'app.ts': 'export {}', 'util.ts': 'export {}', '.gitignore': 'local.ts\n', 'local.ts': 'x', build: { 'helper.ts': 'h' } },
  dist: { 'bundle.js': 'b', 'b.css': 'c' }, data: { 'raw.csv': '1', 'more.csv': '2', 'x.log': 'l' },
  node_modules: { react: { 'index.js': 'r', node_modules: { dep: { 'i.js': 'i' } } } },
});
const TREE = () => ({
  web: WEB(), ml: { 'pyproject.toml': '', 'train.py': 'p', py311: { 'pyvenv.cfg': 'home = x', lib: { 'a.py': 'a', 'b.py': 'b' } } },
  Personal: { build: { 'plan.pdf': 'p' }, dist: { 'notes.txt': 'n' } }, 'todo.md': 't',
});
const KEPT = ['Personal/build/plan.pdf', 'Personal/dist/notes.txt', 'ml/pyproject.toml', 'ml/train.py', 'todo.md', 'web/.gitignore',
  'web/keep.log', 'web/package-lock.json', 'web/package.json', 'web/src/.gitignore', 'web/src/app.ts', 'web/src/build/helper.ts', 'web/src/util.ts'];

test('walk: ignore files, markers and project outputs; skipped folders are never listed; the same answer for a snapshot', async () => {
  const h = dirHandle('Code', TREE());
  const r = await F.walkHandle(h, { settings: {}, sensitive: true, maxFiles: 1e6 });
  expect(r.files.map((f) => f.rel).sort()).toEqual(KEPT);
  expect(r.files.find((f) => f.rel === 'web/package-lock.json').sens).toBe(2);
  expect(r.files.find((f) => f.rel === 'todo.md')).toEqual({ rel: 'todo.md', size: 1, mtime: 1700000000, sens: 0 });
  expect(h.log.listed.sort()).toEqual(['', 'Personal', 'Personal/build', 'Personal/dist', 'ml', 'ml/py311', 'web', 'web/src', 'web/src/build']);
  const reason = Object.fromEntries(r.tally.byReason().map(({ reason: k, ...n }) => [k, n]));
  expect(reason).toEqual({
    deps: { files: 0, folders: 1, uncounted: 1 }, venv: { files: 0, folders: 1, uncounted: 1 }, vcs: { files: 0, folders: 1, uncounted: 1 },
    'build-ambiguous': { files: 0, folders: 1, uncounted: 1 }, gitignore: { files: 2, folders: 1, uncounted: 1 }, 'git-exclude': { files: 1, folders: 0, uncounted: 0 },
  });

  const list = flat(TREE());
  const files = list.map(([rel, body]) => { const f = new File([body], rel.split('/').pop(), { lastModified: 1700000000000 }); Object.defineProperty(f, 'webkitRelativePath', { value: `Code/${rel}` }); return f; });
  const s = await F.walkFiles(files, null, { settings: {}, sensitive: true, maxFiles: 1e6 });
  expect(s.files.map((f) => f.rel).sort()).toEqual(KEPT);
  expect(s.tally.skipped()).toEqual({ files: list.length - KEPT.length, folders: 5, uncounted: 0 });   // a File list has every count
  expect(s.tally.byReason().find((x) => x.reason === 'deps')).toEqual({ reason: 'deps', files: 2, folders: 1, uncounted: 0 });
});

test('respectGitignore off keeps only the built-in rules; .siftignore always counts', async () => {
  const tree = TREE();
  tree.web['.siftignore'] = 'util.ts\n';
  const r = await F.walkHandle(dirHandle('Code', tree), { settings: { respectGitignore: false }, sensitive: true, maxFiles: 1e6 });
  const got = r.files.map((f) => f.rel);
  expect(got).toEqual(expect.arrayContaining(['web/a.log', 'web/secret.txt', 'web/data/raw.csv', 'web/src/local.ts']));
  expect(got.filter((x) => /util\.ts|node_modules|dist\/bundle|py311|\.git\//.test(x))).toEqual([]);
});

test('an unreadable sub-folder and unreadable ignore files do not stop the walk; the listing waits for the reads (bounded)', async () => {
  const tree = { big: {} };
  for (let i = 0; i < 5000; i++) tree.big[`f${i}`] = 'x';
  const h = dirHandle('D', tree);
  const r = await F.walkHandle(h, { settings: {}, maxFiles: 1e6 });
  expect(r.files).toHaveLength(5000);
  expect(h.log.reads).toBe(5000);
  expect(h.log.most).toBeLessThanOrEqual(32);
  const bad = dirHandle('D', { '.siftignore': 'x', 'a.txt': 'a', sub: {} });
  const sub = bad.entries;
  bad.entries = async function* entries() {
    for await (const [n, k] of sub.call(bad)) {
      if (n === '.siftignore') yield [n, { kind: 'file', name: n, async getFile() { throw Object.assign(new Error('x'), { name: 'NotReadableError' }); } }];
      else if (n === 'sub') yield [n, { kind: 'directory', name: n, async *entries() { throw Object.assign(new Error('x'), { name: 'NotAllowedError' }); } }];
      else yield [n, k];
    }
  };
  const b = await F.walkHandle(bad, { settings: {}, maxFiles: 10 });
  expect([b.files.map((f) => f.rel), b.failedDirs, b.unreadable]).toEqual([['a.txt'], ['sub'], ['.siftignore']]);
});

test('rootSkipSummary: what was skipped and why, counting on request, include brings a folder back', async () => {
  const { db, fs, store } = mkFs();
  const h = dirHandle('Code', TREE());
  const root = await fs.addRoot({ source: 'handle', handle: h });
  await fs.idle();
  expect(rels(db)).toEqual(KEPT);
  expect(fs.listRoots()[0]).toMatchObject({ state: 'ok', fileCount: KEPT.length, skipped: { files: 3, folders: 5, uncounted: 5 },
    settings: { exclude: [], namesOnly: [], include: [], respectGitignore: true } });
  const listed = h.log.listed.length;
  const s0 = await fs.rootSkipSummary(root.id);
  expect(h.log.listed.length).toBe(listed);                                  // without countMs nothing is opened
  expect(s0.included).toEqual({ files: KEPT.length, namesOnly: 1 });
  expect(s0.projects.map((p) => [p.root, p.kind, p.branch, p.files])).toEqual([['ml', 'python', null, 2], ['web', 'node', 'main', 8]]);
  expect(s0.projects[1].langs).toContain('TypeScript'.toLowerCase());
  const s1 = await fs.rootSkipSummary(root.id, { countMs: 5000 });
  expect(s1.skipped).toEqual({ files: 3 + 2 + 3 + 2 + 3 + 5 - 1, folders: 5, uncounted: 0 });
  const top = Object.fromEntries(s1.topSkipped.map((x) => [x.rel + (x.direct ? '/*' : ''), x]));
  expect(top['web/data']).toEqual({ rel: 'web/data', reason: 'gitignore', files: 3, direct: false, project: 'web', include: 'web/data',
    source: 'web/.gitignore', line: 3, pattern: '/data/' });
  expect(top['web/dist']).toMatchObject({ reason: 'build-ambiguous', files: 2, include: 'web/dist' });
  expect(top['web/.git']).toMatchObject({ reason: 'vcs', include: null });
  expect(top['ml/py311']).toMatchObject({ reason: 'venv', files: 3 });
  expect(s1.topSkipped.filter((x) => x.direct).map((x) => [x.rel, x.reason, x.files, x.include])).toEqual([
    ['web', 'gitignore', 1, 'web/*'], ['web/src', 'gitignore', 1, 'web/src/*'], ['web', 'git-exclude', 1, 'web/*']]);
  expect(s1.topIncluded[0]).toEqual({ rel: 'web', files: 8, exclude: 'web/**' });

  await fs.setRootSettings(root.id, { include: ['web/data'] });
  await fs.idle();
  expect(rels(db)).toEqual([...KEPT, 'web/data/more.csv', 'web/data/raw.csv', 'web/data/x.log'].sort());
  // counts of folders still skipped carry over; the folder brought back is no longer listed
  const s2 = await fs.rootSkipSummary(root.id);
  expect(s2.skipped.uncounted).toBe(0);
  expect(s2.topSkipped.some((x) => x.rel === 'web/data')).toBe(false);
  // an anchored exclude takes a top-level folder away, not every folder of that name
  await fs.setRootSettings(root.id, { exclude: ['ml/**'], include: [] });
  await fs.idle();
  expect(rels(db)).toEqual(KEPT.filter((x) => !x.startsWith('ml/')));
  expect(db.value("SELECT count(*) FROM files WHERE status <> 'ok'")).toBe(0);   // excluded = deleted, not missing
  await expect(fs.setRootSettings(root.id, { respectGitignore: 'yes' })).rejects.toMatchObject({ code: 'E_BAD_REQUEST' });

  // the summary survives a reload
  fs.close();
  const again = mkFs({ store }).fs;
  expect((await again.rootSkipSummary(root.id)).skipped).toEqual((await fs.rootSkipSummary(root.id)).skipped);
  await again.removeRoot(root.id);
  expect(JSON.parse(db.value("SELECT value FROM settings WHERE key = 'roots.scans'"))).toEqual({});
  await expect(again.rootSkipSummary(root.id)).rejects.toMatchObject({ code: 'E_NOT_FOUND' });
});

test("include 'X/*' brings back the loose files of X, not the skipped folders beside them; no include that has no effect", async () => {
  const { db, fs } = mkFs();
  const tree = TREE();
  Object.assign(tree.web, { 'mod.pyc': 'c', '.coverage': 'c', 'x.tsbuildinfo': 'c', target: { 'z.o': 'z' } });
  const root = await fs.addRoot({ source: 'handle', handle: dirHandle('Code', tree) });
  await fs.idle();
  const before = rels(db);
  const loose = (await fs.rootSkipSummary(root.id)).topSkipped.filter((x) => x.direct && x.rel === 'web');
  expect(Object.fromEntries(loose.map((x) => [x.reason, x.include]))).toEqual({ gitignore: 'web/*', 'git-exclude': 'web/*', cache: null, build: null });
  await fs.setRootSettings(root.id, { include: ['web/*'] });
  await fs.idle();
  expect(rels(db)).toEqual([...before, 'web/a.log', 'web/secret.txt'].sort());
});

test('lockfiles, minified and generated names are names-only but not private; an older index is corrected', async () => {
  const { db, fs } = mkFs();
  const tree = { 'yarn.lock': 'l', 'x.min.js': 'm', '.env': 'KEY=1', 'a.txt': 'a' };
  const root = await fs.addRoot({ source: 'handle', handle: dirHandle('D', tree) });
  await fs.idle();
  const sens = () => Object.fromEntries(db.all('SELECT name, sensitivity AS s FROM files').map((r) => [r.name, r.s]));
  expect(sens()).toEqual({ 'yarn.lock': 2, 'x.min.js': 2, '.env': 1, 'a.txt': 0 });
  expect(db.all('SELECT DISTINCT f.name FROM tasks t JOIN files f ON f.id = t.file_id')).toEqual([{ name: 'a.txt' }]);
  db.run("UPDATE files SET sensitivity = 1 WHERE name = 'yarn.lock'");
  await fs.rescan(root.id);
  await fs.idle();
  expect(sens()['yarn.lock']).toBe(2);
});

test('a folder of a repository: its own .gitignore counts although .git is above it; a stray one deeper does not', async () => {
  const kept = async (tree) => (await F.walkHandle(dirHandle('app', tree), { settings: {}, maxFiles: 1e6 })).files.map((f) => f.rel).sort();
  expect(await kept({ '.gitignore': '*.log\nsecret/\n', 'package.json': '{}', 'a.log': 'l', secret: { k: 'k' }, src: { 'b.log': 'l', 'x.ts': 'x' } }))
    .toEqual(['.gitignore', 'package.json', 'src/x.ts']);
  expect(await kept({ notes: { '.gitignore': '*.log\n', 'a.log': 'l' } })).toEqual(['notes/.gitignore', 'notes/a.log']);
});

test('the include glob of a review row brings back that folder only', async () => {
  const repo = () => ({ '.git': { HEAD: 'x' }, '.gitignore': '/data/\n', data: { 'big.csv': '1' } });
  const tree = { '.gitignore': '/data/\n', data: { 'a.csv': '1' }, p1: repo(), p2: repo() };
  const { db, fs } = mkFs();
  const root = await fs.addRoot({ source: 'handle', handle: dirHandle('Code', tree) });
  await fs.idle();
  const rows = (await fs.rootSkipSummary(root.id)).topSkipped.filter((x) => x.reason === 'gitignore');
  expect(rows.map((x) => [x.rel, x.include])).toEqual([['data', '/data'], ['p1/data', 'p1/data'], ['p2/data', 'p2/data']]);
  await fs.setRootSettings(root.id, { include: [rows[0].include] });
  await fs.idle();
  expect(rels(db).filter((r) => r.endsWith('.csv'))).toEqual(['data/a.csv']);
});

test('excluded folders are not opened and are one row each; more than 200 of them can be unticked; no move target', async () => {
  const { db, fs } = mkFs({ constants: small(20) });
  const tree = { keep: { 'k.txt': 'k' }, 'top.txt': 't' };
  for (let i = 0; i < 300; i++) tree[`Proj ${i}`] = { 'package.json': '{}', src: { 'a.js': 'a', lib: { 'b.js': 'b' } } };
  const h = dirHandle('Work', tree);
  const root = await fs.addRoot({ source: 'handle', handle: h });
  await fs.idle();
  const p = fs.scanPreview(root.id);
  expect(p.folders).toHaveLength(301);
  h.log.listed.length = 0;
  await fs.setRootSettings(root.id, { exclude: p.folders.filter((f) => f.rel !== 'keep').map((f) => f.exclude) });
  await fs.idle();
  expect(rels(db)).toEqual(['keep/k.txt', 'top.txt']);
  expect(h.log.listed.sort()).toEqual(['', 'keep']);
  const s = await fs.rootSkipSummary(root.id, { countMs: 5000 });
  // nor to count what is in them: the user said to leave them alone
  expect(s.byReason).toEqual([{ reason: 'excluded', files: 0, folders: 300, uncounted: 0 }]);
  expect(s.canCount).toBe(true);
  expect(s.topSkipped).toHaveLength(100);
  expect(s.topSkipped.every((x) => !x.rel.includes('/') && x.files === null && x.include === null)).toBe(true);
  expect(h.log.listed.sort()).toEqual(['', 'keep']);
  expect(s.projects).toEqual([]);
  expect(await fs.listDir(root.id)).toEqual([{ name: 'keep', rel: 'keep' }]);
  await expect(fs.setRootSettings(root.id, { exclude: Array(5001).fill('x/**') })).rejects.toMatchObject({ code: 'E_BAD_REQUEST' });
});

test('the review keeps rows for small build-ambiguous folders', async () => {
  const tree = { app: { 'go.mod': 'm', vendor: { 'v.go': 'v' } } };
  for (let i = 0; i < 150; i++) tree[`n${i}`] = { node_modules: { a: 'a', b: 'b', c: 'c' } };
  const r = await F.walkHandle(dirHandle('D', tree), { settings: {}, maxFiles: 1e6 });
  const c = new S.SkipCounter(dirHandle('D', tree), r.tally);
  await c.run(5000);
  const top = r.tally.topSkipped(r.filter);
  expect(top).toHaveLength(100);
  expect(top[99]).toMatchObject({ rel: 'app/vendor', reason: 'build-ambiguous', files: 1, include: 'app/vendor' });
});

test('counting after a reload while the large-folder question is open; without access the count says so', async () => {
  const { db, fs, store } = mkFs({ constants: small(5) });
  const tree = { app: { 'package.json': '{}', node_modules: { a: { 'i.js': 'i', 'j.js': 'j' } } }, d: {} };
  for (let i = 0; i < 40; i++) tree.d[`f${i}`] = 'f';
  const h = dirHandle('Work', tree);
  const root = await fs.addRoot({ source: 'handle', handle: h });
  await fs.idle();
  expect(await fs.rootSkipSummary(root.id)).toMatchObject({ skipped: { files: 0, folders: 1, uncounted: 1 }, canCount: true });
  fs.close();

  const locked = mkFs({ constants: small(5), store }).fs;
  h.queryPermission = async () => 'prompt';
  await locked.startup();
  expect(await locked.rootSkipSummary(root.id, { countMs: 1000 })).toMatchObject({ skipped: { uncounted: 1 }, canCount: false });
  locked.close();

  h.queryPermission = async () => 'granted';
  db.run("UPDATE roots SET state = 'needs_attention'");
  const next = mkFs({ constants: small(5), store }).fs;
  await next.startup();
  const reads = h.log.reads;
  let s; let turns = 0;
  do { s = await next.rootSkipSummary(root.id, { countMs: 1000 }); } while (s.skipped.uncounted && s.canCount && ++turns < 10);
  expect(s).toMatchObject({ skipped: { files: 2, folders: 1, uncounted: 0 }, included: { files: 41 }, canCount: true });
  expect(h.log.reads - reads).toBeLessThan(3);                              // ignore files and the like, never the files
  expect(rels(db)).toEqual([]);
  expect(next.scanPreview(root.id)).toMatchObject({ needsConfirm: true, files: 41, skipped: { files: 2, uncounted: 0 } });
});

test('access lost while counting: those folders stay uncounted and are counted once it is back', async () => {
  const { fs } = mkFs();
  const tree = { node_modules: {}, 'a.txt': 'a' };
  for (let i = 0; i < 30; i++) tree.node_modules[`p${i}`] = { 'a.js': 'a', lib: { 'b.js': 'b' } };
  const log = { listed: [], reads: 0, now: 0, most: 0, denyAfter: Infinity };
  const h = dirHandle('D', tree, log);
  h.queryPermission = async () => (log.listed.length > log.denyAfter ? 'denied' : 'granted');
  const root = await fs.addRoot({ source: 'handle', handle: h });
  await fs.idle();
  log.denyAfter = log.listed.length + 10;
  const lost = await fs.rootSkipSummary(root.id, { countMs: 1000 });
  expect(lost).toMatchObject({ skipped: { files: 0, uncounted: 1 }, canCount: false });
  log.denyAfter = Infinity;
  await fs.rescan(root.id);
  await fs.idle();
  expect((await fs.rootSkipSummary(root.id)).skipped).toEqual({ files: 0, folders: 1, uncounted: 1 });   // no false 0 carried over
  expect(await fs.rootSkipSummary(root.id, { countMs: 5000 })).toMatchObject({ skipped: { files: 60, uncounted: 0 }, canCount: true });
});

test('one unreadable skipped folder is left uncounted, the others are counted, and asking again ends', async () => {
  const tree = { a: { node_modules: { x: 'x' } }, b: { node_modules: { y: 'y' } } };
  const { fs } = mkFs();
  const root = await fs.addRoot({ source: 'handle', handle: dirHandle('D', tree) });
  await fs.idle();
  Object.defineProperty(tree.b, 'node_modules', { enumerable: true, get() { throw Object.assign(new Error('x'), { name: 'NotAllowedError' }); } });
  expect(await fs.rootSkipSummary(root.id, { countMs: 1000 })).toMatchObject({ skipped: { files: 1, folders: 2, uncounted: 1 }, canCount: false });
});

test('a big snapshot walk lets the engine answer in between', async () => {
  const files = []; const paths = [];
  for (let i = 0; i < 120000; i++) { files.push({ name: 'f', size: 1, lastModified: 0 }); paths.push(`d${i % 400}/e${i % 7}/f${i}.txt`); }
  let ticks = 0;
  const t = setInterval(() => { ticks++; }, 5);
  const r = await F.walkFiles(files, paths, { settings: {}, maxFiles: 1e6 });
  clearInterval(t);
  expect(r.files).toHaveLength(120000);
  expect(ticks).toBeGreaterThan(2);
});

test('files indexed before a .gitignore covered them are removed, not "vanished"', async () => {
  const { db, repo, fs } = mkFs();
  const tree = { app: { '.git': { HEAD: 'ref: refs/heads/main' }, 'a.ts': 'a', out2: {} } };
  for (let i = 0; i < 80; i++) tree.app.out2[`f${i}.js`] = `f${i}`;
  const root = await fs.addRoot({ source: 'handle', handle: dirHandle('Code', tree) });
  await fs.idle();
  expect(rels(db)).toHaveLength(81);
  const f7 = db.value("SELECT id FROM files WHERE name = 'f7.js'");
  repo.tagFiles(db, [f7], ['keep me']);
  tree.app['.gitignore'] = 'out2/\n';
  await fs.rescan(root.id);
  await fs.idle();
  // its tags wait for the file (storage.js retryPending applies them when the folder is included again)
  expect(repo.getSetting(db, 'import.pending', [])).toMatchObject([{ relPath: 'app/out2/f7.js', rootName: 'Code', tags: ['keep me'] }]);
  expect(rels(db)).toEqual(['app/.gitignore', 'app/a.ts']);
  expect(fs.listRoots()[0]).toMatchObject({ state: 'ok', attention: null });
  // a whole folder that really vanished is still only marked missing
  delete tree.app;
  await fs.rescan(root.id);
  await fs.idle();
  expect(db.all('SELECT DISTINCT status FROM files')).toEqual([{ status: 'missing' }]);
});

test('system and excluded folders are never opened to be counted; excluded ones keep rows in the review', async () => {
  const tree = { '.Trash': { Old: { 'x.db': 'x' } }, mine: { 'a.txt': 'a' }, zz: { 'z.txt': 'z' }, app: { 'package.json': '{}', } };
  for (let i = 0; i < 120; i++) tree.app[`p${i}`] = { node_modules: { 'i.js': 'i' } };
  const { fs } = mkFs();
  const h = dirHandle('Me', tree);
  const root = await fs.addRoot({ source: 'handle', handle: h });
  await fs.setRootSettings(root.id, { exclude: ['zz/**', 'app/p7/**'] });
  await fs.idle();
  h.log.listed.length = 0;
  const s = await fs.rootSkipSummary(root.id, { countMs: 5000 });
  expect(h.log.listed.filter((d) => !d.endsWith("node_modules"))).toEqual([]);
  expect(h.log.listed.filter((d) => /^(\.Trash|zz|app\/p7)(\/|$)/.test(d))).toEqual([]);
  expect(s.skipped).toEqual({ files: 119, folders: 122, uncounted: 0 });
  expect(s.byReason.find((x) => x.reason === 'system')).toEqual({ reason: 'system', files: 0, folders: 1, uncounted: 0 });
  expect(s.topSkipped).toHaveLength(100);
  expect(s.topSkipped.filter((x) => x.reason === 'excluded').map((x) => [x.rel, x.files])).toEqual([['app/p7', null], ['zz', null]]);
  // a snapshot knows the numbers for free, but says the same
  const snap = await F.walkFiles(flat({ '.Trash': { a: '1' }, 'b.txt': 'b' }).map(([rel, v]) => new File([v], rel.split('/').pop())), ['.Trash/a', 'b.txt'], { settings: {}, maxFiles: 1e6 });
  expect(snap.tally.summary(snap.filter).skipped).toEqual({ files: 0, folders: 1, uncounted: 0 });
});

test('a parent keeps what its absorbed folders were told, for them only', async () => {
  const kidTree = { '.git': { HEAD: 'x' }, '.gitignore': '*.log\ndata/\n', 'a.log': 'l', secret: { 's.txt': 's' }, 'keep.txt': 'k', data: { 'x.csv': 'x' }, sub: { data: { 'y.csv': 'y' }, 'n.key2': 'n' } };
  const inTree = { 'package.json': '{}', '.gitignore': '*.log\n', '.git': { HEAD: 'x' }, 'b.log': 'l', secret: { 't.txt': 't' } };
  const { db, fs } = mkFs();
  const kid = dirHandle('Kid', kidTree);
  const deep = dirHandle('Deep', inTree);
  const a = await fs.addRoot({ source: 'handle', handle: kid });
  const b = await fs.addRoot({ source: 'handle', handle: deep });
  await fs.setRootSettings(a.id, { exclude: ['secret'], namesOnly: ['sub/*.key2'], include: ['/data'], acceptLarge: true });
  await fs.setRootSettings(b.id, { respectGitignore: false });
  await fs.idle();
  const id = db.value("SELECT id FROM files WHERE rel_path = 'data/x.csv'");
  expect(rels(db)).toEqual(['.gitignore', '.gitignore', 'b.log', 'data/x.csv', 'keep.txt', 'package.json', 'secret/t.txt', 'sub/n.key2']);
  const top = dirHandle('Top', { Kid: kidTree, x: { Deep: inTree }, o: { '.git': { HEAD: 'x' }, '.gitignore': '*.log\n', 'c.log': 'l', secret: { 'u.txt': 'u' } } });
  top.resolve = async (h) => (h === kid ? ['Kid'] : h === deep ? ['x', 'Deep'] : null);
  const t = await fs.addRoot({ source: 'handle', handle: top });
  await fs.idle();
  const root = fs.listRoots()[0];
  expect(fs.listRoots()).toHaveLength(1);
  expect(root).toMatchObject({ id: t.id, state: 'ok', settings: { exclude: ['Kid/**/secret'], namesOnly: ['Kid/sub/*.key2'], include: ['Kid/data'], respectGitignore: true } });
  expect(Object.keys(root.settings).sort()).toEqual(['exclude', 'include', 'namesOnly', 'respectGitignore']);
  expect(rels(db)).toEqual(['Kid/.gitignore', 'Kid/data/x.csv', 'Kid/keep.txt', 'Kid/sub/n.key2', 'o/.gitignore', 'o/secret/u.txt',
    'x/Deep/.gitignore', 'x/Deep/b.log', 'x/Deep/package.json', 'x/Deep/secret/t.txt']);
  expect(db.value("SELECT id FROM files WHERE rel_path = 'Kid/data/x.csv'")).toBe(id);
  expect(db.value("SELECT sensitivity FROM files WHERE rel_path = 'Kid/sub/n.key2'")).toBe(1);
  expect(JSON.parse(db.value('SELECT settings FROM roots')).acceptLarge).toBe(undefined);
  // other settings keep the internal list; a new answer for the whole folder replaces it
  await fs.setRootSettings(t.id, { exclude: [] });
  await fs.idle();
  expect(rels(db)).toContain('x/Deep/b.log');
  await fs.setRootSettings(t.id, { respectGitignore: false });
  await fs.setRootSettings(t.id, { respectGitignore: true });
  await fs.idle();
  expect(rels(db).filter((r) => r.endsWith('.log'))).toEqual([]);
});

test('ignore files that would drop much of an index for the first time ask first', async () => {
  for (const answer of ['remove', 'keep']) {
    const tree = { notes: many(60, (i) => `n${i}.txt`), src: many(60, (i) => `s${i}.txt`) };
    const old = [...Object.keys(tree.notes).map((n) => `notes/${n}`), ...Object.keys(tree.src).map((n) => `src/${n}`)];
    tree['.gitignore'] = 'notes/\n';
    tree.src['new.txt'] = 'n';
    const { db, fs, root, again } = await oldIndex(shared.constants, tree, old);
    await fs.rescan(root.id);
    await fs.idle();
    const asked = { state: 'needs_attention', attention: { reason: 'many_ignored', files: 60 } };
    expect(fs.listRoots()[0]).toMatchObject(asked);
    expect(rels(db)).toHaveLength(122);                                       // the rest goes on
    const next = again();                                                     // the question survives a reload
    expect(next.listRoots()[0]).toMatchObject(asked);
    await next.rescan(root.id);
    await next.idle();
    expect(next.listRoots()[0]).toMatchObject(asked);
    if (answer === 'remove') {
      delete tree.src;                                                        // the answer is not about files that vanished meanwhile
      await next.rescan(root.id, { acceptMissing: true });
      await next.idle();
      expect(next.listRoots()[0]).toMatchObject({ state: 'needs_attention', attention: { reason: 'many_vanished', vanished: 61 } });
      expect(rels(db).filter((r) => r.startsWith('notes/'))).toEqual([]);
      expect(db.value("SELECT count(*) FROM files WHERE status = 'missing'")).toBe(0);
    } else {
      await next.setRootSettings(root.id, { respectGitignore: false });
      await next.idle();
      expect(next.listRoots()[0]).toMatchObject({ state: 'ok', attention: null });
      expect(rels(db)).toHaveLength(122);
    }
    await next.removeRoot(root.id);
  }
});

test('large folder: nothing is indexed or read before the OK; the preview survives a reload; acceptLarge is remembered', async () => {
  const { db, fs, store } = mkFs({ constants: small(20) });
  const tree = { game: { 'project.godot': '', textures: {} }, notes: { 'n.txt': 'n' }, 'top.txt': 't' };
  for (let i = 0; i < 300; i++) tree.game.textures[`t${i}.png`] = 'p';
  const h = dirHandle('Work', tree);
  const root = await fs.addRoot({ source: 'handle', handle: h });
  await fs.idle();
  expect(rels(db)).toEqual([]);
  expect(h.log.reads).toBeLessThan(60);
  expect(fs.listRoots()[0]).toMatchObject({ state: 'needs_attention', attention: { reason: 'large_folder', files: 303 } });
  const want = { rootId: root.id, needsConfirm: true, files: 303, looseFiles: 1, threshold: 20, maxFiles: 100000, folders: [
    { rel: 'game', name: 'game', files: 301, skippedFolders: 0, exclude: 'game/**', project: 'game', kind: 'godot' },
    { rel: 'notes', name: 'notes', files: 1, skippedFolders: 0, exclude: 'notes/**', project: null, kind: null }] };
  expect(fs.scanPreview(root.id)).toMatchObject(want);
  fs.close();

  const next = mkFs({ constants: small(20), store }).fs;
  await next.startup();
  await next.idle();
  expect(h.log.reads).toBeLessThan(60);                                     // the stored question is asked again, no new walk
  expect(next.scanPreview(root.id)).toMatchObject(want);
  // unticking the big folder answers it: what is left is small
  await next.setRootSettings(root.id, { exclude: ['game/**'] });
  await next.idle();
  expect(rels(db)).toEqual(['notes/n.txt', 'top.txt']);
  expect(next.listRoots()[0]).toMatchObject({ state: 'ok', attention: null });
  // ticking it again asks again; rescan({acceptLarge}) indexes it and later scans never ask
  await next.setRootSettings(root.id, { exclude: [] });
  await next.idle();
  expect(next.listRoots()[0].attention).toEqual({ reason: 'large_folder', files: 303 });
  expect(rels(db)).toHaveLength(2);                                         // what was there stays searchable meanwhile
  await next.rescan(root.id, { acceptLarge: true });
  expect(next.listRoots()[0]).toMatchObject({ state: 'scanning', attention: null });
  await next.idle();
  expect(rels(db)).toHaveLength(303);
  for (let i = 0; i < 100; i++) tree.notes[`m${i}.txt`] = 'm';
  await next.rescan(root.id);
  await next.idle();
  expect(rels(db)).toHaveLength(403);
  expect(next.scanPreview(root.id)).toMatchObject({ needsConfirm: false, files: 403 });
  expect(next.listRoots()[0].settings).toEqual({ exclude: [], namesOnly: [], include: [], respectGitignore: true });
});

test('large snapshot: the same question; the files of a closed page are asked for again', async () => {
  const { db, fs, store } = mkFs({ constants: small(5) });
  const paths = Array.from({ length: 9 }, (_, i) => `d${i % 2}/f${i}.txt`);
  const files = paths.map((p) => new File([p], p.split('/')[1]));
  const root = await fs.addRoot({ source: 'files', files, paths, name: 'Drop' });
  await fs.idle();
  expect(fs.scanPreview(root.id)).toMatchObject({ needsConfirm: true, files: 9, folders: [{ rel: 'd0', files: 5 }, { rel: 'd1', files: 4 }] });
  const later = mkFs({ constants: small(5), store }).fs;
  await later.startup();
  expect(later.listRoots()[0]).toMatchObject({ state: 'ok', attention: null });
  await fs.setRootSettings(root.id, { acceptLarge: true });
  await fs.idle();
  expect(rels(db)).toHaveLength(9);
});

test('a truncated walk that sees other files than the last one never goes past web.maxFiles', async () => {
  const constants = { ...shared.constants, web: { ...shared.constants.web, maxFiles: 10 } };
  const { db, fs } = mkFs({ constants });
  const tree = {};
  for (let i = 0; i < 20; i++) tree[`a${i}.txt`] = 'a';
  const root = await fs.addRoot({ source: 'handle', handle: dirHandle('D', tree) });
  await fs.idle();
  expect(rels(db)).toHaveLength(10);
  const old = Object.entries(tree);
  for (const [n] of old) delete tree[n];
  for (const [n, v] of old.reverse()) tree[n] = v;                          // the listing order changed
  await fs.rescan(root.id);
  await fs.idle();
  expect(db.value("SELECT count(*) FROM files WHERE status = 'ok'")).toBe(10);
});

test('text stage: generated code is names-only unless the folder includes that file by name', async () => {
  const text = '// Code generated by protoc-gen-go. DO NOT EDIT.\npackage api\n\nfunc Hello() {}\n';
  const extract = { extract: async () => ({ text, symbols: 'Hello', metaText: '' }) };
  const file = { id: 1, name: 'api.go', rel_path: 'svc/api.go', kind: 'code', size: 9, ext: 'go', sensitivity: 0 };
  const run = (include, t = text) => T.stage.run(file, { getFile: async () => new Blob(['x']), extract: { extract: async () => ({ ...(await extract.extract()), text: t }) }, rootSettings: () => ({ include }) });
  expect(await run([])).toMatchObject({ skip: 'generated', doc: { content: '', symbols: '' } });
  expect((await run(['svc/api.go'])).doc.content).toBe(text);
  expect((await run([], 'package api\n')).skip).toBeUndefined();

  // naming the file later reads it after all
  const { db, repo, fs } = mkFs();
  const root = await fs.addRoot({ source: 'handle', handle: dirHandle('Code', { svc: { 'api.go': text } }) });
  await fs.idle();
  const id = db.value('SELECT id FROM files');
  repo.enqueue(db, id, { text: 1 });
  db.run("UPDATE tasks SET state = 1 WHERE stage = 'text'");
  expect(repo.applyResult(db, id, 'text', await run([]))).toBe('skipped');
  await fs.setRootSettings(root.id, { include: ['svc/api.go'] });
  await fs.idle();
  expect(db.value("SELECT state FROM tasks WHERE stage = 'text'")).toBe(0);
});

test('SkipCounter counts in slices and never opens a folder twice', async () => {
  const tree = { node_modules: {} };
  for (let i = 0; i < 40; i++) tree.node_modules[`p${i}`] = { 'a.js': 'a', lib: { 'b.js': 'b', 'c.js': 'c' } };
  const h = dirHandle('D', tree);
  const r = await F.walkHandle(h, { settings: {}, maxFiles: 10 });
  h.log.listed.length = 0;
  const c = new S.SkipCounter(h, r.tally);
  let turns = 0;
  while (r.tally.skipped().uncounted && turns++ < 500) await c.run(0.5);
  expect(r.tally.skipped()).toEqual({ files: 120, folders: 1, uncounted: 0 });
  expect(h.log.listed).toHaveLength(81);
  expect(new Set(h.log.listed).size).toBe(81);
  expect(X.HARD_REASONS.has('deps')).toBe(false);
});

test('hash tasks: one pass per size after the rows; a scan cut short before it is made good at the next start', async () => {
  const { db, fs, store } = mkFs();
  const tree = { 'a.bin': 'same', 'b.bin': 'same', 'c.bin': 'other', 'package-lock.json': 'same' };
  const root = await fs.addRoot({ source: 'handle', handle: dirHandle('D', tree) });
  await fs.idle();
  const hashed = () => db.all("SELECT f.name FROM tasks t JOIN files f ON f.id = t.file_id WHERE t.stage = 'hash' ORDER BY f.name").map((r) => r.name);
  expect(hashed()).toEqual(['a.bin', 'b.bin']);
  db.run("DELETE FROM tasks WHERE stage = 'hash'");
  db.run("UPDATE roots SET state = 'scanning' WHERE id = ?", [root.id]);
  fs.close();
  const next = mkFs({ store }).fs;
  await next.startup();
  await next.idle();
  expect(hashed()).toEqual(['a.bin', 'b.bin']);
});

test('a file kept private for its content stays so on the next scan, and is read again only when it changes', async () => {
  const { db, repo, fs } = mkFs();
  const tree = { 'notes.txt': 'n' };
  const root = await fs.addRoot({ source: 'handle', handle: dirHandle('D', tree) });
  await fs.idle();
  const id = db.value('SELECT id FROM files');
  repo.enqueue(db, id, { text: 1 });
  db.run("UPDATE tasks SET state = 1 WHERE stage = 'text'");
  repo.applyResult(db, id, 'text', { doc: { content: '-----BEGIN RSA PRIVATE KEY-----\nabc\n-----END RSA PRIVATE KEY-----' } });
  const sens = () => db.value('SELECT sensitivity FROM files');
  const waiting = () => db.value('SELECT count(*) FROM tasks WHERE state = 0');
  expect([sens(), waiting()]).toEqual([1, 0]);
  await fs.rescan(root.id);
  await fs.idle();
  expect([sens(), waiting()]).toEqual([1, 0]);
  tree['notes.txt'] = 'no key any more';
  await fs.rescan(root.id);
  await fs.idle();
  expect(sens()).toBe(0);
  expect(waiting()).toBeGreaterThan(0);
});

for (const hashed of ['before', 'after']) test(`a file kept private for its content stays so when only its time changes (quick hash ${hashed} the text)`, async () => {
  const { db, repo, fs } = mkFs();
  const key = '-----BEGIN RSA PRIVATE KEY-----\nabc\n-----END RSA PRIVATE KEY-----';
  const tree = { 'notes.txt': key };
  const mtimes = { 'notes.txt': 1700000000000 };
  const h = dirHandle('D', tree, { listed: [], reads: 0, now: 0, most: 0, mtimes });
  const root = await fs.addRoot({ source: 'handle', handle: h });
  await fs.idle();
  if (hashed === 'before') expect(await fs.backfillQuickHashes(10)).toBe(1);
  const id = db.value('SELECT id FROM files');
  repo.enqueue(db, id, { text: 1 });
  db.run("UPDATE tasks SET state = 1 WHERE stage = 'text'");
  repo.applyResult(db, id, 'text', { doc: { content: key } });
  if (hashed === 'after') expect(await fs.backfillQuickHashes(10)).toBe(1);
  const row = () => db.get('SELECT sensitivity AS s, mtime AS m FROM files');
  expect(row()).toEqual({ s: 1, m: 1700000000 });
  mtimes['notes.txt'] += 60000;
  await fs.rescan(root.id);
  await fs.idle();
  expect(row()).toEqual({ s: 1, m: 1700000060 });
  expect(db.value('SELECT count(*) FROM tasks WHERE state = 0')).toBe(0);
  tree['notes.txt'] = key.replace(/KEY/g, 'XXX');                          // the same size, other content
  mtimes['notes.txt'] += 60000;
  await fs.rescan(root.id);
  await fs.idle();
  expect(row()).toEqual({ s: 0, m: 1700000120 });
  expect(db.value('SELECT count(*) FROM tasks WHERE state = 0')).toBeGreaterThan(0);
});

test('taking back an include reads the files it named again, so generated ones lose their text', async () => {
  const { db, repo, fs } = mkFs();
  const root = await fs.addRoot({ source: 'handle', handle: dirHandle('Code', { svc: { 'api.go': 'package api', 'b.go': 'package b' } }) });
  await fs.idle();
  await fs.setRootSettings(root.id, { include: ['svc/api.go'] });
  await fs.idle();
  for (const { id } of db.all('SELECT id FROM files')) repo.enqueue(db, id, { text: 1 });
  db.run("UPDATE tasks SET state = 2 WHERE stage = 'text'");
  const waiting = () => db.all("SELECT f.name FROM tasks t JOIN files f ON f.id = t.file_id WHERE t.stage = 'text' AND t.state = 0").map((r) => r.name);
  await fs.setRootSettings(root.id, { namesOnly: ['zzz'] });
  await fs.idle();
  expect(waiting()).toEqual([]);
  await fs.setRootSettings(root.id, { include: [] });
  await fs.idle();
  expect(waiting()).toEqual(['api.go']);
});

test('file events: skipped folders cause no scan; a branch switch, .git/info/exclude and a new or removed .git do', async () => {
  let emit = null;
  const before = globalThis.FileSystemObserver;
  globalThis.FileSystemObserver = class { constructor(cb) { emit = cb; } async observe() {} disconnect() {} };
  const realTimeout = globalThis.setTimeout;
  try {
    const { fs } = mkFs();
    await fs.addRoot({ source: 'handle', handle: dirHandle('Code', TREE()) });
    await fs.idle();
    expect(emit).toBeTruthy();
    const scans = (type, rel, from) => {
      let n = 0;
      globalThis.setTimeout = (f, ms, ...a) => { if (ms >= 3000) { n++; return 0; } return realTimeout(f, ms, ...a); };
      try { emit([{ type, relativePathComponents: rel.split('/'), relativePathMovedFrom: from ? from.split('/') : null }]); } finally { globalThis.setTimeout = realTimeout; }
      return n;
    };
    for (const [type, rel, from] of [['modified', 'web/.git/index'], ['modified', 'web/.git'], ['appeared', 'web/node_modules/x/a.js'],
      ['modified', 'web/node_modules/x/.git/HEAD'], ['moved', 'web/.git/index', 'web/.git/index.lock'], ['appeared', 'web/dist/x.js']]) {
      expect([type, rel, scans(type, rel, from)]).toEqual([type, rel, 0]);
    }
    for (const [type, rel, from] of [['moved', 'web/.git/HEAD', 'web/.git/HEAD.lock'], ['modified', 'web/.git/info/exclude'], ['modified', '.git/HEAD'],
      ['appeared', 'ml/.git'], ['disappeared', 'web/.git'], ['modified', 'web/src/app.ts']]) {
      expect([type, rel, scans(type, rel, from)]).toEqual([type, rel, 1]);
    }
  } finally {
    if (before === undefined) delete globalThis.FileSystemObserver; else globalThis.FileSystemObserver = before;
  }
});

/** Rows of an index made before the code-folder rules: everything in a folder was indexed. */
function oldRows(db, repo, rootId, list) {
  db.exec('BEGIN');
  for (const rel of list) {
    const name = rel.split('/').pop();
    repo.upsertFile(db, { root_id: rootId, rel_path: rel, path: `/Code/${rel}`, name, ext: name.split('.').pop(), kind: 'text', size: 1, mtime: 1700000000, status: 'ok' });
  }
  db.exec('COMMIT');
}
/** A root whose index already holds `list` and that was never asked the large-folder question. */
async function oldIndex(constants, tree, list) {
  const x = mkFs({ constants });
  const h = dirHandle('Code', {});
  const root = await x.fs.addRoot({ source: 'handle', handle: h });
  await x.fs.idle();
  oldRows(x.db, x.repo, root.id, list);
  x.fs.close();
  x.repo.setSetting(x.db, 'roots.scans', null);                             // written by a version that did not know it
  x.store.set(`handles:${root.id}`, dirHandle('Code', tree));
  const next = mkFs({ constants, store: x.store });
  return { ...next, root, again: () => { next.fs.close(); return mkFs({ constants, store: x.store }).fs; } };
}
const many = (n, name) => Object.fromEntries(Array.from({ length: n }, (_, i) => [name(i), 'x']));

test('large folder: rows the new rules drop do not hide the question; rows that stay do not ask again', async () => {
  const dist = many(60, (i) => `b${i}.js`);
  const junk = Object.keys(dist).map((n) => `app/dist/${n}`);
  const tree = { app: { 'package.json': '{}', dist, src: many(60, (i) => `s${i}.ts`) } };
  const { db, fs, root } = await oldIndex(small(20), tree, junk);
  await fs.rescan(root.id);
  await fs.idle();
  expect(fs.listRoots()[0]).toMatchObject({ state: 'needs_attention', attention: { reason: 'large_folder', files: 61 } });
  expect(rels(db)).toEqual([...junk].sort());                               // nothing added, nothing removed before the answer
  await fs.setRootSettings(root.id, { acceptLarge: true });
  await fs.idle();
  expect(rels(db)).toHaveLength(61);
  expect(rels(db).some((r) => r.startsWith('app/dist/'))).toBe(false);
  // confirmed: later scans never ask, also with many more files
  Object.assign(tree.app.src, many(50, (i) => `more${i}.ts`));
  await fs.rescan(root.id);
  await fs.idle();
  expect(fs.listRoots()[0]).toMatchObject({ state: 'ok', attention: null, fileCount: 111 });
});

test('large folder: an index from before the question is not asked about files it has, only about too many new ones', async () => {
  const src = many(60, (i) => `s${i}.ts`);
  const tree = { app: { 'package.json': '{}', src } };
  const { db, fs, root } = await oldIndex(small(20), tree, Object.keys(src).map((n) => `app/src/${n}`));
  const add = async (n, name) => { Object.assign(src, many(n, name)); await fs.rescan(root.id); await fs.idle(); return fs.listRoots()[0]; };
  expect(await add(19, (i) => `a${i}.ts`)).toMatchObject({ state: 'ok', fileCount: 80 });       // 19 + package.json = 20 to add
  expect(await add(20, (i) => `b${i}.ts`)).toMatchObject({ state: 'ok', fileCount: 100 });
  expect(await add(21, (i) => `c${i}.ts`)).toMatchObject({ state: 'needs_attention', attention: { reason: 'large_folder', files: 121 } });
  expect(rels(db)).toHaveLength(100);
});

test('the shape of a real old index (1:100): 600 rows, nearly all junk, threshold 500', async () => {
  const lib = many(580, (i) => `m${i}.js`);
  const src = many(20, (i) => `s${i}.ts`);
  const tree = { app: { 'package.json': '{}', node_modules: { lib }, src } };
  const old = [...Object.keys(lib).map((n) => `app/node_modules/lib/${n}`), ...Object.keys(src).map((n) => `app/src/${n}`)];
  const { db, fs, root } = await oldIndex(small(500), tree, old);
  const id = db.value("SELECT id FROM files WHERE rel_path = 'app/src/s7.ts'");
  tree.data = many(500, (i) => `d${i}.txt`);                                // + package.json = 501 to add: asked
  await fs.rescan(root.id);
  await fs.idle();
  expect(fs.listRoots()[0]).toMatchObject({ state: 'needs_attention', attention: { reason: 'large_folder', files: 521 } });
  expect(rels(db)).toHaveLength(600);
  // one file less: no question, the junk goes, the real files keep their rows
  delete tree.data['d0.txt'];
  await fs.rescan(root.id);
  await fs.idle();
  expect(fs.listRoots()[0]).toMatchObject({ state: 'ok', attention: null, fileCount: 520 });
  expect(rels(db).filter((r) => r.includes('node_modules'))).toEqual([]);
  expect(db.value("SELECT id FROM files WHERE rel_path = 'app/src/s7.ts'")).toBe(id);
});

test('organize: git-ignored and build folders are no move targets, and a move into one says so and keeps the tags', async () => {
  const O = await mod('engine/web/organize/organizer.js');
  const disk = new FakeFs();
  const put = (o) => { for (const [k, v] of Object.entries(o)) disk.write(`Code/${k}`, v); };
  put({ 'app/.git/HEAD': 'ref: refs/heads/main\n', 'app/.gitignore': '/private/\n*.log\n', 'app/package.json': '{}', 'app/private/old.txt': 'o',
    'lib/package.json': '{}', 'lib/dist/x.js': 'x', 'app/docs/a.txt': 'a', 'app/docs/b.txt': 'b', 'app/docs/c.txt': 'c', 'app/docs/deep/.gitignore': 'out\n', 'app/docs/deep/out/o.txt': 'o',
    'app/env/pyvenv.cfg': 'home = x', 'app/env/lib/x.py': 'l', 'dist/n.txt': 'n' });
  const { db, repo, writer, fs } = mkFs();
  const root = await fs.addRoot({ source: 'handle', handle: disk.dir('Code') });
  await fs.idle();
  const names = async (rel) => (await fs.listDir(root.id, rel)).map((x) => x.name);
  expect(await names('')).toEqual(['app', 'dist', 'lib']);                     // a dist/ outside any project is an ordinary folder
  expect(await names('app')).toEqual(['docs']);
  expect(await names('lib')).toEqual([]);
  expect(await names('app/docs/deep')).toEqual([]);
  expect(await names('app/private')).toEqual([]);

  const settings = { 'privacy.sensitiveDefaults': true };
  const org = O.createOrganizer({ db, journal: dbs.journal, writer, repo, shared, settings, fs, emit: () => {} }, { pollMs: 0, tz: 'UTC' });
  const id = (rel) => db.value('SELECT id FROM files WHERE rel_path = ?', [rel]);
  const warned = async (req) => (await org.plan(req)).warnings.map((w) => [w.code, w.count]);
  const move = (rel) => ({ op: 'move', ids: [id('app/docs/a.txt')], dest: { rootId: root.id, rel } });
  for (const rel of ['app/private', 'app/private/new', 'lib/dist', 'app/docs/deep/out', 'app/env']) expect([rel, await warned(move(rel))]).toEqual([rel, [['outside_root', 1]]]);
  for (const rel of ['app', 'app/docs/deep', 'app/docs/new', 'dist', 'private', '']) expect([rel, await warned(move(rel))]).toEqual([rel, []]);
  expect(await warned({ op: 'rename', items: [{ id: id('app/docs/a.txt'), newName: 'a.log' }] })).toEqual([['outside_root', 1]]);

  repo.tagFiles(db, [id('app/docs/a.txt')], ['keep me']);
  const plan = await org.plan(move('app/private'));
  await (await org.apply(plan.planId, plan.planHash))._done;
  await fs.idle();
  expect(disk.read('Code/app/private/a.txt')).toBe('a');
  expect(id('app/private/a.txt')).toBeFalsy();
  expect(repo.getSetting(db, 'import.pending', [])).toMatchObject([{ relPath: 'app/private/a.txt', tags: ['keep me'], origin: 'organize' }]);
  // with the folder's ignore files switched off it is an ordinary folder
  await fs.setRootSettings(root.id, { respectGitignore: false });
  await fs.idle();
  expect(await names('app')).toEqual(['docs', 'private']);
  expect(await warned({ op: 'move', ids: [id('app/docs/b.txt')], dest: { rootId: root.id, rel: 'app/private' } })).toEqual([]);
  org.close?.();
});

test('globs for folders whose names start or end with a space', async () => {
  const tree = { ' lead': { 'a.txt': 'a', 'b.md': 'b' }, lead: { 'a.txt': 'a', 'b.md': 'b' }, x: { 'y ': { 'c.txt': 'c' }, y: { 'c.txt': 'c' } }, 'end ': { 'd.txt': 'd' }, end: { 'd.txt': 'd' } };
  const { db, fs } = mkFs();
  const root = await fs.addRoot({ source: 'handle', handle: dirHandle('D', tree) });
  await fs.idle();
  const all = rels(db);
  expect(all).toHaveLength(8);
  const without = async (exclude) => { await fs.setRootSettings(root.id, { exclude }); await fs.idle(); const now = rels(db); return all.filter((r) => !now.includes(r)); };
  // what the review offers for these folders
  expect(await without([' lead', 'x/y ', 'end '].map(S.excludeGlob))).toEqual([' lead/a.txt', ' lead/b.md', 'end /d.txt', 'x/y /c.txt']);
  expect(fs.listRoots()[0].settings.exclude).toEqual([' lead/**', 'x/y ', 'end /**']);
  expect(await without([' lead/*.txt', 'end '])).toEqual([' lead/a.txt', 'end /d.txt']);      // matched by the shared core
  expect(await without(['lead/**', 'x/y', 'end'])).toEqual(['end/d.txt', 'lead/a.txt', 'lead/b.md', 'x/y/c.txt']);
  await fs.setRootSettings(root.id, { exclude: [], namesOnly: [' lead/**'] });
  await fs.idle();
  expect(db.all('SELECT rel_path FROM files WHERE sensitivity = 1 ORDER BY 1').map((r) => r.rel_path)).toEqual([' lead/a.txt', ' lead/b.md']);
});
