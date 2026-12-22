// Code-folder core ports (engine/core/ignore.js, projects.js, exclusions.js ScanFilter) against
// tests/vectors/{ignore,projects,exclusions}.json (docs/progress/CODEFOLDERS-CORE.md). Owner: CODEFOLDERS-CORE.
// The Python core is the source of truth (tools/gen_vectors_codefolders.py); `walkTree` is the same reference walk
// as gen_vectors_codefolders.walk_tree.
import { vectors, norm } from './_util.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import * as ignore from '../../../site/app/engine/core/ignore.js';
import * as projects from '../../../site/app/engine/core/projects.js';
import * as exclusions from '../../../site/app/engine/core/exclusions.js';

const strip = (r) => (r === null ? null : Object.fromEntries(Object.entries(r).filter(([k]) => !k.startsWith('_'))));

function buildTree(e) {
  const t = new ignore.IgnoreTree(e.rootInRepo);
  for (const r of e.repos) t.markRepo(r.dir, r.ignoreCase);
  for (const f of e.files) t.add(f.dir, f.kind, f.text);
  return t;
}

/** ['a/b.txt', 'c/'] -> Map(dir -> sorted child names, folders with '/'). */
function listing(paths) {
  const kids = new Map([['', new Set()]]);
  const add = (d, n) => { if (!kids.has(d)) kids.set(d, new Set()); kids.get(d).add(n); };
  for (const p of paths) {
    const isDir = p.endsWith('/');
    const parts = p.replace(/^\/+|\/+$/g, '').split('/');
    for (let k = 0; k < parts.length; k++) {
      const d = parts.slice(0, k).join('/');
      const last = k === parts.length - 1;
      add(d, parts[k] + (!last || isDir ? '/' : ''));
      if (!last || isDir) { const sub = parts.slice(0, k + 1).join('/'); if (!kids.has(sub)) kids.set(sub, new Set()); }
    }
  }
  // Python sorted(): code-point order
  const cmp = (a, b) => { const x = Array.from(a); const y = Array.from(b); for (let i = 0; i < Math.min(x.length, y.length); i++) { const d = x[i].codePointAt(0) - y[i].codePointAt(0); if (d) return d; } return x.length - y.length; };
  return new Map([...kids].map(([d, v]) => [d, [...v].sort(cmp)]));
}

function walkTree(e) {
  const tree = listing(e.paths);
  const texts = e.texts || {};
  const f = new exclusions.ScanFilter(e.settings || {}, e.sensitive ?? true, { rootName: e.rootName ?? '', rootInRepo: e.rootInRepo ?? false });
  const verdicts = {};
  const entered = {};
  const stack = [''];
  while (stack.length) {
    const d = stack.pop();
    const names = tree.get(d) || [];
    const files = {};
    for (const w of f.wanted(d, names)) {
      const full = d ? `${d}/${w}` : w;
      if (Object.prototype.hasOwnProperty.call(texts, full)) files[w] = texts[full];
    }
    const r = f.enter(d, names, files);
    entered[d] = r.skip;
    if (r.skip) continue;
    for (const n of [...names].reverse()) {
      const isDir = n.endsWith('/');
      const rel = (d ? `${d}/` : '') + n.replace(/\/$/, '');
      const [v, why] = f.classify(rel, isDir);
      verdicts[rel + (isDir ? '/' : '')] = [v, why];
      if (isDir && v !== 'skip' && !exclusions.isBundle(n.replace(/\/$/, ''))) stack.push(rel);
    }
  }
  const out = { verdicts, entered, projects: f.projects() };
  if (e.explain) out.explain = e.explain.map(([p, isDir]) => f.explain(p, isDir));
  if (e.queries) out.queries = e.queries.map(([p, isDir]) => f.classify(p, isDir));
  if (e.projectOf) out.projectOf = e.projectOf.map((p) => { const pr = f.projectOf(p); return pr ? pr.root : null; });
  return out;
}

test('ignore.json: parse, git config, ignore trees (ignored + check)', () => {
  const es = vectors('ignore.json');
  assert.ok(es.length >= 60);
  for (const e of es) {
    if (e.fn === 'parse_line') assert.deepEqual(strip(ignore.parseLine(e.line)), e.out, JSON.stringify(e.line));
    else if (e.fn === 'parse') assert.deepEqual(ignore.parse(e.text).map(strip), e.out);
    else if (e.fn === 'git_ignore_case') assert.equal(ignore.gitIgnoreCase(e.text), e.out, JSON.stringify(e.text));
    else {
      const t = buildTree(e);
      assert.deepEqual(e.cases.map(([p, d]) => t.ignored(p, d)), e.out, e.name);
      assert.deepEqual(e.cases.map(([p, d]) => t.check(p, d)), e.outCheck, e.name);
    }
  }
});

test('projects.json: detect, parseGitHead, languageMix, isOutput', () => {
  const es = vectors('projects.json');
  assert.ok(es.length >= 40);
  for (const e of es) {
    if (e.fn === 'detect') assert.deepEqual(projects.detect(e.names), e.out, JSON.stringify(e.names));
    else if (e.fn === 'parse_git_head') assert.deepEqual(projects.parseGitHead(e.text), e.out, JSON.stringify(e.text));
    else if (e.fn === 'language_mix') assert.deepEqual(projects.languageMix(e.counts, e.limit, e.minShare), e.out, JSON.stringify(e.counts));
    else assert.equal(projects.isOutput(e.project, e.name), e.out, JSON.stringify(e));
  }
});

test('exclusions.json: classifyWhy, generatedName, sniffGenerated, ScanFilter walks', () => {
  const es = vectors('exclusions.json');
  let scans = 0;
  for (const e of es) {
    if (e.fn === 'classify_why') {
      assert.deepEqual(exclusions.classifyWhy(e.relPath, e.isDir, e.rootSettings, e.sensitiveDefaults), e.out, JSON.stringify(e));
      assert.equal(exclusions.classify(e.relPath, e.isDir, e.rootSettings, e.sensitiveDefaults), e.out[0]);
    } else if (e.fn === 'generated_name') assert.equal(exclusions.generatedName(e.name), e.out, e.name);
    else if (e.fn === 'sniff_generated') assert.equal(exclusions.sniffGenerated(e.name, e.head), e.out, `${e.name} ${String(e.head).slice(0, 40)}`);
    else if (e.fn === 'scan') {
      scans += 1;
      assert.deepEqual(norm(walkTree(e)), e.out, e.name);
    }
  }
  assert.ok(scans >= 5);
});

test('ScanFilter: incremental re-lists and gitignore off', () => {
  const f = new exclusions.ScanFilter({}, true, { rootName: 'WS' });
  assert.deepEqual(f.missingAncestors('a/b'), ['', 'a', 'a/b']);
  f.enter('', ['a/']);
  f.enter('a', ['package.json', '.gitignore', '.git/', 'dist/'], { '.gitignore': '*.log\ndist/\n' });
  assert.deepEqual(f.missingAncestors('a/b'), ['a/b']);
  assert.deepEqual(f.classify('a/dist/sub/x.js', false), ['skip', 'build-ambiguous']);
  assert.deepEqual(f.classify('a/src/deep/y.log', false), ['skip', 'gitignore']);
  const g = new exclusions.ScanFilter({ respectGitignore: false });
  assert.deepEqual(g.wanted('', ['.gitignore', '.siftignore', '.git/']), ['.siftignore', '.gitignore', '.git/HEAD', '.git/config', '.git/info/exclude']);
});

test('ScanFilter: folders skipped by a marker are remembered; entering again replaces the old rules', () => {
  const f = new exclusions.ScanFilter({});
  f.enter('', ['py311/', '.git/', '.gitignore'], { '.gitignore': '*.log\n' });
  assert.deepEqual(f.enter('py311', ['pyvenv.cfg', 'lib/']), { skip: 'venv', project: null });
  assert.deepEqual(f.classify('py311', true), ['skip', 'venv']);
  assert.deepEqual(f.classify('py311/lib/python3.11/site.py', false), ['skip', 'venv']);
  assert.deepEqual(f.missingAncestors('py311/lib'), []);
  assert.deepEqual(f.enter('py311/lib', ['site.py']), { skip: 'venv', project: null });
  assert.deepEqual(f.enter('py311', ['notes.txt']), { skip: null, project: null });
  assert.deepEqual(f.classify('py311/notes.txt', false), ['index', null]);
  f.enter('w', ['lib/', 'package.json']);
  f.enter('w/lib', ['x.py']);
  f.enter('w', ['lib/', 'pyvenv.cfg']);
  assert.deepEqual(f.classify('w/lib/x.py', false), ['skip', 'venv']);
  assert.deepEqual(f.projects().map((p) => p.root), ['']);
  assert.equal(f.classify('a.log', false)[0], 'skip');
  f.enter('', ['.git/']);
  assert.deepEqual(f.classify('a.log', false), ['index', null]);
});

test('ScanFilter: one call of missingAncestors is enough for any folder', () => {
  let n = 0;
  for (const e of vectors('exclusions.json').filter((x) => x.fn === 'scan')) {
    const tree = listing(e.paths);
    const texts = e.texts || {};
    for (const [d, names] of tree) {
      const f = new exclusions.ScanFilter(e.settings || {}, e.sensitive ?? true, { rootName: e.rootName ?? '', rootInRepo: e.rootInRepo ?? false });
      for (const a of f.missingAncestors(d)) {
        const pre = a ? `${a}/` : '';
        const files = Object.fromEntries(f.wanted(a, tree.get(a)).filter((w) => Object.hasOwn(texts, pre + w)).map((w) => [w, texts[pre + w]]));
        if (f.enter(a, tree.get(a), files).skip) break;
      }
      assert.deepEqual(f.missingAncestors(d), [], `${e.name} ${d}`);
      for (const c of names) {
        const rel = (d ? `${d}/` : '') + c;
        const want = e.out.verdicts[rel];
        const got = f.classify(rel.replace(/\/$/, ''), c.endsWith('/'));
        if (want && !e.out.entered[rel.replace(/\/$/, '')]) assert.deepEqual(got, want, `${e.name} ${rel}`);
        else if (!want) assert.ok(got[0] === 'skip' || d.split('/').some((x) => exclusions.isBundle(x)), `${e.name} ${rel}`);
        n += 1;
      }
    }
  }
  assert.ok(n > 500);
  const f = new exclusions.ScanFilter({});
  f.enter('', ['outer/']);
  f.enter('outer', ['.git/', '.gitignore', 'inner/', 'env/'], { '.gitignore': 'env/\n' });
  assert.deepEqual(f.missingAncestors('outer/env/x'), []);
  assert.deepEqual(f.missingAncestors('outer/inner/env'), ['outer/inner', 'outer/inner/env']);
  assert.deepEqual(f.missingAncestors('outer/inner/node_modules/a/b'), ['outer/inner']);
});

test('isIncluded names the path itself', () => {
  const inc = { include: ['proj/gen/api.js', 'proj/data', '*.min.js'] };
  assert.ok(exclusions.isIncluded('proj/gen/api.js', inc) && exclusions.isIncluded('x/a.min.js', inc));
  assert.ok(!exclusions.isIncluded('proj/data/x.js', inc) && !exclusions.isIncluded('a.js', { include: ['*'] }));
});

test('ignore patterns with many stars take no time and answer like the regex', () => {
  const name = 'a'.repeat(200);
  const path = Array(8).fill('a'.repeat(60)).join('/');
  for (const [pat, sub] of [[`${'*a'.repeat(12)}*b`, name], [`**/${'*a'.repeat(12)}*b`, path], [`/${'*a*/'.repeat(8)}b`, path],
    [`${'**/a*/'.repeat(6)}b`, path], [`${'*[ab]'.repeat(10)}*c`, name]]) {
    const f = new ignore.IgnoreFile('', 'gitignore', `${pat}\n`);
    const t = performance.now();
    assert.equal(f.match(sub, false), null);
    assert.equal(f.match(`${sub.slice(0, -1)}x`, false), null);
    assert.ok(performance.now() - t < 500, pat);
  }
  const f = new ignore.IgnoreFile('', 'gitignore', '*a*b*c*d\n!x*a*b*c*d\n/s/**/*t*u*v\n');
  assert.equal(f.match('1a2b3c4d', false).negated, false);
  assert.equal(f.match('x1a2b3c4d', false).negated, true);
  assert.deepEqual(['s/m/n/t_u_v', 's/tuv', 's/m/t_u/v', 'abc'].map((p) => f.match(p, false)?.line ?? null), [3, 3, null, null]);
});
