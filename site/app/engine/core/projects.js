// Code projects: project roots, kind, build-output folders, git branch, language mix
// (docs/progress/CODEFOLDERS-CORE.md). Port of mac/sift/core/projects.py (vectors: tests/vectors/projects.json);
// the Python module documents the shapes.
import { casefold } from './identifiers.js';

// [marker, kind]: plain name = FILE child, 'name/' = DIRECTORY child, '*' = any characters, '+' = all of;
// case-insensitive. Order = priority of the primary kind.
export const MARKERS = [
  ['Assets/+ProjectSettings/', 'unity'], ['*.uproject', 'unreal'], ['project.godot', 'godot'],
  ['Cargo.toml', 'rust'], ['go.mod', 'go'], ['pom.xml', 'maven'],
  ['build.gradle', 'gradle'], ['build.gradle.kts', 'gradle'], ['settings.gradle', 'gradle'],
  ['settings.gradle.kts', 'gradle'], ['gradlew', 'gradle'], ['build.sbt', 'sbt'], ['project.clj', 'clojure'],
  ['deps.edn', 'clojure'], ['*.sln', 'dotnet'], ['*.csproj', 'dotnet'], ['*.fsproj', 'dotnet'],
  ['*.vbproj', 'dotnet'], ['*.xcodeproj/', 'xcode'], ['*.xcworkspace/', 'xcode'], ['Package.swift', 'swift'],
  ['Podfile', 'cocoapods'], ['Cartfile', 'carthage'], ['pubspec.yaml', 'dart'], ['mix.exs', 'elixir'],
  ['rebar.config', 'erlang'], ['stack.yaml', 'haskell'], ['cabal.project', 'haskell'], ['*.cabal', 'haskell'],
  ['package.yaml', 'haskell'], ['build.zig', 'zig'], ['elm.json', 'elm'], ['composer.json', 'php'],
  ['Gemfile', 'ruby'], ['*.gemspec', 'ruby'], ['package.json', 'node'], ['deno.json', 'deno'],
  ['deno.jsonc', 'deno'], ['bower.json', 'node'], ['pyproject.toml', 'python'], ['setup.py', 'python'],
  ['setup.cfg', 'python'], ['Pipfile', 'python'],
  ['CMakeLists.txt', 'cmake'], ['meson.build', 'meson'], ['configure.ac', 'make'], ['Project.toml', 'julia'], ['DESCRIPTION+NAMESPACE', 'r'],
  ['*.Rproj', 'r'], ['hugo.toml', 'hugo'], ['hugo.yaml', 'hugo'],
  ['WORKSPACE', 'bazel'], ['MODULE.bazel', 'bazel'], ['flake.nix', 'nix'], ['.classpath+.project', 'eclipse'],
  ['requirements.txt', 'python'], ['environment.yml', 'python'], ['Makefile', 'make'], ['GNUmakefile', 'make'],
  ['main.tf', 'terraform'], ['*.tf', 'terraform'],
  ['.git/', 'git'], ['.git', 'git'],
];
/** Alone they make no project (they also sit in personal folders); beside '.git' they own no outputs. */
export const WEAK_MARKERS = new Set(['requirements.txt', 'environment.yml', 'Makefile', 'GNUmakefile', 'main.tf', '*.tf']);

export const OUTPUTS = {
  '*': ['coverage'],
  unity: ['Library', 'Temp', 'Logs', 'obj', 'Build', 'Builds', 'UserSettings', 'MemoryCaptures'],
  unreal: ['Binaries', 'Intermediate', 'Saved', 'DerivedDataCache'],
  rust: ['target'], go: ['bin', 'vendor'], maven: ['target'], gradle: ['build', 'out', 'bin'],
  sbt: ['target'], clojure: ['target'], dotnet: ['bin', 'obj'], xcode: ['build'],
  cocoapods: ['Pods'], dart: ['build'], elixir: ['deps'], haskell: ['dist'], php: ['vendor'],
  node: ['build', 'dist', 'out'], python: ['build', 'dist'], cmake: ['build', 'out'],
  meson: ['build', 'builddir'], make: ['build', 'obj'], hugo: ['public', 'resources'],
  eclipse: ['bin'],
};
export const KIND_LABELS = {
  unity: 'Unity', unreal: 'Unreal', godot: 'Godot', rust: 'Rust', go: 'Go', maven: 'Maven',
  gradle: 'Gradle', sbt: 'Scala', clojure: 'Clojure', dotnet: '.NET', xcode: 'Xcode', swift: 'Swift',
  cocoapods: 'CocoaPods', carthage: 'Carthage', dart: 'Flutter/Dart', elixir: 'Elixir',
  erlang: 'Erlang', haskell: 'Haskell', zig: 'Zig', elm: 'Elm', php: 'PHP', ruby: 'Ruby',
  node: 'JavaScript', deno: 'Deno', python: 'Python', cmake: 'CMake', meson: 'Meson', make: 'Make',
  julia: 'Julia', r: 'R', terraform: 'Terraform', hugo: 'Hugo', bazel: 'Bazel', nix: 'Nix',
  eclipse: 'Eclipse', git: 'Git',
};
/** Output names also used for hand-written, committed folders: kept when the repo's .gitignore does not ignore them. */
export const TRUST_GIT = new Set(['build', 'dist', 'out', 'bin', 'obj', 'coverage', 'public', 'resources']);

const rxCache = new Map();
function has(marker, files, dirs) {
  const isDir = marker.endsWith('/');
  const m = isDir ? marker.slice(0, -1) : marker;
  const pool = isDir ? dirs : files;
  const suffix = isDir ? '/' : '';
  if (m.includes('*') || m.includes('?')) {
    let rx = rxCache.get(m);
    if (!rx) {
      rx = new RegExp(`^(?:${casefold(m).split('*').map((x) => x.replace(/[\\^$.*+?()[\]{}|/]/g, '\\$&')).join('.*')})$`, 'su');
      rxCache.set(m, rx);
    }
    let best = null; // the first in sorted order: listing order varies
    for (const cf of pool.keys()) if (rx.test(cf) && (best === null || cf < best)) best = cf;
    return best === null ? null : pool.get(best) + suffix;
  }
  const orig = pool.get(casefold(m));
  return orig === undefined ? null : orig + suffix;
}

/** One folder listing (folders with a trailing '/') -> null or {kind, kinds, markers, outputs, repo}. */
export function detect(names) {
  const files = new Map();
  const dirs = new Map();
  for (const n of names) {
    if (n.endsWith('/')) { const b = n.slice(0, -1); const cf = casefold(b); if (!dirs.has(cf)) dirs.set(cf, b); } else {
      const cf = casefold(n);
      if (!files.has(cf)) files.set(cf, n);
    }
  }
  const kinds = [];
  const markers = [];
  let strong = false; // a marker that is neither weak nor '.git'
  for (const [marker, kind] of MARKERS) {
    const hits = marker.split('+').map((m) => has(m, files, dirs));
    if (hits.every(Boolean)) {
      strong = strong || (kind !== 'git' && !WEAK_MARKERS.has(marker));
      if (!kinds.includes(kind)) kinds.push(kind);
      for (const h of hits) if (!markers.includes(h)) markers.push(h);
    }
  }
  if (!strong && !kinds.includes('git')) return null;
  const outs = [];
  for (const k of strong ? kinds.concat('*') : []) {
    for (const o of OUTPUTS[k] || []) if (!outs.includes(o)) outs.push(o);
  }
  return { kind: kinds[0], kinds, markers, outputs: outs, repo: files.has('.git') || dirs.has('.git') };
}

/** True when `name` (a direct child folder of the project root) is one of the project's output folders. */
export function isOutput(project, name) {
  if (!project) return false;
  const cf = casefold(name);
  return project.outputs.some((o) => casefold(o) === cf);
}

/** .git/HEAD -> {branch, detached}. */
export function parseGitHead(text) {
  const s = (text || '').trim();
  if (s.startsWith('ref:')) {
    const ref = s.slice(4).trim();
    return { branch: ref.startsWith('refs/heads/') ? ref.slice(11) : ref, detached: null };
  }
  if (s.length >= 7 && /^[0-9a-f]+$/i.test(s)) return { branch: null, detached: s.slice(0, 7).toLowerCase() };
  return { branch: null, detached: null };
}

/** {language: files} -> main languages, most files first (ties by name), each >= minShare, at most limit. */
export function languageMix(counts, limit = 3, minShare = 0.05) {
  const items = Object.entries(counts || {}).filter(([k, v]) => k && Math.trunc(Number(v)) > 0)
    .map(([k, v]) => [k, Math.trunc(Number(v))]);
  const total = items.reduce((a, [, v]) => a + v, 0);
  if (!total) return [];
  items.sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  return items.filter(([, v]) => v / total >= minShare).map(([k]) => k).slice(0, Math.max(0, limit));
}
