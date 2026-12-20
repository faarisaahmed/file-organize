"""Pipeline events (§6.3: library debounced 1 s with ids <= 200, queue <= 2/s, roots on change), maintenance
(§7.8 vocab rebuild, daily purge of missing rows) and service registration."""
from __future__ import annotations

import time

import pipeline_fakes as F
from pl_helpers import add_and_scan, drain, make_pipeline, q, q1, write
from sift.events import EventBus
from sift.pipeline.notify import Notifier
from pl_helpers import pstate, lib  # noqa: F401 (fixtures)


def collect(sub, wait=1.5):
    out = []
    end = time.monotonic() + wait
    while time.monotonic() < end:
        ev = sub.get(timeout=0.05)
        if ev:
            out.append(ev)
    return out


def test_notifier_debounce_and_ids_cap():
    bus = EventBus()
    sub = bus.subscribe()
    n = Notifier(bus, lambda: {"paused": False})
    n.library(added=1, ids=[1])
    n.library(changed=2, ids=[2, 3])
    evs = [e for e in collect(sub, 1.4) if e[0] == "library"]
    assert len(evs) == 1
    assert evs[0][1]["added"] == 1 and evs[0][1]["changed"] == 2 and sorted(evs[0][1]["ids"]) == [1, 2, 3]
    n.library(added=300, ids=range(300))
    evs = [e for e in collect(sub, 1.4) if e[0] == "library"]
    assert evs[0][1]["added"] == 300 and "ids" not in evs[0][1]
    for _ in range(10):
        n.queue()
    qs = [e for e in collect(sub, 1.2) if e[0] == "queue"]
    assert 1 <= len(qs) <= 3
    n.queue(force=True)
    assert any(e[0] == "queue" for e in collect(sub, 0.2))
    n.close()


def test_notifier_close_waits_for_a_send_in_flight():
    """A queue send already past its closed check (reading the DB through status()) finishes before close()
    returns, so the caller can close the databases right after (§9.10)."""
    import threading
    entered, release, finished = threading.Event(), threading.Event(), threading.Event()

    def slow_status():
        entered.set()
        release.wait(5)
        finished.set()
        return {"paused": False}

    n = Notifier(EventBus(), slow_status)
    t = threading.Thread(target=n.queue, kwargs={"force": True}, daemon=True)
    t.start()
    assert entered.wait(5)
    threading.Timer(0.3, release.set).start()
    n.close()
    assert finished.is_set()                     # close() did not return while status() was still running
    n.queue(force=True)                           # closed: no more sends
    assert t.join(5) is None and not t.is_alive()
    n.reopen()
    finished.clear()
    n.queue(force=True)
    assert finished.is_set()
    n.close()


def test_unstarted_scheduler_stop_closes_notifier(pstate):
    sched, roots = make_pipeline(pstate, start=False)
    calls = []
    sched.notifier.queue_status = lambda: calls.append(1) or {}
    roots.stop()
    sched.stop()
    sched.notifier.queue(force=True)
    sched.notifier.queue()
    time.sleep(0.6)
    assert calls == []


def test_scan_publishes_roots_and_library(pstate, lib):
    write(lib / "a.txt", "a")
    sub = pstate.bus.subscribe()
    sched, roots = make_pipeline(pstate, {"meta": F.FakeMeta()})
    add_and_scan(roots, lib)
    drain(sched)
    evs = collect(sub, 1.5)
    kinds = [e[0] for e in evs]
    assert "roots" in kinds and "library" in kinds and "queue" in kinds
    roots_ev = [e[1] for e in evs if e[0] == "roots"][-1]
    assert roots_ev[0]["state"] == "ok"
    lib_ev = [e[1] for e in evs if e[0] == "library"]
    assert sum(e["added"] for e in lib_ev) == 1


def test_purge_missing_and_vocab(pstate, lib):
    write(lib / "keep.txt", "photosynthesis chlorophyll")
    write(lib / "keep2.txt", "photosynthesis leaves")
    write(lib / "gone.txt", "temporary")
    sched, roots = make_pipeline(pstate, {"meta": F.FakeMeta(), "text": F.FakeText()})
    r = add_and_scan(roots, lib)
    drain(sched)
    (lib / "gone.txt").unlink()
    roots.rescan(r["id"])
    roots.run_pending()
    gid = q1(pstate, "SELECT id FROM files WHERE rel_path = 'gone.txt'")["id"]
    pstate.writer.run(lambda c: c.execute("UPDATE files SET missing_since = ? WHERE id = ?",
                                          (time.time() - 31 * 86400, gid)))
    assert sched.maintenance.purge_missing(time.time()) == 1
    assert q1(pstate, "SELECT id FROM files WHERE id = ?", (gid,)) is None
    sched.maintenance.rebuild_vocab()
    words = {r["term"] for r in q(pstate, "SELECT term FROM vocab")}
    # terms come from the (stemmed) fts vocabulary; minDocs 2 keeps words in two or more docs only
    assert any(w.startswith("photosynth") for w in words)
    assert not any(w.startswith("chlorophyl") for w in words)


def test_register_creates_services(pstate):
    import sift.pipeline as pl
    pl.register(pstate)
    assert set(pstate.services) >= {"roots", "scheduler"}
    assert callable(pstate.services["scheduler"].status)
    assert pstate.services["roots"].list() == []
    st = pstate.services["scheduler"].sandbox_status()
    assert set(st) == {"io", "vision", "speech", "video", "render"} and set(st.values()) <= {"on", "off"}
