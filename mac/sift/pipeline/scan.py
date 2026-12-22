"""The scan: an iterative `os.scandir` walk of one root (docs/SPEC.md §7.1, §7.7). Owner: P02.

Lifted from docs/spikes/shell/sift_shell/watcher.py `scan()` (30-41k files/s), with the v1 rules:
- what is skipped / names-only comes from `core.exclusions.ScanFilter` (shared with the browser): name rules, ignore
  files (.gitignore, .ignore, .siftignore, .git/info/exclude), virtualenv markers and code projects. Each folder is
  listed once, its ignore files are read, then its children are judged; a skipped folder is never listed. What was
  skipped is counted in the result (`skip_dirs`, `skips`, ...) for the review sheet (pipeline/skips.py);
- symlinks are never followed: a symlink becomes a names-only entry (kind 'other') that is never read;
- macOS bundles (`.app`, `.photoslibrary` ...) are one entry and are never walked into;
- iCloud placeholders (SF_DATALESS) are listed with their metadata but flagged, so nothing ever reads them;
- a directory that cannot be listed (EPERM, EIO ...) is recorded in `unlisted`: rows below it keep their state
  (mass-missing guard, §7.6). A directory that vanished mid-walk (ENOENT) is recorded in `gone`.
All relative paths are NFC with '/' separators ('' = the root itself).
"""
from __future__ import annotations

import errno
import os
import stat
import threading
from collections import Counter
from dataclasses import dataclass, field
from typing import Callable, Iterable, Optional

from sift import fsutil
from sift.core import exclusions, ignore
from sift.pipeline.identity import nfc


@dataclass
class Entry:
    rel: str                     # NFC, '/'-separated, relative to the root
    name: str
    kind: str                    # 'file' | 'bundle' | 'symlink'
    size: int
    mtime: float
    ctime: Optional[float]       # st_birthtime when known
    inode: int
    names_only: int = 0          # files.sensitivity: 0 | 1 private or by a names-only rule | 2 machine-written (lockfile ...)
    dataless: bool = False


MACHINE_REASONS = frozenset(("lockfile", "minified", "generated"))


@dataclass
class WalkResult:
    entries: list[Entry] = field(default_factory=list)
    listed: set[str] = field(default_factory=set)      # directories listed completely
    unlisted: set[str] = field(default_factory=set)    # directories that could not be listed (keep their rows)
    gone: set[str] = field(default_factory=set)        # directories that vanished (ENOENT) during the walk
    skipped_dirs: int = 0
    stopped: bool = False
    rules: Optional["RootRules"] = None                # the filter this walk used (partial passes reuse it)
    rules_changed: bool = False                        # partial walk: a known folder's rules changed, walk it all again
    skip_dirs: list[tuple] = field(default_factory=list)        # (rel, reason) of every skipped folder
    skip_loose: Counter = field(default_factory=Counter)        # (folder, reason) -> files skipped one by one in it
    skip_by: dict[str, list] = field(default_factory=dict)      # reason -> [such files, folders] so far


def _join(rel_dir: str, name: str) -> str:
    return f"{rel_dir}/{name}" if rel_dir else name


def _abs(root: str, rel: str) -> str:
    return f"{root.rstrip('/')}/{rel}" if rel else root


def at_home(root_path: str) -> bool:
    """True when the root IS the user's home folder (then a top-level 'Library' is skipped, §7.7)."""
    try:
        return os.path.realpath(root_path) == os.path.realpath(os.path.expanduser("~"))
    except OSError:
        return False


def effective_settings(root_path: str, settings: Optional[dict]) -> dict:
    """The root settings the rules use (`fits` compares them: what is no rule, like acceptLarge, is left out)."""
    s = dict(settings or {})
    s.pop("acceptLarge", None)
    s.setdefault("exclude", [])
    s.setdefault("namesOnly", [])
    s.setdefault("include", [])
    s.setdefault("gitignoreOff", [])
    s["respectGitignore"] = s.get("respectGitignore", True) is not False
    s["atHome"] = at_home(root_path)
    return s


def _real_parents(root_path: str, rel_dir: str) -> bool:
    """True when every parent component of rel_dir below the root is a real directory (lstat, no symlinks). The
    last component is checked by the caller; a full walk never descends into symlinks, so this is for hints."""
    parts = rel_dir.split("/")[:-1]
    p = root_path
    for part in parts:
        p = os.path.join(p, part)
        try:
            if not stat.S_ISDIR(os.lstat(p).st_mode):
                return False
        except OSError:
            return False
    return True


RULE_FILE_MAX = 1024 * 1024      # longer ignore files are not read (a real one is a few KB)


def repo_above(root_path: str) -> Optional[str]:
    """The git repository the root folder lies in, below its top (the .gitignore files of both count then), or None."""
    d = os.path.dirname(root_path.rstrip("/"))
    while d and d != "/":
        if os.path.lexists(os.path.join(d, ".git")):
            return d
        d = os.path.dirname(d)
    return None


def _read_rule_file(path: str) -> Optional[str]:
    """The text of an ignore file or a .git file, or None. Never through a symlink (like git), never an iCloud
    placeholder (reading it would download it)."""
    try:
        fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK | os.O_CLOEXEC)
    except OSError:
        return None
    try:
        st = os.fstat(fd)
        if not stat.S_ISREG(st.st_mode) or st.st_size > RULE_FILE_MAX or fsutil.is_dataless(st):
            return None
        with os.fdopen(fd, "rb", closefd=False) as fh:
            return fh.read(RULE_FILE_MAX).decode("utf-8", "replace")
    except OSError:
        return None
    finally:
        os.close(fd)


def _git_link(root_path: str, d: str) -> Optional[dict]:
    """d/.git is a file (a worktree or a submodule): where its HEAD, config and exclude file are, as {'.git/HEAD': path
    ...}. None when that is outside the added folder: nothing outside it is opened for a branch name."""
    def inside(base: str, rel: str) -> Optional[str]:
        p = nfc(os.path.realpath(os.path.join(base, rel.strip())))
        return p if p.startswith(root_path.rstrip("/") + "/") else None
    text = _read_rule_file(f"{d}/.git") or ""
    git = inside(d, text[7:]) if text.startswith("gitdir:") else None
    if git is None or _read_rule_file(f"{git}/HEAD") is None:
        return None
    shared = _read_rule_file(f"{git}/commondir")            # a worktree shares these with its main repository
    common = inside(git, shared) if shared is not None else git
    return {".git/HEAD": f"{git}/HEAD", **({p: f"{common}/{p[5:]}" for p in (".git/config", ".git/info/exclude")}
                                           if common else {})}


def _list_dir(d: str) -> tuple[list[tuple], bool]:
    """-> ([(DirEntry, NFC name, 'dir' | 'link' | 'file')], complete). Raises OSError when it cannot be opened."""
    out = []
    with os.scandir(d) as it:
        while True:
            try:
                e = next(it)
            except StopIteration:
                return out, True
            except OSError:
                return out, False                  # listing broke off half-way (EIO)
            try:
                kind = "link" if e.is_symlink() else "dir" if e.is_dir(follow_symlinks=False) else "file"
            except OSError:
                continue                            # vanished
            out.append((e, nfc(e.name), kind))


def _parent(rel: str) -> str:
    return rel.rsplit("/", 1)[0] if "/" in rel else ""


class RootIgnores(ignore.IgnoreTree):
    """The ignore files under the root, plus those of the repository the root lies in (only the Mac can read them): as if
    the whole repository had been added. `outer` = their tree, whose root is the repository; `at` = this root in it."""

    def __init__(self, repo: Optional[str], root_path: str, respect: bool) -> None:
        super().__init__(root_in_repo=repo is not None and respect)
        self.outer: Optional[ignore.IgnoreTree] = None
        self.at = ""
        self.fold = False
        if repo is None:
            return
        self.at = nfc(os.path.relpath(root_path, repo))
        out = ignore.IgnoreTree()
        if respect:
            self.fold = ignore.git_ignore_case(_read_rule_file(f"{repo}/.git/config"))
            out.mark_repo("", self.fold)
        dirs = [""] + ignore._ancestors(_parent(self.at))[-2::-1]           # the repository first, then down to the root
        for i, d in enumerate(dirs):
            up = "../" * (len(dirs) - i)
            for f in (*ignore.IGNORE_FILES, ".git/info/exclude"):
                if (respect or f == ".siftignore") and (not d or f != ".git/info/exclude"):
                    text = _read_rule_file(f"{_abs(repo, d)}/{f}")
                    if text is not None:
                        out.add(d, ignore.KIND_OF_FILE[f], text, up + f)
        if not out.files:
            return
        # a folder the repository ignores, itself ('data/') or all that is in it ('data/*'), was added on purpose
        own = out.ignored(self.at, True)
        if own is None:
            own = out.ignored(f"{self.at}/\u00b7", False)
        if own is None or not own["ignored"]:
            self.outer = out

    def _nested(self, d: str) -> bool:
        """d is in a repository of its own below the root: the outer one's .gitignore ends there."""
        return any(is_repo for _, _, is_repo in self._chain(d))

    def _repo_ignore_case(self, d: str) -> bool:
        return super()._repo_ignore_case(d) if self._nested(d) else self.fold

    def has_gitignore(self, d: str, under: Optional[str] = None) -> bool:
        if super().has_gitignore(d, under):
            return True
        d = d.strip("/")
        return self.outer is not None and under is None and not self._nested(d) and \
            self.outer.has_gitignore(_join(self.at, d) if d else self.at)

    def check(self, rel: str, is_dir: bool, under: Optional[str] = None) -> Optional[dict]:
        r = super().check(rel, is_dir, under)
        rel = rel.strip("/")
        if self.outer is None or under is not None or not rel:
            return r
        o = self.outer.check(f"{self.at}/{rel}", is_dir)
        if o is None or (o["kind"] in ignore.GIT_KINDS and self._nested(_parent(rel))):
            return r
        # the stronger kind of file decides; of the same kind the deeper one, which is the one below the root
        rank = ignore.PRIORITY.index
        return o if r is None or rank(o["kind"]) < rank(r["kind"]) else r


def _core_globs(globs: object) -> list[str]:
    """The core strips white space, then slashes, off both ends of a glob: slashes around it keep the spaces of a folder
    name that starts or ends with one (' lead/*.txt'). Not for `include`: the core strips those twice."""
    return [f"/{g}/" for g in globs or []]            # type: ignore[attr-defined]


class RootFilter(exclusions.ScanFilter):
    """ScanFilter plus what only the engines need (browser twin: engine/web/scan.js RootFilter):
    - `exclude` globs that name one place ('a/b', 'docs/**': all the review lists offer) are looked up, not matched, so
      unticking thousands of folders costs nothing per file, and 'docs/**' skips the folder docs itself unlisted;
    - `gitignoreOff` (Mac, internal): folders that were roots with "Respect .gitignore" off before this root absorbed
      them. In them only .siftignore files count; the rest of the root keeps its own setting;
    - RootIgnores: a root inside a repository obeys the ignore files above it too."""

    def __init__(self, root_settings: Optional[dict], sensitive_defaults: bool, root_path: str) -> None:
        self.at: set[str] = set()
        self.whole: set[str] = set()
        rest = []
        for raw in (root_settings or {}).get("exclude") or []:
            g = nfc(str(raw)).strip("/")
            whole = g.endswith("/**")
            p = g[:-3] if whole else g
            if not p or "*" in p or "?" in p or not (whole or "/" in p):
                rest.append(raw)
            else:
                (self.whole if whole else self.at).add(p.casefold())
        super().__init__({**(root_settings or {}), "exclude": _core_globs(rest),
                          "namesOnly": _core_globs((root_settings or {}).get("namesOnly"))}, sensitive_defaults,
                         root_name=os.path.basename(root_path))
        self.ignores: RootIgnores = RootIgnores(repo_above(root_path), root_path, self.respect)
        self.off = {nfc(str(p)).strip("/") for p in (root_settings or {}).get("gitignoreOff") or []} if self.respect \
            else set()

    def _named(self, p: str, is_dir: bool) -> bool:
        if not self.at and not self.whole:
            return False
        k = p.casefold()
        return k in self.at or (is_dir and k in self.whole)

    def _off_at(self, p: str) -> Optional[str]:
        """The `gitignoreOff` folder that p is or lies in."""
        while self.off and p:
            if p in self.off:
                return p
            p = _parent(p)
        return None

    def _level(self, p: str, is_dir: bool) -> tuple:
        return ("skip", "excluded") if self._named(p, is_dir) else super()._level(p, is_dir)

    def _always_closed(self, d: str) -> bool:
        return self._named(d, True) or super()._always_closed(d)

    def wanted(self, rel_dir: str, names: Iterable[str]) -> list:
        out = super().wanted(rel_dir, names)
        return [f for f in out if f in (".siftignore", ".git/HEAD")] if self._off_at(rel_dir) else out

    def _rule(self, p: str, is_dir: bool) -> Optional[dict]:
        ig = super()._rule(p, is_dir)
        if ig is None and not self.ignores.files and self.ignores.outer is not None:
            # no ignore file below the root: super() did not look at those above it (an include lifts them)
            ig = self.ignores.check(p, is_dir)
            if ig is not None and ig["ignored"] and self._included_above(p) is not None:
                return None
        if ig is not None and ig["kind"] != "siftignore":
            off = self._off_at(p)
            if off is not None:
                return self.ignores.check(p, is_dir, off)       # not what the folders above it say
        return ig

    def _git_keeps(self, p: str) -> bool:
        return self._off_at(p) is None and super()._git_keeps(p)


class RootRules:
    """The ScanFilter of one root, fed from the disk. A full walk builds a new one; partial walks (FSEvents) and the
    watcher reuse it. `lock` is held by whoever feeds or asks it outside the walk that built it."""

    def __init__(self, root_path: str, root_settings: Optional[dict], sensitive_defaults: bool) -> None:
        self.root = root_path
        self.settings = dict(root_settings or {})
        self.sensitive = bool(sensitive_defaults)
        self.lock = threading.RLock()
        self.filter = RootFilter(self.settings, self.sensitive, root_path)
        self.seen: dict[str, Optional[tuple]] = {}      # listed folder -> what it says about the folders below it

    def fits(self, root_settings: Optional[dict], sensitive_defaults: bool) -> bool:
        return self.settings == dict(root_settings or {}) and self.sensitive == bool(sensitive_defaults)

    def enter(self, rel: str, items: list[tuple]) -> tuple[Optional[str], bool]:
        """Feed one listed folder. -> (why it is skipped or None, its rules differ from the last time)."""
        d = _abs(self.root, rel)
        link = _git_link(self.root, d) if any(n == ".git" and k == "file" for _, n, k in items) else None
        # a worktree or submodule whose git folder is under the root too is read like any repository
        names = [n + "/" if k == "dir" or (link and n == ".git") else n for _, n, k in items]
        texts = {}
        for p in self.filter.wanted(rel, names):
            t = _read_rule_file(link.get(p, f"{d}/{p}") if link else f"{d}/{p}")
            if t is not None:
                texts[p] = t
        r = self.filter.enter(rel, names, texts)
        pr = r["project"]
        rules = tuple(sorted((k, v) for k, v in texts.items() if k != ".git/HEAD"))
        sig = (r["skip"], tuple(pr["outputs"]) if pr else None, bool(pr and pr["repo"]), rules)
        now = None if sig == (None, None, False, ()) else sig
        changed = rel in self.seen and self.seen[rel] != now
        self.seen[rel] = now
        return r["skip"], changed

    def classify(self, rel: str, is_dir: bool) -> tuple:
        return self.filter.classify(rel, is_dir)

    def feed_ancestors(self, rel: str) -> bool:
        """List the folders above `rel` that were never listed. False when one of them is skipped or gone."""
        parent = _parent(rel)
        for a in self.filter.missing_ancestors(parent):
            try:
                items, _ = _list_dir(_abs(self.root, a))
            except OSError:
                return True                         # the listing of `rel` itself decides
            if self.enter(a, items)[0]:
                return False
        return True

    def marked(self, rel: str) -> bool:
        """`rel` was skipped for something in it (pyvenv.cfg ...): list it again, that may be gone."""
        s = self.seen.get(rel)
        return bool(s and s[0])


def walk(root_path: str, root_settings: Optional[dict], sensitive_defaults: bool, *,
         only_dirs: Optional[Iterable[str]] = None, stop: Optional[threading.Event] = None,
         progress: Optional[Callable[[int, "WalkResult"], None]] = None, progress_every: int = 500,
         rules: Optional[RootRules] = None) -> WalkResult:
    """Walk the root (or, with `only_dirs`, just those relative directories, non-recursively).

    `root_settings` = the root's {"exclude", "namesOnly", "include", "respectGitignore"} (+ "atHome", see
    `effective_settings`). `rules`: the RootRules of the last full walk, for a partial one.
    """
    if rules is None or only_dirs is None or not rules.fits(root_settings, sensitive_defaults):
        rules = RootRules(root_path, root_settings, sensitive_defaults)
    res = WalkResult(rules=rules)
    with rules.lock:
        _walk(root_path, res, rules, only_dirs, stop, progress, progress_every)
    return res


def _walk(root_path: str, res: WalkResult, rules: RootRules, only_dirs: Optional[Iterable[str]],
          stop: Optional[threading.Event], progress: Optional[Callable], progress_every: int) -> None:
    recursive = only_dirs is None
    stack = [""] if recursive else sorted({nfc(d).strip("/") for d in only_dirs}, reverse=True)
    n = 0
    step = 0

    def skip_dir(rel: str, reason: str) -> None:
        res.skipped_dirs += 1
        res.skip_dirs.append((rel, reason))
        res.skip_by.setdefault(reason, [0, 0])[1] += 1

    while stack:
        if stop is not None and stop.is_set():
            res.stopped = True
            return
        rel_dir = stack.pop()
        if rel_dir and not recursive:
            # a hinted directory may itself be excluded, inside a bundle, or below a symlink
            if _inside_bundle(rel_dir):
                res.listed.add(rel_dir)
                continue
            if not _real_parents(root_path, rel_dir):
                res.gone.add(rel_dir)              # reached only through a symlink (or a parent is gone): never walk it
                continue
            if not rules.feed_ancestors(rel_dir) or (
                    not rules.marked(rel_dir) and rules.classify(rel_dir, True)[0] == "skip"):
                res.listed.add(rel_dir)
                continue
        d = _abs(root_path, rel_dir)
        try:
            if rel_dir:
                lst = os.lstat(d)
                if not stat.S_ISDIR(lst.st_mode):
                    res.gone.add(rel_dir)          # replaced by a file or a symlink: its old children are gone
                    continue
            items, complete = _list_dir(d)
        except (FileNotFoundError, NotADirectoryError):
            res.gone.add(rel_dir)
            continue
        except OSError:
            res.unlisted.add(rel_dir)              # EPERM (TCC), EACCES, EIO: keep the rows below it
            continue
        why, changed = rules.enter(rel_dir, items)
        res.rules_changed = res.rules_changed or changed
        if why:                                     # a virtualenv, a cache ...: known only now that it is listed
            skip_dir(rel_dir, why)
            res.listed.add(rel_dir)
            continue
        for e, name, what in items:
            step += 1
            if step & 255 == 0 and stop is not None and stop.is_set():
                res.stopped = True
                return
            rel = _join(rel_dir, name)
            verdict, reason = rules.classify(rel, what == "dir")
            if verdict == "skip":
                if what == "dir":
                    skip_dir(rel, reason)
                else:
                    res.skip_loose[(rel_dir, reason)] += 1
                    res.skip_by.setdefault(reason, [0, 0])[0] += 1
                continue
            bundle = what == "dir" and exclusions.is_bundle(name)
            if what == "dir" and not bundle:
                if recursive:
                    stack.append(rel)
                continue
            level = 0 if verdict == "index" else 2 if reason in MACHINE_REASONS else 1
            try:
                st = e.stat(follow_symlinks=False)
            except OSError:
                continue                            # vanished between readdir and stat
            if what == "link":
                res.entries.append(Entry(rel, name, "symlink", int(st.st_size), float(st.st_mtime), _birth(st),
                                         int(st.st_ino), names_only=1))
            elif bundle:
                res.entries.append(Entry(rel, name, "bundle", 0, float(st.st_mtime), _birth(st), int(st.st_ino),
                                         names_only=level))
            else:
                if not stat.S_ISREG(st.st_mode):
                    continue                        # FIFOs, sockets, devices: never indexed
                res.entries.append(Entry(rel, name, "file", int(st.st_size), float(st.st_mtime), _birth(st),
                                         int(st.st_ino), names_only=level, dataless=fsutil.is_dataless(st)))
            n += 1
            if progress is not None and n % progress_every == 0:
                progress(n, res)
        (res.listed if complete else res.unlisted).add(rel_dir)
    if progress is not None:
        progress(n, res)


def _birth(st: os.stat_result) -> Optional[float]:
    b = getattr(st, "st_birthtime", None)
    return float(b) if b else None


def _inside_bundle(rel_dir: str) -> bool:
    parts = rel_dir.split("/")
    return any(exclusions.is_bundle(p) for p in parts)


def list_subfolders(root_path: str, rel: str, root_settings: Optional[dict], sensitive_defaults: bool,
                    rules: Optional[RootRules] = None) -> list[dict]:
    """Direct subdirectories of root/rel for the move-destination tree (`listFolders`): no symlinks, no bundles,
    nothing the exclusions skip. -> [{name, rel}] sorted case-insensitively."""
    if rules is None or not rules.fits(root_settings, sensitive_defaults):
        rules = RootRules(root_path, root_settings, sensitive_defaults)
    out = []
    d = _abs(root_path, rel)
    try:
        with rules.lock:
            rules.feed_ancestors(_join(rel, "x"))
        with os.scandir(d) as it:
            for e in it:
                try:
                    if e.is_symlink() or not e.is_dir(follow_symlinks=False):
                        continue
                except OSError:
                    continue
                name = nfc(e.name)
                child = _join(rel, name)
                if exclusions.is_bundle(name):
                    continue
                with rules.lock:
                    if rules.classify(child, True)[0] == "skip":
                        continue
                out.append({"name": name, "rel": child})
    except OSError as e:
        if e.errno in (errno.ENOENT, errno.ENOTDIR):
            return []
        raise
    out.sort(key=lambda x: x["name"].casefold())
    return out
