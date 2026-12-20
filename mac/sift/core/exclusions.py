"""What the scan skips, reads names-only, or indexes (docs/SPEC.md §7.7, docs/progress/CODEFOLDERS-CORE.md). Twin:
engine/core/exclusions.js (vectors: exclusions.json).

classify(rel_path, is_dir, root_settings, sensitive_defaults) -> 'skip' | 'names_only' | 'index'
classify_why(...) -> (verdict, reason): the same verdict with the reason (REASONS) or None for 'index'.
  rel_path: NFC, '/'-separated, relative to the root ('' = the root itself).
  root_settings: {"exclude": [glob], "namesOnly": [glob], "include": [glob]?, "respectGitignore": bool?,
                  "atHome": bool?}
  `include` globs override the built-in soft skips (dependencies, virtualenvs, caches, build output, git-ignored)
  and the generated/minified names-only rule for the paths they match and everything below them; never the hard
  skips (version-control internals, system folders, bundle insides, junk files), `exclude`, or the private rules.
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
    ".terraform.lock.hcl", "flake.lock", "gradle.lockfile", "conan.lock", "Manifest.toml"))
MINIFIED_GLOBS = ("*.min.js", "*.min.mjs", "*.min.cjs", "*.min.css", "*-min.js", "*.js.map", "*.mjs.map",
                  "*.cjs.map", "*.css.map", "*.ts.map")
GENERATED_GLOBS = ("*.pb.go", "*.pb.gw.go", "*_pb2.py", "*_pb2_grpc.py", "*_pb2.pyi", "*.pb.cc", "*.pb.h",
                   "*_pb.js", "*_pb.d.ts", "*_grpc_pb.js", "*.pb.swift", "*.grpc.swift", "*.pbobjc.m", "*.pbobjc.h",
                   "*.g.dart", "*.freezed.dart", "*.gr.dart", "*.mocks.dart", "*.designer.cs", "*.g.cs",
                   "*.g.i.cs", "zz_generated*.go", "*_generated.go")
PROSE_EXTS = frozenset(("txt", "text", "md", "markdown", "mdown", "rst", "rtf", "tex", "org", "adoc", "asciidoc",
                        "log"))
LONG_LINE = 3000
_GEN_HEADER = re.compile(r"@generated\b|\bdo not (?:edit|modify)\b|<auto-?generated|\bauto-?generated\b|"
                         r"\bautomatically generated\b|\bgenerated (?:by|using|with|from)\b", re.I | re.A)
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


def sniff_generated(name: str, head: Optional[str]) -> Optional[str]:
    """For the text/code stages: the start of a file's text (up to 64 KiB) -> 'generated' (a generated-code header
    in the first 8 lines), 'longline' (a line of LONG_LINE+ characters: minified or data), or None. Prose files
    (.txt, .md ...) are never flagged."""
    if not head or _ext(name) in PROSE_EXTS:
        return None
    lines = head.split("\n")
    if any(_GEN_HEADER.search(l) for l in lines[:8]):
        return "generated"
    if any(len(l) >= LONG_LINE for l in lines):
        return "longline"
    return None


def _soft_dir(dirs: list, start: int) -> Optional[str]:
    for i in range(start, len(dirs)):
        cf = dirs[i].casefold()
        r = SOFT_DIRS.get(cf)
        if r:
            return r
        if i > 0:
            r = SOFT_DIR_PAIRS.get((dirs[i - 1].casefold(), cf))
            if r:
                return r
        if _any_glob(_SOFT_DIR_GLOB_NAMES, dirs[i]):
            return next(r for g, r in SOFT_DIR_GLOBS if _fnmatch_ci(g, dirs[i]))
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
    inc = rs.get("include") or []
    included = bool(inc) and any(glob_match(str(g), p) for g in inc)
    if not included:
        r = _soft_dir(dirs, start)
        if r:
            return ("skip", r)
        if not is_dir and _any_glob(_SOFT_FILE_GLOB_NAMES, name):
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
    if not is_dir and not included:
        r = generated_name(name)
        if r:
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
        self._project_of: dict[str, Optional[dict]] = {}

    # -- feeding
    def _included(self, p: str) -> bool:
        inc = self.rs.get("include") or []
        return bool(inc) and any(glob_match(str(g), p) for g in inc)

    def _marker(self, rel_dir: str, names) -> Optional[str]:
        if not rel_dir or self._included(rel_dir):
            return None
        for n in names:
            r = DIR_MARKERS.get(n.casefold())
            if r:
                return r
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
        r = self._marker(rel_dir, names)
        if r:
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
        before classifying children of rel_dir (incremental re-scans of single folders)."""
        rel_dir = unicodedata.normalize("NFC", rel_dir or "").strip("/")
        parts = rel_dir.split("/") if rel_dir else []
        chain = [""] + ["/".join(parts[:k]) for k in range(1, len(parts) + 1)]
        return [d for d in chain if d not in self._entered]

    # -- asking
    def classify(self, rel: str, is_dir: bool) -> tuple:
        """(verdict, reason) for a direct child of an entered folder (any path works; outside a walk the
        ancestors are checked too)."""
        p = unicodedata.normalize("NFC", rel or "").strip("/")
        if not p:
            return ("index", None)
        parent = _parent(p)
        walked = parent in self._entered
        start = (len(p.split("/")) - 1) if walked else 0

        def ctx():
            ig = (self.ignores.check(p, is_dir) if walked else self.ignores.ignored(p, is_dir)) \
                if self.ignores.files else None
            if ig is not None and not ig["ignored"]:
                return None                     # re-included by a '!' line: keep, even a build folder
            if is_dir and projects.is_output(self._projects.get(parent), p.rsplit("/", 1)[-1]):
                return "build-ambiguous"
            if ig is not None:
                return ig["kind"]
            if not walked:
                for a in _ancestors_of(p):
                    pr = self._projects.get(_parent(a)) if a else None
                    if pr is not None and projects.is_output(pr, a.rsplit("/", 1)[-1]):
                        return "build-ambiguous"
            return None
        return _why(p, is_dir, self.rs, self.sd, start, ctx)

    def explain(self, rel: str, is_dir: bool) -> dict:
        """classify() plus the details a review sheet shows: the ignore rule, the project."""
        verdict, reason = self.classify(rel, is_dir)
        out = {"verdict": verdict, "reason": reason}
        p = unicodedata.normalize("NFC", rel or "").strip("/")
        if reason in ignore.PRIORITY:
            ig = self.ignores.ignored(p, is_dir)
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
        return [self._projects[k] for k in sorted(self._projects)]


def _ancestors_of(p: str) -> list:
    """The folders above p, deepest first (not '')."""
    out = []
    d = _parent(p)
    while d:
        out.append(d)
        d = _parent(d)
    return out
