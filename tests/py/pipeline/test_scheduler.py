"""Writer enqueue rule (§6.7) and the scheduler (§7.2-§7.4): priorities, claims, back-off, blocked rows, orderly
stop vs crash recovery, poison files, duration-scaled timeouts, prioritize/retry/pause/resume."""
from __future__ import annotations

import json
import time

import pipeline_fakes as F
from pl_helpers import FakeModels, add_and_scan, drain, make_pipeline, q, q1, wait_until, write
from sift.db import repo
from sift.pipeline import apply as A
from sift.stages.base import StageResult
from sift.stages.hash import STAGE as HASH
from pl_helpers import pstate, lib  # noqa: F401 (fixtures)


class Clock:
    def __init__(self, t: float = 1_800_000_000.0):
        self.t = t

    def __call__(self) -> float:
        return self.t


def stages(**over):
    s = {"meta": F.FakeMeta(), "text": F.FakeText(), "ocr": F.FakeOcr(), "speech": F.FakeSpeech(),
         "video": F.FakeVideo(), "hash": HASH}
    s.update(over)
    return s


def tasks(st, fid=None):
    sql = "SELECT * FROM tasks" + (" WHERE file_id = ?" if fid is not None else "")
    return {(r["file_id"], r["stage"]): r for r in q(st, sql, (fid,) if fid is not None else ())}


def fid_of(st, rel):
    return q1(st, "SELECT id FROM files WHERE rel_path = ?", (rel,))["id"]


def with_clock(sched, clock):
    sched.clock = clock
    sched.env.now = clock


# ------------------------------------------------------------------------------------------------ enqueue rule

def test_enqueue_rule_after_each_stage(pstate, lib):
    write(lib / "notes.txt", "some notes")
    write(lib / "Screenshot 2024.png", b"\x89PNG-screen")
    write(lib / "holiday.png", b"\x89PNG-photo!!!")
    write(lib / "memo.m4a", b"audio-bytes-here")
    write(lib / "clip.mov", b"video-bytes-here-x")
    models = FakeModels()
    sched, roots = make_pipeline(pstate, stages(), models=models)
    sched._ffmpeg = False
    add_and_scan(roots, lib)
    assert {k[1] for k in tasks(pstate)} == {"meta"}
    drain(sched)
    t = tasks(pstate)
    notes, shot, photo, memo, clip = (fid_of(pstate, n) for n in
                                      ("notes.txt", "Screenshot 2024.png", "holiday.png", "memo.m4a", "clip.mov"))
    assert t[(notes, "text")]["state"] == 2
    assert t[(shot, "ocr")]["priority"] == 2 and t[(shot, "ocr")]["state"] == 2
    assert t[(photo, "ocr")]["priority"] == 4
    assert t[(memo, "speech")]["state"] == 5 and t[(memo, "speech")]["error"] == "needs_model:whisper-base"
    assert t[(clip, "video")]["state"] == 5 and t[(clip, "video")]["error"] == "needs_ffmpeg"
    assert (notes, "ocr") not in t and (photo, "text") not in t
    st = sched.status()
    assert st["blockedByReason"] == {"needs_model:whisper-base": 1, "needs_ffmpeg": 1}
    # model becomes ready -> blocked rows queued, then run
    models.ready.add("whisper-base")
    assert sched.model_ready("whisper-base") == 1
    assert tasks(pstate)[(memo, "speech")]["state"] == 0
    # ffmpeg appears
    sched._ffmpeg = True
    pstate.writer.run(lambda c: A.unblock(c, "needs_ffmpeg", time.time()))
    drain(sched)
    t = tasks(pstate)
    assert t[(memo, "speech")]["state"] == 2 and t[(clip, "video")]["state"] == 2
    assert q1(pstate, "SELECT transcript FROM doc_text WHERE rowid = ?", (memo,))["transcript"] == "spoken words"
    assert sched.status()["coverage"] == {"files": 5, "text": 1, "ocr": 2, "speech": 1, "video": 1, "labels": 0}


def test_reblock_on_start_when_model_gone(pstate, lib):
    write(lib / "memo.m4a", b"audio")
    models = FakeModels(("whisper-base",))
    sched, roots = make_pipeline(pstate, stages(speech=_Never()), models=models)
    add_and_scan(roots, lib)
    for lane in ("io",):
        while sched.step(sched.lanes[lane]):
            pass
    pstate.writer.flush()
    memo = fid_of(pstate, "memo.m4a")
    assert tasks(pstate)[(memo, "speech")]["state"] == 0
    models.ready.clear()
    pstate.writer.run(lambda c: A.reblock_missing(c, sched.env, time.time()))
    assert tasks(pstate)[(memo, "speech")]["error"] == "needs_model:whisper-base"
    pstate.writer.run(lambda c: A.unblock(c, "needs_redrop", time.time()))      # other reasons untouched
    assert tasks(pstate)[(memo, "speech")]["state"] == 5


class _Never(F.FakeSpeech):
    def run(self, f, ctx, args):
        raise AssertionError("not reached")


def test_overrides_store_args(pstate, lib):
    write(lib / "scan.txt", "SCANNED document text")
    sched, roots = make_pipeline(pstate, stages())
    add_and_scan(roots, lib)
    fid = fid_of(pstate, "scan.txt")
    for _ in range(3):
        sched.step(sched.lanes["io"])
        pstate.writer.flush()
    t = tasks(pstate, fid)
    assert t[(fid, "ocr")]["priority"] == 2
    assert json.loads(t[(fid, "ocr")]["args"]) == {"pages": [3, 4, 9]}
    seen = {}

    class OcrSpy(F.FakeOcr):
        def run(self, f, ctx, args):
            seen["args"] = args
            return StageResult(doc={"ocr": "pages 3 4 9"})
    sched.stages["ocr"] = OcrSpy()
    drain(sched)
    assert seen["args"] == {"pages": [3, 4, 9]}


def test_hash_for_both_rows_of_a_size_collision(pstate, lib):
    write(lib / "one.bin", b"A" * 1000)
    write(lib / "two.bin", b"B" * 1000)
    write(lib / "solo.bin", b"C" * 77)
    write(lib / "empty1.txt", b"")
    write(lib / "empty2.txt", b"")
    sched, roots = make_pipeline(pstate, stages())
    add_and_scan(roots, lib)
    hashed = {r["file_id"] for r in q(pstate, "SELECT file_id FROM tasks WHERE stage = 'hash'")}
    assert hashed == {fid_of(pstate, "one.bin"), fid_of(pstate, "two.bin")}
    drain(sched)
    rows = {r["rel_path"]: r for r in q(pstate, "SELECT rel_path, content_hash FROM files")}
    assert rows["one.bin"]["content_hash"] and rows["one.bin"]["content_hash"] != rows["two.bin"]["content_hash"]
    assert rows["solo.bin"]["content_hash"] is None
    # a third file of that size arriving later: only it needs hashing (the others are done)
    write(lib / "three.bin", b"A" * 1000)
    roots.rescan(None)
    roots.run_pending()
    pending = {r["file_id"] for r in q(pstate, "SELECT file_id FROM tasks WHERE stage = 'hash' AND state = 0")}
    assert pending == {fid_of(pstate, "three.bin")}
    drain(sched)
    rows = {r["rel_path"]: r for r in q(pstate, "SELECT rel_path, content_hash FROM files")}
    assert rows["three.bin"]["content_hash"] == rows["one.bin"]["content_hash"]


# ------------------------------------------------------------------------------------------------ claims

def test_priority_order_and_claim_limit(pstate, lib):
    for i in range(30):
        write(lib / f"f{i:02}.txt", f"text {i}", mtime=1_600_000_000 + i * 1000)
    sched, roots = make_pipeline(pstate, stages())
    add_and_scan(roots, lib)
    old = fid_of(pstate, "f00.txt")
    sched.prioritize([old])
    claims = pstate.writer.run(lambda c: A.claim(c, ["meta"], sched.env))
    assert len(claims) == 20
    assert claims[0]["file_id"] == old and claims[0]["priority"] == 0
    # within a level: newest best_date first
    names = [q1(pstate, "SELECT rel_path FROM files WHERE id = ?", (c["file_id"],))["rel_path"] for c in claims[1:4]]
    assert names == ["f29.txt", "f28.txt", "f27.txt"]
    # only the task that runs first is a running row; the rest of the batch stays queued until its turn (a crash
    # must not make never-started tasks crash suspects)
    running = [k for k, t in tasks(pstate).items() if t["state"] == 1]
    assert running == [(old, "meta")]
    assert all(c["queued_at"] is not None for c in claims[1:])
    assert pstate.writer.run(lambda c: A.release(c, claims, time.time())) == 1
    assert all(t["state"] == 0 for t in tasks(pstate).values())


def test_requires_gate_claims(pstate, lib):
    write(lib / "a.txt", "x")
    sched, roots = make_pipeline(pstate, stages())
    add_and_scan(roots, lib)
    fid = fid_of(pstate, "a.txt")
    pstate.writer.run(lambda c: repo.enqueue(c, fid, {"text": 1}))
    assert pstate.writer.run(lambda c: A.claim(c, ["text"], sched.env)) == []


def test_backoff_then_failed_without_blocking(pstate, lib):
    write(lib / "bad.txt", "bad")
    write(lib / "good.txt", "good")
    clock = Clock()
    sched, roots = make_pipeline(pstate, stages())
    with_clock(sched, clock)
    add_and_scan(roots, lib)
    bad, good = fid_of(pstate, "bad.txt"), fid_of(pstate, "good.txt")

    class Flaky(F.FakeMeta):
        def run(self, f, ctx, args):
            if f.name == "bad.txt":
                return StageResult(error={"code": "E_CORRUPT", "message": "boom", "retry": True})
            return super().run(f, ctx, args)
    sched.stages["meta"] = Flaky()
    drain(sched)
    t = tasks(pstate)
    assert t[(good, "meta")]["state"] == 2 and t[(good, "text")]["state"] == 2      # not blocked by the bad file
    assert t[(bad, "meta")]["state"] == 0 and t[(bad, "meta")]["attempts"] == 1
    assert abs(t[(bad, "meta")]["not_before"] - (clock.t + 120)) < 1     # §7.2: 30 × 4^attempts after attempts+1
    clock.t += 119
    drain(sched)
    assert tasks(pstate)[(bad, "meta")]["attempts"] == 1      # still backing off
    clock.t += 2
    drain(sched)
    t = tasks(pstate)[(bad, "meta")]
    assert t["attempts"] == 2 and abs(t["not_before"] - (clock.t + 480)) < 1
    clock.t += 481
    drain(sched)
    t = tasks(pstate)[(bad, "meta")]
    assert t["state"] == 3 and t["attempts"] == 3 and t["error"] == "E_CORRUPT"
    assert q1(pstate, "SELECT error FROM files WHERE id = ?", (bad,))["error"] == "E_CORRUPT"
    st = sched.status()
    assert st["failed"] == 1 and st["failedByReason"] == {"E_CORRUPT": 1}
    # retry -> queued again; success clears files.error
    sched.stages["meta"] = F.FakeMeta()
    assert sched.retry([bad]) == 1
    drain(sched)
    assert tasks(pstate)[(bad, "meta")]["state"] == 2
    assert q1(pstate, "SELECT error FROM files WHERE id = ?", (bad,))["error"] is None


def test_non_retryable_error_fails_at_once(pstate, lib):
    write(lib / "x.txt", "x")
    sched, roots = make_pipeline(pstate, stages())
    add_and_scan(roots, lib)

    class Bad(F.FakeMeta):
        def run(self, f, ctx, args):
            return StageResult(error={"code": "E_ENCRYPTED", "message": "locked", "retry": False})
    sched.stages["meta"] = Bad()
    drain(sched)
    t = list(tasks(pstate).values())[0]
    assert t["state"] == 3 and t["error"] == "E_ENCRYPTED"


def test_exceptions_in_thread_stages_become_errors(pstate, lib):
    write(lib / "x.txt", "x")
    sched, roots = make_pipeline(pstate, stages())
    add_and_scan(roots, lib)

    class Raises(F.FakeMeta):
        def run(self, f, ctx, args):
            raise ValueError("parser bug")
    sched.stages["meta"] = Raises()
    drain(sched)
    t = list(tasks(pstate).values())[0]
    assert t["state"] == 3 and t["error"] == "E_CORRUPT"


def test_skip_result(pstate, lib):
    write(lib / "x.txt", "x")
    sched, roots = make_pipeline(pstate, stages())
    add_and_scan(roots, lib)

    class Skip(F.FakeMeta):
        def run(self, f, ctx, args):
            return StageResult(skip="too_long")
    sched.stages["meta"] = Skip()
    drain(sched)
    t = tasks(pstate)
    fid = fid_of(pstate, "x.txt")
    assert t[(fid, "meta")]["state"] == 4
    assert t[(fid, "text")]["state"] == 2          # skipped counts as satisfied for requires


# ------------------------------------------------------------------------------------------------ stop / crash

def test_orderly_stop_requeues_without_attempts(pstate, lib):
    write(lib / "a.txt", "a")
    sched, roots = make_pipeline(pstate, stages())
    add_and_scan(roots, lib)
    claims = pstate.writer.run(lambda c: A.claim(c, ["meta"], sched.env))
    assert claims and all(t["state"] == 1 for t in tasks(pstate).values())
    sched.stop()
    t = list(tasks(pstate).values())[0]
    assert t["state"] == 0 and t["attempts"] == 0
    assert q1(pstate, "SELECT value FROM settings WHERE key = 'session.clean'")["value"] in ("1", 1)
    # next start after a clean stop: nothing counted as a crash
    sched2, _ = make_pipeline(pstate, stages())
    assert list(tasks(pstate).values())[0]["attempts"] == 0
    assert repo.get_setting(pstate.conn, "session.clean") in (0, "0")


def test_restart_after_stop_does_not_cancel_new_tasks(pstate, lib):
    write(lib / "one.bin", b"A" * 1000)
    write(lib / "two.bin", b"A" * 1000)
    sched, roots = make_pipeline(pstate, stages())
    add_and_scan(roots, lib)
    sched.stop()
    sched.start(threads=False)
    drain(sched)
    rows = q(pstate, "SELECT stage, state, error FROM tasks WHERE stage = 'hash'")
    assert len(rows) == 2 and all(r["state"] == 2 for r in rows), rows
    assert q1(pstate, "SELECT count(*) AS n FROM files WHERE content_hash IS NOT NULL")["n"] == 2
    seen = []
    sched.notifier.queue_status = lambda: seen.append(1) or {}
    sched.notifier.queue(force=True)                      # events flow again after the restart
    assert seen


def test_ffmpeg_blocked_rows_unblock_on_start_and_on_change(pstate, lib, monkeypatch):
    from sift import ffmpeg
    found = {"path": None}
    monkeypatch.setattr(ffmpeg, "find", lambda refresh=False: found["path"])
    write(lib / "clip.mp4", b"not really a video")
    sched, roots = make_pipeline(pstate, stages())
    add_and_scan(roots, lib)
    drain(sched)
    clip = fid_of(pstate, "clip.mp4")
    t = tasks(pstate)[(clip, "video")]
    assert t["state"] == 5 and t["error"] == "needs_ffmpeg"
    assert sched.ffmpeg_changed() == 0                     # still missing: nothing changes
    assert tasks(pstate)[(clip, "video")]["state"] == 5
    found["path"] = "/opt/fake/ffmpeg"
    assert sched.ffmpeg_changed() == 1                     # installed while Sift runs
    assert tasks(pstate)[(clip, "video")]["state"] == 0
    # blocked again, then a new start finds ffmpeg: blocked -> queued at start
    found["path"] = None
    sched.stop()
    sched2, roots2 = make_pipeline(pstate, stages(), start=False)
    pstate.writer.run(lambda c: A.reblock_missing(c, sched2.env, time.time()))
    assert tasks(pstate)[(clip, "video")]["state"] == 5
    sched2._ffmpeg = None
    found["path"] = "/opt/fake/ffmpeg"
    sched2.start(threads=False)
    assert tasks(pstate)[(clip, "video")]["state"] == 0
    drain(sched2)
    assert tasks(pstate)[(clip, "video")]["state"] == 2


def test_crash_suspects_get_attempt_and_poison_fails(pstate, lib):
    write(lib / "a.txt", "a")
    sched, roots = make_pipeline(pstate, stages())
    add_and_scan(roots, lib)
    fid = fid_of(pstate, "a.txt")
    for expected in (1, 2):
        pstate.writer.run(lambda c: A.claim(c, ["meta"], sched.env))       # running when the "crash" happens
        # (no stop(): session.clean stays 0)
        pstate.writer.run(lambda c: A.recover_session(c, time.time(), 3))
        t = tasks(pstate)[(fid, "meta")]
        assert t["state"] == 0 and t["attempts"] == expected
    pstate.writer.run(lambda c: A.claim(c, ["meta"], sched.env))
    rec = pstate.writer.run(lambda c: A.recover_session(c, time.time(), 3))
    assert rec["failed"] == 1
    t = tasks(pstate)[(fid, "meta")]
    assert t["state"] == 3 and t["attempts"] == 3 and t["error"] == "E_CORRUPT"


def test_poison_file_in_worker_fails_after_3_attempts(pstate, lib):
    write(lib / "poison.txt", "p")
    write(lib / "fine.txt", "f")
    clock = Clock()
    sched, roots = make_pipeline(pstate, {"meta": F.ISOLATED_CRASH}, sandbox=False)
    with_clock(sched, clock)
    add_and_scan(roots, lib)
    poison, fine = fid_of(pstate, "poison.txt"), fid_of(pstate, "fine.txt")
    for _ in range(4):
        drain(sched)
        clock.t += 10_000
    t = tasks(pstate)
    assert t[(fine, "meta")]["state"] == 2
    assert t[(poison, "meta")]["state"] == 3 and t[(poison, "meta")]["attempts"] == 3
    assert t[(poison, "meta")]["error"] == "E_CORRUPT"


def test_duration_scaled_timeouts(pstate, lib):
    write(lib / "long.m4a", b"audio1")
    write(lib / "short.m4a", b"audio22")
    sched, roots = make_pipeline(pstate, stages(), models=FakeModels(("whisper-base",)))
    add_and_scan(roots, lib)
    long_id, short_id = fid_of(pstate, "long.m4a"), fid_of(pstate, "short.m4a")
    pstate.writer.run(lambda c: c.execute("UPDATE files SET duration = CASE id WHEN ? THEN 3600 ELSE 30 END",
                                          (long_id,)))
    seen = []

    class Recorder:
        def run_stage(self, ref, row, args, info, timeout, cancelled=None):
            seen.append((row["id"], timeout))
            return StageResult(doc={"transcript": "x"})

        def alive(self):
            return True

        def maybe_idle_kill(self):
            pass

        def kill(self):
            pass

    class Iso(F.FakeSpeech):
        isolated = True
    sched.stages["speech"] = Iso()
    sched.lanes["speech"].worker = Recorder()
    drain(sched)
    got = dict(seen)
    assert got[long_id] == 120 + 3600 and got[short_id] == 120 + 30
    # speech lane: shortest first
    if short_id < long_id:                                  # scanned first (the disk decides): both were waiting by then
        assert [i for i, _ in seen] == [short_id, long_id]


def test_worker_timeout_is_retryable(pstate, lib):
    write(lib / "hang.txt", "h")
    sched, roots = make_pipeline(pstate, {"meta": F.ISOLATED_SLOW}, sandbox=False)
    add_and_scan(roots, lib)
    t0 = time.monotonic()
    drain(sched)
    assert time.monotonic() - t0 < 15
    t = list(tasks(pstate).values())[0]
    assert t["attempts"] == 1 and t["state"] == 0 and t["error"] == "E_TIMEOUT"


# ------------------------------------------------------------------------------------------------ queue controls

def test_pause_resume_and_expiry(pstate, lib):
    write(lib / "a.txt", "a")
    clock = Clock(time.time())
    sched, roots = make_pipeline(pstate, stages())
    with_clock(sched, clock)
    add_and_scan(roots, lib)
    st = sched.pause(None)
    assert st["paused"] and st["pauseReason"] == "user" and st["pausedUntil"] is None
    assert drain(sched) == 0
    sched.resume()
    assert drain(sched) > 0
    write(lib / "b.txt", "b")
    roots.rescan(None)
    roots.run_pending()
    st = sched.pause(clock.t + 60)
    assert st["pausedUntil"] == clock.t + 60
    assert drain(sched) == 0
    clock.t += 61
    sched._expire_pause(clock.t)
    assert pstate.settings.get("queue.paused") is False
    assert drain(sched) > 0


def test_pause_releases_claimed_batch(pstate, lib):
    for i in range(5):
        write(lib / f"{i}.txt", str(i))
    sched, roots = make_pipeline(pstate, stages())
    add_and_scan(roots, lib)
    lane = sched.lanes["io"]
    assert sched.step(lane)
    pstate.writer.flush()
    assert lane.batch
    sched.pause(None)
    assert not sched.step(lane)
    assert not lane.batch
    assert not [t for t in tasks(pstate).values() if t["state"] == 1]


def test_prioritize_include_and_preempt(pstate, lib):
    for i in range(5):
        write(lib / f"{i}.png", f"png{i}")
    sched, roots = make_pipeline(pstate, stages())
    add_and_scan(roots, lib)
    lane = sched.lanes["io"]
    sched.step(lane)
    pstate.writer.flush()
    target = fid_of(pstate, "4.png")
    sched.prioritize([target], include=["ocr"])
    assert lane.preempt
    t = tasks(pstate, target)
    assert t[(target, "ocr")]["priority"] == 0
    assert json.loads(t[(target, "ocr")]["args"]) == {"forced": True}
    sched.step(lane)            # releases the batch, re-claims: prioritized file first
    pstate.writer.flush()
    assert F.CALLS[-1] == ("meta", target) or tasks(pstate, target)[(target, "meta")]["state"] == 2


def test_queued_tasks_of_missing_files_are_not_work(pstate, lib):
    import os
    write(lib / "a.txt", "alpha")
    write(lib / "b.txt", "bravo")
    sched, roots = make_pipeline(pstate, stages())
    r = add_and_scan(roots, lib)
    drain(sched)
    write(lib / "late.txt", "deleted before its meta task runs")
    roots.rescan(r["id"])
    roots.run_pending()
    late = fid_of(pstate, "late.txt")
    assert tasks(pstate, late)[(late, "meta")]["state"] == 0
    assert not sched.idle()
    os.unlink(lib / "late.txt")
    roots.rescan(r["id"])
    roots.run_pending()
    assert q1(pstate, "SELECT status FROM files WHERE id = ?", (late,))["status"] == "missing"
    assert tasks(pstate, late)[(late, "meta")]["state"] == 0     # parked, not deleted
    assert sched.idle()
    st = sched.status()
    assert st["lanes"]["io"]["queued"] == 0 and st["stages"]["meta"]["queued"] == 0
    # it comes back: the parked task resumes
    write(lib / "late.txt", "deleted before its meta task runs")
    roots.rescan(r["id"])
    roots.run_pending()
    assert not sched.idle()
    drain(sched)
    assert sched.idle() and tasks(pstate, late)[(late, "meta")]["state"] == 2


def test_enqueue_service_and_pending_counts(pstate, lib):
    write(lib / "a.txt", "a")
    sched, roots = make_pipeline(pstate, stages())
    add_and_scan(roots, lib)
    drain(sched)
    fid = fid_of(pstate, "a.txt")
    sched.enqueue([fid], {"ocr": 3})
    assert tasks(pstate, fid)[(fid, "ocr")]["state"] == 0
    counts = sched.pending_counts()
    assert set(counts) == {"text", "ocr", "speech", "video"}


def test_version_bump_requeues_done_rows_at_p7(pstate, lib):
    write(lib / "a.txt", "a")
    sched, roots = make_pipeline(pstate, stages())
    add_and_scan(roots, lib)
    drain(sched)
    fid = fid_of(pstate, "a.txt")

    class TextV2(F.FakeText):
        version = 2
    sched.stages["text"] = TextV2()
    n = pstate.writer.run(lambda c: A.requeue_versions(c, sched.env, time.time()))
    assert n == 1
    t = tasks(pstate, fid)[(fid, "text")]
    assert t["state"] == 0 and t["priority"] == 7


def test_status_shape(pstate, lib):
    sched, roots = make_pipeline(pstate, stages())
    st = sched.status()
    from sift.rpc.system import empty_queue_status
    assert set(st) == set(empty_queue_status())
    assert set(st["lanes"]) == {"io", "vision", "speech", "video"}
    assert set(st["lanes"]["io"]) == {"queued", "running", "done", "failed", "blocked", "ratePerMin", "etaSec"}


def test_threads_end_to_end(pstate, lib):
    for i in range(20):
        write(lib / f"doc{i}.txt", f"document number {i}")
    write(lib / "pic.png", b"png")
    sched, roots = make_pipeline(pstate, stages(), start=False)
    events = pstate.bus.subscribe() if hasattr(pstate.bus, "subscribe") else None
    sched.start()
    roots.start()
    roots.add({"source": "path", "path": str(lib)})
    assert wait_until(lambda: roots.list() and roots.list()[0]["state"] == "ok" and roots.list()[0]["fileCount"] == 21)
    sched.wake()
    assert wait_until(lambda: q1(pstate, "SELECT count(*) AS n FROM tasks WHERE stage = 'text' AND state = 2")["n"] == 20
                      and not q(pstate, "SELECT 1 FROM tasks WHERE state IN (0, 1)"), timeout=20)
    assert q1(pstate, "SELECT count(*) AS n FROM tasks WHERE stage = 'hash' AND state = 2")["n"] == 20
    roots.stop()
    sched.stop()
    assert q1(pstate, "SELECT count(*) AS n FROM doc_text WHERE content LIKE 'document number%'")["n"] == 20
    if events is not None:
        got = []
        while True:
            ev = events.get(timeout=0.01) if hasattr(events, "get") else None
            if not ev:
                break
            got.append(ev)
