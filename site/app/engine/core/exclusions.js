// What the scan skips, reads names-only, or indexes (docs/SPEC.md §7.7, docs/progress/CODEFOLDERS-CORE.md).
// Owner: P01. Port of mac/sift/core/exclusions.py (vectors: tests/vectors/exclusions.json).
//
// classify(relPath, isDir, rootSettings, sensitiveDefaults) -> 'skip' | 'names_only' | 'index'
// classifyWhy(...) -> [verdict, reason]; ScanFilter: the folder-listing-aware rules (ignore files, virtualenv
// markers, project build folders); the Python module describes them.
//   relPath: NFC, '/'-separated, relative to the root ('' = the root itself).
//   rootSettings: {exclude: [glob], namesOnly: [glob], include?: [glob], respectGitignore?: bool, atHome?: bool,
//     windows?: bool}
//   (`windows`: the engine says that the folder is on a Windows computer; its own files and folders are skipped too)
// Globs: '*' within one component, '**' across components, '?' one char, matched case-insensitively against the
// whole relative path; a glob without '/' also matches any single component (and so everything below it).
// A bundle directory classifies as 'index' (one row); the scanner must not walk into it: isBundle(name) tells it.
import { casefold, pyStrip } from './identifiers.js';
import { IgnoreTree, IGNORE_FILES, KIND_OF_FILE, PRIORITY, gitIgnoreCase, ignoresAll } from './ignore.js';
import * as projects from './projects.js';

const LEGACY_SKIP_DIRS = new Set(['.git', '.hg', '.svn', 'node_modules', '__pycache__', '.venv', 'venv', '.tox', '.cache',
  'Caches', 'DerivedData', '.Trash', '.Trashes', '.Spotlight-V100', '.fseventsd', '.DocumentRevisions-V100',
  '_Sift Trash'].map(casefold));
const WIN_SKIP_DIRS = new Set(['$recycle.bin', 'system volume information', 'appdata', '$windows.~bt', '$windows.~ws',
  '$winreagent', 'msocache', 'found.000']);
const WIN_SKIP_FILE_GLOBS = ['desktop.ini', 'thumbs.db', 'ehthumbs*.db', 'ntuser.*', 'pagefile.sys', 'swapfile.sys', 'hiberfil.sys', '*.lnk'];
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

const includeGlobs = new Map();
/** -> [glob without the slashes and '/**' around it, it names one path: '/data' is the top one, 'data' any] */
function includeGlob(raw) {
  let x = includeGlobs.get(raw);
  if (x === undefined) {
    const s = pyStrip(raw);
    let g = stripSlash(s);
    while (g.endsWith('/**')) g = g.slice(0, -3).replace(/\/+$/, '');
    x = [g, s.startsWith('/') || g.includes('/')];
    if (includeGlobs.size > 1024) includeGlobs.clear();
    includeGlobs.set(raw, x);
  }
  return x;
}

/** An `include` glob names the path p itself; `exact`: globs whose last part is only wildcards do not count (always so
 * for folders: 'proj/*' means the loose files of proj, not its build/). */
function namesPath(rs, p, exact) {
  for (const raw of rs.include || []) {
    const [g, one] = includeGlob(String(raw));
    if (!g || (exact && /^[*?]*$/.test(g.slice(g.lastIndexOf('/') + 1)))) continue;
    const rx = globRx(g);
    if (rx.test(p) || (!one && rx.test(p.slice(p.lastIndexOf('/') + 1)))) return true;
  }
  return false;
}

/** The user included exactly this path: the text stages then ignore sniffGenerated(). */
export function isIncluded(relPath, rootSettings) {
  const p = stripSlash((relPath || '').normalize('NFC'));
  return Boolean(p) && namesPath(rootSettings || {}, p, true);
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
  'cabal.project.freeze', '.terraform.lock.hcl', 'flake.lock', 'gradle.lockfile', 'conan.lock'].map(casefold));
const MINIFIED_GLOBS = ['*.min.js', '*.min.mjs', '*.min.cjs', '*.min.css', '*.js.map', '*.mjs.map',
  '*.cjs.map', '*.css.map', '*.ts.map'];
const GENERATED_GLOBS = ['*.pb.go', '*.pb.gw.go', '*_pb2.py', '*_pb2_grpc.py', '*_pb2.pyi', '*.pb.cc', '*.pb.h',
  '*_pb.js', '*_pb.d.ts', '*_grpc_pb.js', '*.pb.swift', '*.grpc.swift', '*.pbobjc.m', '*.pbobjc.h',
  '*.g.dart', '*.freezed.dart', '*.gr.dart', '*.mocks.dart', '*.designer.cs', '*.g.cs',
  '*.g.i.cs', 'zz_generated*.go', '*_generated.go'];
// sniffGenerated() looks only at these: data (.csv .json .ipynb .svg .xml .sql ...) and documents never count
const CODE_EXTS = new Set(('js mjs cjs jsx ts mts cts tsx vue svelte css scss sass less py pyi pyx go rs java kt kts scala '
  + 'groovy swift m mm c h cc cpp cxx hh hpp hxx inl cs fs vb dart rb php lua pl pm ex exs erl hrl hs ml mli clj cljs '
  + 'elm zig nim jl r sol proto graphql gql thrift glsl hlsl wgsl sh bash zsh ps1').split(' '));
export const LONG_LINE = 3000;
const GEN_LINES = 12; // the header is looked for in the first lines only
const GEN_LINE_MAX = 500;
// comment markers besides // /* * <!--
const COMMENT_OF = [['#+!?', 'py pyi pyx rb sh bash zsh ps1 pl pm ex exs nim jl r php graphql gql thrift'], ['--+', 'lua hs elm'],
  [';+', 'clj cljs'], ['%+', 'erl hrl m'], ["'+", 'vb']].map(([m, exts]) => [m, exts.split(' ')]);
// lines that may stand above a file's header comment
const PREAMBLE = /^(?:<\?php\b|declare\(|package\b|@file:|@charset\b|#|\{-#|["']use [a-z -]+["'];?$)/;
const MARKUP = /\\[nrt]|<\/?[A-Za-z!][^<>]*>/g;
const SPACES = /[ \t\u00a0]+/;
const WORD = new RegExp("^[^A-Za-z0-9\\u00c0-\\uffff]{0,4}[A-Za-z\\u00c0-\\uffff]{1,24}(?:['-][A-Za-z\\u00c0-\\uffff]{1,24}){0,3}"
  + '[^A-Za-z0-9\\u00c0-\\uffff]{0,4}$', 'u');
const BLOCK_END = /^\*+\/[ \t]*/;
const DATA_MAP = /^(?:\/\/|\/\*)[#@][ \t]*sourceMappingURL=data:/;
const COMMENT_END = /[ \t]*(?:\*+\/|--+>)$/;
const LEAD = /^[=\-*#!~ \t]*(?:(?:warning|note|notice|attention|important)\b[:!.,\- \t]*)?/i;
// a comment that alone says "a tool wrote this file"
const GEN_MARK = new RegExp('^(?:'
  + '(?:this file (?:is|was) (?:automatically )?)?@generated(?:[ \\t]*[.<]?$|[ \\t]+(?:by|from|with|using|signedsource)\\b)|'
  + '<auto-?generated[ \\t]*/?>[ \\t]*(?:$|this (?:code|file)\\b)|'
  + 'generated using swiftgen\\b)', 'i');
// ... and one that needs a "do not edit" beside it (scaffolds and cache descriptions also say "generated by"). A bare
// "Generated" must say by what, end the sentence or go on with "do not": "Generated: ids from the DB" is a person's note
const GEN_CLAIM = new RegExp('^(?:'
  + 'this (?:file|code|class|module|header|source(?: file| code)?) (?:is|was|has been) '
  + '(?:automatically |machine[ -]|auto[ -]?)?generated\\b|'
  + '(?:auto[ -]?|automatically |machine[ -]|code )?generated(?:'
  + '(?:[ \\t]+(?:code|file|source))?[ \\t]+(?:by|from|with|using|do not)\\b|'
  + '[ \\t]+(?:code|file|source)[ \\t]*(?:[.!,:;(\\u2013\\u2014-]|$)|'
  + '[ \\t]*(?:$|[.!](?=[ \\t]|$)|[.!,:;(\\u2013\\u2014-]+[ \\t]*(?:please )?do not\\b)))', 'i');
const NO_EDIT = new RegExp('\\bdo not (?:edit|modify|change)(?: or (?:edit|modify|change))?'
  + '(?: (?:it|this|(?:this|the) (?:generated )?(?:file|code|class)))?(?: (?:by hand|manually|directly))?'
  + '[ \\t]*(?:[.!;,:(\\u2013\\u2014-]|$)|'
  + '\\bdo not make direct changes to (?:this|the) (?:file|code|class)\\b', 'i');
/** A folder holding one of these children is skipped whole (found when the folder itself is listed); the first that is
 * there gives the reason. */
export const DIR_MARKERS = new Map(Object.entries({ 'pyvenv.cfg': 'venv', 'conda-meta/': 'venv',
  'pods.xcodeproj/': 'deps', 'cachedir.tag': 'cache' }));
/** `python -m venv .` in a project makes the project the environment: only these folders of it are the environment's. */
const ENV_DIRS = new Set(['bin', 'lib', 'lib64', 'include', 'share', 'scripts', 'conda-meta', 'pkgs']);
const CONDA_DIRS = new Set([...ENV_DIRS, 'etc', 'ssl', 'man', 'sbin', 'libexec', 'envs', 'condabin', 'compiler_compat', 'dlls']);
/** ... and a file of one of these kinds at its top is somebody's work: no tool puts one there. */
const WORK_EXTS = new Set([...CODE_EXTS, 'md', 'rst', 'ipynb', 'tex', 'bib', 'org', 'pdf', 'doc', 'docx', 'odt', 'rtf', 'pages',
  'xls', 'xlsx', 'ods', 'csv', 'tsv', 'numbers', 'ppt', 'pptx', 'odp', 'html', 'htm', 'jpg', 'jpeg', 'png', 'heic', 'sql']);

/** 'lockfile' | 'minified' | 'generated' for a machine-written file name, else null. */
export function generatedName(name) {
  if (LOCKFILES.has(casefold(name))) return 'lockfile';
  if (anyGlob(MINIFIED_GLOBS, name)) return 'minified';
  if (anyGlob(GENERATED_GLOBS, name)) return 'generated';
  return null;
}

const cpCount = (l) => Array.from(l).length;
const cpLen = (l) => (l.length < LONG_LINE ? l.length : Array.from(l).length);

const trimLine = (l) => l.replace(/^[ \t\r]+/, '').replace(/[ \t\r]+$/, '');

/** The start of a comment in this language. Only its own markers: a leading ' opens a string everywhere but in VB, and
 * '#', ';' or '--' may start minified CSS or JavaScript. */
const commentRxs = new Map();
function commentRx(e) {
  let rx = commentRxs.get(e);
  if (!rx) {
    const own = COMMENT_OF.find(([, exts]) => exts.includes(e));
    rx = new RegExp(`^(?:\\/\\/+!?|\\/\\*+!?|\\*+(?=[ \\t*/]|$)|<!--+${own ? `|${own[0]}` : ''})[ \\t]*`);
    commentRxs.set(e, rx);
  }
  return rx;
}

const trimBom = (l) => l.replace(/^[\ufeff \t\r]+/, '').replace(/[\ufeff \t\r]+$/, '');

/** What a one-line comment (or a line of a block comment) says, or null when the line is not a comment. */
function commentText(line, rx) {
  const s = trimBom(line);
  const m = rx.exec(s);
  if (!m) return null;
  return s.slice(m[0].length).replace(COMMENT_END, '').replace(LEAD, '');
}

/** Only comments above the first line of code count: below it they (or strings that look like comments, in a
 * hand-written generator's templates) talk about something else. */
function generatedHeader(lines, rx) {
  let claim = false;
  let noEdit = false;
  let block = false;
  let code = false;
  for (const l of lines.slice(0, GEN_LINES)) {
    const s = trimBom(l);
    if (code) break;
    if (block || s.startsWith('/*')) {
      const i = s.indexOf('*/', block ? 0 : 2);
      block = i < 0;
      const rest = block ? '' : trimLine(s.slice(i + 2));
      code = Boolean(rest) && !rx.test(rest); // '/* x */ const T = `'
    } else if (s && !rx.test(s) && !PREAMBLE.test(s)) break;
    const t = l.length <= 2 * GEN_LINE_MAX && cpCount(l) <= GEN_LINE_MAX ? commentText(l, rx) : null;
    if (!t) continue;
    if (GEN_MARK.test(t)) return true;
    claim = claim || GEN_CLAIM.test(t);
    noEdit = noEdit || NO_EDIT.test(t);
  }
  return claim && noEdit;
}

/** A very long line a person wrote: mostly plain words between spaces (markup and \n escapes aside), or a script beyond
 * ASCII (Chinese has no spaces). Minified code and encoded data are neither. */
function readsAsProse(line) {
  const s = line.replace(MARKUP, ' ');
  const n = cpCount(s);
  let words = 0;
  for (const t of s.split(SPACES)) if (WORD.test(t)) words += cpCount(t) + 1;
  if (words >= 200 && words >= 0.4 * n) return true;
  let far = 0;
  for (const c of s) if (c >= '\u00c0') far += 1;
  return far >= Math.max(200, 0.2 * n);
}

function longLinesOnly(lines, rx) {
  let long = 0;
  let plain = 0;
  for (const l of lines) {
    let s = trimLine(l);
    if (cpLen(l) < LONG_LINE) {
      if (s && !rx.test(s)) plain += 1;
      continue;
    }
    if (readsAsProse(l)) return false; // someone's text: never hidden
    s = s.replace(BLOCK_END, ''); // ' */var a=...': the end of a licence comment
    while (s.startsWith('/*') && s.includes('*/', 2)) s = trimLine(s.slice(s.indexOf('*/', 2) + 2)); // judge the code
    if (DATA_MAP.test(s)) long += 1;
    else if (s && !rx.test(s)) {
      if (cpLen(s) >= LONG_LINE) long += 1;
      else plain += 1;
    }
  }
  return long > 0 && plain <= Math.max(5, 2 * long);
}

/** For the text/code stages: a source file's head text (<= 64 KiB) -> 'generated' (a generator's own marker, or "this
 * file is generated" AND "do not edit", in a comment of the first 8 lines above any code) | 'longline' (hardly any
 * ordinary code beside very long lines; long comments do not count, one long line of prose keeps the file) | null (also
 * when in doubt: a hit hides the file's text; data and documents: never). */
export function sniffGenerated(name, head) {
  const e = ext(name);
  if (!head || !CODE_EXTS.has(e)) return null;
  const lines = head.split('\n');
  const rx = commentRx(e);
  if (generatedHeader(lines, rx)) return 'generated';
  return longLinesOnly(lines, rx) ? 'longline' : null;
}

function softDirRule(dirs, i) {
  const cf = casefold(dirs[i]);
  let r = SOFT_DIRS.get(cf);
  if (!r && i > 0) r = SOFT_DIR_PAIRS.get(`${casefold(dirs[i - 1])}/${cf}`);
  if (!r && anyGlob(SOFT_DIR_GLOB_NAMES, dirs[i])) [, r] = SOFT_DIR_GLOBS.find(([g]) => fnmatchCi(g, dirs[i]));
  return r || null;
}

function softDir(dirs, start, rs) {
  for (let i = start; i < dirs.length; i++) {
    const r = softDirRule(dirs, i);
    if (r && !namesPath(rs, dirs.slice(0, i + 1).join('/'), true)) return r;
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
    if (truthy(rs.windows) && WIN_SKIP_DIRS.has(cf)) return ['skip', 'system'];
    if (i === 0 && cf === 'library' && truthy(rs.atHome)) return ['skip', 'system'];
    if (ext(comp) === 'download') return ['skip', 'system'];
    if (isBundle(comp) && (i < dirs.length - 1 || !isDir)) return ['skip', 'bundle-inner']; // inside a bundle
  }
  if (!isDir) {
    const cf = casefold(name);
    if (SKIP_FILE_NAMES.has(cf) || anyGlob(SKIP_FILE_GLOBS, name)) return ['skip', 'junk'];
    if (truthy(rs.windows) && anyGlob(WIN_SKIP_FILE_GLOBS, name)) return ['skip', 'junk'];
    if (HARD.get(cf) === 'vcs') return ['skip', 'vcs']; // a '.git' FILE (worktree / submodule link)
  }
  for (const g of rs.exclude || []) if (globMatch(String(g), p)) return ['skip', 'excluded'];
  let r = softDir(dirs, start, rs);
  if (r) return ['skip', r];
  if (!isDir && anyGlob(SOFT_FILE_GLOB_NAMES, name) && !namesPath(rs, p, true)) {
    return ['skip', SOFT_FILE_GLOBS.find(([g]) => fnmatchCi(g, name))[1]];
  }
  if (ctx) {
    r = ctx();
    if (r) return ['skip', r];
  }
  if (sd) {
    if (dirs.some((c) => SENSITIVE_DIRS.has(casefold(c)))) return ['names_only', 'sensitive'];
    if (!isDir && anyGlob(SENSITIVE_FILE_GLOBS, name)) return ['names_only', 'sensitive'];
  }
  for (const g of rs.namesOnly || []) if (globMatch(String(g), p)) return ['names_only', 'user'];
  if (!isDir) {
    r = generatedName(name);
    if (r && !namesPath(rs, p, true)) return ['names_only', r];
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
/** Is a folder that holds a virtualenv's marker more than that: a repository, a code project, or somebody's files? */
function hasWork(names) {
  if (projects.detect(names)) return true;
  const conda = names.some((n) => casefold(n) === 'conda-meta/'); // comes with a LICENSE.txt
  return names.some((n) => !n.endsWith('/') && (WORK_EXTS.has(ext(n)) || (ext(n) === 'txt' && !conda)));
}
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
    this.inRepo = Boolean(rootInRepo);
    this.ignores = new IgnoreTree(this.inRepo);
    this.projectMap = new Map();
    this.entered = new Set();
    this.marked = new Map(); // folders skipped for a child they hold (pyvenv.cfg ...)
    this.envs = new Map(); // projects that are their own virtualenv -> its folders in them
    this.closedCache = new Map();
    this.projectOfCache = new Map();
  }

  marker(relDir, names) {
    if (!relDir) return null;
    const have = new Set(names.map(casefold));
    for (const [m, r] of DIR_MARKERS) {
      if (have.has(m)) return namesPath(this.rs, relDir, true) || (r === 'venv' && hasWork(names)) ? null : r;
    }
    return null;
  }

  wanted(relDir, names) {
    const list = Array.from(names);
    if (this.marker(nfcRel(relDir), list)) return [];
    const ns = new Set(list);
    const out = IGNORE_FILES.filter((f) => ns.has(f));
    if (ns.has('.git/')) out.push('.git/HEAD', '.git/config', '.git/info/exclude');
    return out;
  }

  enter(relDir, names, files = null) {
    const d = nfcRel(relDir);
    const list = Array.from(names);
    const fl = files || {};
    const get = (k) => (Object.prototype.hasOwnProperty.call(fl, k) && fl[k] !== null && fl[k] !== undefined ? fl[k] : null);
    if (this.entered.has(d) || this.marked.has(d)) { // listed again: forget the old state
      this.entered.delete(d);
      this.marked.delete(d);
      this.envs.delete(d);
      this.projectMap.delete(d);
      this.ignores.forget(d);
      this.closedCache.clear();
      this.projectOfCache.clear();
    }
    const c = this.closed(d); // inside (or itself) a folder the rules skip
    if (c) return { skip: c, project: null };
    const m = this.marker(d, list);
    if (m) {
      this.marked.set(d, m);
      this.closedCache.delete(d);
      return { skip: m, project: null };
    }
    this.entered.add(d);
    const ns = new Set(list);
    const gitDir = ns.has('.git/');
    const low = new Set(list.map(casefold));
    if ((low.has('pyvenv.cfg') || low.has('conda-meta/')) && hasWork(list)) this.envs.set(d, low.has('conda-meta/') ? CONDA_DIRS : ENV_DIRS);
    if (!d) this.ignores.rootInRepo = this.inRepo || (ns.has('.gitignore') && !gitDir && !ns.has('.git'));
    if (gitDir || ns.has('.git')) this.ignores.markRepo(d, gitDir ? gitIgnoreCase(get('.git/config')) : false);
    for (const f of [...IGNORE_FILES, '.git/info/exclude']) {
      const text = get(f);
      if (text === null || !(ns.has(f) || (gitDir && f === '.git/info/exclude'))) continue;
      if (f !== '.siftignore' && (!d || this.envs.has(d)) && ignoresAll(text)) continue;
      this.ignores.add(d, KIND_OF_FILE[f], text, d ? `${d}/${f}` : f);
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

  /** Never-entered folders ('' first) down to relDir: list and enter them before classifying its children. Stops at a
   * skipped folder: nothing in it is ever listed. While a folder above is still missing, only skips no ignore file can
   * overturn count (a nested repo or a '!' line may bring a git-ignored folder back), so one call is always enough; the
   * caller may stop at the first enter() that returns a skip. */
  missingAncestors(relDir) {
    const d = nfcRel(relDir);
    const parts = d ? d.split('/') : [];
    const out = [];
    for (let k = 0; k <= parts.length; k++) {
      const x = parts.slice(0, k).join('/');
      if (x && (out.length ? this.alwaysClosed(x) : this.closed(x))) break;
      if (!this.entered.has(x)) out.push(x);
    }
    return out;
  }

  /** d itself is skipped (or a bundle) whatever the ignore files above it say. */
  alwaysClosed(d) {
    return this.marked.has(d) || isBundle(d.slice(d.lastIndexOf('/') + 1))
      || why(d, true, this.rs, this.sd, d.split('/').length - 1)[0] === 'skip';
  }

  /** The ignore rule that decides p itself; below an included folder only rules written inside that folder. With "Respect
   * .gitignore" off only .siftignore ignores; what the others keep ('!') is kept. */
  rule(p, isDir) {
    let ig = this.ignores.check(p, isDir);
    if (ig && ig.ignored) {
      const a = this.includedAbove(p);
      if (a !== null) ig = this.ignores.check(p, isDir, a);
    }
    return ig && ig.ignored && !this.obeys(p, ig.kind) ? null : ig;
  }

  /** May an ignore file of this kind hide p? */
  obeys(p, kind) { return this.respect || kind === 'siftignore'; }

  /** The nearest folder above p that an `include` glob names, or null. */
  includedAbove(p) {
    if (!(this.rs.include || []).length) return null;
    for (let a = parentOf(p); a; a = parentOf(a)) if (namesPath(this.rs, a, true)) return a;
    return null;
  }

  /** Is it git's word that the folder p is committed: a .gitignore with rules covers it and does not ignore it, nor a folder
   * above it? Where git ignores it and only an include lifted that rule, a .gitignore inside the included folder can still
   * say so. */
  gitKeeps(p) {
    const parent = parentOf(p);
    if (!this.ignores.hasGitignore(parent)) return false;
    let x = p;
    while (x) {
      const ig = this.ignores.check(x, true);
      if (ig && ig.ignored) break;
      x = parentOf(x);
      if (this.ignores.repos.has(x)) return true; // what lies above a repository says nothing about it
    }
    if (!x) return true;
    const a = this.includedAbove(p);
    return x !== p && a !== null && this.ignores.hasGitignore(parent, a);
  }

  /** p is one of the virtualenv's folders in a project that is its own virtualenv. */
  inEnv(p) {
    const dirs = this.envs.get(parentOf(p));
    return Boolean(dirs) && dirs.has(casefold(baseOf(p)));
  }

  /** [verdict, reason] of p by its own name and rules, the folders above it taken as not skipped. */
  level(p, isDir) {
    const ctx = () => {
      if (isDir && this.marked.has(p)) return this.marked.get(p);
      if (namesPath(this.rs, p, isDir)) return null;
      const ig = this.rule(p, isDir);
      if (ig && !ig.ignored) return null; // re-included by a '!' line: keep, even a build folder
      if (isDir) {
        const name = baseOf(p);
        if (this.inEnv(p) && (ig || casefold(name) === 'conda-meta' || !this.gitKeeps(p))) return 'venv';
        if (projects.isOutput(this.projectMap.get(parentOf(p)), name)
          && (ig || !projects.TRUST_GIT.has(casefold(name)) || !this.gitKeeps(p))) return 'build-ambiguous';
      }
      return ig ? ig.kind : null;
    };
    return why(p, isDir, this.rs, this.sd, p.split('/').length - 1, ctx);
  }

  /** Why nothing inside the folder d is scanned (d or a folder above it is skipped, or a bundle), or null. */
  closed(d) {
    if (!d) return null;
    const hit = this.closedCache.get(d);
    if (hit !== undefined) return hit;
    const parent = parentOf(d);
    let r = this.closed(parent);
    if (!r) {
      const [verdict, reason] = this.level(d, true);
      r = verdict === 'skip' ? reason : isBundle(baseOf(d)) ? 'bundle-inner' : null;
    }
    // final only once every folder above was listed
    if (this.entered.has(parent) && (!parent || this.closedCache.has(parent))) this.closedCache.set(d, r);
    return r;
  }

  /** [verdict, reason] for any path; exact once the folders above it were entered (missingAncestors). */
  classify(rel, isDir) {
    const p = nfcRel(rel);
    if (!p) return ['index', null];
    const r = this.closed(parentOf(p));
    return r ? ['skip', r] : this.level(p, isDir);
  }

  /** classify() plus review-sheet details: the ignore rule and the project root. */
  explain(rel, isDir) {
    const [verdict, reason] = this.classify(rel, isDir);
    const out = { verdict, reason };
    const p = nfcRel(rel);
    if (PRIORITY.includes(reason)) {
      let top = null; // the skipped folder it is in
      for (let a = parentOf(p); a; a = parentOf(a)) if (this.closed(a)) top = a;
      const ig = top ? this.rule(top, true) : this.rule(p, isDir);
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
    return [...this.projectMap.keys()].filter((k) => !this.closed(k)).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)).map((k) => this.projectMap.get(k));
  }
}
