"""SQLite connections (docs/SPEC.md §5.3). Stdlib sqlite3 linked to the system SQLite (3.39.5 on macOS 13).

Rows are plain dicts (`dict_factory`) everywhere, so core.search_flow can use one adapter for both engines.
"""
from __future__ import annotations

import contextlib
import queue
import sqlite3
import threading
from pathlib import Path
from urllib.parse import quote
from typing import Iterator

from sift import paths

# Readers read the index file through memory the system already holds (mmap) instead of copying each page into a cache per
# connection: searches take about half to two thirds of the time. Reads only: every write goes the usual way. 1 GB is the
# most the system's SQLite allows; what lies beyond it is read as before.
MMAP_BYTES = 1 << 30

PROFILES: dict[str, list[str]] = {
    "index": ["journal_mode=WAL", "synchronous=NORMAL", "foreign_keys=ON", "busy_timeout=5000",
              "cache_size=-65536", "temp_store=MEMORY", "secure_delete=ON"],
    "reader": ["foreign_keys=ON", "busy_timeout=5000", "cache_size=-65536", "temp_store=MEMORY", f"mmap_size={MMAP_BYTES}"],
    "journal": ["journal_mode=WAL", "synchronous=FULL", "fullfsync=ON", "checkpoint_fullfsync=ON",
                "foreign_keys=ON", "busy_timeout=5000", "cache_size=-2000", "temp_store=MEMORY",
                "secure_delete=ON"],
    "memory": ["foreign_keys=ON", "temp_store=MEMORY", "secure_delete=ON"],
}


def dict_factory(cursor: sqlite3.Cursor, row: tuple) -> dict:
    return {d[0]: row[i] for i, d in enumerate(cursor.description)}


def _uri_path(path: Path | str) -> str:
    p = Path(path).as_posix()
    return quote("/" + p if p[1:2] == ":" else p, safe="/:")      # Windows: file:/C:/Users/…; a # or % in a folder is part of its name


def apply_pragmas(conn: sqlite3.Connection, profile: str) -> None:
    for p in PROFILES[profile]:
        conn.execute("PRAGMA " + p)


def _prepare_file(path: Path | str, backup_exclude: bool) -> None:
    p = Path(path)
    if str(p) == ":memory:":
        return
    if p.is_dir():
        return                                          # sqlite says what is wrong
    paths.ensure_private_file(p)
    if backup_exclude:
        paths.exclude_from_backup(p)


def _connect(target: str, uri: bool = False) -> sqlite3.Connection:
    conn = sqlite3.connect(target, uri=uri, check_same_thread=False, isolation_level=None, timeout=5.0)
    conn.row_factory = dict_factory
    return conn


def open_writer(path: Path | str) -> sqlite3.Connection:
    """The index writer connection (one per process, owned by the writer thread). Autocommit mode:
    sift.db.writer issues BEGIN/COMMIT itself."""
    _prepare_file(path, backup_exclude=True)
    conn = _connect(str(path))
    try:
        apply_pragmas(conn, "memory" if str(path) == ":memory:" else "index")
    except sqlite3.Error:
        conn.close()                                    # a damaged file is moved aside, which Windows refuses while it is open
        raise
    if str(path) != ":memory:":
        for suffix in ("-wal", "-shm"):
            side = Path(str(path) + suffix)
            if side.exists():
                paths.exclude_from_backup(side)
    return conn


def open_reader(path: Path | str) -> sqlite3.Connection:
    conn = _connect(f"file:{_uri_path(path)}?mode=ro", uri=True)
    apply_pragmas(conn, "reader")
    return conn


def open_journal(path: Path | str) -> sqlite3.Connection:
    _prepare_file(path, backup_exclude=False)
    conn = _connect(str(path))
    apply_pragmas(conn, "memory" if str(path) == ":memory:" else "journal")
    return conn


class ReaderPool:
    """`size` read-only connections; `read()` lends one for the duration of a with-block: the one given back last, whose
    page cache and prepared statements are warm."""

    def __init__(self, path: Path | str, size: int = 4) -> None:
        self.path = Path(path)
        self._q: queue.LifoQueue[sqlite3.Connection] = queue.LifoQueue()
        self._all: list[sqlite3.Connection] = []
        self._lock = threading.Lock()
        for _ in range(max(1, size)):
            c = open_reader(self.path)
            self._all.append(c)
            self._q.put(c)

    @contextlib.contextmanager
    def read(self, timeout: float = 30.0) -> Iterator[sqlite3.Connection]:
        conn = self._q.get(timeout=timeout)
        try:
            yield conn
        finally:
            if conn.in_transaction:
                try:
                    conn.execute("ROLLBACK")
                except sqlite3.Error:
                    pass
            self._q.put(conn)

    def close(self) -> None:
        with self._lock:
            for c in self._all:
                try:
                    c.close()
                except sqlite3.Error:
                    pass
            self._all.clear()
