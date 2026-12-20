"""The single index writer (docs/SPEC.md §6.6, §7.3).

`submit(fn, urgent=False) -> Future`: `fn(conn)` runs inside the next transaction, each item in its own
SAVEPOINT (an exception rolls back only that item and is set on its future). Batches commit after
`mac.writer.batchFiles` (200) items or `mac.writer.batchMs` (250 ms); an urgent item goes to the head of the
queue and forces a commit within 50 ms. Futures resolve only after their transaction committed.
"""
from __future__ import annotations

import sqlite3
import threading
import time
from collections import deque
from concurrent.futures import Future
from typing import Any, Callable, TypeVar

from sift import constants, log

T = TypeVar("T")
_LOG = log.get("writer")
URGENT_COMMIT_S = 0.05


class WriterStopped(RuntimeError):
    pass


class Writer:
    def __init__(self, conn: sqlite3.Connection, *, batch_files: int | None = None, batch_ms: float | None = None,
                 on_commit: Callable[[int], None] | None = None) -> None:
        self.conn = conn
        self.batch_files = int(batch_files or constants.get("mac.writer.batchFiles", 200))
        self.batch_s = float(batch_ms if batch_ms is not None else constants.get("mac.writer.batchMs", 250)) / 1000.0
        self.on_commit = on_commit
        self._q: deque[tuple[Callable[[sqlite3.Connection], Any], Future, bool]] = deque()
        self._cv = threading.Condition()
        self._thread: threading.Thread | None = None
        self._stopping = False
        self._busy = False
        self.commits = 0
        self.items = 0

    # ------------------------------------------------------------------ lifecycle
    def start(self) -> None:
        if self._thread is not None:
            return
        self._thread = threading.Thread(target=self._loop, name="sift-writer", daemon=True)
        self._thread.start()

    def stop(self, timeout: float = 5.0) -> None:
        with self._cv:
            self._stopping = True
            self._cv.notify_all()
        if self._thread is not None:
            self._thread.join(timeout)
        with self._cv:
            while self._q:
                _, fut, _ = self._q.popleft()
                if not fut.done():
                    fut.set_exception(WriterStopped("writer stopped"))

    def flush(self, timeout: float = 30.0) -> None:
        """Block until everything submitted so far is committed."""
        if self._thread is None or not self._thread.is_alive():
            return
        fut = self.submit(lambda c: None, urgent=False)
        fut.result(timeout)

    # ------------------------------------------------------------------ API
    def submit(self, fn: Callable[[sqlite3.Connection], T], *, urgent: bool = False) -> "Future[T]":
        fut: Future = Future()
        with self._cv:
            if self._stopping:
                fut.set_exception(WriterStopped("writer stopped"))
                return fut
            if urgent:
                self._q.appendleft((fn, fut, True))
            else:
                self._q.append((fn, fut, False))
            self._cv.notify_all()
        return fut

    def run(self, fn: Callable[[sqlite3.Connection], T], *, urgent: bool = True, timeout: float = 30.0) -> T:
        return self.submit(fn, urgent=urgent).result(timeout)

    def queued(self) -> int:
        with self._cv:
            return len(self._q)

    # ------------------------------------------------------------------ loop
    def _loop(self) -> None:
        while True:
            with self._cv:
                while not self._q and not self._stopping:
                    self._cv.wait()
                if not self._q and self._stopping:
                    return
            self._batch()

    def _batch(self) -> None:
        conn = self.conn
        done: list[tuple[Future, Any, BaseException | None]] = []
        start = time.monotonic()
        deadline = start + self.batch_s
        n = 0
        try:
            conn.execute("BEGIN IMMEDIATE")
        except sqlite3.Error as e:
            _LOG.error("writer BEGIN failed: %s", log.exc_summary(e))
            time.sleep(0.05)
            return
        while True:
            with self._cv:
                if not self._q:
                    now = time.monotonic()
                    if self._stopping or now >= deadline:
                        break
                    self._cv.wait(deadline - now)
                    if not self._q:
                        break
                fn, fut, urgent = self._q.popleft()
            if urgent:
                deadline = min(deadline, time.monotonic() + URGENT_COMMIT_S)
            if fut.set_running_or_notify_cancel() is False:
                continue
            try:
                conn.execute("SAVEPOINT item")
                try:
                    res = fn(conn)
                except BaseException as e:  # noqa: BLE001 - one item's failure must not poison the batch
                    conn.execute("ROLLBACK TO item")
                    conn.execute("RELEASE item")
                    done.append((fut, None, e))
                else:
                    conn.execute("RELEASE item")
                    done.append((fut, res, None))
            except sqlite3.Error as e:
                done.append((fut, None, e))
            n += 1
            if n >= self.batch_files or time.monotonic() >= deadline:
                break
        try:
            conn.execute("COMMIT")
            self.commits += 1
            self.items += n
        except sqlite3.Error as e:
            _LOG.error("writer COMMIT failed: %s", log.exc_summary(e))
            try:
                conn.execute("ROLLBACK")
            except sqlite3.Error:
                pass
            for fut, _, _ in done:
                fut.set_exception(e)
            return
        if self.on_commit is not None:
            try:
                self.on_commit(n)
            except Exception:
                pass
        for fut, res, exc in done:
            if exc is not None:
                fut.set_exception(exc)
            else:
                fut.set_result(res)
