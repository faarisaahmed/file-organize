"""One file whose row cannot be written stays in the list, by name and with an error; and a drive that was away is watched again."""
from __future__ import annotations

import datetime as dt
import shutil

import pytest

import pipeline_fakes as F
from pl_helpers import add_and_scan, drain, make_pipeline, q, q1, write
from pl_helpers import pstate, lib  # noqa: F401 (fixtures)
from sift.core import derive, naming, smarttitle
from sift.formats import media_meta


def test_a_file_that_breaks_its_row_is_listed_with_an_error(pstate, lib, monkeypatch):
    write(lib / "good.txt", "a")
    write(lib / "Old photo.jpg", "b")
    real = derive.derive

    def bad(f, *a, **k):
        if f["name"] == "Old photo.jpg":
            raise OSError(22, "Invalid argument")
        return real(f, *a, **k)
    monkeypatch.setattr(derive, "derive", bad)
    sched, roots = make_pipeline(pstate, {"meta": F.FakeMeta(), "text": F.FakeText()})
    r = add_and_scan(roots, lib)
    row = q1(pstate, "SELECT * FROM files WHERE name = 'Old photo.jpg'")
    assert row is not None and row["error"] == "E_INTERNAL" and row["status"] == "ok"
    assert q1(pstate, "SELECT count(*) AS n FROM tasks WHERE file_id = ? AND state = 3", (row["id"],))["n"] == 1
    assert q1(pstate, "SELECT name FROM doc_text WHERE file_id = ?", (row["id"],))["name"]             # found by its name
    assert any(a["kind"] == "stage_failed" and a["file_id"] == row["id"] for a in q(pstate, "SELECT * FROM activity"))
    drain(sched)
    assert q1(pstate, "SELECT error FROM files WHERE name = 'good.txt'")["error"] is None
    monkeypatch.setattr(derive, "derive", real)                        # the cause is gone and the file changes: read as usual
    write(lib / "Old photo.jpg", "longer than before")
    roots.rescan(r["id"])
    roots.run_pending()
    drain(sched)
    assert q1(pstate, "SELECT error FROM files WHERE name = 'Old photo.jpg'")["error"] is None


def test_a_result_that_cannot_be_stored_is_an_error_too(pstate, lib, monkeypatch):
    write(lib / "a.txt", "a")
    sched, roots = make_pipeline(pstate, {"meta": F.FakeMeta(), "text": F.FakeText()})
    add_and_scan(roots, lib)
    monkeypatch.setattr(derive, "derive", lambda *a, **k: 1 / 0)
    drain(sched)
    pstate.writer.flush()
    row = q1(pstate, "SELECT f.error, t.state FROM files f JOIN tasks t ON t.file_id = f.id WHERE t.stage = 'meta'")
    assert row["state"] == 3 and row["error"] == "E_INTERNAL"


class NoOldDates(dt.datetime):
    """The C library of Windows: no local time before 1970."""

    @classmethod
    def fromtimestamp(cls, ts, tz=None):
        if ts < 0:
            raise OSError(22, "Invalid argument")
        return dt.datetime.fromtimestamp(ts, tz)


def test_dates_before_1970(monkeypatch):
    ts = -1e9 + 3600                                                    # 1938-04-24 23:13 UTC
    want = dt.datetime.fromtimestamp(ts).strftime("%Y/%m")
    monkeypatch.setattr(smarttitle.dt, "datetime", NoOldDates)
    d = smarttitle.local_dt(ts, "Europe/Lisbon")
    assert (d.year, d.month) == (1938, 4)
    assert naming.expand_template("{yyyy}/{mm}", {"best_date": ts}, "Europe/Lisbon") == want == "1938/04"


def test_local_time_of_windows_without_a_zone(monkeypatch):
    from sift.win import localtime
    monkeypatch.setattr(localtime, "zone", lambda: None)
    monkeypatch.setattr(localtime.dt, "datetime", NoOldDates)
    d = localtime.fromtimestamp(-1e9)
    assert d.year == 1938


def test_photo_from_1955():
    ts = media_meta.exif_time("1955:06:02 10:00:00")
    assert ts is not None and ts < 0 and dt.datetime.fromtimestamp(ts) == dt.datetime(1955, 6, 2, 10)


class Watcher:
    def __init__(self):
        self.on, self.log, self.dead = set(), [], set()

    def watching(self):
        return sorted(self.on - self.dead)

    def lost(self, rid):
        return rid in self.on & self.dead

    def watch(self, rid, path):
        self.on.add(rid)
        self.dead.discard(rid)
        self.log.append("watch")
        return True

    def unwatch(self, rid):
        self.on.discard(rid)
        self.log.append("unwatch")

    def stop(self):
        pass


@pytest.mark.parametrize("full", [True, False])
def test_a_folder_that_comes_back_is_watched_again(pstate, tmp_path, lib, full):
    write(lib / "a.txt", "a")
    sched, roots = make_pipeline(pstate, {"meta": F.FakeMeta()})
    roots._watcher, roots._watch_enabled = Watcher(), True
    rid = add_and_scan(roots, lib)["id"]
    w = roots._watcher
    assert w.log == ["watch"]
    away = tmp_path / "away"
    shutil.move(str(lib), str(away))
    roots.rescan(rid) if full else roots.on_dirty(rid, {""})
    roots.run_pending()
    assert roots.list()[0]["state"] == "offline" and w.log == ["watch", "unwatch"]
    shutil.move(str(away), str(lib))
    roots.rescan(rid)
    roots.run_pending()
    assert w.watching() == [rid]


def test_a_watch_that_ended_is_started_again(pstate, lib):
    write(lib / "a.txt", "a")
    sched, roots = make_pipeline(pstate, {"meta": F.FakeMeta()})
    roots._watcher, roots._watch_enabled = Watcher(), True
    rid = add_and_scan(roots, lib)["id"]
    roots._watcher.dead.add(rid)
    roots.on_dirty(rid, {""})                                           # the last thing the watch said
    roots.run_pending()
    assert roots._watcher.watching() == [rid]


def test_a_file_from_before_1970_is_listed(pstate, lib):
    write(lib / "IMG_0001.jpg", "a", mtime=-1e9)
    write(lib / "letter.txt", "b", mtime=-3e8)
    sched, roots = make_pipeline(pstate, {"meta": F.FakeMeta(), "text": F.FakeText()})
    add_and_scan(roots, lib)
    drain(sched)
    rows = {r["name"]: r for r in q(pstate, "SELECT * FROM files")}
    assert set(rows) == {"IMG_0001.jpg", "letter.txt"} and not any(r["error"] for r in rows.values())
    assert rows["letter.txt"]["best_date"] == pytest.approx(-3e8, abs=2)
