"""The single writer (docs/SPEC.md §6.6, §7.3, §14.1 P00): batching, urgent ordering, per-item rollback."""
from __future__ import annotations

import threading
import time

import pytest

from sift.core import shared as sh
from sift.db import connection, migrate
from sift.db.writer import Writer, WriterStopped


@pytest.fixture
def writer(tmp_path):
    conn = connection.open_writer(tmp_path / "index.sqlite3")
    migrate.migrate(conn, sh.shared_dir() / "schema.sql", sh.shared_dir() / "migrations")
    conn.execute("CREATE TABLE t(x INTEGER UNIQUE)")
    commits = []
    w = Writer(conn, batch_files=50, batch_ms=200, on_commit=lambda n: commits.append(n))
    w.commits_seen = commits
    w.start()
    yield w
    w.stop()
    conn.close()


def test_items_are_batched_into_few_commits(writer):
    futs = [writer.submit(lambda c, i=i: c.execute("INSERT INTO t(x) VALUES (?)", (i,))) for i in range(120)]
    for f in futs:
        f.result(10)
    writer.flush()
    assert writer.conn.execute("SELECT count(*) AS n FROM t").fetchone()["n"] == 120
    assert writer.commits <= 6, writer.commits


def test_failing_item_rolls_back_only_itself(writer):
    def bad(c):
        c.execute("INSERT INTO t(x) VALUES (1000)")
        raise RuntimeError("boom")
    f1 = writer.submit(lambda c: c.execute("INSERT INTO t(x) VALUES (1)"))
    f2 = writer.submit(bad)
    f3 = writer.submit(lambda c: c.execute("INSERT INTO t(x) VALUES (1)"))   # unique violation
    f4 = writer.submit(lambda c: c.execute("INSERT INTO t(x) VALUES (2)"))
    f1.result(5)
    with pytest.raises(RuntimeError):
        f2.result(5)
    with pytest.raises(Exception):
        f3.result(5)
    f4.result(5)
    xs = [r["x"] for r in writer.conn.execute("SELECT x FROM t ORDER BY x")]
    assert xs == [1, 2]


def test_urgent_items_jump_the_queue_and_commit_fast(writer):
    gate = threading.Event()
    order = []
    writer.submit(lambda c: gate.wait(5))
    for i in range(20):
        writer.submit(lambda c, i=i: order.append(("bulk", i)))
    t0 = time.monotonic()
    fu = writer.submit(lambda c: order.append(("urgent", 0)), urgent=True)
    gate.set()
    fu.result(5)
    assert time.monotonic() - t0 < 2.0
    assert order[0] == ("urgent", 0)


def test_urgent_items_stay_fifo_among_themselves(writer):
    """Several urgent items queued together run in submission order (not newest first), ahead of bulk items:
    e.g. a tagFiles followed by an untagFiles must leave the tag off."""
    gate = threading.Event()
    started = threading.Event()
    order = []
    writer.submit(lambda c: (started.set(), gate.wait(5)))
    assert started.wait(5)  # the writer is now busy inside the first item
    writer.submit(lambda c: order.append(("bulk", 0)))
    futs = []
    for i in (1, 2, 3):
        futs.append(writer.submit(lambda c, i=i: (order.append(("urgent", i)),
                                                  c.execute("INSERT INTO t(x) VALUES (?)", (i,))), urgent=True))
        writer.submit(lambda c, i=i: order.append(("bulk", i)))
    gate.set()
    for f in futs:
        f.result(5)
    writer.flush()
    assert order == [("urgent", 1), ("urgent", 2), ("urgent", 3), ("bulk", 0), ("bulk", 1), ("bulk", 2), ("bulk", 3)]
    assert [r["x"] for r in writer.conn.execute("SELECT x FROM t ORDER BY rowid")] == [1, 2, 3]


def test_urgent_tag_then_untag_applies_in_order(writer):
    gate = threading.Event()
    started = threading.Event()
    writer.submit(lambda c: (started.set(), gate.wait(5)))
    assert started.wait(5)
    writer.submit(lambda c: c.execute("INSERT INTO t(x) VALUES (5)"), urgent=True)   # "tag"
    f = writer.submit(lambda c: c.execute("DELETE FROM t WHERE x = 5"), urgent=True)  # "untag"
    gate.set()
    f.result(5)
    assert writer.conn.execute("SELECT count(*) AS n FROM t WHERE x = 5").fetchone()["n"] == 0


def test_futures_resolve_after_commit(writer, tmp_path):
    writer.submit(lambda c: c.execute("INSERT INTO t(x) VALUES (7)")).result(5)
    r = connection.open_reader(tmp_path / "index.sqlite3")
    assert r.execute("SELECT count(*) AS n FROM t WHERE x = 7").fetchone()["n"] == 1


def test_run_returns_value_and_stop_rejects(writer):
    assert writer.run(lambda c: c.execute("SELECT 41 + 1 AS v").fetchone()["v"]) == 42
    writer.stop()
    with pytest.raises(WriterStopped):
        writer.submit(lambda c: None).result(1)
