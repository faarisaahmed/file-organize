"""Roots service (§6.2 roots methods, §7.6 overlapping roots) and the rpc/roots.py + rpc/queue.py handlers."""
from __future__ import annotations


from engine_helper import own
import pytest

import pipeline_fakes as F
from pl_helpers import add_and_scan, drain, make_pipeline, q, q1, write
from sift.errors import SiftError
from sift.rpc import queue as rq
from sift.rpc import roots as rr
from pl_helpers import pstate, lib  # noqa: F401 (fixtures)


def stages():
    return {"meta": F.FakeMeta(), "text": F.FakeText()}


class Ctx:
    def __init__(self, st):
        self.state = st
        self.services = st.services


def test_add_root_shape_and_first_run(pstate, lib):
    write(lib / "a.txt", "a")
    sched, roots = make_pipeline(pstate, stages())
    assert pstate.settings.get("ui.firstRunAt") is None
    r = roots.add({"source": "path", "path": str(lib)})
    assert set(r) == {"id", "kind", "name", "path", "state", "fileCount", "lastScanAt", "snapshotAt", "removable",
                      "volumeName", "attention", "settings", "skipped"}
    assert r["kind"] == "path" and r["name"] == "Library Folder" and r["state"] == "scanning"
    assert r["settings"] == {"exclude": [], "namesOnly": [], "include": [], "respectGitignore": True}
    assert r["skipped"] is None
    assert isinstance(pstate.settings.get("ui.firstRunAt"), float)
    roots.run_pending()
    r2 = roots.list()[0]
    assert r2["state"] == "ok" and r2["fileCount"] == 1 and r2["lastScanAt"]


def test_add_root_bad_requests(pstate, lib):
    sched, roots = make_pipeline(pstate, stages())
    for bad in (None, {}, {"source": "path"}, {"source": "path", "path": "relative/dir"},
                {"source": "handle", "path": str(lib)}):
        with pytest.raises(SiftError) as ei:
            roots.add(bad)
        assert ei.value.code == "E_BAD_REQUEST"
    with pytest.raises(SiftError) as ei:
        roots.add({"source": "path", "path": str(lib / "nope")})
    assert ei.value.code == "E_NOT_FOUND"
    write(lib / "f.txt", "x")
    with pytest.raises(SiftError) as ei:
        roots.add({"source": "path", "path": str(lib / "f.txt")})
    assert ei.value.code == "E_BAD_REQUEST"


def test_add_root_expands_the_current_users_home(pstate, tmp_path, monkeypatch):
    import os
    home = tmp_path / "home"
    (home / "Desktop").mkdir(parents=True)
    write(home / "Desktop" / "note.txt", "on the desktop")
    monkeypatch.setenv("HOME", str(home))
    monkeypatch.setenv("USERPROFILE", str(home))
    sched, roots = make_pipeline(pstate, stages())
    r = roots.add({"source": "path", "path": "~/Desktop"})          # what the Welcome sheet sends
    assert r["path"] == own(os.path.realpath(home / "Desktop")) and r["path"].startswith("/")
    roots.run_pending()
    assert roots.list()[0]["fileCount"] == 1
    r2 = roots.add({"source": "path", "path": "~"})                 # the home folder itself absorbs Desktop
    assert r2["path"] == own(os.path.realpath(home))
    for bad in ("~root/Desktop", "~nobody", "~x"):                  # another user's home: never
        with pytest.raises(SiftError) as ei:
            roots.add({"source": "path", "path": bad})
        assert ei.value.code == "E_BAD_REQUEST"


def test_overlap_inside_and_same(pstate, lib):
    (lib / "sub" / "deeper").mkdir(parents=True)
    sched, roots = make_pipeline(pstate, stages())
    r = add_and_scan(roots, lib)
    with pytest.raises(SiftError) as ei:
        roots.add({"source": "path", "path": str(lib / "sub" / "deeper")})
    assert ei.value.code == "E_CONFLICT"
    assert ei.value.details == {"reason": "inside_root", "rootId": r["id"], "name": "Library Folder"}
    with pytest.raises(SiftError) as ei:
        roots.add({"source": "path", "path": str(lib) + "/"})
    assert ei.value.code == "E_CONFLICT" and ei.value.details["reason"] == "same_root"
    # a symlink spelling of the same folder resolves to it
    link = lib.parent / "link-to-lib"
    link.symlink_to(lib, target_is_directory=True)
    with pytest.raises(SiftError) as ei:
        roots.add({"source": "path", "path": str(link)})
    assert ei.value.details["reason"] == "same_root"


def test_parent_absorbs_children_ids_kept(pstate, tmp_path):
    parent = (tmp_path / "Parent").resolve()
    write(parent / "kids" / "a.txt", "child a")
    write(parent / "kids" / "deep" / "b.txt", "child b")
    write(parent / "other" / "c.txt", "child c")
    write(parent / "top.txt", "top")
    sched, roots = make_pipeline(pstate, stages())
    k = add_and_scan(roots, parent / "kids")
    o = add_and_scan(roots, parent / "other")
    roots.set_settings(k["id"], {"exclude": ["tmp"], "namesOnly": []})
    roots.run_pending()
    drain(sched)
    before = {r["path"]: r["id"] for r in q(pstate, "SELECT id, path FROM files")}
    p = roots.add({"source": "path", "path": str(parent)})
    roots.run_pending()
    assert [r["id"] for r in roots.list()] == [p["id"]]
    after = {r["path"]: r for r in q(pstate, "SELECT * FROM files")}
    for path, fid in before.items():
        assert after[path]["id"] == fid and after[path]["root_id"] == p["id"]
    assert after[own(parent / "kids" / "deep" / "b.txt")]["rel_path"] == "kids/deep/b.txt"
    assert own(parent / "top.txt") in after
    # child settings carried over, re-rooted
    assert roots.list()[0]["settings"]["exclude"] == ["kids/**/tmp"]
    # extracted text survived the move
    bid = after[own(parent / "kids" / "deep" / "b.txt")]["id"]
    assert q1(pstate, "SELECT content FROM doc_text WHERE rowid = ?", (bid,))["content"] == "child b"
    assert o["id"] not in [r["id"] for r in roots.list()]


def test_permission_denied_saved_not_thrown(pstate, lib, monkeypatch):
    sched, roots = make_pipeline(pstate, stages())
    nat = roots.native()
    monkeypatch.setattr(nat, "probe_access", lambda p: {"state": "tcc_denied"})
    r = roots.add({"source": "path", "path": str(lib)})
    assert r["state"] == "needs_permission"
    roots.reconnect(r["id"])
    assert nat.opened == ["files"]


def test_remove_root_deletes_rows(pstate, lib):
    write(lib / "a.txt", "a")
    sched, roots = make_pipeline(pstate, stages())
    r = add_and_scan(roots, lib)
    roots.remove(r["id"])
    assert roots.list() == []
    assert not q(pstate, "SELECT 1 FROM files")
    with pytest.raises(SiftError) as ei:
        roots.remove(r["id"])
    assert ei.value.code == "E_NOT_FOUND"


def test_set_settings_validation(pstate, lib):
    sched, roots = make_pipeline(pstate, stages())
    r = add_and_scan(roots, lib)
    for bad in ({"exclude": "x"}, {"exclude": [1]}, {"other": []}, {"namesOnly": [""]}, [] ):
        with pytest.raises(SiftError) as ei:
            roots.set_settings(r["id"], bad)
        assert ei.value.code == "E_BAD_REQUEST"
    out = roots.set_settings(r["id"], {"exclude": ["a", "a", " b "]})
    assert out["settings"] == {"exclude": ["a", " b "], "namesOnly": [], "include": [], "respectGitignore": True}


def test_list_folders(pstate, lib):
    for d in ("Zeta", "alpha", "alpha/inner", "node_modules", ".git", "Thing.app"):
        (lib / d).mkdir(parents=True, exist_ok=True)
    sched, roots = make_pipeline(pstate, stages())
    r = add_and_scan(roots, lib)
    assert roots.list_folders(r["id"], "") == [{"name": "alpha", "rel": "alpha"}, {"name": "Zeta", "rel": "Zeta"}]
    assert roots.list_folders(r["id"], "alpha") == [{"name": "inner", "rel": "alpha/inner"}]
    for bad in ("../..", "/etc", 5):
        with pytest.raises(SiftError):
            roots.list_folders(r["id"], bad)


def test_dropped_paths(pstate, lib):
    sched, roots = make_pipeline(pstate, stages())
    write(lib / "file.txt", "x")
    pstate.take_dropped = lambda: [str(lib), str(lib / "file.txt"), "relative", 5]
    assert roots.dropped() == [{"source": "path", "path": own(lib)}]


def test_rpc_handlers(pstate, lib):
    write(lib / "a.txt", "aaa")
    sched, roots = make_pipeline(pstate, stages())
    ctx = Ctx(pstate)
    assert set(rr.METHODS) == {"pickFolders", "droppedPaths", "addRoot", "removeRoot", "reconnectRoot", "rescan",
                               "setRootSettings", "listFolders", "pickDestination", "rootSkipSummary", "scanPreview"}
    assert set(rq.METHODS) == {"prioritize", "retry", "pause", "resume"}
    root = rr.add_root(ctx, {"source": "path", "path": str(lib)})
    roots.run_pending()
    with pytest.raises(SiftError):
        rr.remove_root(ctx, "1")
    assert rr.rescan(ctx, None, {"acceptMissing": True}) is None
    roots.run_pending()
    assert rr.list_folders(ctx, root["id"]) == []
    st = rq.pause(ctx, {"until": None})
    assert st["paused"] and st["pauseReason"] == "user"
    assert pstate.settings.get("queue.paused") is True
    st = rq.resume(ctx)
    assert not st["paused"]
    with pytest.raises(SiftError):
        rq.pause(ctx, {"until": "tomorrow"})
    assert rq.retry(ctx, None) == {"requeued": 0}
    with pytest.raises(SiftError):
        rq.prioritize(ctx, "1")
    fid = q1(pstate, "SELECT id FROM files")["id"]
    rq.prioritize(ctx, [fid], {"include": ["text"]})
    assert q1(pstate, "SELECT priority FROM tasks WHERE file_id = ? AND stage = 'meta'", (fid,))["priority"] == 0
    roots.native().picked = [str(lib)]
    assert rr.pick_folders(ctx) == [{"source": "path", "path": str(lib)}]
    pstate.services.clear()
    with pytest.raises(SiftError):
        rr.add_root(ctx, {"source": "path", "path": str(lib)})
