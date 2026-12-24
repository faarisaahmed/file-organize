"""Reconcile: bring the index in line with the disk for one root (docs/SPEC.md §7.6). Owner: P02.
Lifted from docs/spikes/shell/sift_shell/watcher.py `reconcile()` with the v1 rules:

- Probe first (folder exists, readable, same volume UUID). A missing folder is OFFLINE, not empty: its rows become
  `status='offline'` and stay searchable. A TCC/POSIX denial -> `needs_permission`, rows untouched. A different
  volume mounted at the same path -> `needs_attention` (reason 'volume_changed'), nothing marked.
- Unchanged = `(size, mtime, inode)` equal -> nothing. Changed -> recompute quick_hash: same size and quick_hash ->
  update mtime only; different -> content changed (meta reset at P1, other stages re-added after meta, §7.2;
  cached renders dropped).
- Moves/renames: a path that disappeared and one that appeared in the same pass are paired by inode first (same
  volume, which a root implies; no size condition: a file renamed AND edited in one pass keeps its id, and a
  size/mtime difference makes it a content change), then by `(size, quick_hash)` among rows ALREADY KNOWN TO BE
  GONE (this pass's vanished rows and `status='missing'` rows); the pair keeps its files.id (tags, favorites,
  text survive) via repo.move_file_row. quick_hash is computed for an appeared file only when a gone row of the
  same size exists.
- A file moved onto a path that has a row already (`_moved_onto`, proven by inode, size and time): when that row was
  'missing', the moved file's row takes the path over and the old one goes (its tags wait in import.pending for its
  content); when a file was there until now, the path keeps its row (a save by rename looks the same) and gets the tags
  of the file that came, whose own row goes.
- Missing, guarded: rows under a directory that could not be listed keep their state; if the pass would mark more
  than `missing.massShare` (20%) AND more than `missing.massMin` (50) of the root's files missing, nothing is
  marked: the root goes to `needs_attention` ('many_vanished') until `rescan(rootId, {acceptMissing:true})`.
  A partial pass never clears a pending `needs_attention`: only a full pass can.
- Rows whose path the exclusions now skip are deleted (with their cached renders; their tags and stars are kept as
  pending user data, so including the folder again brings them back); rows that became names-only lose their extracted
  content and renders.
- `on_walk(result)` sees a full walk before anything is written; when it returns an attention dict (the confirmation of a
  very large new folder) no new file is added and the root goes to `needs_attention`; the rows it has are still kept up
  to date. `on_new(n)` is asked the same in a partial pass that found n unknown paths; ASK_FULL = write nothing, a full
  pass has to look (`Stats.needs_full`).
- After the pass, quick_hash is filled in for rows that have none (off the writer, chunked).

`only_dirs` (relative directories from the FSEvents hints) limits the pass to the direct children of those
directories (plus everything below a directory that vanished).
"""
from __future__ import annotations

import errno
import json
import os
import stat
import threading
import time
from dataclasses import dataclass, field
from typing import Any, Callable, Iterable, Optional

from sift import constants, log
from sift.core import exclusions, filetypes
from sift.db import repo
from sift.errors import E_DATALESS, SiftError
from sift.pipeline import apply as A
from sift.pipeline import identity
from sift.pipeline.scan import Entry, RootRules, WalkResult, effective_settings, walk

_LOG = log.get("pipeline.reconcile")
CHUNK = 200
QUICK_HASH_PASS_MAX = 20000
# ignore files that were not written for Sift: the first time they would empty much of an index, the user is asked
ASKED_REASONS = frozenset(("gitignore", "git-exclude", "ignorefile"))
ASK_FULL = "full"


@dataclass
class Known:
    id: int
    rel_path: str
    name: str
    size: int
    mtime: float
    inode: Optional[int]
    status: str
    quick_hash: Optional[str]
    sensitivity: int
    error: Optional[str]
    kind: str
    content_private: bool = False                       # names-only because its text held a private key (§7.7)

    @property
    def folder_rel(self) -> str:
        return self.rel_path.rsplit("/", 1)[0] if "/" in self.rel_path else ""


@dataclass
class ReconcileEnv:
    read: Callable[[Callable[[Any], Any]], Any]          # run fn(reader_conn) -> result
    write: Callable[[Callable[[Any], Any]], Any]         # run fn(writer_conn) in the writer, wait -> result
    apply_env: A.Env
    sensitive_defaults: Callable[[], bool] = lambda: True
    volume_uuid: Callable[[str], Optional[str]] = identity.volume_uuid
    now: Callable[[], float] = time.time
    stop: threading.Event = field(default_factory=threading.Event)


@dataclass
class Stats:
    state: str = "ok"
    added: int = 0
    changed: int = 0
    touched: int = 0
    moved: int = 0
    back: int = 0
    missing: int = 0
    removed: int = 0
    private: int = 0
    seen: int = 0
    attention: Optional[dict] = None
    stopped: bool = False
    rules_changed: bool = False                         # an ignore file or project marker changed: do a full pass
    needs_full: bool = False                            # nothing written: a full pass has to decide (on_new)
    walked: bool = False                                # the folder was listed (not offline ...)
    kept_ignored: int = 0                               # rows the ignore files would take out, kept until the answer
    ids: list = field(default_factory=list)

    def note(self, fid: Optional[int]) -> None:
        if fid is not None and len(self.ids) <= 200:
            self.ids.append(int(fid))

    def to_dict(self) -> dict:
        return dict(self.__dict__)


def _abs(root: str, rel: str) -> str:
    return f"{root.rstrip('/')}/{rel}" if rel else root


def probe_root(path: str, expected_uuid: Optional[str], uuid_of: Callable[[str], Optional[str]]) -> tuple[str, Optional[str]]:
    """-> ('ok' | 'offline' | 'needs_permission' | 'volume_changed', current volume uuid)."""
    try:
        st = os.stat(path)
    except FileNotFoundError:
        return "offline", None
    except PermissionError:
        return "needs_permission", None
    except OSError:
        return "offline", None
    if not stat.S_ISDIR(st.st_mode):
        return "offline", None
    try:
        with os.scandir(path) as it:
            next(it, None)
    except PermissionError:
        return "needs_permission", None
    except FileNotFoundError:
        return "offline", None
    except OSError as e:
        if e.errno in (errno.EPERM, errno.EACCES):
            return "needs_permission", None
        return "offline", None
    cur = uuid_of(path)
    if expected_uuid and cur and cur != expected_uuid:
        return "volume_changed", cur
    return "ok", cur


def _known_from(rows: Iterable[dict]) -> dict[str, Known]:
    return {r["rel_path"]: Known(int(r["id"]), r["rel_path"], r["name"], int(r["size"] or 0), float(r["mtime"]),
                                 r["inode"], r["status"], r["quick_hash"], int(r["sensitivity"] or 0), r["error"],
                                 r["kind"], bool(r["content_private"])) for r in rows}


_KNOWN_COLS = ("id, rel_path, name, size, mtime, inode, status, quick_hash, sensitivity, error, kind, "
               "EXISTS(SELECT 1 FROM tasks t WHERE t.file_id = files.id AND t.state = 2 AND t.error = "
               f"'{A.PRIVATE_BY_CONTENT}') AS content_private")


def _load_known(conn, root_id: int, root_path: str, only_dirs: Optional[set[str]], gone: set[str]) -> dict[str, Known]:
    if only_dirs is None:
        return _known_from(conn.execute(
            f"SELECT {_KNOWN_COLS} FROM files WHERE root_id = ? AND status IN ('ok', 'missing', 'offline')",
            (root_id,)))
    rows: list[dict] = []
    for d in sorted(only_dirs):
        folder = _abs(root_path, d)
        for r in conn.execute(f"SELECT {_KNOWN_COLS} FROM files WHERE root_id = ? AND folder = ? "
                              "AND status IN ('ok', 'missing', 'offline')", (root_id, folder)):
            rel = r["rel_path"]
            if (rel.rsplit("/", 1)[0] if "/" in rel else "") == d:
                rows.append(r)
    for d in sorted(gone):
        if not d:
            continue
        lo, hi = d + "/", d + "0"                        # '0' sorts right after '/'
        rows += list(conn.execute(f"SELECT {_KNOWN_COLS} FROM files WHERE root_id = ? AND rel_path >= ? AND "
                                  "rel_path < ? AND status IN ('ok', 'missing', 'offline')", (root_id, lo, hi)))
    return _known_from(rows)


def _displaced(known: dict[str, Known], entries: Iterable[Entry]) -> dict[str, Known]:
    """Known rows whose path now holds a different file while their own inode is found at another path of this
    pass (renamed, and the old name reused; or names swapped): rel_path -> row. Such a row follows its inode (a
    move) and its old path is treated as a new file. Only unambiguous cases: plain indexable files on both sides,
    an inode seen once, and a destination that is new or itself displaced (so the move is always paired). A
    genuine atomic save (the old inode is gone) is not displaced: it stays a content change of the same row."""
    by_ino: dict[int, Entry] = {}
    dup: set[int] = set()
    at: dict[str, Entry] = {}
    for e in entries:
        at[e.rel] = e
        if e.kind != "file" or e.inode is None:
            continue
        if e.inode in by_ino:
            dup.add(e.inode)
        by_ino[e.inode] = e
    known_inos: dict[int, int] = {}
    for k in known.values():
        if k.inode is not None:
            known_inos[int(k.inode)] = known_inos.get(int(k.inode), 0) + 1
    cand: dict[str, tuple[Known, str]] = {}
    for rel, k in known.items():
        e = at.get(rel)
        if e is None or k.inode is None or e.inode is None or e.inode == k.inode:
            continue
        if k.status == "missing" or k.sensitivity or e.kind != "file" or e.names_only:
            continue
        ino = int(k.inode)
        dest = by_ino.get(ino)
        if dest is None or ino in dup or known_inos.get(ino, 0) > 1 or dest.rel == rel or dest.names_only:
            continue
        cand[rel] = (k, dest.rel)
    changed = True
    while changed:              # drop rows whose destination is a known path that is not displaced itself
        changed = False
        for rel, (k, dest) in list(cand.items()):
            if dest in known and dest not in cand:
                cand.pop(rel)
                changed = True
    return {rel: k for rel, (k, _dest) in cand.items()}


def _moved_onto(env: ReconcileEnv, rid: int, rpath: str, known: dict[str, Known], wr: WalkResult,
                displaced: dict[str, Known], partial: bool) -> dict[str, Known]:
    """Files that were moved onto a path the index already has a row for: rel_path -> the row of the moved file.
    Only what is proven: the same inode, size and time as that row, on the volume of the root, under one name (no hard
    link), and nothing at the row's own path any more. Everything else stays what it is: a new content of the path."""
    new: dict[int, Entry] = {}
    dup: set[int] = set()
    for e in wr.entries:
        k = known.get(e.rel)
        if k is None or not e.inode or e.kind != "file" or e.names_only or e.dataless or e.rel in displaced:
            continue
        if k.inode is not None and int(k.inode) != e.inode:
            if e.inode in new:
                dup.add(e.inode)
            new[e.inode] = e
    if not new:
        return {}
    rows: dict[int, dict[int, Known]] = {}
    for k in known.values():
        if k.inode is not None and int(k.inode) in new:
            rows.setdefault(int(k.inode), {})[k.id] = k
    if partial:                                         # the folder it came from may not be part of this pass
        def more(c: Any) -> list[dict]:
            out: list[dict] = []
            inos = list(new)
            for i in range(0, len(inos), CHUNK):
                part = inos[i:i + CHUNK]
                out += c.execute(f"SELECT {_KNOWN_COLS} FROM files WHERE root_id = ? AND inode IN "
                                 f"({', '.join('?' * len(part))}) AND status IN ('ok', 'missing', 'offline')",
                                 (rid, *part)).fetchall()
            return out
        for k in _known_from(env.read(more)).values():
            rows.setdefault(int(k.inode), {})[k.id] = k
    out: dict[str, Known] = {}
    for ino, found in rows.items():
        e = new[ino]
        if ino in dup or len(found) != 1:
            continue
        k = next(iter(found.values()))
        if (k.size != e.size or abs(k.mtime - e.mtime) > 1e-6 or under(k.folder_rel, wr.unlisted)
                or wr.rules.classify(k.rel_path, False)[0] == "skip"):
            continue
        try:
            st, home = os.lstat(_abs(rpath, e.rel)), os.stat(rpath)
        except OSError:
            continue
        if (st.st_ino, st.st_nlink, st.st_dev) == (ino, 1, home.st_dev) and not os.path.lexists(_abs(rpath, k.rel_path)):
            out[e.rel] = k
    return out


def under(rel_dir: str, dirs: set[str]) -> bool:
    """True if rel_dir or one of its ancestors is in dirs."""
    if not dirs:
        return False
    if rel_dir in dirs:
        return True
    p = rel_dir
    while p:
        p = p.rsplit("/", 1)[0] if "/" in p else ""
        if p in dirs:
            return True
    return False


def _qh(root: str, e: Entry) -> Optional[str]:
    if e.kind != "file" or e.names_only or e.dataless:
        return None
    try:
        return identity.quick_hash(_abs(root, e.rel), e.size)
    except SiftError:
        return None


def _new_record(root_id: int, root: str, e: Entry, now: float) -> dict:
    info = filetypes.classify(e.name)
    kind, mime, lang = info["kind"], info["mime"], info["lang"]
    sens = int(e.names_only)
    if e.kind == "symlink":
        kind, mime, lang, sens = "other", None, None, 1
    elif e.kind == "bundle" and kind not in ("app", "design"):
        kind = "app"
    rec = {"root_id": root_id, "rel_path": e.rel, "path": _abs(root, e.rel), "name": e.name, "ext": info["ext"],
           "kind": kind, "mime": mime, "lang": lang, "size": int(e.size), "mtime": e.mtime, "ctime": e.ctime,
           "inode": e.inode, "sensitivity": sens, "status": "ok", "first_seen": now,
           "error": E_DATALESS if e.dataless else None}
    return rec


def _upd_stat(conn, fid: int, e: Entry, extra: Optional[dict] = None) -> None:
    cols = {"size": int(e.size), "mtime": e.mtime, "inode": e.inode, "ctime": e.ctime, "status": "ok",
            "missing_since": None}
    cols.update(extra or {})
    conn.execute(f"UPDATE files SET {', '.join(f'{k} = ?' for k in cols)} WHERE id = ?", list(cols.values()) + [fid])


def _op_guard(conn, fn: Callable[[], None]) -> bool:
    """Run one row operation in its own savepoint so a single bad row never rolls back its chunk."""
    conn.execute("SAVEPOINT rec_op")
    try:
        fn()
    except Exception as e:  # noqa: BLE001
        conn.execute("ROLLBACK TO rec_op")
        conn.execute("RELEASE rec_op")
        _LOG.warning("reconcile row op failed: %s", log.exc_summary(e))
        return False
    conn.execute("RELEASE rec_op")
    return True


def reconcile_root(env: ReconcileEnv, root: dict, *, only_dirs: Optional[Iterable[str]] = None,
                   accept_missing: bool = False, accept_ignored: bool = True,
                   progress: Optional[Callable[[int, WalkResult], None]] = None,
                   rules: Optional[RootRules] = None,
                   on_walk: Optional[Callable[[WalkResult], Optional[dict]]] = None,
                   on_new: Optional[Callable[[int], Any]] = None) -> Stats:
    """One pass over `root` (a roots row as a dict). Returns Stats (state = the root's new state).
    accept_ignored False: the ignore files have not been applied to this root's index yet. When they would take out more
    than the mass-missing share of it, those rows stay and the root asks first ('many_ignored')."""
    stats = Stats()
    rid, rpath = int(root["id"]), str(root["path"])
    now = env.now()
    aenv = env.apply_env
    probe, cur_uuid = probe_root(rpath, root.get("volume_uuid"), env.volume_uuid)
    if probe == "offline":
        def _off(c: Any) -> None:
            c.execute("UPDATE roots SET state = 'offline' WHERE id = ?", (rid,))
            c.execute("UPDATE files SET status = 'offline' WHERE root_id = ? AND status = 'ok'", (rid,))
        env.write(_off)
        stats.state = "offline"
        return stats
    if probe == "needs_permission":
        env.write(lambda c: c.execute("UPDATE roots SET state = 'needs_permission' WHERE id = ?", (rid,)))
        stats.state = "needs_permission"
        return stats
    if probe == "volume_changed" and not accept_missing:
        n = env.read(lambda c: c.execute("SELECT count(*) AS n FROM files WHERE root_id = ? AND status IN "
                                         "('ok', 'offline')", (rid,)).fetchone()["n"])
        env.write(lambda c: c.execute("UPDATE roots SET state = 'needs_attention' WHERE id = ?", (rid,)))
        stats.state = "needs_attention"
        stats.attention = {"vanished": int(n), "reason": "volume_changed"}
        return stats

    try:
        rsettings = json.loads(root.get("settings") or "{}")
    except ValueError:
        rsettings = {}
    settings = effective_settings(rpath, rsettings)
    sens = bool(env.sensitive_defaults())
    rel_dirs = None if only_dirs is None else {identity.nfc(d).strip("/") for d in only_dirs}
    wr: WalkResult = walk(rpath, settings, sens, only_dirs=rel_dirs, stop=env.stop, progress=progress, rules=rules)
    if wr.stopped:
        stats.stopped = True
        stats.state = str(root.get("state") or "ok")
        return stats
    if rel_dirs is not None and "" in wr.gone:
        return reconcile_root(env, root, accept_missing=accept_missing, accept_ignored=accept_ignored, progress=progress,
                              on_walk=on_walk)              # the root itself moved
    stats.walked = True
    stats.rules_changed = wr.rules_changed
    hold = on_walk(wr) if on_walk is not None and rel_dirs is None else None
    known = env.read(lambda c: _load_known(c, rid, rpath, rel_dirs, wr.gone))
    stats.seen = len(wr.entries)
    if rel_dirs is not None and on_new is not None:
        n_new = sum(1 for e in wr.entries if e.rel not in known)
        hold = on_new(n_new) if n_new else None
        if hold == ASK_FULL:
            stats.needs_full = True
            stats.state = str(root.get("state") or "ok")
            return stats
    stats.attention = hold or None

    # ---- phase 1: walk results against known rows
    ops: list[tuple] = []
    appeared: list[Entry] = []
    seen: set[str] = set()
    displaced = _displaced(known, wr.entries)
    # (after a change of the volume an inode says nothing)
    moved_onto = _moved_onto(env, rid, rpath, known, wr, displaced, rel_dirs is not None) if probe == "ok" else {}
    taken_over: set[int] = set()
    for e in wr.entries:
        seen.add(e.rel)
        k = known.get(e.rel)
        src = moved_onto.get(e.rel)
        if src is not None and k.status == "missing":
            # the file that was here is gone, and this one was moved to its name: the row follows the file
            taken_over.add(src.id)
            ops.append(("takeover", src.id, e, k.id))
            continue
        if k is None or e.rel in displaced:
            # displaced: the known file was renamed and another file now has its old name; the row follows the
            # file (paired by inode in phase 3) and this path is a new file
            appeared.append(e)
            continue
        if e.names_only and not k.sensitivity:
            ops.append(("private", k.id, e))
            continue
        if e.names_only and k.sensitivity != e.names_only and not k.content_private and e.kind != "symlink":
            ops.append(("relevel", k.id, e))            # private <-> machine-written: names-only either way
            continue
        same = k.size == e.size and abs(k.mtime - e.mtime) < 1e-6 and (k.inode is None or k.inode == e.inode)
        if not e.names_only and k.sensitivity and e.kind == "file":
            # a path rule no longer matches -> index it. A file made private by its own content (§7.7) stays
            # names-only while that content is unchanged (a new time alone is no change); once it changes it is read
            # again (once) to re-check.
            qh = _qh(rpath, e) if k.content_private and not same else None
            if not k.content_private or not (same or (k.size == e.size and qh is not None and qh == k.quick_hash)):
                ops.append(("unprivate", k.id, e, qh))
                continue
        was_dataless = k.error == E_DATALESS
        if same and not (was_dataless and not e.dataless):
            if k.status != "ok":
                ops.append(("back", k.id, e))
            continue
        if e.kind != "file" or k.sensitivity:
            ops.append(("touch", k.id, e))              # bundles, symlinks, names-only: never read
            continue
        qh = _qh(rpath, e)
        if k.size == e.size and qh is not None and qh == k.quick_hash and not was_dataless:
            ops.append(("touch", k.id, e))
        else:
            ops.append(("changed", k.id, e, qh))
        if src is not None:
            # moved onto a file that was there until now, or an editor's save by rename: the path keeps its row, and
            # what the user said about the file that came is added to it
            taken_over.add(src.id)
            ops.append(("adopt", k.id, e, src.id))

    # ---- phase 2: what is gone (never below a directory that could not be listed)
    vanished: dict[str, Known] = {}
    excluded: list[int] = []
    ignored: list[int] = []
    for rel, k in known.items():
        if (rel in seen and rel not in displaced) or k.id in taken_over:
            continue
        is_dir = exclusions.is_bundle(k.name)
        verdict, why = wr.rules.classify(rel, is_dir)
        if verdict == "skip":
            (ignored if why in ASKED_REASONS and k.status in ("ok", "offline") else excluded).append(k.id)
            continue
        if under(k.folder_rel, wr.unlisted):
            continue
        if rel_dirs is not None and not (k.folder_rel in wr.listed or under(k.folder_rel, wr.gone)):
            continue
        vanished[rel] = k

    # ---- phase 3: pair appeared paths with gone rows (inode first, then quick_hash among gone rows only)
    by_inode: dict[int, Known] = {}
    for k in vanished.values():
        if k.inode is not None and k.status != "missing":
            by_inode.setdefault(int(k.inode), k)
    by_hash: dict[tuple, list[Known]] = {}
    for k in vanished.values():
        if k.quick_hash:
            by_hash.setdefault((k.size, k.quick_hash), []).append(k)
    # (a held folder takes nothing over from other folders: that would read its new files before the user agreed)
    missing_sizes: set[int] = set() if hold else set(env.read(lambda c: [int(r["size"]) for r in c.execute(
        "SELECT DISTINCT size FROM files WHERE status = 'missing' AND quick_hash IS NOT NULL")]))
    vanished_sizes = {k.size for k in vanished.values() if k.quick_hash}
    paired: set[int] = set()
    inserts: list[tuple[Entry, Optional[str]]] = []
    # inode pairs first, so a quick_hash pairing never takes a row whose own inode appeared elsewhere
    appeared.sort(key=lambda e: 0 if e.inode is not None and e.inode in by_inode else 1)

    def take(k: Known) -> None:
        paired.add(k.id)
        vanished.pop(k.rel_path, None)
        if k.inode is not None and by_inode.get(int(k.inode)) is k:
            by_inode.pop(int(k.inode), None)
        lst = by_hash.get((k.size, k.quick_hash))
        if lst and k in lst:
            lst.remove(k)

    for e in appeared:
        if e.kind != "file" or e.names_only:
            inserts.append((e, None))
            continue
        k = by_inode.get(e.inode)
        if k is None and rel_dirs is not None:
            r = env.read(lambda c: c.execute(
                f"SELECT {_KNOWN_COLS} FROM files WHERE root_id = ? AND inode = ? AND status = 'ok' LIMIT 1",
                (rid, e.inode)).fetchone())
            if r is not None and r["rel_path"] != e.rel and not os.path.lexists(_abs(rpath, r["rel_path"])):
                k = _known_from([r])[r["rel_path"]]
        if k is not None and k.id not in paired:
            # §7.6: same volume + inode = the same file, whatever its size now (renamed and edited in one pass)
            take(k)
            changed = k.size != e.size or abs(k.mtime - e.mtime) > 1e-6
            ops.append(("move", k.id, e, changed, None))
            continue
        qh = None
        if not e.dataless and (e.size in vanished_sizes or e.size in missing_sizes):
            qh = _qh(rpath, e)
        if qh:
            cand = [x for x in by_hash.get((e.size, qh), []) if x.id not in paired]
            k = cand[0] if cand else None
            if k is None and e.size in missing_sizes:
                r = env.read(lambda c: c.execute(
                    f"SELECT {_KNOWN_COLS}, root_id, path FROM files WHERE size = ? AND quick_hash = ? AND "
                    "status = 'missing' ORDER BY missing_since DESC LIMIT 5", (e.size, qh)).fetchall())
                for row in r or []:
                    if int(row["id"]) not in paired and not os.path.lexists(row["path"]):
                        k = _known_from([row])[row["rel_path"]]
                        break
            if k is not None:
                take(k)
                ops.append(("move", k.id, e, abs(k.mtime - e.mtime) > 1e-6, qh))
                continue
        inserts.append((e, qh))
    if hold:
        inserts = []                                # new files wait for the user's OK

    # ---- phase 4: mass-missing guard
    to_mark = [k.id for k in vanished.values() if k.status in ("ok", "offline")]
    if rel_dirs is None:
        total_ok = sum(1 for k in known.values() if k.status in ("ok", "offline"))
    else:
        total_ok = env.read(lambda c: c.execute("SELECT count(*) AS n FROM files WHERE root_id = ? AND status IN "
                                                "('ok', 'offline')", (rid,)).fetchone()["n"])
    share = float(constants.get("missing.massShare", 0.2))
    mass_min = int(constants.get("missing.massMin", 50))
    if not accept_ignored and (rel_dirs is not None or (len(ignored) > share * total_ok and len(ignored) > mass_min)):
        if rel_dirs is None:
            stats.attention = stats.attention or {"files": len(ignored), "reason": "many_ignored"}
            stats.kept_ignored = len(ignored)
    else:
        excluded += ignored
    guard = len(to_mark) > share * total_ok and len(to_mark) > mass_min
    if guard and not accept_missing:
        # one question at a time: the full pass after the answer to the other one asks this again
        stats.attention = stats.attention or {"vanished": len(to_mark), "reason": "many_vanished"}
        to_mark = []

    # ---- phase 5: write, in chunks, each row op in its own savepoint
    def root_gone(c: Any) -> bool:
        # the root was removed (or absorbed) while this pass ran: stop instead of failing row by row
        if c.execute("SELECT 1 FROM roots WHERE id = ?", (rid,)).fetchone() is None:
            env.stop.set()
            return True
        return False

    def run_ops(chunk: list[tuple]) -> None:
        def job(c: Any) -> None:
            if root_gone(c):
                return
            for op in chunk:
                if not _op_guard(c, lambda op=op: _apply_op(c, op, rid, rpath, aenv, now, stats)):
                    _op_guard(c, lambda op=op: _apply_failed(c, op, rid, rpath, now, stats))
        env.write(job)

    if displaced:
        # rows that trade paths (a rename onto a reused name, swapped names) move in one job: each is parked on a
        # unique placeholder path first, so no move collides with a row that has not moved yet
        occupied = {_abs(rpath, rel) for rel in displaced}
        moving = {k.id for k in displaced.values()}
        group = [op for op in ops if op[0] == "move" and (op[1] in moving or _abs(rpath, op[2].rel) in occupied)]
        if group:
            ops = [op for op in ops if not any(op is g for g in group)]
            park = sorted({op[1] for op in group})

            def swap_job(c: Any) -> None:
                if root_gone(c):
                    return
                c.executemany("UPDATE files SET rel_path = ?, path = ? WHERE id = ?",
                              [(f"/moving/{fid}", f"/moving/{rid}/{fid}", fid) for fid in park])
                for op in group:                     # all or nothing: no row may stay on a placeholder
                    _apply_op(c, op, rid, rpath, aenv, now, stats)
            env.write(swap_job)
    for i in range(0, len(ops), CHUNK):
        if env.stop.is_set():
            break
        run_ops(ops[i:i + CHUNK])
    ins_ops = [("insert", e, qh) for e, qh in inserts]
    for i in range(0, len(ins_ops), CHUNK):
        if env.stop.is_set():
            break
        run_ops(ins_ops[i:i + CHUNK])
    if env.stop.is_set():
        stats.stopped = True
        stats.state = str(root.get("state") or "ok")
        return stats
    if to_mark:
        env.write(lambda c: repo.mark_missing(c, to_mark, now))
        stats.missing += len(to_mark)
        for fid in to_mark[:200]:
            stats.note(fid)
    if excluded:
        for i in range(0, len(excluded), CHUNK):
            if env.stop.is_set():
                break
            env.write(lambda c, ids=excluded[i:i + CHUNK]: _drop_excluded(c, ids))
            stats.removed += len(excluded[i:i + CHUNK])

    # ---- phase 6: root row
    full = rel_dirs is None
    state = "needs_attention" if stats.attention else "ok"
    if not full and state == "ok" and str(root.get("state") or "") == "needs_attention":
        # a partial (FSEvents) pass only looked at a few directories: it cannot settle a pending mass-missing
        # decision. Only a full pass that no longer trips the guard, or the user's acceptMissing, clears it.
        state = "needs_attention"

    def finish(c: Any) -> None:
        n = c.execute("SELECT count(*) AS n FROM files WHERE root_id = ? AND status IN ('ok', 'offline')",
                      (rid,)).fetchone()["n"]
        sets = {"state": state, "file_count": int(n)}
        if full and not stats.stopped:
            sets["last_scan_at"] = now
        if probe == "volume_changed" and cur_uuid:
            sets["volume_uuid"] = cur_uuid
        c.execute(f"UPDATE roots SET {', '.join(f'{k} = ?' for k in sets)} WHERE id = ?", list(sets.values()) + [rid])
    env.write(finish)
    stats.state = state
    if full and not stats.stopped:
        fill_quick_hashes(env, rid, rpath)
    return stats


def _drop_excluded(c: Any, ids: list[int]) -> None:
    from sift.organize.executor import _copy_to_pending
    marks = ", ".join("?" * len(ids))
    for r in c.execute(f"SELECT id, path FROM files WHERE id IN ({marks}) AND (favorite = 1 OR EXISTS (SELECT 1 FROM "
                       "file_tags t WHERE t.file_id = files.id))", ids).fetchall():
        _copy_to_pending(c, int(r["id"]), r["path"])
    A.delete_files(c, ids)


def _apply_op(c: Any, op: tuple, rid: int, rpath: str, aenv: A.Env, now: float, stats: Stats) -> None:
    kind = op[0]
    if kind == "insert":
        _, e, qh = op
        rec = _new_record(rid, rpath, e, now)
        if qh:
            rec["quick_hash"] = qh
        fid = A.add_new_file(c, rec, aenv, e.kind == "file" and not e.names_only)
        stats.added += 1
        stats.note(fid)
        return
    fid, e = op[1], op[2]
    if kind == "back":
        _upd_stat(c, fid, e)
        stats.back += 1
    elif kind == "touch":
        _upd_stat(c, fid, e)
        stats.touched += 1
    elif kind == "changed":
        qh = op[3]
        extra: dict = {"quick_hash": qh}
        extra["error"] = E_DATALESS if e.dataless else None
        _upd_stat(c, fid, e, extra)
        A.content_changed(c, fid, aenv)
        stats.changed += 1
    elif kind == "move":
        changed, qh = op[3], op[4]
        repo.move_file_row(c, fid, rid, e.rel, _abs(rpath, e.rel), "ok")
        # an inode pair whose content changed has a stale quick_hash: cleared (fill_quick_hashes recomputes it)
        extra = {"quick_hash": qh} if qh else ({"quick_hash": None} if changed else {})
        _upd_stat(c, fid, e, extra)
        if changed:
            A.content_changed(c, fid, aenv)
        stats.moved += 1
    elif kind == "takeover":
        from sift.organize.executor import retire_row
        retire_row(c, op[3])
        repo.move_file_row(c, fid, rid, e.rel, _abs(rpath, e.rel), "ok")
        _upd_stat(c, fid, e)
        stats.moved += 1
    elif kind == "adopt":
        repo.add_user_data(c, op[3], fid)
        A.delete_files(c, [op[3]])                      # not missing: it is this file now
    elif kind == "private":
        A._make_private(c, fid)
        _upd_stat(c, fid, e, {"sensitivity": int(e.names_only)})
        stats.private += 1
    elif kind == "relevel":
        _upd_stat(c, fid, e, {"sensitivity": int(e.names_only)})
        stats.touched += 1
    elif kind == "unprivate":
        c.execute("UPDATE files SET sensitivity = 0 WHERE id = ?", (fid,))
        _upd_stat(c, fid, e, {"quick_hash": op[3]})
        A.content_changed(c, fid, aenv)
        stats.changed += 1
    stats.note(fid)


def _apply_failed(c: Any, op: tuple, rid: int, rpath: str, now: float, stats: Stats) -> None:
    """The row operation failed: the file stays in the list, by name and with an error."""
    if op[0] == "adopt":
        return                                          # the file itself was read
    if op[0] == "insert":
        fid = A.add_failed_file(c, _new_record(rid, rpath, op[1], now), now)
        stats.added += 1
    else:
        fid = op[1]
        A.note_failed(c, fid, now)
    stats.note(fid)


def fill_quick_hashes(env: ReconcileEnv, root_id: int, root_path: str, limit: int = QUICK_HASH_PASS_MAX) -> int:
    """quick_hash for rows of this root that have none (read off the writer, written in chunks; guarded by
    size + mtime so a file that changed meanwhile is left for the next pass). Names-only files are never read, except
    one that was read already and kept private for its content: the hash tells a new time from new content."""
    rows = env.read(lambda c: [dict(r) for r in c.execute(
        "SELECT id, rel_path, name, size, mtime FROM files WHERE root_id = ? AND quick_hash IS NULL AND "
        "(sensitivity = 0 OR (sensitivity = 1 AND EXISTS (SELECT 1 FROM tasks t WHERE t.file_id = files.id AND "
        "t.state = 2 AND t.error = ?))) AND status = 'ok' AND coalesce(error, '') <> ? ORDER BY id LIMIT ?",
        (root_id, A.PRIVATE_BY_CONTENT, E_DATALESS, limit))])
    done = 0
    batch: list[tuple] = []
    for r in rows:
        if env.stop.is_set():
            break
        if exclusions.is_bundle(r["name"]):
            continue
        try:
            qh = identity.quick_hash(_abs(root_path, r["rel_path"]), int(r["size"] or 0))
        except SiftError:
            continue
        batch.append((qh, r["id"], r["size"], r["mtime"]))
        if len(batch) >= 500:
            b = batch
            env.write(lambda c, b=b: c.executemany(
                "UPDATE files SET quick_hash = ? WHERE id = ? AND size = ? AND mtime = ? AND quick_hash IS NULL", b))
            done += len(b)
            batch = []
    if batch:
        env.write(lambda c: c.executemany(
            "UPDATE files SET quick_hash = ? WHERE id = ? AND size = ? AND mtime = ? AND quick_hash IS NULL", batch))
        done += len(batch)
    return done


__all__ = ["ReconcileEnv", "Stats", "reconcile_root", "probe_root", "fill_quick_hashes"]
