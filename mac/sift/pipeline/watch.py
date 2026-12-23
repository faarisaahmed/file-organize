"""Live watching: FSEvents (watchdog 6.0.0) as a HINT, reconcile as the truth (docs/SPEC.md §7.6). Owner: P02.
Lifted from docs/spikes/shell/sift_shell/watcher.py `DirtyDirWatcher`.

Event types are not trusted (FSEvents coalesces; an atomic save looks like create+move; a folder rename gives one
event per child; an unmount gives no event at all). Every event only marks its PARENT directory dirty; dirty sets
are debounced (`mac.fsevents.quietMs` 750 ms quiet, `maxMs` 5 s max) and handed to `on_dirty(root_id, rel_dirs)`,
which runs a partial reconcile of exactly those directories. A periodic full reconcile catches anything missed.
What the scan skips (the root's own rules, ignore files included: `skips`) never makes anything dirty, except a file
that decides what is skipped (`RULE_NAMES`, .git/info/exclude) or a new branch (.git/HEAD): its folder is listed again.
"""
from __future__ import annotations

import os
import sys
import threading
import time
import unicodedata
from typing import Callable, Optional

from sift import constants, log
from sift.core import exclusions, ignore

_LOG = log.get("pipeline.watch")


def rel_of(root: str, path: str) -> Optional[str]:
    """Absolute path -> NFC relative path inside root ('' = the root), or None if outside."""
    root = unicodedata.normalize("NFC", root.rstrip("/") or "/")
    p = unicodedata.normalize("NFC", os.path.normpath(path))
    if p == root:
        return ""
    prefix = root if root.endswith("/") else root + "/"
    if not p.startswith(prefix):
        return None
    return unicodedata.normalize("NFC", p[len(prefix):])


def ignored(rel: str) -> bool:
    """Events under always-skipped directories or inside bundles never make anything dirty."""
    if not rel:
        return False
    parts = rel.split("/")
    for i, comp in enumerate(parts[:-1]):
        if comp.casefold() in exclusions.SKIP_DIRS or exclusions.is_bundle(comp):
            return True
    return parts[-1].casefold() in exclusions.SKIP_DIRS


# files and folders that change what the scan skips (ignore files, folder markers, a new repository)
RULE_NAMES = frozenset((*ignore.IGNORE_FILES, ".git", *(m.rstrip("/") for m in exclusions.DIR_MARKERS)))


def _repo_of(rel: str) -> Optional[str]:
    """The repository folder when `rel` is a file in its .git that the scan reads (the branch, the exclude file)."""
    for end in (".git/HEAD", ".git/info/exclude"):
        if rel == end:
            return ""
        if rel.endswith("/" + end):
            return rel[:-len(end) - 1]
    return None


class DirtyDirWatcher:
    """watchdog Observer -> debounced dirty directories per root -> on_dirty(root_id, set_of_rel_dirs)."""

    def __init__(self, on_dirty: Callable[[int, set[str]], None], *, quiet_s: Optional[float] = None,
                 max_wait_s: Optional[float] = None,
                 skips: Optional[Callable[[int, str, bool], Optional[bool]]] = None) -> None:
        self._on_dirty = on_dirty
        self._skips = skips
        self._quiet = quiet_s if quiet_s is not None else float(constants.get("mac.fsevents.quietMs", 750)) / 1000
        self._max_wait = max_wait_s if max_wait_s is not None else float(constants.get("mac.fsevents.maxMs", 5000)) / 1000
        self._dirty: dict[int, set[str]] = {}
        self._first: Optional[float] = None
        self._last = 0.0
        self._lock = threading.Lock()
        self._stop = threading.Event()
        self._observer = None
        self._thread: Optional[threading.Thread] = None
        self._watches: dict[int, tuple[str, object]] = {}
        self.raw_events = 0

    def _ignored(self, root_id: int, rel: str, is_dir: bool) -> bool:
        """The scan would skip this path (the root's own rules when they are known, else the folder names)."""
        s = self._skips(root_id, rel, is_dir) if self._skips is not None and rel else None
        return ignored(rel) if s is None else s

    def _event(self, root_id: int, root: str, path: str, is_dir: bool, type_: str) -> None:
        rel = rel_of(root, path)
        if rel is None:
            return
        parent, _, name = rel.rpartition("/")
        repo = _repo_of(rel)
        if repo is not None:
            if not repo or not self._ignored(root_id, repo, True):
                self.mark(root_id, repo)
            return
        if self._ignored(root_id, rel, is_dir):
            # a commit touches .git itself all the time: only a new or deleted one counts
            if name.casefold() not in RULE_NAMES or (name == ".git" and type_ == "modified") or \
                    (parent and ignored(parent)):
                return
            self.mark(root_id, parent)
            return
        self.mark(root_id, parent)
        if is_dir:
            # a created / moved-in directory brings a whole tree with ONE event: list it too
            self.mark(root_id, rel, subtree=type_ in ("moved", "created"), root=root)

    def _ensure_observer(self) -> None:
        if self._observer is None:
            if sys.platform == "win32":
                from sift.win.watcher import Observer
            else:
                from watchdog.observers import Observer  # type: ignore
            self._observer = Observer()
            self._observer.daemon = True
            self._observer.start()
        if self._thread is None:
            self._thread = threading.Thread(target=self._flush_loop, name="sift-watch-flush", daemon=True)
            self._thread.start()

    def watch(self, root_id: int, root: str) -> bool:
        from watchdog.events import FileSystemEventHandler  # type: ignore
        outer = self
        root = root.rstrip("/") or "/"

        class H(FileSystemEventHandler):
            def on_any_event(self, ev):  # type: ignore[no-untyped-def]
                if ev.event_type in ("opened", "closed", "closed_no_write"):
                    return
                outer.raw_events += 1
                for p in (ev.src_path, getattr(ev, "dest_path", "") or ""):
                    if not p:
                        continue
                    outer._event(root_id, root, os.fsdecode(p), bool(ev.is_directory), ev.event_type)

        with self._lock:
            old = self._watches.pop(root_id, None)
        if old is not None:
            self._unschedule(old[1])
        try:
            self._ensure_observer()
            w = self._observer.schedule(H(), root, recursive=True)  # type: ignore[union-attr]
        except Exception as e:  # noqa: BLE001 - root offline / denied: the periodic reconcile covers it
            _LOG.info("watch failed for root %s: %s", root_id, log.exc_summary(e))
            return False
        with self._lock:
            self._watches[root_id] = (root, w)
        return True

    def _unschedule(self, w: object) -> None:
        try:
            if self._observer is not None:
                self._observer.unschedule(w)
        except Exception:  # noqa: BLE001
            pass

    def unwatch(self, root_id: int) -> None:
        with self._lock:
            old = self._watches.pop(root_id, None)
            self._dirty.pop(root_id, None)
        if old is not None:
            self._unschedule(old[1])

    def _alive(self, w: object) -> bool:
        alive = getattr(self._observer, "alive", None)     # Windows' ends with its drive; FSEvents does not tell
        return alive is None or bool(alive(w))

    def watching(self) -> list[int]:
        with self._lock:
            return sorted(rid for rid, (_, w) in self._watches.items() if self._alive(w))

    def lost(self, root_id: int) -> bool:
        """The folder was watched and the system has stopped telling about it."""
        with self._lock:
            old = self._watches.get(root_id)
        return old is not None and not self._alive(old[1])

    def mark(self, root_id: int, rel_dir: str, subtree: bool = False, root: Optional[str] = None) -> None:
        dirs = {rel_dir}
        if subtree and root is not None:
            base = os.path.join(root, rel_dir) if rel_dir else root
            for dp, dns, _ in os.walk(base):            # os.walk never follows symlinks by default
                r = rel_of(root, dp)
                if r is None:
                    dns[:] = []
                    continue
                dirs.add(r)
                dns[:] = [x for x in dns if not exclusions.is_bundle(x)
                          and not self._ignored(root_id, f"{r}/{x}" if r else x, True)]
        with self._lock:
            self._dirty.setdefault(root_id, set()).update(dirs)
            now = time.monotonic()
            self._last = now
            if self._first is None:
                self._first = now

    def flush_now(self) -> None:
        """Hand over every dirty set immediately (tests, shutdown)."""
        with self._lock:
            batch, self._dirty, self._first = self._dirty, {}, None
        self._deliver(batch)

    def _deliver(self, batch: dict[int, set[str]]) -> None:
        for root_id, dirs in batch.items():
            try:
                self._on_dirty(root_id, dirs)
            except Exception as e:  # noqa: BLE001 - the periodic full reconcile retries
                _LOG.warning("dirty-dir pass failed: %s", log.exc_summary(e))

    def _flush_loop(self) -> None:
        while not self._stop.wait(0.1):
            with self._lock:
                if not self._dirty:
                    continue
                now = time.monotonic()
                if now - self._last < self._quiet and now - (self._first or now) < self._max_wait:
                    continue                # still busy: wait for quiet, but never starve
                batch, self._dirty, self._first = self._dirty, {}, None
            self._deliver(batch)

    def start(self) -> None:
        self._ensure_observer()

    def stop(self) -> None:
        self._stop.set()
        if self._observer is not None:
            try:
                self._observer.stop()
                self._observer.join(5)
            except Exception:  # noqa: BLE001
                pass
        if self._thread is not None:
            self._thread.join(2)
