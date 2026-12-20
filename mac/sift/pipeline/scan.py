"""The scan: an iterative `os.scandir` walk of one root (docs/SPEC.md §7.1, §7.7). Owner: P02.

Lifted from docs/spikes/shell/sift_shell/watcher.py `scan()` (30-41k files/s), with the v1 rules:
- what is skipped / names-only comes from `core.exclusions.classify` (shared with the browser);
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
from dataclasses import dataclass, field
from typing import Callable, Iterable, Optional

from sift import fsutil
from sift.core import exclusions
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
    names_only: bool = False
    dataless: bool = False


@dataclass
class WalkResult:
    entries: list[Entry] = field(default_factory=list)
    listed: set[str] = field(default_factory=set)      # directories listed completely
    unlisted: set[str] = field(default_factory=set)    # directories that could not be listed (keep their rows)
    gone: set[str] = field(default_factory=set)        # directories that vanished (ENOENT) during the walk
    skipped_dirs: int = 0
    stopped: bool = False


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
    s = dict(settings or {})
    s.setdefault("exclude", [])
    s.setdefault("namesOnly", [])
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


def walk(root_path: str, root_settings: Optional[dict], sensitive_defaults: bool, *,
         only_dirs: Optional[Iterable[str]] = None, stop: Optional[threading.Event] = None,
         progress: Optional[Callable[[int], None]] = None, progress_every: int = 500) -> WalkResult:
    """Walk the root (or, with `only_dirs`, just those relative directories, non-recursively).

    `root_settings` = the root's {"exclude", "namesOnly"} (+ "atHome", see `effective_settings`).
    """
    rs = root_settings or {}
    res = WalkResult()
    if only_dirs is None:
        stack = [""]
        recursive = True
    else:
        stack = sorted({nfc(d).strip("/") for d in only_dirs}, reverse=True)
        recursive = False
    n = 0
    while stack:
        rel_dir = stack.pop()
        if rel_dir and only_dirs is not None:
            # a hinted directory may itself be excluded, inside a bundle, or below a symlink
            if exclusions.classify(rel_dir, True, rs, sensitive_defaults) == "skip" or _inside_bundle(rel_dir):
                res.listed.add(rel_dir)
                continue
            if not _real_parents(root_path, rel_dir):
                res.gone.add(rel_dir)              # reached only through a symlink (or a parent is gone): never walk it
                continue
        d = _abs(root_path, rel_dir)
        try:
            if rel_dir:
                lst = os.lstat(d)
                if not stat.S_ISDIR(lst.st_mode):
                    res.gone.add(rel_dir)          # replaced by a file or a symlink: its old children are gone
                    continue
            it = os.scandir(d)
        except FileNotFoundError:
            res.gone.add(rel_dir)
            continue
        except NotADirectoryError:
            res.gone.add(rel_dir)
            continue
        except OSError:
            res.unlisted.add(rel_dir)              # EPERM (TCC), EACCES, EIO: keep the rows below it
            continue
        complete = True
        with it:
            while True:
                if stop is not None and stop.is_set():
                    res.stopped = True
                    return res
                try:
                    e = next(it)
                except StopIteration:
                    break
                except OSError:
                    complete = False               # listing broke off half-way (EIO): treat as unlisted
                    break
                name = nfc(e.name)
                rel = _join(rel_dir, name)
                try:
                    if e.is_symlink():
                        if exclusions.classify(rel, False, rs, sensitive_defaults) == "skip":
                            continue
                        st = e.stat(follow_symlinks=False)
                        res.entries.append(Entry(rel, name, "symlink", int(st.st_size), float(st.st_mtime),
                                                 _birth(st), int(st.st_ino), names_only=True))
                    elif e.is_dir(follow_symlinks=False):
                        cls = exclusions.classify(rel, True, rs, sensitive_defaults)
                        if cls == "skip":
                            res.skipped_dirs += 1
                            continue
                        if exclusions.is_bundle(name):
                            st = e.stat(follow_symlinks=False)
                            res.entries.append(Entry(rel, name, "bundle", 0, float(st.st_mtime), _birth(st),
                                                     int(st.st_ino), names_only=cls == "names_only"))
                            continue
                        if recursive:
                            stack.append(rel)
                    else:
                        cls = exclusions.classify(rel, False, rs, sensitive_defaults)
                        if cls == "skip":
                            continue
                        st = e.stat(follow_symlinks=False)
                        if not stat.S_ISREG(st.st_mode):
                            continue                # FIFOs, sockets, devices: never indexed
                        res.entries.append(Entry(rel, name, "file", int(st.st_size), float(st.st_mtime), _birth(st),
                                                 int(st.st_ino), names_only=cls == "names_only",
                                                 dataless=fsutil.is_dataless(st)))
                except OSError:
                    continue                        # vanished between readdir and stat
                n += 1
                if progress is not None and n % progress_every == 0:
                    progress(n)
        if complete:
            res.listed.add(rel_dir)
        else:
            res.unlisted.add(rel_dir)
    if progress is not None:
        progress(n)
    return res


def _birth(st: os.stat_result) -> Optional[float]:
    b = getattr(st, "st_birthtime", None)
    return float(b) if b else None


def _inside_bundle(rel_dir: str) -> bool:
    parts = rel_dir.split("/")
    return any(exclusions.is_bundle(p) for p in parts)


def list_subfolders(root_path: str, rel: str, root_settings: Optional[dict], sensitive_defaults: bool) -> list[dict]:
    """Direct subdirectories of root/rel for the move-destination tree (`listFolders`): no symlinks, no bundles,
    nothing the exclusions skip. -> [{name, rel}] sorted case-insensitively."""
    rs = root_settings or {}
    out = []
    d = _abs(root_path, rel)
    try:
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
                if exclusions.classify(child, True, rs, sensitive_defaults) == "skip":
                    continue
                out.append({"name": name, "rel": child})
    except OSError as e:
        if e.errno in (errno.ENOENT, errno.ENOTDIR):
            return []
        raise
    out.sort(key=lambda x: x["name"].casefold())
    return out
