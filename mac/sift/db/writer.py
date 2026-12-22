"""The single index writer (docs/SPEC.md §6.6, §7.3).

`submit(fn, urgent=False) -> Future`: `fn(conn)` runs inside the next transaction, each item in its own
SAVEPOINT (an exception rolls back only that item and is set on its future). Batches commit after
`mac.writer.batchFiles` (200) items or `mac.writer.batchMs` (250 ms); an urgent item goes to the head of the
queue and forces a commit within 50 ms. Urgent items stay FIFO among themselves (two quick user writes, e.g.
tagFiles then untagFiles, are applied in the order they were submitted): they live in their own queue, which is
always drained before the normal one. Futures resolve only after their transaction committed.

`on_vectors(fn)`: `fn(ids)` is called on the writer thread after every commit that changed meaning vectors
(repo.note_vectors), so the search service's matrix never reads a row before it is visible to the readers.
"""
from __future__ import annotations

import sqlite3
import threading
import time
from collections import deque
from concurrent.futures import Future
from typing import Any, Callable, TypeVar

from sift import constants, log
from sift.db import repo

T = TypeVar("T")
_LOG = log.get("writer")
URGENT_COMMIT_S = 0.05


class WriterStopped(RuntimeError):
    pass


class Writer:
    readonly = False

    def __init__(self, conn: sqlite3.Connection, *, batch_files: int | None = None, batch_ms: float | None = None,
                 on_commit: Callable[[int], None] | None = None) -> None:
        self.conn = conn
        self.batch_files = int(batch_files or constants.get("mac.writer.batchFiles", 200))
        self.batch_s = float(batch_ms if batch_ms is not None else constants.get("mac.writer.batchMs", 250)) / 1000.0
        self.on_commit = on_commit
        self._q: deque[tuple[Callable[[sqlite3.Connection], Any], Future, bool]] = deque()
        self._uq: deque[tuple[Callable[[sqlite3.Connection], Any], Future, bool]] = deque()  # urgent, FIFO
        self._cv = threading.Condition()
        self._thread: threading.Thread | None = None
        self._stopping = False
        self._busy = False
        self._on_vectors: list[Callable[[set[int]], None]] = []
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
            while self._uq or self._q:
                _, fut, _ = self._pop()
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
                self._uq.append((fn, fut, True))
            else:
                self._q.append((fn, fut, False))
            self._cv.notify_all()
        return fut

    def run(self, fn: Callable[[sqlite3.Connection], T], *, urgent: bool = True, timeout: float = 30.0) -> T:
        return self.submit(fn, urgent=urgent).result(timeout)

    def on_vectors(self, fn: Callable[[set[int]], None]) -> None:
        """Register a listener (kept for the writer's life; it must return quickly)."""
        self._on_vectors.append(fn)

    def queued(self) -> int:
        with self._cv:
            return len(self._uq) + len(self._q)

    def _pop(self) -> tuple[Callable[[sqlite3.Connection], Any], Future, bool]:
        # caller holds self._cv; urgent items first, each queue FIFO
        return self._uq.popleft() if self._uq else self._q.popleft()

    # ------------------------------------------------------------------ loop
    def _loop(self) -> None:
        while True:
            with self._cv:
                while not self._uq and not self._q and not self._stopping:
                    self._cv.wait()
                if not self._uq and not self._q and self._stopping:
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
                if not self._uq and not self._q:
                    now = time.monotonic()
                    if self._stopping or now >= deadline:
                        break
                    self._cv.wait(deadline - now)
                    if not self._uq and not self._q:
                        break
                fn, fut, urgent = self._pop()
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
            repo.take_vector_changes()
            for fut, _, _ in done:
                fut.set_exception(e)
            return
        vectors = repo.take_vector_changes()
        for fn in self._on_vectors if vectors else ():
            try:
                fn(vectors)
            except Exception as e:  # noqa: BLE001 - a listener must never break the writer
                _LOG.warning("vector listener failed: %s", log.exc_summary(e))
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


class ReadOnlyWriter:
    """Stands in for `Writer` when the index was made by a newer Sift (§5.4: "opened read-only"). Same API;
    every write is answered `SiftError(E_READONLY_INDEX)` through its future, so handlers that call
    `ctx.write(...)` or `state.writer.submit(...)` fail with a clean, user-facing code instead of crashing."""

    readonly = True
    commits = 0
    items = 0

    def __init__(self, message: str = "This index was made by a newer version of Sift.") -> None:
        self.message = message

    def _error(self) -> BaseException:
        from sift.errors import E_READONLY_INDEX, SiftError
        return SiftError(E_READONLY_INDEX, self.message)

    def start(self) -> None:
        pass

    def stop(self, timeout: float = 5.0) -> None:
        pass

    def flush(self, timeout: float = 30.0) -> None:
        pass

    def submit(self, fn: Callable[[sqlite3.Connection], T], *, urgent: bool = False) -> "Future[T]":
        fut: Future = Future()
        fut.set_exception(self._error())
        return fut

    def run(self, fn: Callable[[sqlite3.Connection], T], *, urgent: bool = True, timeout: float = 30.0) -> T:
        raise self._error()

    def on_vectors(self, fn: Callable[[set[int]], None]) -> None:
        pass

    def queued(self) -> int:
        return 0
