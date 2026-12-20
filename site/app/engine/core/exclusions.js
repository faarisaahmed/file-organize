// What the scan skips, reads names-only, or indexes (docs/SPEC.md §7.7, docs/progress/CODEFOLDERS-CORE.md).
// Owner: P01. Port of mac/sift/core/exclusions.py (vectors: tests/vectors/exclusions.json).
//
// classify(relPath, isDir, rootSettings, sensitiveDefaults) -> 'skip' | 'names_only' | 'index'
// classifyWhy(...) -> [verdict, reason]; ScanFilter: the folder-listing-aware rules (ignore files, virtualenv
// markers, project build folders); the Python module describes them.
//   relPath: NFC, '/'-separated, relative to the root ('' = the root itself).
//   rootSettings: {exclude: [glob], namesOnly: [glob], include?: [glob], respectGitignore?: bool, atHome?: bool}
// Globs: '*' within one component, '**' across components, '?' one char, matched case-insensitively against the
// whole relative path; a glob without '/' also matches any single component (and so everything below it).
// A bundle directory classifies as 'index' (one row); the scanner must not walk into it: isBundle(name) tells it.
import { casefold, pyStrip } from './identifiers.js';
import { IgnoreTree, IGNORE_FILES, KIND_OF_FILE, PRIORITY, gitIgnoreCase } from './ignore.js';
import * as projects from './projects.js';

const LEGACY_SKIP_DIRS = new Set(['.git', '.hg', '.svn', 'node_modules', '__pycache__', '.venv', 'venv', '.tox', '.cache',
  'Caches', 'DerivedData', '.Trash', '.Trashes', '.Spotlight-V100', '.fseventsd', '.DocumentRevisions-V100',
  '_Sift Trash'].map(casefold));
const BUNDLE_EXTS = new Set(['app', 'photoslibrary', 'musiclibrary', 'tvlibrary', 'imovielibrary', 'fcpbundle',
  'logicx', 'bundle', 'framework', 'xcodeproj', 'xcworkspace']);
const SKIP_FILE_NAMES = new Set(['.ds_store', 'icon\r']);
const SKIP_FILE_GLOBS = ['._*', '*.tmp', '*.part', '*.partial', '*.crdownload', '~$*', '.~lock.*'];
const SENSITIVE_FILE_GLOBS = ['.env*', '*.pem', '*.key', '*.p12', '*.pfx', '*.keychain*', '*.kdbx', '*.1pif',
  '*.agilekeychain', '*.opvault', 'id_rsa*', 'id_ed25519*', 'id_ecdsa*', '*.ovpn', 'wallet.dat'];
const SENSITIVE_DIRS = new Set(['.ssh', '.gnupg', '.aws', '.kube', '.docker', '.password-store']);

function ext(name) {
  const i = name.lastIndexOf('.');
  return i > 0 ? casefold(name.slice(i + 1)) : '';
}

export function isBundle(name) {
  return BUNDLE_EXTS.has(ext(name));
}

const stripSlash = (s) => s.replace(/^\/+/, '').replace(/\/+$/, '');
const rxCache = new Map();

function globRx(glob) {
  let rx = rxCache.get(glob);
  if (rx) return rx;
  const g = Array.from(stripSlash(pyStrip(glob.normalize('NFC'))));
  const out = [];
  let i = 0;
  while (i < g.length) {
    const c = g[i];
    if (c === '*') {
      if (g[i + 1] === '*') {
        i += 2;
        if (i < g.length && g[i] === '/') {
          i += 1;
          out.push('(?:.*/)?');
        } else {
          out.push('.*');
        }
        continue;
      }
      out.push('[^/]*');
    } else if (c === '?') {
      out.push('[^/]');
    } else {
      out.push(c.replace(/[\\^$.*+?()[\]{}|/]/g, '\\$&'));
    }
    i += 1;
  }
  rx = new RegExp(`^(?:${out.join('')})$`, 'isu');
  if (rxCache.size > 1024) rxCache.clear();
  rxCache.set(glob, rx);
  return rx;
}

/** True if `glob` matches relPath, or (glob without '/') any component, or any ancestor directory. */
export function globMatch(glob, relPath) {
  if (!glob || !stripSlash(pyStrip(glob))) return false;
  const rx = globRx(glob);
  const p = stripSlash(relPath.normalize('NFC'));
  if (rx.test(p)) return true;
  const parts = p.split('/');
  if (!stripSlash(pyStrip(glob)).includes('/')) return parts.some((c) => rx.test(c));
  for (let k = 1; k < parts.length; k++) if (rx.test(parts.slice(0, k).join('/'))) return true;
  return false;
}

const fnmatchCi = (glob, name) => globRx(glob).test(name);
const anyRxCache = new Map();
/** One regex for 'any of these globs' (the scan asks this for every file). */
function anyGlob(globs, name) {
  let rx = anyRxCache.get(globs);
  if (!rx) {
    rx = new RegExp(globs.map((g) => `(?:${globRx(g).source})`).join('|'), 'isu');
    anyRxCache.set(globs, rx);
  }
  return rx.test(name);
}
const truthy = (v) => !(v === null || v === undefined || v === 0 || v === false || v === '');

// ------------------------------------------------------------------------------------------- code-folder rules
export const REASONS = ['vcs', 'system', 'bundle-inner', 'junk', 'excluded', 'deps', 'venv', 'cache', 'build',
  'build-ambiguous', 'gitignore', 'git-exclude', 'ignorefile', 'siftignore', 'sensitive', 'user', 'lockfile',
  'minified', 'generated', 'longline'];
export const HARD_REASONS = new Set(['vcs', 'system', 'bundle-inner', 'junk', 'excluded']);
const HARD = new Map(Object.entries({ '.git': 'vcs', '.hg': 'vcs', '.svn': 'vcs', '.bzr': 'vcs', '.trash': 'system',
  '.trashes': 'system', '.spotlight-v100': 'system', '.fseventsd': 'system', '.documentrevisions-v100': 'system',
  '_sift trash': 'system' }));
const SOFT_NAMES = {
  deps: ['node_modules', 'bower_components', 'jspm_packages', 'web_modules', 'site-packages', 'dist-packages',
    '__pypackages__', '.pnpm-store', 'ms-playwright', '.m2', '.nvm', '.rustup', '.pyenv', '.rbenv', '.pub-cache'],
  venv: ['.venv', 'venv', '.direnv'],
  cache: ['.cache', 'Caches', '__pycache__', '.tox', '.nox', '.mypy_cache', '.pytest_cache', '.ruff_cache',
    '.hypothesis', '.pytype', '.gradle', '.dart_tool', '.stack-work', 'zig-cache', '.zig-cache', '.terraform',
    'elm-stuff', '.parcel-cache', '.turbo', '.nx', '.sass-cache', '.ipynb_checkpoints', '.nyc_output', 'htmlcov',
    'DerivedData', 'xcuserdata', '.vs', '.godot', '.import', '.angular', '.expo', '.npm', '.vagrant', '.eslintcache'],
  build: ['.next', '.nuxt', '.output', '.svelte-kit', '_build', '.eggs', 'dist-newstyle', 'zig-out', '.build',
    '.docusaurus', '.vercel', '.netlify', '.serverless', '.wrangler', '.aws-sam', '.cxx', '.externalNativeBuild'],
};
export const SOFT_DIRS = new Map();
for (const [r, names] of Object.entries(SOFT_NAMES)) for (const n of names) SOFT_DIRS.set(casefold(n), r);
const SOFT_DIR_PAIRS = new Map(Object.entries({ 'vendor/bundle': 'deps', 'carthage/build': 'deps',
  '.yarn/cache': 'deps', '.yarn/unplugged': 'deps', '.cargo/registry': 'deps', '.cargo/git': 'deps' }));
const SOFT_DIR_GLOBS = [['cmake-build-*', 'build'], ['*.egg-info', 'build']];
const SOFT_FILE_GLOBS = [['*.pyc', 'cache'], ['*.pyo', 'cache'], ['.coverage', 'cache'], ['.coverage.*', 'cache'],
  ['*.tsbuildinfo', 'build']];
const SOFT_DIR_GLOB_NAMES = SOFT_DIR_GLOBS.map(([g]) => g);
const SOFT_FILE_GLOB_NAMES = SOFT_FILE_GLOBS.map(([g]) => g);
/** Every folder name skipped wherever it is (casefolded). */
export const SKIP_DIRS = new Set([...LEGACY_SKIP_DIRS, ...HARD.keys(), ...SOFT_DIRS.keys()]);

export const LOCKFILES = new Set(['package-lock.json', 'npm-shrinkwrap.json', 'yarn.lock', 'pnpm-lock.yaml',
  'bun.lockb', 'bun.lock', 'deno.lock', 'poetry.lock', 'Pipfile.lock', 'pdm.lock', 'uv.lock', 'Cargo.lock', 'go.sum',
  'go.work.sum', 'Gemfile.lock', 'composer.lock', 'mix.lock', 'pubspec.lock', 'Podfile.lock', 'Cartfile.resolved',
  'Package.resolved', 'packages-lock.json', 'packages.lock.json', 'paket.lock', 'stack.yaml.lock',
  'cabal.project.freeze', '.terraform.lock.hcl', 'flake.lock', 'gradle.lockfile', 'conan.lock',
  'Manifest.toml'].map(casefold));
const MINIFIED_GLOBS = ['*.min.js', '*.min.mjs', '*.min.cjs', '*.min.css', '*-min.js', '*.js.map', '*.mjs.map',
  '*.cjs.map', '*.css.map', '*.ts.map'];
const GENERATED_GLOBS = ['*.pb.go', '*.pb.gw.go', '*_pb2.py', '*_pb2_grpc.py', '*_pb2.pyi', '*.pb.cc', '*.pb.h',
  '*_pb.js', '*_pb.d.ts', '*_grpc_pb.js', '*.pb.swift', '*.grpc.swift', '*.pbobjc.m', '*.pbobjc.h',
  '*.g.dart', '*.freezed.dart', '*.gr.dart', '*.mocks.dart', '*.designer.cs', '*.g.cs',
  '*.g.i.cs', 'zz_generated*.go', '*_generated.go'];
const PROSE_EXTS = new Set(['txt', 'text', 'md', 'markdown', 'mdown', 'rst', 'rtf', 'tex', 'org', 'adoc',
  'asciidoc', 'log']);
export const LONG_LINE = 3000;
const GEN_HEADER = new RegExp('@generated\\b|\\bdo not (?:edit|modify)\\b|<auto-?generated|\\bauto-?generated\\b|'
  + '\\bautomatically generated\\b|\\bgenerated (?:by|using|with|from)\\b', 'i');
/** A folder holding one of these children is skipped whole (found when the folder itself is listed). */
export const DIR_MARKERS = new Map(Object.entries({ 'pyvenv.cfg': 'venv', 'conda-meta/': 'venv',
  'pods.xcodeproj/': 'deps', 'cachedir.tag': 'cache' }));

/** 'lockfile' | 'minified' | 'generated' for a machine-written file name, else null. */
export function generatedName(name) {
  if (LOCKFILES.has(casefold(name))) return 'lockfile';
  if (anyGlob(MINIFIED_GLOBS, name)) return 'minified';
  if (anyGlob(GENERATED_GLOBS, name)) return 'generated';
  return null;
}

const cpLen = (l) => (l.length < LONG_LINE ? l.length : Array.from(l).length);

/** For the text/code stages: head text (<= 64 KiB) -> 'generated' | 'longline' | null (prose: never). */
export function sniffGenerated(name, head) {
  if (!head || PROSE_EXTS.has(ext(name))) return null;
  const lines = head.split('\n');
  if (lines.slice(0, 8).some((l) => GEN_HEADER.test(l))) return 'generated';
  if (lines.some((l) => cpLen(l) >= LONG_LINE)) return 'longline';
  return null;
}

function softDir(dirs, start) {
  for (let i = start; i < dirs.length; i++) {
    const cf = casefold(dirs[i]);
    let r = SOFT_DIRS.get(cf);
    if (r) return r;
    if (i > 0) {
      r = SOFT_DIR_PAIRS.get(`${casefold(dirs[i - 1])}/${cf}`);
      if (r) return r;
    }
    if (anyGlob(SOFT_DIR_GLOB_NAMES, dirs[i])) return SOFT_DIR_GLOBS.find(([g]) => fnmatchCi(g, dirs[i]))[1];
  }
  return null;
}

function why(p, isDir, rs, sd, start = 0, ctx = null) {
  if (!p) return ['index', null];
  const parts = p.split('/');
  const name = parts[parts.length - 1];
  const dirs = isDir ? parts : parts.slice(0, -1);
  for (let i = start; i < dirs.length; i++) {
    const comp = dirs[i];
    const cf = casefold(comp);
    const r = HARD.get(cf);
    if (r) return ['skip', r];
    if (i === 0 && cf === 'library' && truthy(rs.atHome)) return ['skip', 'system'];
    if (ext(comp) === 'download') return ['skip', 'system'];
    if (isBundle(comp) && (i < dirs.length - 1 || !isDir)) return ['skip', 'bundle-inner']; // inside a bundle
  }
  if (!isDir) {
    const cf = casefold(name);
    if (SKIP_FILE_NAMES.has(cf) || anyGlob(SKIP_FILE_GLOBS, name)) return ['skip', 'junk'];
    if (HARD.get(cf) === 'vcs') return ['skip', 'vcs']; // a '.git' FILE (worktree / submodule link)
  }
  for (const g of rs.exclude || []) if (globMatch(String(g), p)) return ['skip', 'excluded'];
  const inc = rs.include || [];
  const included = inc.length > 0 && inc.some((g) => globMatch(String(g), p));
  if (!included) {
    let r = softDir(dirs, start);
    if (r) return ['skip', r];
    if (!isDir && anyGlob(SOFT_FILE_GLOB_NAMES, name)) return ['skip', SOFT_FILE_GLOBS.find(([g]) => fnmatchCi(g, name))[1]];
    if (ctx) {
      r = ctx();
      if (r) return ['skip', r];
    }
  }
  if (sd) {
    if (dirs.some((c) => SENSITIVE_DIRS.has(casefold(c)))) return ['names_only', 'sensitive'];
    if (!isDir && anyGlob(SENSITIVE_FILE_GLOBS, name)) return ['names_only', 'sensitive'];
  }
  for (const g of rs.namesOnly || []) if (globMatch(String(g), p)) return ['names_only', 'user'];
  if (!isDir && !included) {
    const r = generatedName(name);
    if (r) return ['names_only', r];
  }
  return ['index', null];
}

export function classifyWhy(relPath, isDir, rootSettings = null, sensitiveDefaults = true) {
  return why(stripSlash((relPath || '').normalize('NFC')), isDir, rootSettings || {}, sensitiveDefaults);
}

export function classify(relPath, isDir, rootSettings = null, sensitiveDefaults = true) {
  return classifyWhy(relPath, isDir, rootSettings, sensitiveDefaults)[0];
}

const parentOf = (rel) => { const i = rel.lastIndexOf('/'); return i >= 0 ? rel.slice(0, i) : ''; };
const baseOf = (rel) => rel.slice(rel.lastIndexOf('/') + 1);
const nfcRel = (s) => stripSlash((s || '').normalize('NFC'));

/**
 * The scan's view of one root (see exclusions.py ScanFilter). For every listed folder, top-down:
 *   const need = f.wanted(relDir, names); const r = f.enter(relDir, names, {path: text});
 *   if (r.skip) drop the folder; else for each child: const [verdict, reason] = f.classify(childRel, isDir).
 * names: the folder's children, folders with a trailing '/'.
 */
export class ScanFilter {
  constructor(rootSettings = null, sensitiveDefaults = true, { rootName = '', rootInRepo = false } = {}) {
    this.rs = { ...(rootSettings || {}) };
    this.sd = Boolean(sensitiveDefaults);
    this.respect = this.rs.respectGitignore !== false;
    this.rootName = rootName;
    this.ignores = new IgnoreTree(Boolean(rootInRepo) && this.respect);
    this.projectMap = new Map();
    this.entered = new Set();
    this.projectOfCache = new Map();
  }

  included(p) {
    const inc = this.rs.include || [];
    return inc.length > 0 && inc.some((g) => globMatch(String(g), p));
  }

  marker(relDir, names) {
    if (!relDir || this.included(relDir)) return null;
    for (const n of names) {
      const r = DIR_MARKERS.get(casefold(n));
      if (r) return r;
    }
    return null;
  }

  wanted(relDir, names) {
    const d = nfcRel(relDir);
    if (this.marker(d, names)) return [];
    const ns = new Set(names);
    const out = IGNORE_FILES.filter((f) => ns.has(f) && (f === '.siftignore' || this.respect));
    if (ns.has('.git/')) {
      out.push('.git/HEAD');
      if (this.respect) out.push('.git/config', '.git/info/exclude');
    }
    return out;
  }

  enter(relDir, names, files = null) {
    const d = nfcRel(relDir);
    const list = Array.from(names);
    const fl = files || {};
    const get = (k) => (Object.prototype.hasOwnProperty.call(fl, k) && fl[k] !== null && fl[k] !== undefined ? fl[k] : null);
    const m = this.marker(d, list);
    if (m) return { skip: m, project: null };
    this.entered.add(d);
    const ns = new Set(list);
    const gitDir = ns.has('.git/');
    if ((gitDir || ns.has('.git')) && this.respect) {
      this.ignores.markRepo(d, gitDir ? gitIgnoreCase(get('.git/config')) : false);
    }
    for (const f of IGNORE_FILES) {
      if (ns.has(f) && (f === '.siftignore' || this.respect) && get(f) !== null) this.ignores.add(d, KIND_OF_FILE[f], get(f));
    }
    if (gitDir && this.respect && get('.git/info/exclude') !== null) {
      this.ignores.add(d, 'git-exclude', get('.git/info/exclude'), `${d ? `${d}/` : ''}.git/info/exclude`);
    }
    const pr = projects.detect(list);
    if (pr) {
      const head = gitDir ? projects.parseGitHead(get('.git/HEAD')) : { branch: null, detached: null };
      const parent = d ? this.projectOf(`${d}/x`) : null;
      Object.assign(pr, { root: d, name: d ? baseOf(d) : this.rootName, branch: head.branch,
        detached: head.detached, parent: parent ? parent.root : null });
      this.projectMap.set(d, pr);
      this.projectOfCache.clear();
    }
    return { skip: null, project: pr };
  }

  /** Never-entered folders ('' first) down to relDir: list and enter them before classifying its children. */
  missingAncestors(relDir) {
    const d = nfcRel(relDir);
    const parts = d ? d.split('/') : [];
    const chain = [''];
    for (let k = 1; k <= parts.length; k++) chain.push(parts.slice(0, k).join('/'));
    return chain.filter((x) => !this.entered.has(x));
  }

  /** [verdict, reason] for a direct child of an entered folder (other paths: ancestors are checked too). */
  classify(rel, isDir) {
    const p = nfcRel(rel);
    if (!p) return ['index', null];
    const parent = parentOf(p);
    const walked = this.entered.has(parent);
    const start = walked ? p.split('/').length - 1 : 0;
    const ctx = () => {
      let ig = null;
      if (this.ignores.files.size) ig = walked ? this.ignores.check(p, isDir) : this.ignores.ignored(p, isDir);
      if (ig && !ig.ignored) return null; // re-included by a '!' line: keep, even a build folder
      if (isDir && projects.isOutput(this.projectMap.get(parent), baseOf(p))) return 'build-ambiguous';
      if (ig) return ig.kind;
      if (!walked) {
        for (let a = parentOf(p); a; a = parentOf(a)) {
          const pr = this.projectMap.get(parentOf(a));
          if (pr && projects.isOutput(pr, baseOf(a))) return 'build-ambiguous';
        }
      }
      return null;
    };
    return why(p, isDir, this.rs, this.sd, start, ctx);
  }

  /** classify() plus review-sheet details: the ignore rule and the project root. */
  explain(rel, isDir) {
    const [verdict, reason] = this.classify(rel, isDir);
    const out = { verdict, reason };
    const p = nfcRel(rel);
    if (PRIORITY.includes(reason)) {
      const ig = this.ignores.ignored(p, isDir);
      if (ig) Object.assign(out, { source: ig.source, line: ig.line, pattern: ig.pattern });
    }
    const pr = this.projectOf(p);
    out.project = pr ? pr.root : null;
    return out;
  }

  /** The deepest project whose root contains `rel` (a project root contains itself). */
  projectOf(rel) {
    const p = nfcRel(rel);
    if (this.projectMap.has(p)) return this.projectMap.get(p);
    const d = p ? parentOf(p) : '';
    if (this.projectOfCache.has(d)) return this.projectOfCache.get(d);
    let res = null;
    for (let a = d; ; a = parentOf(a)) {
      if (this.projectMap.has(a)) { res = this.projectMap.get(a); break; }
      if (!a) break;
    }
    this.projectOfCache.set(d, res);
    return res;
  }

  projects() {
    return [...this.projectMap.keys()].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)).map((k) => this.projectMap.get(k));
  }
}
