"""setSettings side effects (docs/SPEC.md §6.10.2, §7.7, §7.1; P04 SPEC-GAP 4): privacy.sensitiveDefaults re-applies
the names-only rules at once, reading.videoTextAuto false -> true enqueues the video stage for existing videos,
queue.* wakes the scheduler."""
from __future__ import annotations

import pipeline_fakes as F
from pl_helpers import add_and_scan, drain, make_pipeline, q, q1, write
from sift.rpc import settings_rpc
from sift.server.dispatch import RpcContext
from pl_helpers import pstate, lib  # noqa: F401 (fixtures)


def test_sensitive_defaults_on_makes_indexed_secrets_names_only_now(pstate, lib):
    pstate.settings.values["privacy.sensitiveDefaults"] = False
    write(lib / ".ssh" / "notes.txt", "hunter2 is the password")
    write(lib / "plain.txt", "nothing secret")
    sched, roots = make_pipeline(pstate, {"meta": F.FakeMeta(), "text": F.FakeText()})
    add_and_scan(roots, lib)
    drain(sched)
    fid = q1(pstate, "SELECT id FROM files WHERE rel_path = '.ssh/notes.txt'")["id"]
    assert q1(pstate, "SELECT content FROM doc_text WHERE rowid = ?", (fid,))["content"] == "hunter2 is the password"
    ctx = RpcContext(pstate)
    out = settings_rpc.set_settings(ctx, {"privacy.sensitiveDefaults": True})
    assert out["privacy.sensitiveDefaults"] is True
    roots.run_pending()                     # the full pass queued by the change (the scan thread runs it live)
    row = q1(pstate, "SELECT sensitivity FROM files WHERE id = ?", (fid,))
    assert row["sensitivity"] == 1
    assert not q1(pstate, "SELECT content FROM doc_text WHERE rowid = ?", (fid,))["content"]
    assert not q(pstate, "SELECT 1 FROM doc_text WHERE content LIKE '%hunter2%'")
    assert q1(pstate, "SELECT sensitivity FROM files WHERE rel_path = 'plain.txt'")["sensitivity"] == 0
    # off again: indexed again
    settings_rpc.set_settings(ctx, {"privacy.sensitiveDefaults": False})
    roots.run_pending()
    drain(sched)
    assert q1(pstate, "SELECT sensitivity FROM files WHERE id = ?", (fid,))["sensitivity"] == 0
    assert q1(pstate, "SELECT content FROM doc_text WHERE rowid = ?", (fid,))["content"] == "hunter2 is the password"


def test_unchanged_value_has_no_side_effect(pstate, lib):
    sched, roots = make_pipeline(pstate, {"meta": F.FakeMeta()})
    calls = []
    roots.rescan = lambda *a, **k: calls.append(a)
    settings_rpc.set_settings(RpcContext(pstate), {"privacy.sensitiveDefaults": True})   # already the default
    assert calls == []


def test_video_text_auto_on_enqueues_existing_videos(pstate, lib, monkeypatch):
    from sift.stages import video as V
    monkeypatch.setattr(V, "_settings_get", pstate.settings.get)
    pstate.settings.values["reading.videoTextAuto"] = False
    write(lib / "clip.mov", b"video-bytes-here-x")
    write(lib / "other.mov", b"more-video-bytes-y")
    write(lib / "notes.txt", "not a video")
    sched, roots = make_pipeline(pstate, {"meta": F.FakeMeta(), "text": F.FakeText(), "video": V.STAGE})
    sched._ffmpeg = False
    add_and_scan(roots, lib)
    drain(sched)
    assert not q(pstate, "SELECT 1 FROM tasks WHERE stage = 'video'")
    woke = []
    real_wake = sched.wake
    monkeypatch.setattr(sched, "wake", lambda: (woke.append(1), real_wake()))
    settings_rpc.set_settings(RpcContext(pstate), {"reading.videoTextAuto": True})
    rows = q(pstate, "SELECT f.rel_path, t.state, t.error FROM tasks t JOIN files f ON f.id = t.file_id "
                     "WHERE t.stage = 'video' ORDER BY f.rel_path")
    assert [(r["rel_path"], r["state"], r["error"]) for r in rows] == [("clip.mov", 5, "needs_ffmpeg"),
                                                                       ("other.mov", 5, "needs_ffmpeg")]
    assert woke
    # turning it on again (no change) or off does not enqueue anything more
    settings_rpc.set_settings(RpcContext(pstate), {"reading.videoTextAuto": True})
    assert len(q(pstate, "SELECT 1 FROM tasks WHERE stage = 'video'")) == 2


def test_queue_changes_wake_the_scheduler(pstate, lib, monkeypatch):
    sched, roots = make_pipeline(pstate, {"meta": F.FakeMeta()})
    woke = []
    monkeypatch.setattr(sched, "wake", lambda: woke.append(1))
    settings_rpc.set_settings(RpcContext(pstate), {"queue.paused": True})
    assert woke == [1]
    settings_rpc.set_settings(RpcContext(pstate), {"ui.sort": "newest"})
    assert woke == [1]
    settings_rpc.set_settings(RpcContext(pstate), {"queue.paused": False})
    assert woke == [1, 1]


def test_video_text_auto_off_skips_queued_videos_and_on_requeues_them(pstate, lib, monkeypatch):
    """Turning the setting off stops queued (not forced) video tasks at run time ('disabled', no ffmpeg/Vision
    work); turning it on again brings those rows back."""
    from sift.media import video_text as VT
    from sift.stages import video as V
    monkeypatch.setattr(V, "_settings_get", pstate.settings.get)
    calls = []
    monkeypatch.setattr(VT, "video_text", lambda *a, **k: calls.append(1) or [])

    class InProcessVideo(V.VideoStage):
        isolated = False

    write(lib / "clip.mov", b"video-bytes-here-x")
    write(lib / "other.mov", b"more-video-bytes-y")
    sched, roots = make_pipeline(pstate, {"meta": F.FakeMeta(), "video": InProcessVideo()})
    sched._ffmpeg = True
    add_and_scan(roots, lib)
    while sched.step(sched.lanes["io"]):
        pass
    pstate.writer.flush()
    assert len(q(pstate, "SELECT 1 FROM tasks WHERE stage = 'video' AND state = 0")) == 2
    settings_rpc.set_settings(RpcContext(pstate), {"reading.videoTextAuto": False})
    drain(sched)
    rows = q(pstate, "SELECT state, error FROM tasks WHERE stage = 'video'")
    assert [(r["state"], r["error"]) for r in rows] == [(4, "disabled"), (4, "disabled")]
    assert not calls
    settings_rpc.set_settings(RpcContext(pstate), {"reading.videoTextAuto": True})
    rows = q(pstate, "SELECT state, error FROM tasks WHERE stage = 'video'")
    assert [(r["state"], r["error"]) for r in rows] == [(0, None), (0, None)]
    drain(sched)
    assert len(calls) == 2
    assert len(q(pstate, "SELECT 1 FROM tasks WHERE stage = 'video' AND state = 2")) == 2
