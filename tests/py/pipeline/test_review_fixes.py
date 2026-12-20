"""Regression tests for confirmed review findings in the Mac pipeline (scheduler claims and crash recovery, models
that go away, the mass-missing guard under partial passes, stale claims, the video setting, unknown-duration
budgets, the size-collision hash rule, identity when a renamed file's old path is reused, removing a root while
its scan runs)."""
from __future__ import annotations

import os
import shutil
import time

import pipeline_fakes as F
import pytest

from pl_helpers import FakeModels, add_and_scan, drain, make_pipeline, q, q1, write
from pl_helpers import pstate, lib  # noqa: F401 (fixtures)
from sift.db import repo
from sift.pipeline import apply as A
from sift.stages.base import FileRow, StageResult


class Clock:
    def __init__(self, t: float = 1_800_000_000.0):
        self.t = t

    def __call__(self) -> float:
        return self.t


def with_clock(sched, clock):
    sched.clock = clock
    sched.env.now = clock


def fid_of(st, rel):
    return q1(st, "SELECT id FROM files WHERE rel_path = ?", (rel,))["id"]


# ------------------------------------------------------------------------ F1: crash recovery counts started tasks

def test_unclean_exits_do_not_poison_claimed_but_unstarted_tasks(pstate, lib):
    for i in range(10):
        write(lib / f"f{i}.txt", f"text {i}")
    sched, roots = make_pipeline(pstate, {"meta": F.FakeMeta()})
    add_and_scan(roots, lib)
    lane = sched.lanes["io"]
    for _ in range(3):
        assert sched.step(lane)                  # claims a batch, runs one task
        pstate.writer.flush()
        lane.batch = []                          # the process dies here (force quit, power loss)
        pstate.writer.run(lambda c: A.recover_session(c, time.time(), 3))
    rows = q(pstate, "SELECT state, attempts, error FROM tasks WHERE stage = 'meta'")
    assert len(rows) == 10
    assert not [r for r in rows if r["state"] == 3], rows
    assert all(r["attempts"] == 0 for r in rows), rows
    assert sum(1 for r in rows if r["state"] == 2) == 3


class _Probe(F.FakeMeta):
    """Records the running rows (as a crash would leave them) while each task runs; crashes the session while
    the second task runs."""

    def __init__(self, st):
        self.st = st
        self.running: list[list[int]] = []
        self.crashed_on = None

    def run(self, f, ctx, args):
        self.st.writer.flush()
        self.running.append([r["file_id"] for r in q(self.st, "SELECT file_id FROM tasks WHERE state = 1")])
        if len(self.running) == 2:
            self.crashed_on = f.id
            self.st.writer.run(lambda c: A.recover_session(c, time.time(), 3))
        return StageResult(files={"mime": "text/plain"}, producer="probe")


def test_only_the_running_task_is_a_crash_suspect(pstate, lib):
    for i in range(6):
        write(lib / f"f{i}.txt", f"text {i}")
    probe = _Probe(pstate)
    sched, roots = make_pipeline(pstate, {"meta": probe})
    add_and_scan(roots, lib)
    lane = sched.lanes["io"]
    assert sched.step(lane)
    assert sched.step(lane)
    pstate.writer.flush()
    first, second = probe.running
    assert len(first) == 1 and len(second) == 1 and first != second
    assert sched.status()["lanes"]["io"]["running"] <= 1
    rows = {r["file_id"]: r for r in q(pstate, "SELECT file_id, attempts FROM tasks WHERE stage = 'meta'")}
    assert rows[probe.crashed_on]["attempts"] == 1
    assert all(r["attempts"] == 0 for fid, r in rows.items() if fid != probe.crashed_on)


# ------------------------------------------------------------------------ F4: stale claims are not run

def test_claimed_tasks_of_files_made_names_only_are_not_run(pstate, lib):
    for i in range(5):
        write(lib / "journal" / f"day{i}.txt", f"dear diary {i}")
    sched, roots = make_pipeline(pstate, {"meta": F.FakeMeta(), "text": F.FakeText()})
    r = add_and_scan(roots, lib)
    lane = sched.lanes["io"]
    for _ in range(5):                           # meta of every file
        assert sched.step(lane)
    pstate.writer.flush()
    assert len(q(pstate, "SELECT 1 FROM tasks WHERE stage = 'text' AND state = 0")) == 5
    F.CALLS.clear()
    assert sched.step(lane)                      # claims the five text tasks, runs one
    pstate.writer.flush()
    assert len(lane.batch) == 4
    roots.set_settings(r["id"], {"namesOnly": ["journal/**"]})
    roots.run_pending()
    assert q1(pstate, "SELECT count(*) AS n FROM files WHERE sensitivity = 1")["n"] == 5
    drain(sched)
    assert [c for c in F.CALLS if c[0] == "text"] == F.CALLS[:1]
    assert len([c for c in F.CALLS if c[0] == "text"]) == 1


def test_claimed_task_whose_row_was_reset_is_not_run(pstate, lib):
    for i in range(3):
        write(lib / f"f{i}.txt", f"t{i}")
    sched, roots = make_pipeline(pstate, {"meta": F.FakeMeta()})
    add_and_scan(roots, lib)
    lane = sched.lanes["io"]
    F.CALLS.clear()
    assert sched.step(lane)
    pstate.writer.flush()
    rest = [c["file_id"] for c in lane.batch]
    assert len(rest) == 2
    gone = rest[0]
    pstate.writer.run(lambda c: c.execute("DELETE FROM tasks WHERE file_id = ?", (gone,)))
    drain(sched)
    assert ("meta", gone) not in F.CALLS


# ------------------------------------------------------------------------ F2: a model that goes away

class _ModelSpeech(F.FakeSpeech):
    """The real SpeechStage's model check: no model path -> retryable E_IO."""

    def run(self, f, ctx, args):
        if not ctx.model_path("whisper-base"):
            return StageResult(error={"code": "E_IO", "message": "speech model not installed", "retry": True})
        F.CALLS.append(("speech", f.id))
        return StageResult(doc={"transcript": "spoken words"}, producer="fake-whisper")


def _speech_setup(pstate, lib, n=5):
    for i in range(n):
        write(lib / f"memo{i}.m4a", f"audio{i}")
    models = FakeModels(("whisper-base",))
    clock = Clock()
    sched, roots = make_pipeline(pstate, {"meta": F.FakeMeta(), "speech": _ModelSpeech()}, models=models)
    with_clock(sched, clock)
    sched._ffmpeg = True
    add_and_scan(roots, lib)
    while sched.step(sched.lanes["io"]):
        pstate.writer.flush()
    pstate.writer.flush()
    assert len(q(pstate, "SELECT 1 FROM tasks WHERE stage = 'speech' AND state = 0")) == n
    return sched, roots, models, clock


def test_speech_tasks_survive_model_removal_and_redownload(pstate, lib):
    sched, roots, models, clock = _speech_setup(pstate, lib)
    models.ready.clear()                         # removeModel (without telling the scheduler)
    for _ in range(4):
        drain(sched)
        clock.t += 1000
    rows = q(pstate, "SELECT state, error FROM tasks WHERE stage = 'speech'")
    assert all(r["state"] == 5 and r["error"] == "needs_model:whisper-base" for r in rows), rows
    assert q1(pstate, "SELECT count(*) AS n FROM files WHERE error IS NOT NULL")["n"] == 0
    models.ready.add("whisper-base")
    assert sched.model_ready("whisper-base") == 5
    drain(sched)
    rows = q(pstate, "SELECT state FROM tasks WHERE stage = 'speech'")
    assert all(r["state"] == 2 for r in rows), rows


def test_model_unavailable_reblocks_queued_tasks(pstate, lib):
    sched, roots, models, clock = _speech_setup(pstate, lib, n=3)
    models.ready.clear()
    assert sched.model_unavailable("whisper-base") == 3
    rows = q(pstate, "SELECT state, error FROM tasks WHERE stage = 'speech'")
    assert all(r["state"] == 5 and r["error"] == "needs_model:whisper-base" for r in rows), rows
    assert sched.model_unavailable("other-model") == 0


def test_task_claimed_while_its_model_goes_away_is_blocked_not_failed(pstate, lib):
    sched, roots, models, clock = _speech_setup(pstate, lib, n=2)
    lane = sched.lanes["speech"]
    claims = pstate.writer.run(lambda c: A.claim(c, lane.stages, sched.env))
    assert len(claims) == 2
    models.ready.clear()
    for c in claims:
        sched.run_claim(lane, c)
    pstate.writer.flush()
    rows = q(pstate, "SELECT state, error, attempts FROM tasks WHERE stage = 'speech'")
    assert all(r["state"] == 5 and r["error"] == "needs_model:whisper-base" and r["attempts"] == 0
               for r in rows), rows


# ------------------------------------------------------------------------ F3: partial passes keep a pending guard

def test_partial_pass_does_not_clear_the_mass_missing_prompt(pstate, lib):
    for i in range(100):
        write(lib / "big" / f"{i:03}.dat", f"data {i}")
    write(lib / "notes" / "a.txt", "note")
    sched, roots = make_pipeline(pstate)
    r = add_and_scan(roots, lib)
    rid = r["id"]
    shutil.rmtree(lib / "big")
    roots.rescan(rid)
    roots.run_pending()
    (st,) = roots.list()
    assert st["state"] == "needs_attention" and st["attention"]["vanished"] == 100
    write(lib / "notes" / "b.txt", "another note")
    roots.on_dirty(rid, {"notes"})
    roots.run_pending()
    (st,) = roots.list()
    assert st["state"] == "needs_attention", st
    assert st["attention"] == {"vanished": 100, "reason": "many_vanished"}
    assert q1(pstate, "SELECT count(*) AS n FROM files WHERE rel_path = 'notes/b.txt'")["n"] == 1
    # the user's decision still works
    roots.rescan(rid, accept_missing=True)
    roots.run_pending()
    (st,) = roots.list()
    assert st["state"] == "ok" and st["attention"] is None
    assert q1(pstate, "SELECT count(*) AS n FROM files WHERE status = 'missing'")["n"] == 100


# ------------------------------------------------------------------------ F5: video setting checked at run time

class _Ctx:
    def __init__(self, settings):
        self.settings = settings
        self.tmp_dir = "/tmp"
        self.deadline = time.time() + 60
        self.log = None

    def model_path(self, id):
        return None

    def cancelled(self):
        return False


def _row(**over):
    d = {"id": 1, "root_id": 1, "rel_path": "clip.mp4", "path": "/nonexistent/clip.mp4", "name": "clip.mp4",
         "folder": "/nonexistent", "name_key": "clip.mp4", "ext": "mp4", "kind": "video", "size": 1000,
         "mtime": 1.0}
    d.update(over)
    return FileRow.from_row(d)


def test_video_stage_skips_when_the_setting_is_off_unless_forced(monkeypatch):
    from sift.media import video_text as VT
    from sift.stages.video import STAGE as VIDEO
    calls = []
    monkeypatch.setattr(VT, "video_text", lambda *a, **k: calls.append(1) or [])
    res = VIDEO.run(_row(), _Ctx({"reading.videoTextAuto": False}), None)
    assert res.skip == "disabled" and not calls
    res = VIDEO.run(_row(), _Ctx({"reading.videoTextAuto": False}), {"forced": True})
    assert res.skip is None and res.error is None and calls == [1]
    res = VIDEO.run(_row(), _Ctx({"reading.videoTextAuto": True}), None)
    assert res.skip is None and res.error is None and calls == [1, 1]


# ------------------------------------------------------------------------ F6: unknown duration budgets

def test_unknown_duration_budget_scales_with_file_size():
    from sift.stages.base import media_timeout
    from sift.stages.speech import STAGE as SPEECH
    from sift.stages.video import STAGE as VIDEO
    # a 2 h Opus/WebM meeting at 32 kbit/s (~28.8 MB) with no duration in the container
    meeting = _row(kind="audio", ext="webm", duration=None, size=28_800_000)
    assert SPEECH.timeout(meeting) >= 7200
    assert VIDEO.timeout(_row(duration=None, size=28_800_000)) >= 7200
    # known durations keep the §7.5 formula; tiny or size-less files keep the base
    assert SPEECH.timeout(_row(kind="audio", duration=60.0, size=28_800_000)) == pytest.approx(180.0)
    assert media_timeout(None, 1.0) == pytest.approx(120.0)
    assert media_timeout(None, 1.0, size=1000) == pytest.approx(120.0, abs=1.0)
    # bounded: a huge file of unknown duration does not get an unbounded budget
    assert media_timeout(None, 1.0, size=50 * 10**9) <= 120 + 10800 * 1.0 + 1


# ------------------------------------------------------------------------ F7: hash rule is linear

def test_hash_rule_is_linear_in_same_size_files(db):
    from sift.stages.hash import STAGE as HASH
    db.execute("INSERT INTO roots(id, kind, path, name, added_at) VALUES (1, 'path', '/Volumes/T/lib', 'lib', 0)")
    env = A.Env(stages={"meta": F.FakeMeta(), "hash": HASH})
    n = 400
    stmts = [0]
    for i in range(n):
        fid = repo.upsert_file(db, {"root_id": 1, "rel_path": f"f{i}.raw", "path": f"/Volumes/T/lib/f{i}.raw",
                                    "name": f"f{i}.raw", "kind": "other", "ext": "raw", "mtime": 1.0,
                                    "size": 4096, "first_seen": 1.0})
        db.set_trace_callback(lambda s: stmts.__setitem__(0, stmts[0] + 1))
        A.queue_new_file(db, fid, env)
        db.set_trace_callback(None)
    # the old rule issued one SELECT per same-size peer for every insert (~85,000 statements for 400 files,
    # growing with n^2); now a constant handful per file
    assert stmts[0] < 20 * n, stmts[0]
    rows = db.execute("SELECT count(*) AS n FROM tasks WHERE stage = 'hash' AND state = 0").fetchone()
    assert rows["n"] == n
    # a lone size gets no hash task; a second file of that size enqueues both
    a = repo.upsert_file(db, {"root_id": 1, "rel_path": "lone.bin", "path": "/Volumes/T/lib/lone.bin",
                              "name": "lone.bin", "kind": "other", "ext": "bin", "mtime": 1.0, "size": 77,
                              "first_seen": 1.0})
    A.queue_new_file(db, a, env)
    assert db.execute("SELECT 1 FROM tasks WHERE file_id = ? AND stage = 'hash'", (a,)).fetchone() is None
    b = repo.upsert_file(db, {"root_id": 1, "rel_path": "lone2.bin", "path": "/Volumes/T/lib/lone2.bin",
                              "name": "lone2.bin", "kind": "other", "ext": "bin", "mtime": 1.0, "size": 77,
                              "first_seen": 1.0})
    A.queue_new_file(db, b, env)
    got = {r["file_id"] for r in db.execute("SELECT file_id FROM tasks WHERE stage = 'hash' AND file_id IN (?, ?)",
                                            (a, b))}
    assert got == {a, b}


# ------------------------------------------------------------------------ F8: identity follows the file

def test_renamed_file_keeps_its_id_when_its_old_name_is_reused(pstate, lib):
    write(lib / "report.txt", "the original report")
    sched, roots = make_pipeline(pstate)
    r = add_and_scan(roots, lib)
    orig = fid_of(pstate, "report.txt")
    pstate.writer.run(lambda c: repo.tag_files(c, [orig], ["important"]))
    os.rename(lib / "report.txt", lib / "report-old.txt")
    write(lib / "report.txt", "a brand new report, longer than before")
    roots.rescan(r["id"])
    roots.run_pending()
    assert fid_of(pstate, "report-old.txt") == orig
    new = fid_of(pstate, "report.txt")
    assert new != orig
    tags = {row["file_id"] for row in q(pstate, "SELECT ft.file_id FROM file_tags ft JOIN tags t ON t.id = ft.tag_id "
                                            "WHERE t.name = 'important'")}
    assert tags == {orig}
    assert q1(pstate, "SELECT count(*) AS n FROM files WHERE status = 'ok'")["n"] == 2


def test_swapped_names_keep_their_ids(pstate, lib):
    write(lib / "a.txt", "content of a")
    write(lib / "b.txt", "content of b, which is longer")
    sched, roots = make_pipeline(pstate)
    r = add_and_scan(roots, lib)
    a, b = fid_of(pstate, "a.txt"), fid_of(pstate, "b.txt")
    os.rename(lib / "a.txt", lib / "tmp.txt")
    os.rename(lib / "b.txt", lib / "a.txt")
    os.rename(lib / "tmp.txt", lib / "b.txt")
    roots.rescan(r["id"])
    roots.run_pending()
    assert fid_of(pstate, "b.txt") == a and fid_of(pstate, "a.txt") == b
    assert q1(pstate, "SELECT count(*) AS n FROM files")["n"] == 2


def test_atomic_save_still_keeps_the_id(pstate, lib):
    write(lib / "doc.txt", "version one")
    sched, roots = make_pipeline(pstate)
    r = add_and_scan(roots, lib)
    orig = fid_of(pstate, "doc.txt")
    write(lib / "doc.txt.tmp", "version two!")
    os.replace(lib / "doc.txt.tmp", lib / "doc.txt")          # new inode, old inode gone
    roots.rescan(r["id"])
    roots.run_pending()
    assert fid_of(pstate, "doc.txt") == orig


# ------------------------------------------------------------------------ F9: removing a root while it scans

class _Watcher:
    def __init__(self):
        self.ids: dict[int, str] = {}

    def watch(self, rid, path):
        self.ids[rid] = path
        return True

    def unwatch(self, rid):
        self.ids.pop(rid, None)

    def watching(self):
        return list(self.ids)

    def stop(self):
        self.ids.clear()


def test_remove_during_scan_stops_it_and_does_not_rewatch(pstate, lib, monkeypatch):
    from sift.pipeline import reconcile as R
    from sift.pipeline.roots import RootsService
    from pl_helpers import FakeNative, FakeVolumes
    for i in range(30):
        write(lib / f"f{i}.txt", f"t{i}")
    sched, _ = make_pipeline(pstate)
    watcher = _Watcher()
    roots = RootsService(pstate, sched, native=FakeNative(), volume_info=FakeVolumes(), watcher=watcher, watch=True)
    pstate.services["roots"] = roots
    warnings = []
    monkeypatch.setattr(R._LOG, "warning", lambda *a, **k: warnings.append(a))
    real_walk = R.walk
    holder = {}

    def walk(*a, **k):
        wr = real_walk(*a, **k)
        roots.remove(holder["rid"])               # the user removes the folder while its first scan runs
        return wr
    monkeypatch.setattr(R, "walk", walk)
    r = roots.add({"source": "path", "path": str(lib)})
    holder["rid"] = r["id"]
    roots.run_pending()
    assert roots.list() == []
    assert r["id"] not in watcher.watching()
    assert not warnings, warnings[:3]
    assert q1(pstate, "SELECT count(*) AS n FROM files")["n"] == 0
