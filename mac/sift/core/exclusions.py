"""What the scan skips, reads names-only, or indexes (docs/SPEC.md §7.7, docs/progress/CODEFOLDERS-CORE.md). Twin:
engine/core/exclusions.js (vectors: exclusions.json).

classify(rel_path, is_dir, root_settings, sensitive_defaults) -> 'skip' | 'names_only' | 'index'
classify_why(...) -> (verdict, reason): the same verdict with the reason (REASONS) or None for 'index'.
  rel_path: NFC, '/'-separated, relative to the root ('' = the root itself).
  root_settings: {"exclude": [glob], "namesOnly": [glob], "include": [glob]?, "respectGitignore": bool?,
                  "atHome": bool?}
  An `include` glob lifts the soft rule that skipped the very path it names (a dependency store, virtualenv, cache,
  build output, git-ignored folder, or a lockfile/minified/generated file name) and, below that folder, the ignore
  rules written above it. Everything else is still judged below it: including a git-ignored 'proj/data' does not bring
  back 'proj/data/node_modules'. 'x/**' means 'x'; a glob whose last part is only wildcards never brings back
  dependencies, virtualenvs or caches. Never lifted: the hard skips (version-control internals, system folders, bundle
  insides, junk files), `exclude`, and the private rules.
These are stateless (a path alone). What needs the folder listings (ignore files, virtualenv markers, project
roots and their build folders) is ScanFilter: the scanner feeds it each listed folder top-down.
Globs: '*' within one component, '**' across components, '?' one char, matched case-insensitively against the
whole relative path; a glob without '/' also matches any single component (and so everything below it).
SPEC-GAP: 'Library/' is skipped only "inside home"; the root setting `atHome` (true when the root IS the user's
home folder; filled by the scanner) decides whether a top-level 'Library' folder is skipped.
A bundle directory (`.app`, `.photoslibrary` …) classifies as 'index' (one row); the scanner must not walk into
it: `is_bundle(name)` tells it.
"""
from __future__ import annotations

import re
import unicodedata
from functools import lru_cache
from typing import Optional

from sift.core import ignore, projects

SKIP_DIRS = frozenset(x.casefold() for x in (
    ".git", ".hg", ".svn", "node_modules", "__pycache__", ".venv", "venv", ".tox", ".cache", "Caches",
    "DerivedData", ".Trash", ".Trashes", ".Spotlight-V100", ".fseventsd", ".DocumentRevisions-V100",
    "_Sift Trash"))
BUNDLE_EXTS = frozenset(("app", "photoslibrary", "musiclibrary", "tvlibrary", "imovielibrary", "fcpbundle",
                         "logicx", "bundle", "framework", "xcodeproj", "xcworkspace"))
SKIP_FILE_NAMES = frozenset((".ds_store", "icon\r"))
SKIP_FILE_GLOBS = ("._*", "*.tmp", "*.part", "*.partial", "*.crdownload", "~$*", ".~lock.*")
SENSITIVE_FILE_GLOBS = (".env*", "*.pem", "*.key", "*.p12", "*.pfx", "*.keychain*", "*.kdbx", "*.1pif",
                        "*.agilekeychain", "*.opvault", "id_rsa*", "id_ed25519*", "id_ecdsa*", "*.ovpn",
                        "wallet.dat")
SENSITIVE_DIRS = frozenset((".ssh", ".gnupg", ".aws", ".kube", ".docker", ".password-store"))


def _ext(name: str) -> str:
    i = name.rfind(".")
    return name[i + 1:].casefold() if i > 0 else ""


def is_bundle(name: str) -> bool:
    return _ext(name) in BUNDLE_EXTS


@lru_cache(maxsize=1024)
def _glob_rx(glob: str) -> re.Pattern:
    g = unicodedata.normalize("NFC", glob.strip()).strip("/")
    out = []
    i = 0
    while i < len(g):
        c = g[i]
        if c == "*":
            if g.startswith("**", i):
                i += 2
                if i < len(g) and g[i] == "/":
                    i += 1
                    out.append("(?:.*/)?")
                else:
                    out.append(".*")
                continue
            out.append("[^/]*")
        elif c == "?":
            out.append("[^/]")
        else:
            out.append(re.escape(c))
        i += 1
    return re.compile("".join(out), re.I | re.S)


def glob_match(glob: str, rel_path: str) -> bool:
    """True if `glob` matches rel_path, or (glob without '/') any component, or any ancestor directory."""
    if not glob or not glob.strip().strip("/"):
        return False
    rx = _glob_rx(glob)
    p = unicodedata.normalize("NFC", rel_path).strip("/")
    if rx.fullmatch(p):
        return True
    parts = p.split("/")
    if "/" not in glob.strip().strip("/"):
        return any(rx.fullmatch(c) for c in parts)
    for k in range(1, len(parts)):
        if rx.fullmatch("/".join(parts[:k])):
            return True
    return False


@lru_cache(maxsize=1024)
def _include_glob(glob: str) -> str:
    g = glob.strip().strip("/")
    while g.endswith("/**"):
        g = g[:-3].rstrip("/")
    return g


def _names(rs: dict, p: str, tool: bool) -> bool:
    """True when an `include` glob names the path p itself (not just a folder above it). `tool`: globs whose last part
    is only wildcards do not count."""
    for raw in rs.get("include") or []:
        g = _include_glob(str(raw))
        if not g or (tool and not g.rsplit("/", 1)[-1].strip("*?")):
            continue
        rx = _glob_rx(g)
        if rx.fullmatch(p) or ("/" not in g and rx.fullmatch(p.rsplit("/", 1)[-1])):
            return True
    return False


def is_included(rel_path: str, root_settings: Optional[dict]) -> bool:
    """The user included exactly this path: the text stages then ignore sniff_generated()."""
    p = unicodedata.normalize("NFC", rel_path or "").strip("/")
    return bool(p) and _names(root_settings or {}, p, True)


def _fnmatch_ci(glob: str, name: str) -> bool:
    return _glob_rx(glob).fullmatch(name) is not None


@lru_cache(maxsize=64)
def _globs_rx(globs: tuple) -> re.Pattern:
    """One regex for 'any of these globs' (the scan asks this for every file)."""
    return re.compile("|".join(f"(?:{_glob_rx(g).pattern})" for g in globs), re.I | re.S)


def _any_glob(globs: tuple, name: str) -> bool:
    return _globs_rx(globs).fullmatch(name) is not None



# ------------------------------------------------------------------------------------------- code-folder rules
# reasons (vocabulary shared with tools/make_code_workspace.py labels)
REASONS = ("vcs", "system", "bundle-inner", "junk", "excluded", "deps", "venv", "cache", "build", "build-ambiguous",
           "gitignore", "git-exclude", "ignorefile", "siftignore", "sensitive", "user", "lockfile", "minified",
           "generated", "longline")
HARD_REASONS = frozenset(("vcs", "system", "bundle-inner", "junk", "excluded"))
_HARD = {".git": "vcs", ".hg": "vcs", ".svn": "vcs", ".bzr": "vcs", ".trash": "system", ".trashes": "system",
         ".spotlight-v100": "system", ".fseventsd": "system", ".documentrevisions-v100": "system",
         "_sift trash": "system"}
# Folder names skipped anywhere (unique to tools; no project needed). Ambiguous names (build, dist, out, target,
# vendor, deps, bin, obj ...) are in core/projects.OUTPUTS and are skipped only as direct children of a project.
_SOFT_NAMES = {
    "deps": ("node_modules", "bower_components", "jspm_packages", "web_modules", "site-packages", "dist-packages",
             "__pypackages__", ".pnpm-store", "ms-playwright", ".m2", ".nvm", ".rustup", ".pyenv", ".rbenv",
             ".pub-cache"),
    "venv": (".venv", "venv", ".direnv"),
    "cache": (".cache", "Caches", "__pycache__", ".tox", ".nox", ".mypy_cache", ".pytest_cache", ".ruff_cache",
              ".hypothesis", ".pytype", ".gradle", ".dart_tool", ".stack-work", "zig-cache", ".zig-cache",
              ".terraform", "elm-stuff", ".parcel-cache", ".turbo", ".nx", ".sass-cache", ".ipynb_checkpoints",
              ".nyc_output", "htmlcov", "DerivedData", "xcuserdata", ".vs", ".godot", ".import", ".angular", ".expo",
              ".npm", ".vagrant", ".eslintcache"),
    "build": (".next", ".nuxt", ".output", ".svelte-kit", "_build", ".eggs", "dist-newstyle", "zig-out", ".build",
              ".docusaurus", ".vercel", ".netlify", ".serverless", ".wrangler", ".aws-sam", ".cxx",
              ".externalNativeBuild"),
}
SOFT_DIRS = {n.casefold(): r for r, names in _SOFT_NAMES.items() for n in names}
SOFT_DIR_PAIRS = {("vendor", "bundle"): "deps", ("carthage", "build"): "deps", (".yarn", "cache"): "deps",
                  (".yarn", "unplugged"): "deps", (".cargo", "registry"): "deps", (".cargo", "git"): "deps"}
SOFT_DIR_GLOBS = (("cmake-build-*", "build"), ("*.egg-info", "build"))
SOFT_FILE_GLOBS = (("*.pyc", "cache"), ("*.pyo", "cache"), (".coverage", "cache"), (".coverage.*", "cache"),
                   ("*.tsbuildinfo", "build"))
_SOFT_DIR_GLOB_NAMES = tuple(g for g, _ in SOFT_DIR_GLOBS)
_SOFT_FILE_GLOB_NAMES = tuple(g for g, _ in SOFT_FILE_GLOBS)
# every folder name skipped wherever it is (legacy name, used by pipeline/watch.py to prune)
SKIP_DIRS = SKIP_DIRS | frozenset(_HARD) | frozenset(SOFT_DIRS)

LOCKFILES = frozenset(x.casefold() for x in (
    "package-lock.json", "npm-shrinkwrap.json", "yarn.lock", "pnpm-lock.yaml", "bun.lockb", "bun.lock", "deno.lock",
    "poetry.lock", "Pipfile.lock", "pdm.lock", "uv.lock", "Cargo.lock", "go.sum", "go.work.sum", "Gemfile.lock",
    "composer.lock", "mix.lock", "pubspec.lock", "Podfile.lock", "Cartfile.resolved", "Package.resolved",
    "packages-lock.json", "packages.lock.json", "paket.lock", "stack.yaml.lock", "cabal.project.freeze",
    ".terraform.lock.hcl", "flake.lock", "gradle.lockfile", "conan.lock"))
MINIFIED_GLOBS = ("*.min.js", "*.min.mjs", "*.min.cjs", "*.min.css", "*.js.map", "*.mjs.map",
                  "*.cjs.map", "*.css.map", "*.ts.map")
GENERATED_GLOBS = ("*.pb.go", "*.pb.gw.go", "*_pb2.py", "*_pb2_grpc.py", "*_pb2.pyi", "*.pb.cc", "*.pb.h",
                   "*_pb.js", "*_pb.d.ts", "*_grpc_pb.js", "*.pb.swift", "*.grpc.swift", "*.pbobjc.m", "*.pbobjc.h",
                   "*.g.dart", "*.freezed.dart", "*.gr.dart", "*.mocks.dart", "*.designer.cs", "*.g.cs",
                   "*.g.i.cs", "zz_generated*.go", "*_generated.go")
# sniff_generated() looks only at these: data (.csv .json .ipynb .svg .xml .sql ...) and documents never count
CODE_EXTS = frozenset((
    "js", "mjs", "cjs", "jsx", "ts", "mts", "cts", "tsx", "vue", "svelte", "css", "scss", "sass", "less", "py", "pyi",
    "pyx", "go", "rs", "java", "kt", "kts", "scala", "groovy", "swift", "m", "mm", "c", "h", "cc", "cpp", "cxx", "hh",
    "hpp", "hxx", "inl", "cs", "fs", "vb", "dart", "rb", "php", "lua", "pl", "pm", "ex", "exs", "erl", "hrl", "hs", "ml",
    "mli", "clj", "cljs", "elm", "zig", "nim", "jl", "r", "sol", "proto", "graphql", "gql", "thrift", "glsl", "hlsl",
    "wgsl", "sh", "bash", "zsh", "ps1"))
LONG_LINE = 3000
GEN_LINES = 8                                       # the header is looked for in the first lines only
_GEN_LINE_MAX = 500
_COMMENT = re.compile(r"(?://+!?|/\*+!?|\*+|#+!?|--+|;+|%+|<!--+|')[ \t]*")
_COMMENT_END = re.compile(r"[ \t]*(?:\*+/|--+>)$")
_LEAD = re.compile(r"[=\-*#!~ \t]*(?:(?:warning|note|notice|attention|important)\b[:!.,\- \t]*)?", re.I | re.A)
# a comment that alone says "a tool wrote this file"
_GEN_MARK = re.compile(
    r"(?:this file (?:is|was) (?:automatically )?)?@generated(?:[ \t]*[.<]?$|[ \t]+(?:by|from|with|using|signedsource)\b)|"
    r"<auto-?generated[ \t]*/?>[ \t]*(?:$|this (?:code|file)\b)|"
    r"generated using swiftgen\b", re.I | re.A)
# ... and one that needs a "do not edit" beside it (scaffolds and cache descriptions also say "generated by")
_GEN_CLAIM = re.compile(
    r"this (?:file|code|class|module|header|source(?: file| code)?) (?:is|was|has been) "
    r"(?:automatically |machine[ -]|auto[ -]?)?generated\b|"
    r"(?:auto[ -]?|automatically |machine[ -]|code )?generated(?:[ \t]+(?:code|file|source))?"
    r"(?:[ \t]+(?:by|from|with|using|do not)\b|[ \t]*(?:[.!,:;(\u2013\u2014-]|$))", re.I | re.A)
_NO_EDIT = re.compile(
    r"\bdo not (?:edit|modify|change)(?: or (?:edit|modify|change))?(?: (?:it|this|(?:this|the) (?:generated )?"
    r"(?:file|code)))?(?: (?:by hand|manually|directly))?[ \t]*(?:[.!;,:(\u2013\u2014-]|$)", re.I | re.A)
# a folder holding one of these children is skipped whole (found when the folder itself is listed)
DIR_MARKERS = {"pyvenv.cfg": "venv", "conda-meta/": "venv", "pods.xcodeproj/": "deps", "cachedir.tag": "cache"}


def generated_name(name: str) -> Optional[str]:
    """'lockfile' | 'minified' | 'generated' for a file name that is machine-written, else None."""
    if name.casefold() in LOCKFILES:
        return "lockfile"
    if _any_glob(MINIFIED_GLOBS, name):
        return "minified"
    if _any_glob(GENERATED_GLOBS, name):
        return "generated"
    return None


def _comment_text(line: str) -> Optional[str]:
    """What a one-line comment (or a line of a block comment) says, or None when the line is not a comment."""
    s = line.strip("\ufeff \t\r")
    m = _COMMENT.match(s)
    if m is None:
        return None
    s = _COMMENT_END.sub("", s[m.end():])
    return s[_LEAD.match(s).end():]


def sniff_generated(name: str, head: Optional[str]) -> Optional[str]:
    """For the text/code stages: the start of a source file's text (up to 64 KiB) -> 'generated' | 'longline' | None.
    'generated': a comment in the first 8 lines is a generator's own marker (@generated, <auto-generated>) or says that
    this file is generated AND not to be edited. 'longline': next to lines of LONG_LINE+ characters there is hardly any
    ordinary code (minified, or a table of data). Only code extensions are looked at; when in doubt the answer is None,
    because a hit hides the file's text from search."""
    if not head or _ext(name) not in CODE_EXTS:
        return None
    lines = head.split("\n")
    claim = no_edit = False
    for l in lines[:GEN_LINES]:
        t = _comment_text(l) if len(l) <= _GEN_LINE_MAX else None
        if not t:
            continue
        if _GEN_MARK.match(t):
            return "generated"
        claim = claim or _GEN_CLAIM.match(t) is not None
        no_edit = no_edit or _NO_EDIT.search(t) is not None
    if claim and no_edit:
        return "generated"
    n_long = sum(1 for l in lines if len(l) >= LONG_LINE)
    if n_long:
        plain = sum(1 for l in lines if len(l) < LONG_LINE and l.strip(" \t\r") and _COMMENT.match(l.strip(" \t\r")) is None)
        if plain <= max(5, 2 * n_long):
            return "longline"
    return None


def _soft_dir_rule(dirs: list, i: int) -> Optional[str]:
    cf = dirs[i].casefold()
    r = SOFT_DIRS.get(cf)
    if r is None and i > 0:
        r = SOFT_DIR_PAIRS.get((dirs[i - 1].casefold(), cf))
    if r is None and _any_glob(_SOFT_DIR_GLOB_NAMES, dirs[i]):
        r = next(r for g, r in SOFT_DIR_GLOBS if _fnmatch_ci(g, dirs[i]))
    return r


def _soft_dir(dirs: list, start: int, rs: dict) -> Optional[str]:
    for i in range(start, len(dirs)):
        r = _soft_dir_rule(dirs, i)
        if r and not _names(rs, "/".join(dirs[:i + 1]), True):
            return r
    return None


def _why(p: str, is_dir: bool, rs: dict, sd: bool, start: int = 0, ctx=None) -> tuple:
    if not p:
        return ("index", None)
    parts = p.split("/")
    name = parts[-1]
    dirs = parts if is_dir else parts[:-1]
    for i in range(start, len(dirs)):
        comp = dirs[i]
        cf = comp.casefold()
        r = _HARD.get(cf)
        if r:
            return ("skip", r)
        if i == 0 and cf == "library" and rs.get("atHome"):
            return ("skip", "system")
        if _ext(comp) == "download":
            return ("skip", "system")
        if is_bundle(comp) and (i < len(dirs) - 1 or not is_dir):
            return ("skip", "bundle-inner")     # inside a bundle: never walked
    if not is_dir:
        cf = name.casefold()
        if cf in SKIP_FILE_NAMES or _any_glob(SKIP_FILE_GLOBS, name):
            return ("skip", "junk")
        if _HARD.get(cf) == "vcs":
            return ("skip", "vcs")              # a '.git' FILE (worktree / submodule link)
    for g in rs.get("exclude") or []:
        if glob_match(str(g), p):
            return ("skip", "excluded")
    r = _soft_dir(dirs, start, rs)
    if r:
        return ("skip", r)
    if not is_dir and _any_glob(_SOFT_FILE_GLOB_NAMES, name) and not _names(rs, p, True):
        return ("skip", next(r for g, r in SOFT_FILE_GLOBS if _fnmatch_ci(g, name)))
    if ctx is not None:
        r = ctx()
        if r:
            return ("skip", r)
    if sd:
        if any(c.casefold() in SENSITIVE_DIRS for c in dirs):
            return ("names_only", "sensitive")
        if not is_dir and _any_glob(SENSITIVE_FILE_GLOBS, name):
            return ("names_only", "sensitive")
    for g in rs.get("namesOnly") or []:
        if glob_match(str(g), p):
            return ("names_only", "user")
    if not is_dir:
        r = generated_name(name)
        if r and not _names(rs, p, True):
            return ("names_only", r)
    return ("index", None)


def classify_why(rel_path: str, is_dir: bool, root_settings: Optional[dict] = None,
                 sensitive_defaults: bool = True) -> tuple:
    p = unicodedata.normalize("NFC", rel_path or "").strip("/")
    return _why(p, is_dir, root_settings or {}, sensitive_defaults)


def classify(rel_path: str, is_dir: bool, root_settings: Optional[dict] = None,
             sensitive_defaults: bool = True) -> str:
    return classify_why(rel_path, is_dir, root_settings, sensitive_defaults)[0]


def _parent(rel: str) -> str:
    i = rel.rfind("/")
    return rel[:i] if i >= 0 else ""


class ScanFilter:
    """The scan's view of one root: stateless rules + ignore files + virtualenv markers + project roots.

    For every folder the scanner lists (the root '' first, a folder before its children):
        need = f.wanted(rel_dir, names)          # paths (relative to rel_dir) whose text enter() wants
        r = f.enter(rel_dir, names, {path: text})
        if r["skip"]: drop the folder (a virtualenv, CACHEDIR.TAG ...: do not walk it, forget what was listed)
        for each child: verdict, reason = f.classify(child_rel, is_dir)   # 'skip' folders are not walked
    `names` = the folder's children, folders with a trailing '/'. Unreadable files: leave them out of the dict.
    A folder may be entered again after it changed (watcher): its old rules are replaced. Skipped folders are
    remembered, so classify() of any single path gives the walk's answer: the first skipped folder above it decides.
    """

    def __init__(self, root_settings: Optional[dict] = None, sensitive_defaults: bool = True, *,
                 root_name: str = "", root_in_repo: bool = False):
        self.rs = dict(root_settings or {})
        self.sd = bool(sensitive_defaults)
        self.respect = self.rs.get("respectGitignore", True) is not False
        self.root_name = root_name
        self.ignores = ignore.IgnoreTree(root_in_repo=bool(root_in_repo) and self.respect)
        self._projects: dict[str, dict] = {}
        self._entered: set[str] = set()
        self._marked: dict[str, str] = {}           # folders skipped for a child they hold (pyvenv.cfg ...)
        self._closed_c: dict[str, Optional[str]] = {}
        self._project_of: dict[str, Optional[dict]] = {}

    # -- feeding
    def _marker(self, rel_dir: str, names) -> Optional[str]:
        if not rel_dir:
            return None
        for n in names:
            r = DIR_MARKERS.get(n.casefold())
            if r:
                return None if _names(self.rs, rel_dir, True) else r
        return None

    def wanted(self, rel_dir: str, names) -> list:
        rel_dir = unicodedata.normalize("NFC", rel_dir or "").strip("/")
        if self._marker(rel_dir, names):
            return []
        ns = set(names)
        out = [f for f in ignore.IGNORE_FILES if f in ns and (f == ".siftignore" or self.respect)]
        if ".git/" in ns:
            out.append(".git/HEAD")
            if self.respect:
                out += [".git/config", ".git/info/exclude"]
        return out

    def enter(self, rel_dir: str, names, files: Optional[dict] = None) -> dict:
        rel_dir = unicodedata.normalize("NFC", rel_dir or "").strip("/")
        names = list(names)
        files = files or {}
        if rel_dir in self._entered or rel_dir in self._marked:     # listed again: forget the old state
            self._entered.discard(rel_dir)
            self._marked.pop(rel_dir, None)
            self._projects.pop(rel_dir, None)
            self.ignores.forget(rel_dir)
            self._closed_c.clear()
            self._project_of.clear()
        r = self._closed(rel_dir)                   # inside (or itself) a folder the rules skip
        if r:
            return {"skip": r, "project": None}
        r = self._marker(rel_dir, names)
        if r:
            self._marked[rel_dir] = r
            self._closed_c.pop(rel_dir, None)
            return {"skip": r, "project": None}
        self._entered.add(rel_dir)
        ns = set(names)
        git_dir = ".git/" in ns
        if (git_dir or ".git" in ns) and self.respect:
            self.ignores.mark_repo(rel_dir, ignore.git_ignore_case(files.get(".git/config")) if git_dir else False)
        for f in ignore.IGNORE_FILES:
            if f in ns and (f == ".siftignore" or self.respect) and files.get(f) is not None:
                self.ignores.add(rel_dir, ignore.KIND_OF_FILE[f], files[f])
        if git_dir and self.respect and files.get(".git/info/exclude") is not None:
            self.ignores.add(rel_dir, "git-exclude", files[".git/info/exclude"],
                             (rel_dir + "/" if rel_dir else "") + ".git/info/exclude")
        pr = projects.detect(names)
        if pr is not None:
            head = projects.parse_git_head(files.get(".git/HEAD")) if git_dir else {"branch": None, "detached": None}
            parent = self.project_of(rel_dir + "/x") if rel_dir else None
            pr.update({"root": rel_dir, "name": rel_dir.rsplit("/", 1)[-1] if rel_dir else self.root_name,
                       "branch": head["branch"], "detached": head["detached"],
                       "parent": parent["root"] if parent else None})
            self._projects[rel_dir] = pr
            self._project_of.clear()
        return {"skip": None, "project": pr}

    def missing_ancestors(self, rel_dir: str) -> list:
        """Folders (top-down, '' first) above and including rel_dir that were never entered: list and enter them
        before classifying children of rel_dir (incremental re-scans of single folders). Stops at a skipped folder:
        nothing in it is ever listed."""
        rel_dir = unicodedata.normalize("NFC", rel_dir or "").strip("/")
        parts = rel_dir.split("/") if rel_dir else []
        out = []
        for k in range(len(parts) + 1):
            d = "/".join(parts[:k])
            if d and self._closed(d):
                break
            if d not in self._entered:
                out.append(d)
        return out

    # -- asking
    def _rule(self, p: str, is_dir: bool) -> Optional[dict]:
        """The ignore rule that decides p itself; below an included folder only rules written inside that folder."""
        if not self.ignores.files:
            return None
        ig = self.ignores.check(p, is_dir)
        if ig is not None and ig["ignored"] and self.rs.get("include"):
            for a in _ancestors_of(p):
                if _names(self.rs, a, False):
                    return self.ignores.check(p, is_dir, a)
        return ig

    def _level(self, p: str, is_dir: bool) -> tuple:
        """(verdict, reason) of p by its own name and rules, the folders above it taken as not skipped."""
        def ctx():
            if is_dir and p in self._marked:
                return self._marked[p]
            if _names(self.rs, p, False):
                return None
            ig = self._rule(p, is_dir)
            if ig is not None and not ig["ignored"]:
                return None                     # re-included by a '!' line: keep, even a build folder
            if is_dir:
                parent, name = _parent(p), p.rsplit("/", 1)[-1]
                if projects.is_output(self._projects.get(parent), name) and (
                        ig is not None or name.casefold() not in projects.TRUST_GIT
                        or not self.ignores.has_gitignore(parent)):
                    return "build-ambiguous"
            return ig["kind"] if ig is not None else None
        return _why(p, is_dir, self.rs, self.sd, p.count("/"), ctx)

    def _closed(self, d: str) -> Optional[str]:
        """Why nothing inside the folder d is scanned (d or a folder above it is skipped, or a bundle), or None."""
        if not d:
            return None
        if d in self._closed_c:
            return self._closed_c[d]
        parent = _parent(d)
        r = self._closed(parent)
        if not r:
            verdict, why = self._level(d, True)
            r = why if verdict == "skip" else "bundle-inner" if is_bundle(d.rsplit("/", 1)[-1]) else None
        if parent in self._entered and (not parent or parent in self._closed_c):
            self._closed_c[d] = r               # final only once every folder above was listed
        return r

    def classify(self, rel: str, is_dir: bool) -> tuple:
        """(verdict, reason) for any path; exact once the folders above it were entered (missing_ancestors)."""
        p = unicodedata.normalize("NFC", rel or "").strip("/")
        if not p:
            return ("index", None)
        r = self._closed(_parent(p))
        return ("skip", r) if r else self._level(p, is_dir)

    def explain(self, rel: str, is_dir: bool) -> dict:
        """classify() plus the details a review sheet shows: the ignore rule, the project."""
        verdict, reason = self.classify(rel, is_dir)
        out = {"verdict": verdict, "reason": reason}
        p = unicodedata.normalize("NFC", rel or "").strip("/")
        if reason in ignore.PRIORITY:
            top = next((a for a in reversed(_ancestors_of(p)) if self._closed(a)), None)    # the folder it is in
            ig = self._rule(top, True) if top else self._rule(p, is_dir)
            if ig is not None:
                out.update({"source": ig["source"], "line": ig["line"], "pattern": ig["pattern"]})
        pr = self.project_of(p)
        out["project"] = pr["root"] if pr else None
        return out

    def project_of(self, rel: str) -> Optional[dict]:
        """The deepest project whose root contains `rel` (a project root contains itself)."""
        p = unicodedata.normalize("NFC", rel or "").strip("/")
        if p in self._projects:
            return self._projects[p]
        d = _parent(p) if p else ""
        if d in self._project_of:
            return self._project_of[d]
        res = None
        a = d
        while True:
            if a in self._projects:
                res = self._projects[a]
                break
            if not a:
                break
            a = _parent(a)
        self._project_of[d] = res
        return res

    def projects(self) -> list:
        return [self._projects[k] for k in sorted(self._projects) if not self._closed(k)]


def _ancestors_of(p: str) -> list:
    """The folders above p, deepest first (not '')."""
    out = []
    d = _parent(p)
    while d:
        out.append(d)
        d = _parent(d)
    return out
