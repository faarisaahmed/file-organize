// Code-folder scans of the browser engine (docs/progress/CODEFOLDERS-WEB.md), Node side: ignore files read while walking,
// skipped folders never opened, counts by reason and folder, the review and preview shapes (contract.js SkipSummary /
// ScanPreview), include / respectGitignore, the large-folder confirmation, snapshots under the same rules, generated files.
import { test, expect } from 'playwright/test';
import { memoryDbs, coreDeps, sharedData, mod } from './_node.mjs';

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
    return new File([tree[n]], n, { lastModified: 1700000000000 });
  } });
  const nf = () => Object.assign(new Error('nf'), { name: 'NotFoundError' });
  const kid = (n) => (typeof tree[n] === 'string' ? file(n) : dirHandle(n, tree[n], log, at(n)));
  return {
    kind: 'directory', name, log,
    async queryPermission() { return 'granted'; },
    async *entries() { log.listed.push(rel); for (const n of Object.keys(tree)) yield [n, kid(n)]; },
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
  expect(r.files.find((f) => f.rel === 'web/package-lock.json').sens).toBe(1);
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
