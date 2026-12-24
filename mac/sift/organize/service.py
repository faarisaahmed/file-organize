"""The `organizer` service (docs/SPEC.md §6.6 service table, §11). Owner: P06.

    plan(req) -> Plan                 planOrganize; plans live in memory for limits.planTtlSec (30 min)
    apply(plan_id, plan_hash) -> str  applyPlan; journal first, then a background thread runs the ops
    batches(limit) -> list[Batch]     listBatches; history.keepDays (90)
    recover(batch_id, action)         recoverBatch 'undo' | 'finish' -> Plan, 'leave' -> None
    pending_recovery() -> list        startup: resolve interrupted batches, return organize_interrupted notices
    prune(older_than)                 maintenance: drop old batches and purge their trashed index rows
    suggest_names(ids)                suggestNames (§11.5)
    wait(batch_id, timeout)           tests: block until the batch's thread ended

Index reads use the reader pool, index writes go through the single writer (urgent), the journal is
`state.journal` under `state.journal_lock` (see journal.py).
"""
from __future__ import annotations

import os
import threading
import time
from typing import Any, Callable, Optional

from sift import constants, log
from sift.core import naming, smarttitle
from sift.db import repo
from sift.errors import E_BAD_REQUEST, E_CONFLICT, E_NOT_FOUND, E_PLAN_STALE, SiftError
from sift.organize import planner, recovery
from sift.organize.executor import Executor
from sift.organize.journal import Journal, ulid
from sift.organize.planner import PlanRec, Planner
from sift.organize.trash import NativeTrash

_LOG = log.get("organize")
DAY_S = 86400.0
WRAP_UP_S = 10.0                 # how long a request waits for a finished batch to be wrapped up
FILE_COLS = ("id, root_id, rel_path, path, folder, name, ext, kind, size, mtime, best_date, inode, status, "
             "sensitivity, favorite, content_hash, quick_hash, smart_title, junk_name, embedded_title, duration, "
             "camera, cats, lang")


class Organizer:
    def __init__(self, state: Any, trash: Any = None, clock: Callable[[], float] = time.time) -> None:
        self.state = state
        self.journal = Journal(state.journal, getattr(state, "journal_lock", None))
        self.trash = trash if trash is not None else NativeTrash()
        self.clock = clock
        self._plans: dict[str, PlanRec] = {}
        self._lock = threading.RLock()
        self._running: Optional[str] = None
        self._threads: dict[str, threading.Thread] = {}
        self._vol: dict[int, Optional[str]] = {}

    # ================================================================== environment used by planner/executor
    def const(self, dotted: str, default: Any = None) -> Any:
        return constants.get(dotted, default)

    def read(self, fn: Callable[[Any], Any]) -> Any:
        with self.state.readers.read() as conn:
            return fn(conn)

    def write(self, fn: Callable[[Any], Any]) -> Any:
        return self.state.writer.run(fn, urgent=True, timeout=60.0)

    def publish(self, type_: str, data: Any) -> None:
        bus = getattr(self.state, "bus", None)
        if bus is not None:
            bus.publish(type_, data)

    def tz(self) -> Optional[str]:
        return getattr(repo, "_tz", None)            # the zone sift.app gave repo.set_timezone (smart titles)

    def sensitive_defaults(self) -> bool:
        s = getattr(self.state, "settings", None)
        try:
            return bool(s.get("privacy.sensitiveDefaults")) if s is not None else True
        except Exception:  # noqa: BLE001
            return True

    def volume_uuid(self, path: str) -> Optional[str]:
        from sift.organize import fsops
        dev = fsops.device_of(path)
        if dev is None:
            return None
        if dev not in self._vol:
            try:
                from sift.shell import native
                self._vol[dev] = native.volume_info(fsops.existing_ancestor(path)).get("uuid")
            except Exception:  # noqa: BLE001
                self._vol[dev] = None
        return self._vol[dev]

    def roots(self) -> list[dict]:
        return self.read(lambda c: [dict(r) for r in c.execute(
            "SELECT id, kind, path, name, settings, volume_uuid FROM roots WHERE kind = 'path' AND path IS NOT NULL")])

    def scan_skips(self, root_id: int, rel: str) -> Optional[bool]:
        """Would the scan skip a file at root/rel (git-ignored, a build folder ...)? None: not known yet."""
        f = getattr((getattr(self.state, "services", None) or {}).get("roots"), "skips_path", None)
        return f(root_id, rel, False) if f is not None else None

    def query(self, sql: str, params: list) -> list[dict]:
        return self.read(lambda c: [dict(r) for r in c.execute(sql, params)])

    def project_list(self, root_id: int) -> Optional[list[dict]]:
        """The code projects the last full scan found in a folder; None before the first one."""
        f = getattr((getattr(self.state, "services", None) or {}).get("roots"), "project_list", None)
        return f(root_id) if f is not None else None

    def sort_rules(self) -> list[dict]:
        return self.state.settings.get("organize.rules")

    def file_rows(self, ids: list) -> dict[int, dict]:
        ids = [int(i) for i in ids if isinstance(i, int)]
        out: dict[int, dict] = {}

        def q(c: Any) -> None:
            for i in range(0, len(ids), 500):
                chunk = ids[i:i + 500]
                for r in c.execute(f"SELECT {FILE_COLS} FROM files WHERE id IN ({', '.join('?' * len(chunk))})",
                                   chunk):
                    out[int(r["id"])] = dict(r)
        if ids:
            self.read(q)
        return out

    def names_in_folder(self, folder: str) -> list[tuple[int, str]]:
        """The names the index knows there. A file the scan found gone does not hold its name (executor.index_moved)."""
        return self.read(lambda c: [(int(r["id"]), r["name"]) for r in c.execute(
            "SELECT id, name FROM files WHERE folder = ? AND status <> 'missing'", (folder,))])

    def tags_of(self, ids: list[int]) -> dict[int, list[str]]:
        out: dict[int, list[str]] = {}

        def q(c: Any) -> None:
            for i in range(0, len(ids), 500):
                chunk = ids[i:i + 500]
                for r in c.execute(f"SELECT ft.file_id, t.name FROM file_tags ft JOIN tags t ON t.id = ft.tag_id "
                                   f"WHERE ft.file_id IN ({', '.join('?' * len(chunk))}) "
                                   f"ORDER BY ft.added_at, t.name COLLATE NOCASE", chunk):
                    out.setdefault(int(r["file_id"]), []).append(r["name"])
        if ids:
            self.read(q)
        return out

    def dupe_groups(self, keep_id: Optional[int] = None) -> list[list[dict]]:
        """Exact duplicate groups (§11.4): content_hash shared by ≥ 2 rows with status 'ok'."""
        cols = ", ".join(f"f.{c.strip()}" for c in FILE_COLS.split(","))
        where = ("f.content_hash = (SELECT content_hash FROM files WHERE id = ? AND status = 'ok')"
                 if keep_id is not None else
                 "f.content_hash IN (SELECT content_hash FROM files WHERE status = 'ok' AND content_hash IS NOT NULL "
                 "GROUP BY content_hash HAVING count(*) >= 2)")
        params = (keep_id,) if keep_id is not None else ()
        rows = self.read(lambda c: [dict(r) for r in c.execute(
            f"SELECT {cols}, r.volume_uuid AS root_volume FROM files f JOIN roots r ON r.id = f.root_id "
            f"WHERE f.status = 'ok' AND f.content_hash IS NOT NULL AND {where} ORDER BY f.content_hash, f.id",
            params)])
        groups: dict[str, list[dict]] = {}
        for r in rows:
            groups.setdefault(r["content_hash"], []).append(r)
        return [g for g in groups.values() if len(g) >= 2]

    def is_running(self, batch_id: str) -> bool:
        with self._lock:
            t = self._threads.get(batch_id)
            return t is not None and t.is_alive()

    def _wrapped_up(self) -> None:
        """A finished batch is announced a moment before its thread ends (folders of an undo, events). Undo clicked in that moment
        waits for it instead of being refused; a batch that still changes files is refused at once."""
        with self._lock:
            bid = self._running
            t = self._threads.get(bid) if bid else None
        if t is None or t is threading.current_thread() or not t.is_alive():
            return
        b = self.journal.batch(bid)
        if b is not None and b["state"] != "applying":
            t.join(WRAP_UP_S)

    def userdata_changed(self) -> None:
        """Tags/star moved by organize (dedupe union): schedule the debounced userdata snapshot (§11.1, 5 s)."""
        ud = (getattr(self.state, "services", None) or {}).get("userdata")
        if ud is None:
            return
        try:
            if hasattr(ud, "schedule"):
                ud.schedule()
            elif hasattr(ud, "snapshot"):
                ud.snapshot()
        except Exception as e:  # noqa: BLE001
            _LOG.warning("userdata snapshot failed: %s", log.exc_summary(e))

    # ================================================================== service API
    def _gc_plans(self, now: float) -> None:
        for pid in [p for p, rec in self._plans.items() if rec.expires_at <= now]:
            self._plans.pop(pid, None)

    def _store(self, rec: PlanRec, purge: list[int]) -> dict:
        if purge:
            try:
                self.write(lambda c: repo.delete_files(c, purge))
            except Exception as e:  # noqa: BLE001
                _LOG.warning("purge of trashed rows failed: %s", log.exc_summary(e))
        with self._lock:
            self._gc_plans(self.clock())
            self._plans[rec.plan_id] = rec
        return rec.to_json()

    def plan(self, req: Any) -> dict:
        if isinstance(req, dict) and req.get("op") == "undo":
            self._wrapped_up()
        now = self.clock()
        p = Planner(self, now)
        rec = p.build(req)
        return self._store(rec, p.purge_ids)

    def apply(self, plan_id: Any, plan_hash: Any) -> str:
        if not isinstance(plan_id, str) or not isinstance(plan_hash, str):
            raise SiftError(E_BAD_REQUEST, "applyPlan needs planId and planHash")
        self._wrapped_up()
        now = self.clock()
        with self._lock:
            self._gc_plans(now)
            rec = self._plans.get(plan_id)
            if rec is None:
                raise SiftError(E_PLAN_STALE, "This preview has expired. Please review the changes again.",
                                {"planId": plan_id})
            if rec.plan_hash != plan_hash:
                raise SiftError(E_PLAN_STALE, "This preview is out of date. Please review the changes again.",
                                {"planId": plan_id})
            if self._running is not None and self.is_running(self._running):
                raise SiftError(E_CONFLICT, "Sift is still finishing the previous change.",
                                {"reason": "batch_running", "batchId": self._running})
            self._plans.pop(plan_id, None)
            if rec.continue_batch:
                batch_id = rec.continue_batch
                self.journal.reopen_batch(batch_id, rec.plan_hash,
                                          [o.journal_seq for o in rec.ops if o.journal_seq is not None and o.runs],
                                          now)
                for o in rec.ops:
                    if not o.runs and o.journal_seq is not None:
                        self.journal.set_op(batch_id, o.journal_seq, state="skipped", error="E_FILE_CHANGED", at=now)
            else:
                batch_id = ulid(now)
                ops = [{"seq": o.seq, "kind": o.kind, "file_id": o.file_id, "src": o.src,
                        "dst": o.dst if o.kind != "mkdir" else None, "pre": o.pre,
                        "state": "pending" if o.runs else "skipped", "error": None if o.runs else o.reason}
                       for o in rec.ops if o.runs or o.kind != "mkdir"]
                total = sum(1 for o in rec.ops if o.kind != "mkdir")
                self.journal.insert_batch({"id": batch_id, "op": rec.op, "plan_hash": rec.plan_hash,
                                           "title": rec.title, "undo_of": rec.undo_of, "created_at": now,
                                           "applied_at": now, "counts": {"total": total, "done": 0, "skipped": 0,
                                                                          "failed": 0}}, ops)
            notices = getattr(self.state, "notices", None)
            for b in (rec.continue_batch, rec.undo_of):
                if b and isinstance(notices, dict):
                    notices.pop(f"organize_interrupted:{b}", None)   # the recovery choice was made
            ex = Executor(self, rec, batch_id)
            t = threading.Thread(target=self._run, args=(ex,), name=f"sift-organize-{batch_id[-6:]}", daemon=True)
            self._running = batch_id
            self._threads[batch_id] = t
            t.start()
        return batch_id

    def _run(self, ex: Executor) -> None:
        try:
            ex.run()
        except Exception as e:  # noqa: BLE001
            _LOG.error("organize batch failed: %s", log.exc_summary(e))
            try:
                self.journal.set_batch(ex.batch_id, state="failed", finished_at=time.time(),
                                       counts=self.journal.op_counts(ex.batch_id))
            except Exception:  # noqa: BLE001
                pass
        finally:
            with self._lock:
                if self._running == ex.batch_id:
                    self._running = None

    def wait(self, batch_id: str, timeout: float = 30.0) -> Optional[dict]:
        with self._lock:
            t = self._threads.get(batch_id)
        if t is not None:
            t.join(timeout)
        return self.journal.batch(batch_id)

    def batches(self, limit: int = 50) -> list[dict]:
        keep_days = 90
        try:
            keep_days = int(self.state.settings.get("history.keepDays"))
        except Exception:  # noqa: BLE001
            pass
        since = self.clock() - keep_days * DAY_S
        out = []
        for b in self.journal.batches(since, max(1, min(int(limit), 500))):
            running = self.is_running(b["id"])
            counts = self.journal.op_counts(b["id"]) if b["state"] == "applying" else \
                {k: int((b["counts"] or {}).get(k, 0)) for k in ("total", "done", "skipped", "failed")}
            undone_by = None
            for u in self.journal.undos_of(b["id"]):
                if u["state"] in ("done", "partial", "applying"):
                    undone_by = u["id"]
                    break
            can_undo = (b["state"] in ("done", "partial") and counts["done"] > 0 and undone_by is None
                        and not running)
            out.append({"id": b["id"], "op": b["op"], "state": b["state"], "title": b["title"],
                        "createdAt": b["created_at"], "appliedAt": b["applied_at"], "counts": counts,
                        "undoOf": b["undo_of"], "undoneBy": undone_by, "canUndo": can_undo})
        return out

    def recover(self, batch_id: Any, action: Any) -> Optional[dict]:
        if action not in ("undo", "finish", "leave") or not isinstance(batch_id, str):
            raise SiftError(E_BAD_REQUEST, "recoverBatch needs a batch id and 'undo', 'finish' or 'leave'")
        b = self.journal.batch(batch_id)
        if b is None:
            raise SiftError(E_NOT_FOUND, "no such batch", {"batchId": batch_id})
        self._wrapped_up()
        if self.is_running(batch_id):
            raise SiftError(E_CONFLICT, "Sift is still changing these files", {"reason": "batch_running"})
        if action == "undo":
            return self.plan({"op": "undo", "batchId": batch_id})
        if b["state"] != "applying":
            raise SiftError(E_BAD_REQUEST, "This batch was not interrupted", {"batchId": batch_id})
        if action == "leave":
            now = self.clock()
            self.journal.skip_pending(batch_id, "left", now)
            c = self.journal.op_counts(batch_id)
            self.journal.set_batch(batch_id, state="partial" if c["done"] else "abandoned", counts=c,
                                   finished_at=now)
            if hasattr(self.state, "notices"):
                self.state.notices.pop(f"organize_interrupted:{batch_id}", None)
            return None
        p = Planner(self, self.clock())
        return self._store(p.build_finish(b), [])

    def pending_recovery(self) -> list[dict]:
        notices = []
        for b in self.journal.applying():
            if self.is_running(b["id"]):
                continue
            try:
                info = recovery.resolve_batch(self, b)
                notices.append(recovery.notice_for(self, b, info["needsUser"]))
            except Exception as e:  # noqa: BLE001
                _LOG.error("organize recovery failed: %s", log.exc_summary(e))
        return notices

    def prune(self, older_than: float) -> list[str]:
        ids = self.journal.prune(float(older_than))
        if ids:
            prefixes = [f"_Sift Trash/{i}/" for i in ids]

            def job(c: Any) -> int:
                n = 0
                for p in prefixes:
                    n += c.execute("DELETE FROM files WHERE status = 'trashed' AND substr(rel_path, 1, ?) = ?",
                                   (len(p), p)).rowcount
                return n
            try:
                self.write(job)
            except Exception as e:  # noqa: BLE001
                _LOG.warning("purge of trashed rows failed: %s", log.exc_summary(e))
        return ids

    # ================================================================== suggestNames (§11.5)
    def suggest_names(self, ids: Any) -> list[dict]:
        if not isinstance(ids, list) or not all(isinstance(i, int) and not isinstance(i, bool) for i in ids):
            raise SiftError(E_BAD_REQUEST, "ids must be a list of integers")
        rows = self.file_rows(ids)
        tz = self.tz()
        out = []
        for i in ids:
            r = rows.get(i)
            if r is None:
                out.append({"id": i, "current": "", "suggested": None, "reason": "File not found"})
                continue
            item = {"id": i, "current": r["name"], "suggested": None, "reason": ""}
            if r["status"] != "ok":
                item["reason"] = "The file is not available"
            elif not smarttitle.is_junk(r["name"]):
                item["reason"] = "The name already describes the file"
            elif not r["smart_title"]:
                item["reason"] = "Sift found no readable title yet"
            else:
                item["suggested"] = naming.suggest_name(r, r["smart_title"], tz, windows=planner.WINDOWS)
                item["reason"] = _title_source(r, tz) if item["suggested"] else "Sift found no readable title yet"
            out.append(item)
        return out


def _title_source(r: dict, tz: Optional[str]) -> str:
    st = r.get("smart_title") or ""
    if r.get("embedded_title") and smarttitle.clean(r["embedded_title"]) == st:
        return "From the title stored in the file"
    if st == smarttitle.media_title(r, tz):
        if r.get("kind") == "image":
            return "From the date and camera" if r.get("camera") else "From the date it was taken"
        return "From the date and length"
    kind = r.get("kind")
    if kind == "code":
        return "From the main code symbol"
    if kind == "image":
        return "From the text in the image"
    if kind in ("audio", "video"):
        return "From what is said in it"
    if kind in smarttitle.DOC_KINDS:
        return "From the first line of text"
    return "From what is in the file"
