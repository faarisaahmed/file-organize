"""On-demand renders: thumbnails, PDF pages, video frames (docs/SPEC.md §7.1 "Rendering is not a stage",
decision 23). Owner: P02.

`RenderService.render(file_id, variant, timeout_s) -> Path | None` (exposed as `scheduler.render`):
1. names-only, missing or unknown files are never rendered -> None;
2. cache hit: `paths.thumb_path(id, variant)` exists and was written after both the file's mtime and the row's
   first_seen (files.id values are reused: a render left by a deleted row of the same id is older than the new
   row) -> that path. Renders are also deleted when a row is deleted, its content changes or it becomes
   names-only (`paths.remove_thumbs_of`, via sift.pipeline.apply);
3. otherwise the job goes to the HEAD of the render worker's queue (a sandboxed spawn child, one job at a time,
   killed after `render.idleKillSec` idle) which calls `sift.formats.render.render(path, file_row, variant)` (P03)
   and writes the webp; the caller waits at most `timeout_s` (the job keeps running and fills the cache).
Concurrent requests for the same (file, variant) share one job. A render that produced nothing is remembered for
10 minutes (per file mtime, size and first_seen) so a file without a thumbnail does not cost a worker round trip
per request.
Nothing is ever decoded in the server process.
"""
from __future__ import annotations

import threading
import time
from collections import deque
from concurrent.futures import Future, TimeoutError as FutureTimeout
from pathlib import Path
from typing import Any, Callable, Optional

from sift import constants, log, paths
from sift.pipeline.workers import LaneWorker

_LOG = log.get("pipeline.render")
DEFAULT_REF = "sift.formats.render:render"
NEGATIVE_TTL_S = 600.0


class RenderService:
    def __init__(self, load_row: Callable[[int], Optional[dict]], *, ref: str = DEFAULT_REF,
                 worker: Optional[LaneWorker] = None, job_timeout_s: float = 60.0,
                 idle_kill_s: Optional[float] = None, thumb_path: Callable[[int, str], Path] = paths.thumb_path) -> None:
        self._load_row = load_row
        self.ref = ref
        self.job_timeout_s = job_timeout_s
        idle = float(idle_kill_s if idle_kill_s is not None else constants.get("render.idleKillSec", 300))
        self.worker = worker or LaneWorker("render", nice=10, idle_kill_s=idle)
        self._thumb_path = thumb_path
        self._q: deque[tuple[str, dict, str, Path, Future]] = deque()
        self._pending: dict[str, Future] = {}
        self._negative: dict[str, tuple[tuple, float]] = {}     # key -> ((mtime, size, first_seen), when)
        self._cv = threading.Condition()
        self._thread: Optional[threading.Thread] = None
        self._stopping = False
        self.renders = 0
        self.hits = 0

    # ------------------------------------------------------------------ lifecycle
    def start(self) -> None:
        if self._thread is None:
            self._stopping = False
            self._thread = threading.Thread(target=self._loop, name="sift-render", daemon=True)
            self._thread.start()

    def stop(self) -> None:
        with self._cv:
            self._stopping = True
            self._cv.notify_all()
            while self._q:
                key, _, _, _, fut = self._q.popleft()
                self._pending.pop(key, None)
                if not fut.done():
                    fut.set_result(False)
        self.worker.kill()
        if self._thread is not None:
            self._thread.join(5)
            self._thread = None

    # ------------------------------------------------------------------ API
    def render(self, file_id: int, variant: str, timeout_s: Optional[float] = None) -> Optional[Path]:
        if timeout_s is None:
            timeout_s = float(constants.get("render.waitSec", 10))
        try:
            out = self._thumb_path(int(file_id), variant)
        except ValueError:
            return None
        row = self._load_row(int(file_id))
        if row is None or row.get("sensitivity") or row.get("status") != "ok":
            return None
        mtime = float(row.get("mtime") or 0.0)
        fresh_after = max(mtime, float(row.get("first_seen") or 0.0))
        try:
            st = out.stat()
            if st.st_size > 0 and st.st_mtime >= fresh_after:
                self.hits += 1
                return out
        except OSError:
            pass
        key = f"{int(file_id)}:{variant}"
        neg = self._negative.get(key)
        if neg is not None and neg[0] == _stamp(row) and time.monotonic() - neg[1] < NEGATIVE_TTL_S:
            return None
        with self._cv:
            if self._stopping:
                return None
            fut = self._pending.get(key)
            if fut is None:
                fut = Future()
                self._pending[key] = fut
                self._q.appendleft((key, row, variant, out, fut))     # head of the queue: a user is waiting
                self._cv.notify_all()
        try:
            ok = fut.result(timeout=max(0.0, timeout_s))
        except FutureTimeout:
            return None
        return out if ok and out.exists() else None

    # ------------------------------------------------------------------ worker loop
    def _loop(self) -> None:
        while True:
            with self._cv:
                while not self._q and not self._stopping:
                    if not self._cv.wait(timeout=5.0):
                        self.worker.maybe_idle_kill()
                if self._stopping:
                    return
                key, row, variant, out, fut = self._q.popleft()
            ok = False
            try:
                ok = self.worker.render(self.ref, row, variant, str(out), self.job_timeout_s)
                self.renders += 1
            except Exception as e:  # noqa: BLE001
                _LOG.warning("render failed: %s", log.exc_summary(e, file_id=row.get("id")))
            if not ok:
                self._negative[key] = (_stamp(row), time.monotonic())
                if len(self._negative) > 5000:
                    self._negative.clear()
            with self._cv:
                self._pending.pop(key, None)
            if not fut.done():
                fut.set_result(ok)


def _stamp(row: dict) -> tuple:
    """What identifies one version of one row's content (for the negative cache)."""
    return (float(row.get("mtime") or 0.0), int(row.get("size") or 0), float(row.get("first_seen") or 0.0))


def file_row_loader(readers: Any) -> Callable[[int], Optional[dict]]:
    """Reads the files row (+ root kind, abspath) of an id through the reader pool."""
    def load(file_id: int) -> Optional[dict]:
        from sift.stages.base import FileRow
        with readers.read() as c:
            r = c.execute("SELECT f.*, r.kind AS root_kind FROM files f JOIN roots r ON r.id = f.root_id "
                          "WHERE f.id = ?", (file_id,)).fetchone()
        return FileRow.from_row(dict(r)).to_dict() if r else None
    return load


__all__ = ["RenderService", "file_row_loader", "DEFAULT_REF"]
