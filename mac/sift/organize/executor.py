"""Organize execution: apply a plan with a write-ahead journal (docs/SPEC.md §11.4, §11.6–§11.8). Owner: P06.

For each op, in order:
  a. preflight: the source still has the plan-time identity (size, mtime, inode; regular file, not dataless);
     dedupe: the kept file and the copy are re-hashed with full SHA-256 and must still be identical;
  b. the exact final name is decided now (destination re-listed, plus the index's names in that folder) and
     committed to the journal together with state 'intent' (Mac trash: result_path stays NULL until d);
  c. the file operation runs with no-overwrite semantics (renamex_np RENAME_EXCL; EEXIST → back to b with the
     next " (n)" suffix, up to " (99)"); case-only renames go through a Sift temp name;
  d. post_json (identity at result_path) is captured and the op is 'done';
  e. the index row follows (rename/move/restore → repo.move_file_row; trash → the row is kept as 'trashed'
     with rel_path '_Sift Trash/<batchId>/<rel_path>'; a move out of every root copies the file's user data to
     settings 'import.pending' with origin 'organize' and deletes the row).

Fault injection (§14.5): env SIFT_FAULT=<seq>:<phase> (phase before_intent|after_intent|after_op|after_done)
ends the process with os._exit(137) at that point, to test recovery.
"""
from __future__ import annotations

import os
import sqlite3
import stat
import threading
import time
from typing import Any, Optional

from sift import fsutil, log
from sift.core import folders, naming
from sift.db import repo
from sift.errors import E_DATALESS, E_FILE_CHANGED, SiftError
from sift.organize import fsops
from sift.organize.planner import FOLDER_KINDS, Op, PlanRec, is_indexed_dest, root_for

_LOG = log.get("organize")
PHASES = ("before_intent", "after_intent", "after_op", "after_done")
MAX_SUFFIX = 99
EVENT_INTERVAL_S = 0.25


def _fault_point() -> Optional[tuple[int, str]]:
    raw = os.environ.get("SIFT_FAULT", "")
    if ":" not in raw:
        return None
    seq, phase = raw.split(":", 1)
    try:
        return int(seq), phase.strip()
    except ValueError:
        return None


class Executor:
    def __init__(self, env: Any, plan: PlanRec, batch_id: str) -> None:
        self.env = env
        self.plan = plan
        self.batch_id = batch_id
        self.journal = env.journal
        self.roots = env.roots()
        self.sensitive = bool(env.sensitive_defaults())
        self.fault = _fault_point()
        self.created_dirs: set = set()
        self.changed_ids: set = set()
        self.removed_ids: set = set()
        self.userdata_changed = False
        self.folders_changed = False
        self._hash_cache: dict[tuple, Optional[str]] = {}
        self._last_event = 0.0
        self.total = sum(1 for o in plan.ops if o.kind != "mkdir")
        self.cancelled = threading.Event()

    # ------------------------------------------------------------------ helpers
    def _fault(self, seq: int, phase: str) -> None:
        if self.fault is not None and self.fault == (seq, phase):
            os._exit(137)

    def _seq(self, o: Op) -> int:
        return o.journal_seq if o.journal_seq is not None else o.seq

    def _skip(self, o: Op, code: str) -> str:
        self.journal.set_op(self.batch_id, self._seq(o), state="skipped", error=code, at=time.time())
        return "skipped"

    def _fail(self, o: Op, code: str) -> str:
        self.journal.set_op(self.batch_id, self._seq(o), state="failed", error=code, at=time.time())
        return "failed"

    def _event(self, force: bool = False, state: str = "applying") -> None:
        now = time.monotonic()
        if not force and now - self._last_event < EVENT_INTERVAL_S:
            return
        self._last_event = now
        c = self.journal.op_counts(self.batch_id)
        self.env.publish("batch", {"batchId": self.batch_id, "state": state, "done": c["done"], "total": c["total"],
                                   "failed": c["failed"]})

    # ------------------------------------------------------------------ main loop
    def run(self) -> str:
        for o in self.plan.ops:
            if not o.runs:
                continue
            try:
                self._run_op(o)
            except Exception as e:  # noqa: BLE001 - one op never ends the batch
                _LOG.error("organize op failed: %s", log.exc_summary(e))
                try:
                    self._fail(o, getattr(e, "code", "E_INTERNAL"))
                except Exception:  # noqa: BLE001
                    pass
            self._event()
        return self._finish_batch()

    def _run_op(self, o: Op) -> str:
        seq = self._seq(o)
        if o.kind == "mkdir":
            return self._mkdir(o, seq)
        if o.kind in FOLDER_KINDS:
            return self._new_folder(o, seq) if o.kind == "newFolder" else self._remove_folder(o, seq)
        # a. preflight
        code = self._preflight(o)
        if code:
            return self._skip(o, code)
        self._fault(seq, "before_intent")
        if o.kind == "trash":
            return self._trash(o, seq)
        return self._rename(o, seq)

    def _mkdir(self, o: Op, seq: int) -> str:
        """A destination folder, made so that recovery can tell a folder Sift created from one somebody else made
        (only the former is removed again by an undo): the folder is created under the temp name
        '.<name>.sift-<seq>' (journaled with the intent), its inode is journaled, and it is renamed into place
        with RENAME_EXCL. A folder already there (or one that appears meanwhile) is used as is: created false."""
        self._fault(seq, "before_intent")
        final = o.src
        if os.path.isdir(final) and not os.path.islink(final):
            self.journal.set_op(self.batch_id, seq, state="done", result_path=final, post={"created": False},
                                at=time.time())
            return "done"
        temp = os.path.join(os.path.dirname(final), fsops.temp_name_for(os.path.basename(final), f"{seq:04d}"))
        self.journal.set_op(self.batch_id, seq, state="intent", result_path=final, temp_path=temp, post=None,
                            at=time.time())
        self._fault(seq, "after_intent")
        try:
            fsops.make_dir(temp)
            st = fsops.lstat(temp)
            self.journal.set_op(self.batch_id, seq, post={"inode": st.st_ino if st else None})
            try:
                fsops.rename_excl(temp, final)
                created = True
            except FileExistsError:
                fsops.rmdir_if_empty(temp)
                if not (os.path.isdir(final) and not os.path.islink(final)):
                    return self._fail(o, "E_CONFLICT")       # a file is in the way
                created = False
        except OSError as e:
            _LOG.warning("organize mkdir failed: errno %s", e.errno)
            fsops.rmdir_if_empty(temp)
            return self._fail(o, "E_IO")
        self._fault(seq, "after_op")
        post = {"created": created}
        if created and st is not None:
            post["inode"] = st.st_ino
        self.journal.set_op(self.batch_id, seq, state="done", post=post, at=time.time())
        self._fault(seq, "after_done")
        return "done"

    def _new_folder(self, o: Op, seq: int) -> str:
        """A folder the user asked for: like _mkdir (temp name, journaled inode, RENAME_EXCL), but always a new one. When the
        planned name was taken meanwhile it gets the next free one."""
        self._fault(seq, "before_intent")
        parent, name = os.path.split(o.dst or o.src)
        if not os.path.isdir(parent):
            return self._skip(o, "E_FILE_CHANGED")
        temp = os.path.join(parent, fsops.temp_name_for(name, f"{seq:04d}"))
        self.journal.set_op(self.batch_id, seq, state="intent", result_path=o.dst, temp_path=temp, at=time.time())
        self._fault(seq, "after_intent")
        try:
            fsops.make_dir(temp)
            post = {"created": True, "inode": fsops.lstat(temp).st_ino}
            self.journal.set_op(self.batch_id, seq, post=post)
            taken = fsops.list_keys(parent, naming.name_key)
            while True:
                final = os.path.join(parent, folders.free_folder_name(o.want or name, taken))
                self.journal.set_op(self.batch_id, seq, result_path=final)
                try:
                    fsops.rename_excl(temp, final)
                    break
                except FileExistsError:
                    taken.add(naming.name_key(os.path.basename(final)))
        except OSError as e:
            _LOG.warning("organize new folder failed: errno %s", e.errno)
            fsops.rmdir_if_empty(temp)
            return self._fail(o, "E_IO")
        self._fault(seq, "after_op")
        self.journal.set_op(self.batch_id, seq, state="done", at=time.time())
        self.folders_changed = True
        self._mark_undone(o)
        self._fault(seq, "after_done")
        return "done"

    def _remove_folder(self, o: Op, seq: int) -> str:
        """The undo of _new_folder: only that folder, only while it is empty (rmdir itself refuses any other)."""
        self._fault(seq, "before_intent")
        if fsops.folder_problem(o.src, o.pre):
            return self._skip(o, "E_FILE_CHANGED")
        self.journal.set_op(self.batch_id, seq, state="intent", result_path=o.src, at=time.time())
        self._fault(seq, "after_intent")
        if not fsops.rmdir_if_empty(o.src):
            return self._fail(o, "E_IO")
        self._fault(seq, "after_op")
        self.journal.set_op(self.batch_id, seq, state="done", at=time.time())
        self.folders_changed = True
        self._mark_undone(o)
        self._fault(seq, "after_done")
        return "done"

    def _preflight(self, o: Op) -> Optional[str]:
        st = fsops.lstat(o.src)
        if st is None or not stat.S_ISREG(st.st_mode):
            return E_FILE_CHANGED
        if fsutil.is_dataless(st):
            return E_DATALESS
        if not fsops.same_identity(st, o.pre, self.env.volume_uuid(o.src)):
            return E_FILE_CHANGED
        keep = o.pre.get("keep")
        if keep:
            kst = fsops.lstat(keep["path"])
            if kst is None or not stat.S_ISREG(kst.st_mode):
                return E_FILE_CHANGED
            if fsops.same_identity(kst, {"inode": st.st_ino, "size": st.st_size}, check_mtime=False):
                return E_FILE_CHANGED                    # the "copy" is the kept file itself (hard link / moved)
            a, b = self._sha(keep["path"], kst), self._sha(o.src, st)
            if a is None or b is None or a != b:
                return E_FILE_CHANGED
        return None

    def _sha(self, path: str, st: os.stat_result) -> Optional[str]:
        k = (path, st.st_ino, st.st_size, st.st_mtime)
        if k not in self._hash_cache:
            try:
                self._hash_cache[k] = fsops.sha256_file(path, self.cancelled.is_set)
            except (SiftError, OSError, InterruptedError):
                self._hash_cache[k] = None
        return self._hash_cache[k]

    # ------------------------------------------------------------------ rename / move / restore
    def _taken(self, o: Op, keyf) -> set:
        folder = o.folder or ""
        taken = fsops.list_keys(folder, keyf)
        taken |= {keyf(n) for i, n in self.env.names_in_folder(folder) if i != o.file_id}
        if o.case_only:
            taken.discard(keyf(os.path.basename(o.src)))
        return taken

    def _pick(self, o: Op, taken: set, keyf) -> Optional[str]:
        planned = os.path.basename(o.dst) if o.dst else (o.want or "")
        if planned and keyf(planned) not in taken:
            return planned
        want = o.want or planned
        name = fsops.resolve_conflict(want, taken | {keyf(planned)}, keyf)
        stem, ext = naming.split_name(name)
        if stem.endswith(")") and " (" in stem:
            try:
                if int(stem.rsplit(" (", 1)[1][:-1]) > MAX_SUFFIX:
                    return None
            except ValueError:
                pass
        return name

    def _rename(self, o: Op, seq: int) -> str:
        folder = o.folder or os.path.dirname(o.dst or "")
        if not os.path.isdir(folder):
            return self._fail(o, "E_IO")
        keyf = fsops.key_func(fsops.is_case_sensitive(folder))
        taken = self._taken(o, keyf)
        cur = o.src                                 # moves to the temp name during a case-only rename
        temp = os.path.join(folder, fsops.temp_name_for(os.path.basename(o.src), f"{seq:04d}")) if o.case_only else None
        result = None
        for _ in range(MAX_SUFFIX + 1):
            name = self._pick(o, taken, keyf)
            if name is None:
                break
            result = os.path.join(folder, name)
            # b. the exact final name is journaled before the file is touched
            self.journal.set_op(self.batch_id, seq, state="intent", result_path=result, temp_path=temp,
                                at=time.time())
            self._fault(seq, "after_intent")
            try:
                if temp and cur == o.src:
                    fsops.rename_excl(o.src, temp)
                    cur = temp
                fsops.rename_excl(cur, result)
                cur = result
                break
            except FileExistsError:
                taken.add(keyf(name))
                result = None
                continue
            except OSError as e:
                _LOG.warning("organize rename failed: errno %s", e.errno)
                if cur == temp:
                    try:
                        fsops.rename_excl(temp, o.src)
                        cur = o.src
                    except OSError:
                        pass
                return self._fail(o, "E_IO")
        if result is None or cur != result:
            if temp and cur == temp:
                try:
                    fsops.rename_excl(temp, o.src)
                except OSError:
                    pass
            return self._fail(o, "E_CONFLICT")
        self._fault(seq, "after_op")
        st = fsops.lstat(result)
        post = fsops.ident(st, self.env.volume_uuid(result)) if st else {}
        self.journal.set_op(self.batch_id, seq, state="done", result_path=result, post=post, at=time.time())
        self._mark_undone(o)
        self._fault(seq, "after_done")
        self.index_moved(o.file_id, o.src, result, o.kind, batch_started=self.plan.created_at)
        return "done"

    # ------------------------------------------------------------------ trash
    def _trash(self, o: Op, seq: int) -> str:
        self.journal.set_op(self.batch_id, seq, state="intent", at=time.time())
        self._fault(seq, "after_intent")
        try:
            result = self.env.trash.to_trash(o.src)
        except Exception as e:  # noqa: BLE001 - NSFileManager failed: the file is untouched
            _LOG.warning("move to Trash failed: %s", type(e).__name__)
            return self._fail(o, "E_IO")
        self._fault(seq, "after_op")
        st = fsops.lstat(result)
        post = fsops.ident(st, self.env.volume_uuid(result)) if st else {}
        self.journal.set_op(self.batch_id, seq, state="done", result_path=result, post=post, at=time.time())
        self._mark_undone(o)
        self._fault(seq, "after_done")
        self.index_trashed(o.file_id, o.src, result, self.batch_id, o.pre.get("keep"))
        return "done"

    def _mark_undone(self, o: Op) -> None:
        ref = o.pre.get("undoOf")
        if ref:
            self.journal.set_op(ref["batch"], int(ref["seq"]), state="undone")

    # ------------------------------------------------------------------ index updates (idempotent)
    def index_moved(self, file_id: Optional[int], src: str, result: str, kind: str,
                    batch_started: float = 0.0) -> None:
        """The row of a renamed / moved / restored file follows it. Idempotent (recovery calls it again)."""
        if file_id is None:
            return
        dest = is_indexed_dest(result, self.roots, self.sensitive, self.env.scan_skips)

        def job(conn: sqlite3.Connection) -> str:
            row = conn.execute("SELECT id, path, status FROM files WHERE id = ?", (file_id,)).fetchone()
            if row is None:
                return "gone"
            if row["path"] == result and row["status"] == "ok":
                return "same"
            if not _same_path(row["path"], src):
                return "elsewhere"
            if dest is None:
                _copy_to_pending(conn, file_id, result)
                repo.delete_files(conn, [file_id])
                return "removed"
            root, rel = dest
            other = conn.execute("SELECT id, inode, first_seen, status FROM files WHERE path = ? AND id <> ?",
                                 (result, file_id)).fetchone()
            if other is not None and other["status"] == "missing":
                retire_row(conn, int(other["id"]))           # a file that was gone before this one took its name
            elif other is not None:
                st = fsops.lstat(result)
                if st is not None and other["inode"] == st.st_ino and float(other["first_seen"]) >= batch_started:
                    repo.delete_files(conn, [other["id"]])   # the scanner indexed our file as new meanwhile
                else:
                    return "conflict"
            repo.move_file_row(conn, file_id, int(root["id"]), rel, result, status="ok")
            return "moved"

        try:
            r = self.env.write(job)
        except Exception as e:  # noqa: BLE001 - the next reconcile heals the index
            _LOG.warning("organize index update failed: %s", log.exc_summary(e))
            return
        if r == "removed":
            self.removed_ids.add(file_id)
            self.userdata_changed = True
        elif r == "moved":
            self.changed_ids.add(file_id)

    def index_trashed(self, file_id: Optional[int], src: str, result: str, batch_id: str,
                      keep: Optional[dict]) -> None:
        if file_id is None:
            return

        def job(conn: sqlite3.Connection) -> str:
            row = conn.execute("SELECT id, root_id, path, rel_path, status FROM files WHERE id = ?",
                               (file_id,)).fetchone()
            if row is None:
                return "gone"
            if row["status"] == "trashed" and row["path"] == result:
                return "same"
            if not _same_path(row["path"], src):
                return "elsewhere"
            rel = f"_Sift Trash/{batch_id}/{row['rel_path']}"
            repo.move_file_row(conn, file_id, int(row["root_id"]), rel, result, status="trashed")
            if keep and conn.execute("SELECT 1 FROM files WHERE id = ?", (keep["id"],)).fetchone():
                names = [r["name"] for r in conn.execute(
                    "SELECT t.name FROM file_tags ft JOIN tags t ON t.id = ft.tag_id WHERE ft.file_id = ?",
                    (file_id,))]
                if names:
                    repo.tag_files(conn, [int(keep["id"])], names)
                fav = conn.execute("SELECT favorite FROM files WHERE id = ?", (file_id,)).fetchone()
                if fav and fav["favorite"]:
                    repo.set_favorite(conn, [int(keep["id"])], True)
                return "trashed+union" if names or (fav and fav["favorite"]) else "trashed"
            return "trashed"

        try:
            r = self.env.write(job)
        except Exception as e:  # noqa: BLE001
            _LOG.warning("organize index update failed: %s", log.exc_summary(e))
            return
        if r.startswith("trashed"):
            self.removed_ids.add(file_id)
            if keep:
                self.changed_ids.add(int(keep["id"]))
        if r == "trashed+union":
            self.userdata_changed = True

    # ------------------------------------------------------------------ end of batch
    def _finish_batch(self) -> str:
        c = self.journal.op_counts(self.batch_id)
        if c["done"] == c["total"]:
            state = "done"
        elif c["done"] == 0 and c["failed"] > 0:
            state = "failed"
        else:
            state = "partial"
        self.journal.set_batch(self.batch_id, state=state, counts=c, finished_at=time.time())
        orig = self.journal.batch(self.plan.undo_of) if self.plan.undo_of else None
        if orig is not None and (c["done"] > 0 or orig["state"] == "applying"):
            # recoverBatch(id, 'undo') of an interrupted batch always settles it, even when nothing had to be
            # undone (0 ops done): otherwise it would stay 'applying' and the notice would return at every launch
            if orig["state"] == "applying":
                self.journal.skip_pending(orig["id"], "undone", time.time())
            oc = self.journal.op_counts(orig["id"])
            self.journal.set_batch(orig["id"], state="undone",
                                   counts=oc, finished_at=orig.get("finished_at") or time.time())
            self._remove_created_dirs(orig["id"])
        self._event(force=True, state=state)
        ids = sorted(self.changed_ids | self.removed_ids)
        if ids:
            ev = {"added": 0, "changed": len(self.changed_ids), "removed": len(self.removed_ids)}
            if len(ids) <= 200:
                ev["ids"] = ids
            self.env.publish("library", ev)
        elif self.folders_changed:
            self.env.publish("library", {"added": 0, "changed": 0, "removed": 0, "folders": True})
        if self.userdata_changed:
            self.env.userdata_changed()
        return state

    def _remove_created_dirs(self, orig_id: str) -> None:
        """After an undo: folders the original batch created are removed again if they are empty."""
        for j in sorted(self.journal.ops(orig_id), key=lambda j: -int(j["seq"])):
            if j["kind"] == "mkdir" and (j["post"] or {}).get("created"):
                fsops.rmdir_if_empty(j["src"])


def _same_path(a: str, b: str) -> bool:
    """One place on the disk: a volume may take "docs" and "Docs" for the same folder, and the scan stores the disk's own
    spelling while the journal has the one that was asked for."""
    if a == b:
        return True
    keyf = fsops.key_func(fsops.is_case_sensitive(os.path.dirname(b)))
    return keyf(a) == keyf(b)


def retire_row(conn: sqlite3.Connection, file_id: int) -> None:
    """Another file now has the path of this 'missing' row: the row goes. Its user data waits in 'import.pending' for the
    rest of the row's 30 days, known by the content alone: never by the path, which is the other file's now."""
    from sift.pipeline import apply
    _copy_to_pending(conn, file_id, None)
    apply.delete_files(conn, [file_id])


def _copy_to_pending(conn: sqlite3.Connection, file_id: int, new_path: Optional[str]) -> None:
    """§5.6: a file moved outside every root keeps its user data in settings 'import.pending'
    (origin 'organize', never expires), so adding that folder later brings tags back. new_path None: retire_row."""
    f = conn.execute("SELECT id, root_id, rel_path, size, quick_hash, content_hash, favorite, missing_since FROM files "
                     "WHERE id = ?", (file_id,)).fetchone()
    if f is None:
        return
    tags = [r["name"] for r in conn.execute("SELECT t.name FROM file_tags ft JOIN tags t ON t.id = ft.tag_id "
                                            "WHERE ft.file_id = ? ORDER BY ft.added_at, t.name", (file_id,))]
    dismissed = repo.dismissed_labels(conn, file_id)
    if not tags and not f["favorite"] and not dismissed:
        return
    if new_path is None and not (f["size"] and f["quick_hash"]):
        return                                                  # nothing to know it by
    entry = {"relPath": os.path.basename(new_path) if new_path else None, "rootName": None, "path": new_path,
             "size": int(f["size"] or 0), "quickHash": f["quick_hash"], "contentHash": f["content_hash"], "tags": tags,
             "favorite": bool(f["favorite"]), "dismissedLabels": dismissed, "origin": "organize" if new_path else "import",
             "at": time.time() if new_path else float(f["missing_since"] or time.time())}
    pending = repo.get_setting(conn, "import.pending", []) or []
    if not isinstance(pending, list):
        pending = []
    pending.append(entry)
    repo.set_setting(conn, "import.pending", pending)
