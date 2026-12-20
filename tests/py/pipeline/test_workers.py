"""Lane workers (§7.3): spawn context, pipes only, timeout kill + restart, crash, restart after N tasks, idle kill;
the render service (cache hit, render, timeout -> None)."""
from __future__ import annotations

import os
import time

import pytest

from pl_helpers import add_and_scan, make_pipeline, q1, write
from sift.pipeline import workers as W
from sift.pipeline.render import RenderService, file_row_loader
from pl_helpers import pstate, lib  # noqa: F401 (fixtures)


@pytest.fixture
def worker(data_dir):
    w = W.LaneWorker("io", sandbox=False, max_tasks=3)
    yield w
    w.kill()


def test_call_runs_in_a_child(worker):
    st, pid = worker.call("pipeline_fakes:getpid")
    assert st == "ok" and pid != os.getpid()
    assert worker.call("pipeline_fakes:echo", {"a": [1, 2]}) == ("ok", {"a": [1, 2]})
    assert os.getpriority(os.PRIO_PROCESS, worker.pid) >= 10


def test_timeout_kills_and_restarts(worker):
    st, pid1 = worker.call("pipeline_fakes:getpid")
    t0 = time.monotonic()
    assert worker.call("pipeline_fakes:sleep_forever", timeout=0.5) == ("timeout",)
    assert time.monotonic() - t0 < 5
    assert not worker.alive()
    st, pid2 = worker.call("pipeline_fakes:getpid")
    assert st == "ok" and pid2 != pid1


def test_restart_after_max_tasks(worker):
    pids = [worker.call("pipeline_fakes:getpid")[1] for _ in range(4)]
    assert pids[0] == pids[1] == pids[2] and pids[3] != pids[0]


def test_errors_are_mapped(worker):
    st = worker.call("pipeline_fakes:echo")        # TypeError in the child
    assert st[0] == "err" and st[1] == "E_CORRUPT"
    st = worker.call("pipeline_fakes:does_not_exist")
    assert st[0] == "err"


def test_crash_is_reported_and_worker_restarts(worker, tmp_path):
    from sift.stages.base import FileRow
    row = FileRow.from_row({"id": 1, "root_id": 1, "rel_path": "poison.txt", "path": str(tmp_path / "poison.txt"),
                            "name": "poison.txt", "folder": "", "name_key": "poison.txt", "ext": "txt",
                            "kind": "text", "size": 1, "mtime": 0}).to_dict()
    res = worker.run_stage("pipeline_fakes:ISOLATED_CRASH", row, None, {"settings": {}, "tmp_dir": str(tmp_path),
                                                                        "deadline": time.time() + 10, "models": {}}, 10)
    assert res.error["code"] == "E_CORRUPT" and res.error["retry"] is True
    assert worker.call("pipeline_fakes:echo", 1) == ("ok", 1)


def test_kill_from_other_thread_reports_stopped(worker):
    import threading
    worker.ensure()
    threading.Timer(0.5, worker.kill).start()
    from sift.stages.base import FileRow
    row = FileRow.from_row({"id": 1, "root_id": 1, "rel_path": "hang.txt", "path": "/nonexistent/hang.txt",
                            "name": "hang.txt", "folder": "", "name_key": "hang.txt", "ext": "txt",
                            "kind": "text", "size": 1, "mtime": 0}).to_dict()
    res = worker.run_stage("pipeline_fakes:ISOLATED_SLOW", row, None, {"settings": {}, "tmp_dir": "/tmp",
                                                                       "deadline": time.time() + 30, "models": {}}, 30)
    assert W.is_stopped(res)


def test_idle_kill(data_dir):
    w = W.LaneWorker("speech", sandbox=False, idle_kill_s=0.2)
    try:
        w.call("pipeline_fakes:echo", 1)
        assert w.alive()
        time.sleep(0.3)
        assert w.maybe_idle_kill() and not w.alive()
    finally:
        w.kill()


# ------------------------------------------------------------------------------------------------ render

def test_render_service(pstate, lib):
    write(lib / "photo.png", b"not really a png")
    write(lib / "nothumb.bin", b"x")
    write(lib / "slow.png", b"slow one")
    rs = RenderService(file_row_loader(pstate.readers), ref="pipeline_fakes:fake_render",
                       worker=W.LaneWorker("render", sandbox=False))
    sched, roots = make_pipeline(pstate, {}, render_service=rs)
    rs.start()
    add_and_scan(roots, lib)
    pid = q1(pstate, "SELECT id FROM files WHERE name = 'photo.png'")["id"]
    p = sched.render(pid, "s256", 30)
    assert p is not None and p.exists() and p.read_bytes()[:4] == b"RIFF" and p.read_bytes()[8:12] == b"WEBP"
    renders = rs.renders
    assert sched.render(pid, "s256", 5) == p and rs.renders == renders and rs.hits >= 1      # cache hit
    from PIL import Image
    assert Image.open(p).size == (256, 128)
    nid = q1(pstate, "SELECT id FROM files WHERE name = 'nothumb.bin'")["id"]
    assert sched.render(nid, "s96", 30) is None
    sid = q1(pstate, "SELECT id FROM files WHERE name = 'slow.png'")["id"]
    t0 = time.monotonic()
    assert sched.render(sid, "s96", 0.3) is None                        # timeout -> None
    assert time.monotonic() - t0 < 2
    assert sched.render(sid, "s96", 10) is not None                     # the job finished in the background
    assert sched.render(999999, "s96", 1) is None
    assert sched.render(pid, "bogus", 1) is None
    rs.stop()


def test_render_skips_names_only(pstate, lib):
    write(lib / ".env", "SECRET=1")
    rs = RenderService(file_row_loader(pstate.readers), ref="pipeline_fakes:fake_render",
                       worker=W.LaneWorker("render", sandbox=False))
    sched, roots = make_pipeline(pstate, {}, render_service=rs)
    rs.start()
    add_and_scan(roots, lib)
    fid = q1(pstate, "SELECT id FROM files")["id"]
    assert sched.render(fid, "s96", 5) is None
    assert rs.renders == 0
    rs.stop()
