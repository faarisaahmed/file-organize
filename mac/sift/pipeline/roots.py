"""The roots service `services['roots']` (docs/SPEC.md §6.2 roots methods, §6.6, §7.6, §7.8). Owner: P02.

Folders the user added, their state, scans and live watching:
- `add(src)`: '~' / '~/...' expanded to the current user's home (the Welcome sheet sends those), realpath + NFC, access probe (TCC denial -> saved as `needs_permission`, not thrown), overlap rules
  (inside an existing root -> E_CONFLICT inside_root; the same folder -> same_root; a parent of existing roots
  absorbs them: rows move to the new root with their ids kept), then a background scan and an FSEvents watch;
- one scan thread runs reconcile passes from a de-duplicating job queue: full passes (add, launch, every
  `mac.reconcileEveryMin`, rescan, settings change) and partial ones (FSEvents dirty directories);
- offline roots are polled every minute and rescanned when they come back;
- removing (or absorbing) a root while its pass runs stops that pass (its own stop event), and a pass that ends
  after its root is gone never re-watches the folder (`_root_lock` orders remove's unwatch against the watch).
"""
from __future__ import annotations

import json
import os
import threading
import time
import unicodedata
from collections import OrderedDict
from typing import Any, Callable, Optional

from sift import constants, log
from sift.db import repo
from sift.errors import E_BAD_REQUEST, E_CONFLICT, E_NOT_FOUND, SiftError
from sift.pipeline import apply as A
from sift.pipeline import identity, scan
from sift.pipeline.reconcile import ReconcileEnv, Stats, reconcile_root

_LOG = log.get("pipeline.roots")
OFFLINE_POLL_S = 60.0
MAX_GLOBS = 500
MAX_GLOB_LEN = 300
ROOT_COLS = ("id, kind, path, name, volume_uuid, volume_name, removable, state, added_at, last_scan_at, snapshot_at, "
             "file_count, settings")


def _nfc(s: str) -> str:
    return unicodedata.normalize("NFC", s)


def _settings_of(row: dict) -> dict:
    try:
        s = json.loads(row.get("settings") or "{}")
    except ValueError:
        s = {}
    return {"exclude": [str(x) for x in s.get("exclude") or []], "namesOnly": [str(x) for x in s.get("namesOnly") or []]}


class _Job:
    __slots__ = ("root_id", "full", "dirs", "accept_missing")

    def __init__(self, root_id: int, full: bool, dirs: Optional[set[str]] = None, accept_missing: bool = False):
        self.root_id = root_id
        self.full = full
        self.dirs = set(dirs or ())
        self.accept_missing = accept_missing


class RootsService:
    def __init__(self, state: Any, scheduler: Any, *, native: Any = None, watcher: Any = None,
                 volume_info: Callable[[str], dict] = identity.volume_info,
                 clock: Callable[[], float] = time.time, watch: bool = True) -> None:
        self.state = state
        self.scheduler = scheduler
        self.clock = clock
        self._native = native
        self._volume_info = volume_info
        self._watch_enabled = watch
        self._watcher = watcher
        self._jobs: "OrderedDict[int, _Job]" = OrderedDict()
        self._cv = threading.Condition()
        self._stop = threading.Event()
        self._thread: Optional[threading.Thread] = None
        self._timer_thread: Optional[threading.Thread] = None
        self._attention: dict[int, dict] = {}
        self._job_stops: dict[int, threading.Event] = {}    # root id -> stop event of its running pass
        self._root_lock = threading.Lock()                  # remove/absorb vs. a finished pass re-watching
        self._gone: set[int] = set()                        # roots removed/absorbed (ids may be reused by add)
        self._scanning: dict[int, int] = {}
        self._running: Optional[int] = None
        self._last_full = 0.0
        self._last_offline_poll = 0.0
        self.passes = 0

    # ================================================================== plumbing
    def _read(self, fn: Callable[[Any], Any]) -> Any:
        with self.state.readers.read() as c:
            return fn(c)

    def _write(self, fn: Callable[[Any], Any], urgent: bool = False, timeout: float = 300.0) -> Any:
        return self.state.writer.run(fn, urgent=urgent, timeout=timeout)

    def native(self) -> Any:
        if self._native is None:
            from sift.shell import native
            self._native = native
        return self._native

    def _sensitive(self) -> bool:
        try:
            return bool(self.state.settings.get("privacy.sensitiveDefaults"))
        except Exception:  # noqa: BLE001
            return True

    def _rows(self) -> list[dict]:
        return self._read(lambda c: [dict(r) for r in c.execute(f"SELECT {ROOT_COLS} FROM roots ORDER BY id")])

    def _row(self, root_id: Any) -> dict:
        if not isinstance(root_id, int) or isinstance(root_id, bool):
            raise SiftError(E_BAD_REQUEST, "rootId must be an integer")
        r = self._read(lambda c: c.execute(f"SELECT {ROOT_COLS} FROM roots WHERE id = ?", (root_id,)).fetchone())
        if r is None:
            raise SiftError(E_NOT_FOUND, "no such folder", {"rootId": root_id})
        return dict(r)

    def to_json(self, row: dict) -> dict:
        rid = int(row["id"])
        st = row["state"]
        if rid in self._scanning:
            st = "scanning"
        att = self._attention.get(rid) if row["state"] == "needs_attention" else None
        if row["state"] == "needs_attention" and att is None:
            att = {"vanished": 0, "reason": "many_vanished"}
        return {"id": rid, "kind": row["kind"], "name": row["name"], "path": row["path"], "state": st,
                "fileCount": int(row["file_count"] or 0), "lastScanAt": row["last_scan_at"],
                "snapshotAt": row["snapshot_at"], "removable": bool(row["removable"]),
                "volumeName": row["volume_name"], "attention": att if st != "scanning" else None,
                "settings": _settings_of(row)}

    def _publish_roots(self) -> None:
        try:
            self.scheduler.notifier.roots(self.list())
        except Exception as e:  # noqa: BLE001
            _LOG.warning("roots event failed: %s", log.exc_summary(e))

    # ================================================================== service API (§6.6)
    def list(self) -> list[dict]:
        return [self.to_json(r) for r in self._rows()]

    def scanning(self) -> list[dict]:
        return [{"rootId": rid, "found": n} for rid, n in sorted(self._scanning.items())]

    def pick(self) -> list[dict]:
        return [{"source": "path", "path": p} for p in (self.native().pick_folders() or []) if isinstance(p, str)]

    def dropped(self) -> list[dict]:
        take = getattr(self.state, "take_dropped", None)
        if take is None:
            return []
        out = []
        for p in take() or []:
            if not isinstance(p, str) or not os.path.isabs(p):
                continue
            real = os.path.realpath(p)
            if os.path.isdir(real):
                out.append({"source": "path", "path": _nfc(real)})
        return out

    def add(self, src: Any) -> dict:
        if not isinstance(src, dict) or src.get("source") != "path" or not isinstance(src.get("path"), str):
            raise SiftError(E_BAD_REQUEST, "addRoot needs {source:'path', path}")
        raw = src["path"]
        if raw == "~" or raw.startswith("~/"):
            # the Welcome sheet sends '~/Desktop' etc. (the UI does not know the home folder): the current user's
            # home only; '~otheruser' stays rejected below (not absolute)
            raw = os.path.expanduser(raw)
            if raw.startswith("~"):
                raise SiftError(E_BAD_REQUEST, "the folder path must be absolute")
        if not raw or not os.path.isabs(raw) or "\x00" in raw:
            raise SiftError(E_BAD_REQUEST, "the folder path must be absolute")
        real = _nfc(os.path.realpath(raw))
        probe = self.native().probe_access(real)
        pstate = probe.get("state")
        if pstate == "missing":
            raise SiftError(E_NOT_FOUND, "that folder does not exist")
        if pstate == "not_a_directory":
            raise SiftError(E_BAD_REQUEST, "that is not a folder")
        denied = pstate in ("tcc_denied", "posix_denied")
        rows = [r for r in self._rows() if r["kind"] == "path" and r["path"]]
        children = self._overlaps(real, rows)
        vol = self._volume_info(real) or {}
        now = self.clock()
        name = os.path.basename(real.rstrip("/")) or (vol.get("name") or "/")
        state = "needs_permission" if denied else "ok"
        merged = {"exclude": [], "namesOnly": []}
        for ch in children:
            pre = _nfc(os.path.relpath(ch["path"], real))
            for key in ("exclude", "namesOnly"):
                for g in _settings_of(ch)[key]:
                    g = g.strip().strip("/")
                    merged[key].append(f"{pre}/{g}" if "/" in g else f"{pre}/**/{g}")

        def ins(c: Any) -> int:
            cur = c.execute("INSERT INTO roots(kind, path, name, volume_uuid, volume_name, removable, state, added_at, "
                            "settings) VALUES ('path', ?, ?, ?, ?, ?, ?, ?, ?)",
                            (real, name, vol.get("uuid"), vol.get("name"), 1 if vol.get("removable") else 0, state,
                             now, json.dumps(merged)))
            return int(cur.lastrowid)
        try:
            rid = self._write(ins, urgent=True)
        except Exception as e:
            if "UNIQUE" in str(e):
                r = next((x for x in rows if x["path"] == real), None)
                raise SiftError(E_CONFLICT, "that folder is already included",
                                {"reason": "same_root", "rootId": int(r["id"]) if r else None}) from None
            raise
        with self._root_lock:
            self._gone.discard(rid)                  # a reused id of a removed root
        for ch in children:
            self._absorb(rid, real, ch)
        try:
            st = self.state.settings
            if st.get("ui.firstRunAt") is None:
                out = st.update({"ui.firstRunAt": now})
                # B1 (docs/V2-PLAN.md §4.1): the page must learn about the first run at once (Home's first-run card and
                # examples read ui.firstRunAt). sift.settings.Settings publishes its own `settings` event; any other
                # settings store (no bus of its own) gets one published here.
                bus = getattr(self.state, "bus", None)
                if getattr(st, "_bus", None) is None and bus is not None:
                    bus.publish("settings", out if isinstance(out, dict) else st.all())
        except Exception as e:  # noqa: BLE001
            _LOG.warning("could not set ui.firstRunAt: %s", log.exc_summary(e))
        if not denied:
            self._scanning[rid] = 0                  # shown as 'scanning' until the first pass finishes
            self._queue(_Job(rid, True))
        self._watch(rid, real)
        self._publish_roots()
        return self.to_json(self._row(rid))

    def _ident(self, path: str) -> Optional[tuple]:
        try:
            st = os.stat(path)
        except OSError:
            return None
        return (st.st_dev, st.st_ino)

    def _overlaps(self, real: str, rows: list[dict]) -> list[dict]:
        """§7.6 overlapping roots. Directories are compared by identity (device+inode at this moment, which also
        catches case and firmlink spellings) and by canonical path. Raises E_CONFLICT for the same folder or a
        folder inside an existing root; returns the existing roots that lie inside `real` (to absorb)."""
        new_id = self._ident(real)
        anc = identity.ancestors(real)
        anc_ids = {self._ident(a) for a in anc} - {None}
        children = []
        for r in rows:
            rp = r["path"]
            rid = self._ident(rp)
            if rp == real or (new_id is not None and rid == new_id):
                raise SiftError(E_CONFLICT, f"Already added as {r['name']}",
                                {"reason": "same_root", "rootId": int(r["id"])})
            if rp in anc or (rid is not None and rid in anc_ids):
                raise SiftError(E_CONFLICT, f"Already included in {r['name']}",
                                {"reason": "inside_root", "rootId": int(r["id"]), "name": r["name"]})
            r_anc = identity.ancestors(rp)
            if real in r_anc or (new_id is not None and new_id in {self._ident(a) for a in r_anc}):
                children.append(r)
        return children

    def _absorb(self, new_id: int, new_path: str, child: dict) -> None:
        """A parent of an existing root absorbs it: every row moves to the new root (new rel_path, ids kept, so
        tags, favorites and extracted text survive), then the child root row is deleted."""
        cid = int(child["id"])
        prefix = _nfc(os.path.relpath(child["path"], new_path))
        with self._root_lock:
            self._gone.add(cid)
            self._cancel_jobs(cid)
            self._stop_pass(cid)
            self._unwatch(cid)
        while True:
            rows = self._read(lambda c: [dict(r) for r in c.execute(
                "SELECT id, rel_path, path, status FROM files WHERE root_id = ? LIMIT 500", (cid,))])
            if not rows:
                break

            def mv(c: Any, rows: list = rows) -> None:
                for r in rows:
                    repo.move_file_row(c, int(r["id"]), new_id, f"{prefix}/{r['rel_path']}", r["path"], r["status"])
            self._write(mv)
        self._write(lambda c: c.execute("DELETE FROM roots WHERE id = ?", (cid,)))
        self._attention.pop(cid, None)

    def remove(self, root_id: Any) -> None:
        row = self._row(root_id)
        rid = int(row["id"])
        with self._root_lock:
            self._gone.add(rid)
            self._cancel_jobs(rid)
            self._stop_pass(rid)                     # a pass of this root that is running stops at its next check
            self._unwatch(rid)
            ids = self._read(lambda c: [int(r["id"]) for r in c.execute("SELECT id FROM files WHERE root_id = ?",
                                                                        (rid,))])
            n = len(ids)
            self._write(lambda c: c.execute("DELETE FROM roots WHERE id = ?", (rid,)), urgent=True)
        A.drop_thumbs(ids)                           # ids are reused: renders must not outlive their rows
        self._attention.pop(rid, None)
        self._scanning.pop(rid, None)
        self.scheduler.notifier.library(removed=int(n))
        self._publish_roots()
        self.scheduler.wake()

    def reconnect(self, root_id: Any, src: Any = None) -> dict:
        row = self._row(root_id)
        rid = int(row["id"])
        if row["state"] == "needs_permission":
            probe = self.native().probe_access(row["path"])
            if probe.get("state") in ("tcc_denied", "posix_denied"):
                try:
                    self.native().open_privacy_settings("removable" if row["removable"] else "files")
                except Exception as e:  # noqa: BLE001
                    _LOG.warning("could not open the Privacy pane: %s", log.exc_summary(e))
        self._queue(_Job(rid, True))
        self._watch(rid, row["path"])
        return self.to_json(self._row(rid))

    def rescan(self, root_id: Any = None, accept_missing: bool = False) -> None:
        ids = [int(self._row(root_id)["id"])] if root_id is not None else [int(r["id"]) for r in self._rows()]
        for rid in ids:
            self._queue(_Job(rid, True, accept_missing=bool(accept_missing)))

    def set_settings(self, root_id: Any, s: Any) -> dict:
        row = self._row(root_id)
        if not isinstance(s, dict) or set(s) - {"exclude", "namesOnly"}:
            raise SiftError(E_BAD_REQUEST, "root settings are {exclude?, namesOnly?}")
        cur = _settings_of(row)
        for key in ("exclude", "namesOnly"):
            if key not in s:
                continue
            v = s[key]
            if not isinstance(v, list) or len(v) > MAX_GLOBS or not all(
                    isinstance(g, str) and 0 < len(g.strip()) <= MAX_GLOB_LEN and "\x00" not in g for g in v):
                raise SiftError(E_BAD_REQUEST, f"{key} must be a list of glob patterns")
            seen: list[str] = []
            for g in v:
                g = _nfc(g.strip())
                if g not in seen:
                    seen.append(g)
            cur[key] = seen
        rid = int(row["id"])
        self._write(lambda c: c.execute("UPDATE roots SET settings = ? WHERE id = ?", (json.dumps(cur), rid)),
                    urgent=True)
        self._queue(_Job(rid, True))
        self._publish_roots()
        return self.to_json(self._row(rid))

    def list_folders(self, root_id: Any, rel: Any = None) -> list[dict]:
        row = self._row(root_id)
        if rel is None:
            rel = ""
        if not isinstance(rel, str) or "\x00" in rel or rel.startswith("/"):
            raise SiftError(E_BAD_REQUEST, "rel must be a relative folder path")
        rel = _nfc(rel).strip("/")
        if any(p in ("..", ".") for p in rel.split("/") if rel):
            raise SiftError(E_BAD_REQUEST, "rel must stay inside the folder")
        base = os.path.realpath(row["path"])
        target = os.path.realpath(os.path.join(base, rel)) if rel else base
        if target != base and not target.startswith(base.rstrip("/") + "/"):
            raise SiftError(E_BAD_REQUEST, "rel must stay inside the folder")
        settings = scan.effective_settings(row["path"], _settings_of(row))
        try:
            return scan.list_subfolders(row["path"], rel, settings, self._sensitive())
        except OSError:
            return []

    # ================================================================== scan thread
    def _queue(self, job: _Job) -> None:
        with self._cv:
            cur = self._jobs.get(job.root_id)
            if cur is None:
                self._jobs[job.root_id] = job
            elif job.full:
                cur.full = True
                cur.dirs.clear()
                cur.accept_missing = cur.accept_missing or job.accept_missing
            elif not cur.full:
                cur.dirs |= job.dirs
            self._cv.notify_all()

    def _cancel_jobs(self, root_id: int) -> None:
        with self._cv:
            self._jobs.pop(root_id, None)

    def _stop_pass(self, root_id: int) -> None:
        ev = self._job_stops.get(root_id)
        if ev is not None:
            ev.set()

    def on_dirty(self, root_id: int, dirs: set[str]) -> None:
        self._queue(_Job(int(root_id), False, set(dirs)))

    def run_pending(self, max_jobs: int = 100) -> int:
        """Process queued jobs synchronously (tests and the scan thread)."""
        n = 0
        while n < max_jobs and not self._stop.is_set():
            with self._cv:
                if not self._jobs:
                    break
                _, job = self._jobs.popitem(last=False)
            self._run_job(job)
            n += 1
        return n

    def _env(self, stop: Optional[threading.Event] = None) -> ReconcileEnv:
        return ReconcileEnv(read=self._read, write=lambda fn: self._write(fn), apply_env=self.scheduler.env,
                            sensitive_defaults=self._sensitive,
                            volume_uuid=lambda p: (self._volume_info(p) or {}).get("uuid"),
                            now=self.clock, stop=stop if stop is not None else self._stop)

    def _run_job(self, job: _Job) -> Optional[Stats]:
        try:
            row = self._row(job.root_id)
        except SiftError:
            return None
        rid = int(row["id"])
        if row["kind"] != "path" or not row["path"]:
            return None
        before = row["state"]
        self._running = rid
        if job.full:
            self._scanning[rid] = 0
            self._publish_roots()
            self.scheduler.notifier.queue(force=True)
        last_pub = [0.0]

        def progress(n: int) -> None:
            self._scanning[rid] = n
            now = time.monotonic()
            if now - last_pub[0] >= 0.5:
                last_pub[0] = now
                self.scheduler.notifier.queue()

        stats: Optional[Stats] = None
        stop = threading.Event()                     # set by stop() (shutdown) or by remove/absorb of this root
        self._job_stops[rid] = stop
        if self._stop.is_set():
            stop.set()
        try:
            stats = reconcile_root(self._env(stop), row, only_dirs=None if job.full else job.dirs,
                                   accept_missing=job.accept_missing, progress=progress if job.full else None)
        except Exception as e:  # noqa: BLE001 - the next periodic pass retries
            _LOG.error("reconcile of root %s failed: %s", rid, log.exc_summary(e))
        finally:
            self._job_stops.pop(rid, None)
            self._scanning.pop(rid, None)
            self._running = None
        self.passes += 1
        inval = getattr(self.scheduler, "_invalidate", None)
        if inval is not None:
            inval()
        if stats is None:
            self._publish_roots()
            return None
        if stats.attention:
            self._attention[rid] = stats.attention
        elif stats.state == "ok" and job.full and not stats.stopped:
            self._attention.pop(rid, None)           # only a full pass settles a mass-missing decision
        lib_changed = stats.changed + stats.moved + stats.back + stats.private + stats.touched
        self.scheduler.notifier.library(added=stats.added, changed=lib_changed, removed=stats.missing + stats.removed,
                                        ids=stats.ids)
        if stats.added or stats.changed or stats.moved:
            self.scheduler.maintenance.note_changes(stats.added + stats.changed + stats.moved)
        if job.full or stats.state != before:
            self._publish_roots()
        if job.full:
            self._after_scan(rid, row, stats, before)
        self.scheduler.wake()
        return stats

    def _after_scan(self, rid: int, row: dict, stats: Stats, before: str) -> None:
        if stats.state == "offline" and before != "offline":
            self._write(lambda c: repo.add_activity(c, "root_offline", None, {"rootId": rid}))
        elif stats.state == "ok" and (stats.added or stats.missing or stats.changed):
            self._write(lambda c: repo.add_activity(c, "scan_done", None, {
                "rootId": rid, "added": stats.added, "changed": stats.changed, "missing": stats.missing}))
        if stats.state == "ok":
            with self._root_lock:                    # not for a root removed/absorbed while this pass ran
                if rid not in self._gone and self._read(
                        lambda c: c.execute("SELECT 1 FROM roots WHERE id = ?", (rid,)).fetchone()) is not None:
                    self._watch(rid, row["path"])
        ud = (getattr(self.state, "services", None) or {}).get("userdata")
        if ud is not None and hasattr(ud, "retry_pending"):
            try:
                ud.retry_pending()
            except Exception as e:  # noqa: BLE001
                _LOG.warning("userdata.retry_pending failed: %s", log.exc_summary(e))

    def _loop(self) -> None:
        while not self._stop.is_set():
            with self._cv:
                if not self._jobs:
                    self._cv.wait(timeout=5.0)
            if self._stop.is_set():
                return
            try:
                self.run_pending(max_jobs=1)
            except Exception as e:  # noqa: BLE001
                _LOG.error("scan loop error: %s", log.exc_summary(e))

    def _timer_loop(self) -> None:
        every = float(constants.get("mac.reconcileEveryMin", 15)) * 60.0
        while not self._stop.wait(5.0):
            now = time.monotonic()
            try:
                if now - self._last_full >= every:
                    self._last_full = now
                    self.rescan(None)
                if now - self._last_offline_poll >= OFFLINE_POLL_S:
                    self._last_offline_poll = now
                    for r in self._rows():
                        if r["state"] == "offline" and r["path"] and os.path.isdir(r["path"]):
                            self._queue(_Job(int(r["id"]), True))
            except Exception as e:  # noqa: BLE001
                _LOG.warning("roots timer error: %s", log.exc_summary(e))

    # ================================================================== watching
    def _watch(self, rid: int, path: str) -> None:
        if not self._watch_enabled:
            return
        try:
            if self._watcher is None:
                from sift.pipeline.watch import DirtyDirWatcher
                self._watcher = DirtyDirWatcher(self.on_dirty)
            if rid not in self._watcher.watching():
                self._watcher.watch(rid, path)
        except Exception as e:  # noqa: BLE001
            _LOG.info("could not watch root %s: %s", rid, log.exc_summary(e))

    def _unwatch(self, rid: int) -> None:
        if self._watcher is not None:
            try:
                self._watcher.unwatch(rid)
            except Exception:  # noqa: BLE001
                pass

    # ================================================================== lifecycle
    def start(self, threads: bool = True) -> None:
        """Startup flow §7.8 step 2: every root is probed and reconciled; watching starts as passes finish."""
        self._stop.clear()
        for r in self._rows():
            self._queue(_Job(int(r["id"]), True))
        self._last_full = time.monotonic()
        self._last_offline_poll = time.monotonic()
        if threads:
            self._thread = threading.Thread(target=self._loop, name="sift-scan", daemon=True)
            self._thread.start()
            self._timer_thread = threading.Thread(target=self._timer_loop, name="sift-roots-timer", daemon=True)
            self._timer_thread.start()

    def stop(self) -> None:
        self._stop.set()
        for ev in list(self._job_stops.values()):
            ev.set()
        with self._cv:
            self._cv.notify_all()
        if self._watcher is not None:
            try:
                self._watcher.stop()
            except Exception:  # noqa: BLE001
                pass
        for t in (self._thread, self._timer_thread):
            if t is not None:
                t.join(3)
