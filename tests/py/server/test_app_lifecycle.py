"""sift.app lifecycle (docs/SPEC.md §5.4, §5.5, §9.10): corrupt-index detection (only real corruption moves the
index aside; quick_check catches damage that open/migrate miss), the user-data snapshot flushed at quit, and a
wipe that the 5 s shutdown watchdog cannot cut short."""
from __future__ import annotations

import json
import os
import sqlite3
import threading
import time

import pytest

from sift import app, paths


@pytest.fixture
def no_exit(monkeypatch):
    """os._exit is recorded, never run; every watchdog armed during the test is cancelled afterwards."""
    exits: list[float] = []
    timers: list[threading.Timer] = []
    monkeypatch.setattr(os, "_exit", lambda code=0: exits.append(time.monotonic()))
    real_arm = app.AppState.arm_watchdog

    def arm(self, seconds):
        t = real_arm(self, seconds)
        timers.append(t)
        return t
    monkeypatch.setattr(app.AppState, "arm_watchdog", arm)
    yield exits
    for t in timers:
        t.cancel()


def _close(state):
    if state.index_conn is not None:
        state.index_conn.close()


# ------------------------------------------------------------------------------------------------ corrupt index

def test_garbage_index_is_moved_aside_and_rebuilt(data_dir):
    paths.ensure_private_dir(paths.data_dir())
    paths.index_db().write_bytes(b"this is not a database at all " * 200)
    st = app.AppState()
    app._open_index(st)
    try:
        assert "index_rebuilt" in st.notices
        assert st.index_conn.execute("SELECT count(*) AS n FROM files").fetchone()["n"] == 0
        broken = [p.name for p in paths.data_dir().iterdir() if p.name.startswith("index.sqlite3.broken-")]
        assert len(broken) == 1
    finally:
        _close(st)


def test_damage_found_only_by_quick_check_is_rebuilt(data_dir):
    from sift.db import connection, migrate
    paths.ensure_private_dir(paths.data_dir())
    conn = connection.open_writer(paths.index_db())
    migrate.migrate(conn, paths.shared_dir() / "schema.sql", paths.shared_dir() / "migrations")
    conn.execute("CREATE TABLE filler(x TEXT)")
    conn.execute("CREATE INDEX filler_x ON filler(x)")
    conn.executemany("INSERT INTO filler VALUES (?)", [(f"row {i:06d} " + "y" * 200,) for i in range(4000)])
    conn.execute("PRAGMA wal_checkpoint(TRUNCATE)")
    page = conn.execute("PRAGMA page_size").fetchone()["page_size"]
    n_pages = conn.execute("PRAGMA page_count").fetchone()["page_count"]
    conn.close()
    with open(paths.index_db(), "r+b") as fh:                    # trash pages near the end (filler data/index)
        for p in range(n_pages - 40, n_pages - 5, 3):
            fh.seek(p * page)
            fh.write(os.urandom(page))
    st = app.AppState()
    app._open_index(st)
    try:
        assert "index_rebuilt" in st.notices
        assert app.quick_check(st.index_conn)
    finally:
        _close(st)


def test_quick_check_failure_takes_the_rebuild_path(data_dir, monkeypatch):
    paths.ensure_private_dir(paths.data_dir())
    answers = iter([False, True])
    monkeypatch.setattr(app, "quick_check", lambda c: next(answers))
    st = app.AppState()
    app._open_index(st)
    try:
        assert "index_rebuilt" in st.notices
    finally:
        _close(st)


def test_healthy_index_is_kept(data_dir):
    st = app.AppState()
    app._open_index(st)
    st.index_conn.execute("INSERT INTO roots(id, kind, path, name, added_at) VALUES (1, 'path', '/x', 'x', 0)")
    _close(st)
    st2 = app.AppState()
    app._open_index(st2)
    try:
        assert st2.notices == {}
        assert st2.index_conn.execute("SELECT count(*) AS n FROM roots").fetchone()["n"] == 1
    finally:
        _close(st2)


@pytest.mark.parametrize("message", ["unable to open database file", "disk I/O error", "database is locked"])
def test_unopenable_index_is_not_moved_aside(data_dir, monkeypatch, message):
    from sift.db import connection
    st0 = app.AppState()
    app._open_index(st0)                                           # a healthy index with data
    st0.index_conn.execute("INSERT INTO roots(id, kind, path, name, added_at) VALUES (1, 'path', '/x', 'x', 0)")
    _close(st0)
    db_path = paths.index_db()
    before = sorted(p.name for p in paths.data_dir().iterdir())

    def refuse(path):
        raise sqlite3.OperationalError(message)
    real_open = connection.open_writer
    monkeypatch.setattr(connection, "open_writer", refuse)
    st = app.AppState()
    with pytest.raises(sqlite3.OperationalError):
        app._open_index(st)                                        # a startup error, not a rebuild
    monkeypatch.setattr(connection, "open_writer", real_open)
    assert "index_rebuilt" not in st.notices
    assert sorted(p.name for p in paths.data_dir().iterdir()) == before
    conn = sqlite3.connect(db_path)
    assert conn.execute("SELECT count(*) FROM roots").fetchone()[0] == 1
    conn.close()


def test_unopenable_path_is_not_moved_aside(data_dir):
    paths.ensure_private_dir(paths.data_dir())
    paths.index_db().mkdir()                                       # something sqlite cannot open as a database
    try:
        st = app.AppState()
        with pytest.raises(sqlite3.OperationalError):
            app._open_index(st)
        assert "index_rebuilt" not in st.notices
        assert paths.index_db().is_dir()
        assert not [p for p in paths.data_dir().iterdir() if ".broken-" in p.name]
    finally:
        os.chmod(paths.index_db(), 0o700)


def test_is_corruption():
    assert app.is_corruption(sqlite3.DatabaseError("file is not a database"))
    assert app.is_corruption(sqlite3.DatabaseError("database disk image is malformed"))
    assert not app.is_corruption(sqlite3.OperationalError("unable to open database file"))
    assert not app.is_corruption(sqlite3.OperationalError("disk I/O error"))
    assert not app.is_corruption(ValueError("malformed"))


# ------------------------------------------------------------------------------------------------ quit / wipe

def _real_state():
    from sift import settings as settings_mod
    from sift.db import connection, migrate, writer
    from sift.events import EventBus
    from sift.search.userdata import UserData
    paths.ensure_private_dir(paths.data_dir())
    journal = connection.open_journal(paths.journal_db())
    migrate.migrate(journal, paths.shared_dir() / "journal.sql", None)
    st = app.AppState(bus=EventBus(), journal=journal)
    app._open_index(st)
    st.settings = settings_mod.Settings(bus=st.bus)
    st.writer = writer.Writer(st.index_conn)
    st.writer.start()
    st.readers = connection.ReaderPool(paths.index_db(), 2)
    st.services["userdata"] = UserData(st)
    return st


def test_pending_userdata_snapshot_is_written_at_quit(data_dir, no_exit):
    from sift.db import repo
    st = _real_state()

    def job(c):
        c.execute("INSERT INTO roots(id, kind, path, name, added_at) VALUES (1, 'path', '/v/lib', 'lib', 0)")
        fid = repo.upsert_file(c, {"root_id": 1, "rel_path": "a.txt", "path": "/v/lib/a.txt", "name": "a.txt",
                                   "kind": "text", "mtime": 1.0, "size": 3})
        repo.tag_files(c, [fid], ["tax-2024"])
    st.writer.submit(job, urgent=True).result(10)
    st.services["userdata"].schedule()                             # debounced: due in 5 s
    st.shutdown("quit", exit_watchdog=False)                       # ... but Sift quits right now
    j = sqlite3.connect(paths.journal_db())
    row = j.execute("SELECT doc FROM userdata WHERE id = 1").fetchone()
    j.close()
    assert row is not None and "tax-2024" in json.dumps(json.loads(row[0]))


class SlowStop:
    def __init__(self, seconds):
        self.seconds = seconds
        self.stopped = False

    def stop(self):
        time.sleep(self.seconds)
        self.stopped = True


def test_wipe_deletes_everything_before_exit_even_when_shutdown_is_slow(data_dir, no_exit, monkeypatch):
    from sift.rpc import privacy
    monkeypatch.setattr(app, "SHUTDOWN_BUDGET_S", 0.2)             # the normal quit budget is far exceeded
    st = _real_state()
    st.services["scheduler"] = SlowStop(1.0)
    paths.settings_json().write_text("{}")
    (paths.log_dir() / "sift.log").write_text("log")
    (paths.cache_dir() / "thumbs" / "01").mkdir(parents=True, exist_ok=True)
    targets = privacy.wipe_targets()
    assert targets
    quit_at: list[tuple[float, list]] = []
    st.request_quit = lambda: quit_at.append((time.monotonic(), [t for t in targets if os.path.lexists(t)]))
    privacy.wipe_now(st)
    assert st.services["scheduler"].stopped
    assert len(quit_at) == 1 and quit_at[0][1] == []               # every target gone before quit was requested
    assert no_exit == []                                           # no watchdog fired mid-wipe
    assert not any(os.path.lexists(t) for t in targets)
    time.sleep(0.4)
    assert no_exit == []                                           # and none is left armed


def test_wipe_closes_the_log_before_it_is_deleted(data_dir, no_exit, monkeypatch):
    """Windows does not delete a file that is open, and the shutdown before the wipe still writes to it."""
    import logging
    from sift import log
    from sift.rpc import privacy
    root = logging.getLogger(log.LOGGER_NAME)
    before = list(root.handlers), root.level, root.propagate
    monkeypatch.delenv("SIFT_DEV", raising=False)
    monkeypatch.setattr(log, "_configured", False)
    file = paths.log_dir() / "sift.log"
    open_when_removed = []
    try:
        log.setup()
        st = _real_state()
        st.request_quit = lambda: None
        writer = next(h for h in root.handlers if isinstance(h, logging.FileHandler))
        log.get("test").error("the last words")
        assert writer.stream is not None and "the last words" in file.read_text("utf-8")
        real = privacy._remove
        monkeypatch.setattr(privacy, "_remove", lambda p: (open_when_removed.append((p.name, writer.stream is not None)), real(p)))
        privacy.wipe_now(st)
        assert open_when_removed[-1][1] is False
        log.get("test").error("nobody hears this")                 # must not make the file again
        assert not file.exists()
    finally:
        for h in list(root.handlers):
            root.removeHandler(h)
        for h in before[0]:
            root.addHandler(h)
        root.setLevel(before[1])
        root.propagate = before[2]


def test_normal_quit_still_arms_the_watchdog(data_dir, no_exit, monkeypatch):
    monkeypatch.setattr(app, "SHUTDOWN_BUDGET_S", 0.1)
    st = app.AppState()
    st.services["scheduler"] = SlowStop(0.4)
    st.shutdown("quit")
    assert no_exit                                                 # the 0.1 s watchdog fired during the slow stop
