"""Change detection: FSEvents (watchdog) as a *hint*, stat-based reconcile as the *truth*.

Design (measured in bench/bench_watch.py, see FINDINGS.md):

  * watchdog/FSEvents tells us WHICH DIRECTORIES are dirty, within ~1 s. We do not
    trust the event *types*: FSEvents coalesces, an atomic save looks like
    create+move, a move out of the root looks like a delete, a folder rename gives
    one event for 10,000 files, and nothing at all arrives while the app is closed.
  * A reconcile pass re-stats dirty directories (or everything, at startup and
    every N minutes) and diffs (path, size, mtime_ns) against the index.
  * File identity for "tags follow the file":
        1. same path                                  -> same file (content may have changed)
        2. same (volume_uuid, inode), path gone       -> renamed/moved on the same volume
        3. same (size, quick_hash), path gone         -> moved across volumes / re-created
     st_dev is NOT stable for external drives (changes on every mount), so the
     volume is identified by its UUID.
  * A root that is not mounted is OFFLINE, not empty: its rows are kept as they are.

The index row id is the stable key: tags/collections reference file_id, so
updating `path` in place is all a move needs.
"""
from __future__ import annotations

import hashlib
import os
import stat
import threading
import time
from dataclasses import dataclass
from typing import Callable, Iterator

# ---------------------------------------------------------------- ignore rules
JUNK_DIR_NAMES = {
    ".git", ".hg", ".svn", ".bzr", "node_modules", "bower_components", "__pycache__", ".venv", "venv", "env",
    ".tox", ".nox", ".mypy_cache", ".pytest_cache", ".ruff_cache", ".cache", ".gradle", ".idea", ".vscode",
    "DerivedData", "Pods", ".next", ".nuxt", ".parcel-cache", ".turbo", "target", ".terraform", ".cargo",
    "Caches", "Cache", "GPUCache", "Code Cache", "CachedData", ".Trash", ".Trashes", ".Spotlight-V100",
    ".fseventsd", ".DocumentRevisions-V100", ".TemporaryItems", ".MobileBackups", "$RECYCLE.BIN",
    "System Volume Information", ".npm", ".pnpm-store", ".yarn",
}
# Directories that Finder shows as a single file. Index the bundle itself as ONE item
# (name + kind), never descend. A .photoslibrary also needs its own TCC grant.
BUNDLE_EXTS = {
    ".app", ".framework", ".bundle", ".plugin", ".kext", ".appex", ".xpc", ".prefpane", ".qlgenerator",
    ".photoslibrary", ".musiclibrary", ".tvlibrary", ".imovielibrary", ".fcpbundle", ".logicx", ".band",
    ".xcodeproj", ".xcworkspace", ".xcassets", ".playground", ".lproj", ".pkg", ".mpkg", ".docset",
    ".sparsebundle", ".rtfd", ".pages", ".numbers", ".key", ".scrivx", ".scriv", ".download",
}
JUNK_FILE_NAMES = {".DS_Store", ".localized", "Thumbs.db", "desktop.ini", "Icon\r", ".apdisk",
                   ".VolumeIcon.icns", ".com.apple.timemachine.donotpresent"}
JUNK_FILE_SUFFIXES = (".tmp", ".temp", ".swp", ".swo", ".part", ".crdownload", ".partial", ".lock", "~")
JUNK_FILE_PREFIXES = ("._", ".~lock.", "~$", ".#", ".sb-")   # AppleDouble, LibreOffice/Word locks, emacs, safe-save


def is_junk_dir(name: str) -> bool:
    return name in JUNK_DIR_NAMES


def is_bundle(name: str) -> bool:
    return os.path.splitext(name)[1].lower() in BUNDLE_EXTS


def is_junk_file(name: str) -> bool:
    return (name in JUNK_FILE_NAMES or name.startswith(JUNK_FILE_PREFIXES)
            or name.lower().endswith(JUNK_FILE_SUFFIXES))


def path_is_ignored(path: str, root: str) -> bool:
    """For filtering raw watcher events: is any component below root junk?"""
    rel = os.path.relpath(path, root)
    if rel.startswith(".."):
        return True
    parts = rel.split(os.sep)
    for p in parts[:-1]:
        if is_junk_dir(p) or is_bundle(p):
            return True
    last = parts[-1]
    return is_junk_dir(last) or is_junk_file(last)


# ---------------------------------------------------------------- scanning
@dataclass(frozen=True)
class Entry:
    path: str
    size: int
    mtime_ns: int
    ino: int
    is_bundle: bool = False


def scan(root: str, *, recursive: bool = True, stop: threading.Event | None = None) -> Iterator[Entry]:
    """Iterative os.scandir walk. DirEntry.stat() reuses data from readdir where
    it can, which is why this beats os.walk + os.stat. Never follows symlinks
    (no loops, no escaping the root), skips junk, treats bundles as one item."""
    stack = [root]
    while stack:
        d = stack.pop()
        try:
            it = os.scandir(d)
        except OSError:            # vanished, EPERM (TCC), EACCES: skip the dir, keep going
            continue
        with it:
            for e in it:
                if stop is not None and stop.is_set():
                    return
                name = e.name
                try:
                    if e.is_symlink():
                        continue
                    if e.is_dir(follow_symlinks=False):
                        if is_junk_dir(name):
                            continue
                        if is_bundle(name):
                            st = e.stat(follow_symlinks=False)
                            yield Entry(e.path, 0, st.st_mtime_ns, st.st_ino, True)
                            continue
                        if recursive:
                            stack.append(e.path)
                        continue
                    if is_junk_file(name):
                        continue
                    st = e.stat(follow_symlinks=False)
                    if not stat.S_ISREG(st.st_mode):
                        continue
                    yield Entry(e.path, st.st_size, st.st_mtime_ns, st.st_ino)
                except OSError:
                    continue


def quick_hash(path: str, size: int | None = None, chunk: int = 64 * 1024) -> str:
    """Cheap content fingerprint: size + first/middle/last 64 KiB. ~0.1 ms per
    file regardless of size, so it can be computed for every file at index
    time. Used ONLY to pair a vanished row with a newly appeared path (and then
    only when sizes match), so a rare collision costs a wrong 'moved' guess at
    worst - if that matters, confirm with full_hash()."""
    if size is None:
        size = os.path.getsize(path)
    h = hashlib.blake2b(digest_size=16)
    h.update(size.to_bytes(8, "little"))
    with open(path, "rb", buffering=0) as f:
        h.update(f.read(chunk))
        if size > 3 * chunk:
            f.seek(size // 2)
            h.update(f.read(chunk))
        if size > chunk:
            f.seek(max(0, size - chunk))
            h.update(f.read(chunk))
    return h.hexdigest()


def full_hash(path: str, stop: threading.Event | None = None) -> str | None:
    """Whole-file SHA-256 (exact-duplicate detection). Measured here: sha256 677 MB/s
    (ARMv8 SHA extensions) vs blake2b 193 MB/s vs md5 247 MB/s. Cancellable per MiB."""
    h = hashlib.sha256()
    with open(path, "rb", buffering=0) as f:
        while True:
            if stop is not None and stop.is_set():
                return None
            b = f.read(1 << 20)
            if not b:
                break
            h.update(b)
    return h.hexdigest()


# ---------------------------------------------------------------- volumes
def volume_info(path: str) -> dict:
    """Stable identity of the volume a path lives on. st_dev changes between
    mounts of the same external drive; the volume UUID does not."""
    out = {"dev": None, "uuid": None, "name": None, "removable": None, "internal": None, "local": None}
    try:
        out["dev"] = os.stat(path).st_dev
    except OSError:
        return out
    try:
        from Foundation import (NSURL, NSURLVolumeIsInternalKey, NSURLVolumeIsLocalKey,
                                NSURLVolumeIsRemovableKey, NSURLVolumeNameKey, NSURLVolumeUUIDStringKey)
        keys = [NSURLVolumeUUIDStringKey, NSURLVolumeNameKey, NSURLVolumeIsRemovableKey,
                NSURLVolumeIsInternalKey, NSURLVolumeIsLocalKey]
        vals, _err = NSURL.fileURLWithPath_(path).resourceValuesForKeys_error_(keys, None)
        if vals:
            out.update(uuid=vals.get(NSURLVolumeUUIDStringKey), name=vals.get(NSURLVolumeNameKey),
                       removable=vals.get(NSURLVolumeIsRemovableKey), internal=vals.get(NSURLVolumeIsInternalKey),
                       local=vals.get(NSURLVolumeIsLocalKey))
            out = {k: (bool(v) if k in ("removable", "internal", "local") and v is not None else
                       (str(v) if k in ("uuid", "name") and v is not None else v)) for k, v in out.items()}
    except ImportError:
        pass
    return out


def root_state(root: str, expected_uuid: str | None) -> str:
    """'online' | 'offline' (not mounted / gone) | 'different_volume' (another
    disk is mounted at the same path) | 'denied' (TCC or POSIX)."""
    try:
        with os.scandir(root) as it:
            next(it, None)
    except FileNotFoundError:
        return "offline"
    except PermissionError:
        return "denied"
    except OSError:
        return "offline"
    if expected_uuid and volume_info(root)["uuid"] not in (None, expected_uuid):
        return "different_volume"
    return "online"


# ---------------------------------------------------------------- reconcile
RECONCILE_SCHEMA = """
CREATE TABLE IF NOT EXISTS roots(id INTEGER PRIMARY KEY, path TEXT UNIQUE NOT NULL, volume_uuid TEXT,
                                 state TEXT DEFAULT 'online', last_scan REAL);
CREATE TABLE IF NOT EXISTS wfiles(
    id INTEGER PRIMARY KEY, root_id INTEGER NOT NULL, path TEXT UNIQUE NOT NULL,
    size INTEGER, mtime_ns INTEGER, ino INTEGER, qhash TEXT,
    status TEXT NOT NULL DEFAULT 'present',      -- present | missing  (never hard-deleted automatically)
    dirty INTEGER NOT NULL DEFAULT 1,            -- needs (re)extraction
    first_seen REAL, missing_since REAL);
CREATE INDEX IF NOT EXISTS wfiles_ino ON wfiles(root_id, ino);
CREATE INDEX IF NOT EXISTS wfiles_hash_missing ON wfiles(size, qhash) WHERE status='missing';
CREATE INDEX IF NOT EXISTS wfiles_hash_recent ON wfiles(size, qhash, first_seen) WHERE status='present';
CREATE TABLE IF NOT EXISTS tags(file_id INTEGER NOT NULL REFERENCES wfiles(id), tag TEXT NOT NULL,
                                PRIMARY KEY(file_id, tag));
"""

LATE_MERGE_WINDOW_S = 15 * 60      # "copy appeared first, original vanished later" pairing window


def reconcile(db, root: str, *, only_dirs: set[str] | None = None,
              stop: threading.Event | None = None, hash_new: bool = True) -> dict:
    """Bring the index in line with the disk for one root (or just `only_dirs`,
    non-recursively, when driven by watcher hints). Returns counters.
    `db` is a sqlite3 connection in autocommit mode; the caller serialises access.

    Matching order for a path that appeared (see module docstring):
      inode among rows that vanished  ->  content hash among vanished/missing rows  ->  new file.
    Hash candidates are ONLY rows already known to be gone, so thousands of
    identical files (empty files, __init__.py) cost nothing extra.
    """
    stats = {"seen": 0, "new": 0, "changed": 0, "moved_inode": 0, "moved_hash": 0, "moved_late": 0,
             "missing": 0, "back": 0, "state": "online"}
    row = db.execute("SELECT id, volume_uuid FROM roots WHERE path=?", (root,)).fetchone()
    if row is None:
        db.execute("INSERT INTO roots(path, volume_uuid) VALUES(?,?)", (root, volume_info(root)["uuid"]))
        row = db.execute("SELECT id, volume_uuid FROM roots WHERE path=?", (root,)).fetchone()
    root_id, vol_uuid = row
    state = root_state(root, vol_uuid)
    stats["state"] = state
    db.execute("UPDATE roots SET state=? WHERE id=?", (state, root_id))
    if state != "online":
        return stats               # OFFLINE IS NOT EMPTY: touch nothing, keep tags, keep search results

    cols = "id, path, size, mtime_ns, ino, status, qhash"
    known: dict[str, tuple] = {}
    if only_dirs is None:
        for r in db.execute(f"SELECT {cols} FROM wfiles WHERE root_id=?", (root_id,)):
            known[r[1]] = r
        entries = scan(root, stop=stop)
    else:
        for d in only_dirs:
            prefix = d.rstrip("/") + "/"
            # path-range only (uses the UNIQUE(path) index); adding root_id= here makes
            # SQLite pick the (root_id, ino) index and scan the whole root (132 ms vs <1 ms)
            for r in db.execute(f"SELECT {cols} FROM wfiles WHERE path>=? AND path<?", (prefix, prefix[:-1] + "0")):
                if "/" not in r[1][len(prefix):]:                   # direct children only
                    known[r[1]] = r
        entries = (e for d in only_dirs for e in scan(d, recursive=False, stop=stop))

    now = time.time()
    appeared: list[Entry] = []
    seen_paths: set[str] = set()
    db.execute("BEGIN")
    try:
        # ---- phase 1: walk the disk
        for e in entries:
            stats["seen"] += 1
            seen_paths.add(e.path)
            k = known.get(e.path)
            if k is None:
                appeared.append(e)
            elif k[2] != e.size or k[3] != e.mtime_ns or k[5] != "present":
                # same path = same file, even with a new inode (atomic save): tags stay
                stats["back" if k[5] != "present" else "changed"] += 1
                db.execute("UPDATE wfiles SET size=?, mtime_ns=?, ino=?, status='present', missing_since=NULL,"
                           " dirty=1, qhash=NULL WHERE id=?", (e.size, e.mtime_ns, e.ino, k[0]))
        if stop is not None and stop.is_set():
            db.execute("ROLLBACK")
            return stats

        # ---- phase 2: what is gone
        vanished = {p: k for p, k in known.items() if p not in seen_paths and k[5] == "present"}
        by_ino = {k[4]: k for k in vanished.values()}
        by_hash: dict[tuple, list] = {}
        for k in vanished.values():
            if k[6]:
                by_hash.setdefault((k[2], k[6]), []).append(k)
        missing_sizes = {r[0] for r in db.execute("SELECT DISTINCT size FROM wfiles WHERE status='missing'")}

        def adopt(k, e: Entry, kind: str):
            """Row k now lives at e.path. The row id - and so every tag - survives."""
            stats[kind] += 1
            vanished.pop(k[1], None)
            by_ino.pop(k[4], None)
            lst = by_hash.get((k[2], k[6]))
            if lst and k in lst:
                lst.remove(k)
            db.execute("UPDATE wfiles SET path=?, root_id=?, size=?, mtime_ns=?, ino=?, status='present',"
                       " missing_since=NULL, dirty=? WHERE id=?",
                       (e.path, root_id, e.size, e.mtime_ns, e.ino, int(k[3] != e.mtime_ns), k[0]))

        # ---- phase 3: pair appeared paths with gone rows
        for e in appeared:
            k = by_ino.get(e.ino)
            if k is None and only_dirs is not None:
                # watcher pass: the source dir of the move may not be in only_dirs
                r = db.execute(f"SELECT {cols} FROM wfiles WHERE root_id=? AND ino=? AND status='present'",
                               (root_id, e.ino)).fetchone()
                if r and r[1] != e.path and not os.path.lexists(r[1]):
                    k = r
            if k is not None and k[2] == e.size:
                adopt(k, e, "moved_inode")
                continue
            q = None
            if hash_new and not e.is_bundle:
                try:
                    q = quick_hash(e.path, e.size)
                except OSError:
                    q = None
            if q:
                cand = by_hash.get((e.size, q))
                k = cand[0] if cand else None
                if k is None and e.size in missing_sizes:
                    k = db.execute(f"SELECT {cols} FROM wfiles WHERE size=? AND qhash=? AND status='missing' LIMIT 1",
                                   (e.size, q)).fetchone()
                    if k is not None and os.path.lexists(k[1]):
                        k = None
                if k is not None:
                    adopt(k, e, "moved_hash")
                    db.execute("UPDATE wfiles SET qhash=? WHERE id=?", (q, k[0]))
                    continue
            stats["new"] += 1
            db.execute("INSERT INTO wfiles(root_id, path, size, mtime_ns, ino, qhash, first_seen) VALUES(?,?,?,?,?,?,?)"
                       " ON CONFLICT(path) DO UPDATE SET size=excluded.size, mtime_ns=excluded.mtime_ns,"
                       " ino=excluded.ino, qhash=excluded.qhash, status='present', dirty=1",
                       (root_id, e.path, e.size, e.mtime_ns, e.ino, q, now))

        # ---- phase 4: rows that are really gone from here
        for p, k in vanished.items():
            # Late pairing: a cross-volume move is copy-then-delete, and the copy may
            # have been indexed (as a brand-new, untagged row) before the original
            # vanished. If such a twin exists, fold it into the old row.
            twin = None
            if k[6]:
                twin = db.execute(
                    "SELECT id, path, root_id, mtime_ns, ino FROM wfiles WHERE size=? AND qhash=? AND status='present'"
                    " AND first_seen>=? AND id!=? AND NOT EXISTS (SELECT 1 FROM tags WHERE file_id=wfiles.id) LIMIT 1",
                    (k[2], k[6], now - LATE_MERGE_WINDOW_S, k[0])).fetchone()
            if twin:
                stats["moved_late"] += 1
                db.execute("DELETE FROM wfiles WHERE id=?", (twin[0],))
                db.execute("UPDATE wfiles SET path=?, root_id=?, mtime_ns=?, ino=? WHERE id=?",
                           (twin[1], twin[2], twin[3], twin[4], k[0]))
            else:
                stats["missing"] += 1
                # soft: keep the row + tags; purge only after a grace period or explicit user action
                db.execute("UPDATE wfiles SET status='missing', missing_since=? WHERE id=?", (now, k[0]))
        db.execute("UPDATE roots SET last_scan=? WHERE id=?", (now, root_id))
        db.execute("COMMIT")
    except BaseException:
        db.execute("ROLLBACK")
        raise
    return stats


# ---------------------------------------------------------------- live watching
class DirtyDirWatcher:
    """watchdog Observer -> debounced set of dirty directories -> callback.

        w = DirtyDirWatcher(lambda root, dirs: reconcile(db, root, only_dirs=dirs))
        w.watch("/Users/me/Documents"); w.start(); ...; w.stop()

    One FSEvents stream per root (cheap: a recursive stream is a single kernel
    registration, unlike kqueue/inotify which need a handle per directory).
    """

    def __init__(self, on_dirty: Callable[[str, set[str]], None], *, quiet_s: float = 0.75, max_wait_s: float = 5.0):
        from watchdog.observers import Observer
        self._observer = Observer()
        self._on_dirty = on_dirty
        self._quiet, self._max_wait = quiet_s, max_wait_s
        self._dirty: dict[str, set[str]] = {}
        self._first: float | None = None
        self._last = 0.0
        self._lock = threading.Lock()
        self._stop = threading.Event()
        self._thread = threading.Thread(target=self._flush_loop, name="sift-watch-flush", daemon=True)
        self._watches: dict[str, object] = {}
        self.raw_events = 0

    def watch(self, root: str) -> bool:
        from watchdog.events import FileSystemEventHandler
        outer = self

        class H(FileSystemEventHandler):
            def on_any_event(self, ev):
                if ev.event_type in ("opened", "closed", "closed_no_write"):
                    return
                outer.raw_events += 1
                for p in (ev.src_path, getattr(ev, "dest_path", "") or ""):
                    if not p:
                        continue
                    p = os.fsdecode(p)
                    if path_is_ignored(p, root):
                        continue
                    # the dirty unit is the PARENT directory: whatever happened, re-stat that listing
                    d = p if (ev.is_directory and ev.event_type != "deleted" and os.path.isdir(p)) else os.path.dirname(p)
                    outer._mark(root, d)
                    if ev.is_directory:                 # dir created/moved/deleted: its parent changed too
                        outer._mark(root, os.path.dirname(p))
                        if ev.event_type in ("moved", "created") and os.path.isdir(p):
                            outer._mark(root, p, subtree=True)

        try:
            self._watches[root] = self._observer.schedule(H(), root, recursive=True)
            return True
        except OSError:
            return False                # root offline/denied: caller falls back to periodic root_state() checks

    def unwatch(self, root: str) -> None:
        w = self._watches.pop(root, None)
        if w is not None:
            try:
                self._observer.unschedule(w)
            except Exception:
                pass

    def _mark(self, root: str, d: str, subtree: bool = False) -> None:
        with self._lock:
            s = self._dirty.setdefault(root, set())
            s.add(d)
            if subtree:                 # a moved-in folder brings a whole tree with ONE event
                for dp, dns, _ in os.walk(d):
                    dns[:] = [x for x in dns if not is_junk_dir(x) and not is_bundle(x)]
                    s.add(dp)
            now = time.monotonic()
            self._last = now
            if self._first is None:
                self._first = now

    def _flush_loop(self) -> None:
        while not self._stop.wait(0.1):
            with self._lock:
                if not self._dirty:
                    continue
                now = time.monotonic()
                if now - self._last < self._quiet and now - (self._first or now) < self._max_wait:
                    continue            # still busy: wait for quiet, but never starve
                batch, self._dirty, self._first = self._dirty, {}, None
            for root, dirs in batch.items():
                try:
                    self._on_dirty(root, dirs)
                except Exception:
                    pass                # a failed pass is retried by the periodic full reconcile

    def start(self) -> None:
        self._observer.start()
        self._thread.start()

    def stop(self) -> None:
        self._stop.set()
        self._observer.stop()
        self._observer.join(5)
        self._thread.join(2)
