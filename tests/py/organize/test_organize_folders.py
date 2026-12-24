"""Folders on the Mac (docs/progress/V2-W4-FOLDERS-ENGINE.md): browseFolder, folderFiles, suggestDestinations, createFolder and
the auto-sort rules, through the RPC layer and the real organize path (preview, journal, undo). Owner: W4-FOLDERS-ENGINE."""
from __future__ import annotations

import os
import sys
import threading
import time

import pytest

from org_helpers import listing, tree_hashes
from sift import settings as settings_mod
from sift.core import folders, query_parser
from sift.errors import SiftError
from sift.organize import executor as ex_mod
from sift.rpc import folders as rpc_folders
from sift.server import dispatch

OLD, NEW = 1_600_000_000.0, 1_790_000_000.0


def call(env, method, *args):
    return dispatch.call(env.state, method, list(args), handlers=rpc_folders.METHODS)


def rule(rid="r1", match=None, rel="Pictures", **kw):
    return {"id": rid, "name": rid, "enabled": True, "match": match or {"kinds": ["photos"]}, "dest": {"rootId": 1, "rel": rel}, **kw}


def code(e):
    return e.value.code


# ------------------------------------------------------------------ browseFolder / folderFiles
def test_browse_counts_files_in_and_below(env):
    for rel in ["top.txt", "Docs/a.txt", "Docs/b.txt", "Docs/Taxes/2024/c.pdf", "Week 10/x.txt", "Week 9/y.txt"]:
        env.add(rel, rel)
    gone = env.add("Docs/gone.txt", "g")
    env.state.writer.run(lambda c: c.execute("UPDATE files SET status = 'missing' WHERE id = ?", (gone,)))
    os.makedirs(env.path("Empty"))
    env.projects = [{"root": "Docs/Taxes", "name": "taxes", "kind": "git"}, {"root": "Week 9", "name": "w", "kind": "node"}]
    v = call(env, "browseFolder", 1)
    assert (v["files"], v["total"], v["name"], v["rel"], v["exists"]) == (1, 6, "files", "", True)
    assert [(f["name"], f["files"], f["total"], f["hasFolders"], f["project"]) for f in v["folders"]] == [
        ("Docs", 2, 3, True, None), ("Empty", 0, 0, None, None), ("Week 9", 1, 1, False, "node"), ("Week 10", 1, 1, False, None)]
    d = call(env, "browseFolder", 1, "Docs/")
    assert (d["files"], d["total"], d["rel"], d["name"]) == (2, 3, "Docs", "Docs")
    assert d["folders"] == [{"name": "Taxes", "rel": "Docs/Taxes", "files": 0, "total": 1, "hasFolders": True, "project": "git"}]
    assert d["query"] == f"in:{env.root}/Docs" or d["query"] == f'in:"{env.root}/Docs"'
    lost = call(env, "browseFolder", 1, "Nope")
    assert lost["exists"] is False and lost["total"] == 0 and lost["folders"] == []


@pytest.mark.skipif(sys.platform == "win32", reason="no quotes in Windows names")
@pytest.mark.parametrize("name", ['5" disks', 'Monitors 27"', '"quoted"', "plain", "Bob\u2019s files", "Bob's files"])
def test_the_query_of_a_folder_finds_its_files(env, name):
    env.add(f"{name}/a.txt", "a")
    env.add(f"{name}/sub/b.txt", "b")
    env.add("5 disks/other.txt", "c")
    d = call(env, "browseFolder", 1, name)
    for q in (d["query"], folders.quoted_in(name)):
        f = query_parser.parse(q, time.time()).tree
        got = env.state.writer.run(lambda c: [r["name"] for r in c.execute(f"SELECT f.name FROM files f WHERE {f.sql} ORDER BY f.name", f.params)])
        assert got == ["a.txt", "b.txt"], q


def test_folder_queries_never_read_the_whole_library(env):
    """The query plans (the browser twin is in tests/web/engine/folders.spec.mjs): a small folder must not cost what the library does."""
    def steps(stmt):
        return env.state.writer.run(lambda c: [r["detail"] for r in c.execute("EXPLAIN QUERY PLAN " + stmt[0], stmt[1])])

    for base in ("/L", "/L/a/b"):
        assert [s for s in steps(folders.plan_folder_gone(base)) if " f " in s] == ["SCAN f USING INDEX files_status"]   # partial: not 'ok'
        for stmt in (folders.plan_folder_counts(base), folders.plan_folder_total(base), folders.plan_folder_files(base),
                     folders.plan_folder_files(base, deep=True), folders.plan_totals([base])):
            assert not [s for s in steps(stmt) if s.startswith("SCAN f")] and any("files_folder" in s for s in steps(stmt))
    feat = {"tags": ["a"], "words": ["invoice"], "cats": ["photo"], "exts": ["pdf"]}
    for signal, sql, p in folders.plan_similar(feat, [1], [1]):
        got = steps((sql, p))
        assert "SCAN f" not in got, signal
        assert signal != "category" or "SCAN c USING COVERING INDEX files_cats" in got


def test_browse_refuses_paths_outside(env):
    for args, c in [((1, "../x"), "E_BAD_REQUEST"), ((1, 5), "E_BAD_REQUEST"), (("1",), "E_BAD_REQUEST"), ((9,), "E_NOT_FOUND")]:
        with pytest.raises(SiftError) as e:
            call(env, "browseFolder", *args)
        assert code(e) == c


def test_folder_files_pages_and_sorts(env):
    for i, n in enumerate(["b.txt", "A.txt", "c.txt", "d.txt"]):
        env.add(f"in/{n}", "x" * (10 - i), mtime=NEW + i)
    env.add("in/sub/z.txt", "z")
    p = call(env, "folderFiles", 1, "in", {"limit": 3})
    assert (p["total"], p["limit"], p["offset"], p["sort"]) == (4, 3, 0, "name")
    assert [h["name"] for h in p["hits"]] == ["A.txt", "b.txt", "c.txt"]
    assert [h["name"] for h in call(env, "folderFiles", 1, "in", {"limit": 3, "offset": 3})["hits"]] == ["d.txt"]
    assert [h["name"] for h in call(env, "folderFiles", 1, "in", {"sort": "newest"})["hits"]][0] == "d.txt"
    assert [h["name"] for h in call(env, "folderFiles", 1, "in", {"sort": "largest"})["hits"]][0] == "b.txt"
    assert call(env, "folderFiles", 1, "in", {"deep": True})["total"] == 5
    assert call(env, "folderFiles", 1, "in", {"limit": 9999})["limit"] == 200
    assert call(env, "folderFiles", 1, "in", {"offset": 99})["hits"] == []
    for bad in ({"sort": "size"}, {"limit": 0}, {"offset": -1}, {"limit": "5"}):
        with pytest.raises(SiftError) as e:
            call(env, "folderFiles", 1, "in", bad)
        assert code(e) == "E_BAD_REQUEST"


# ------------------------------------------------------------------ new folder
def test_create_folder_and_undo(env):
    env.add("Docs/a.txt", "a")
    before = tree_hashes(env.root)
    r = call(env, "createFolder", 1, "Docs", "  Trips: 2026 ")
    assert (r["rel"], r["name"]) == ("Docs/Trips 2026", "Trips 2026")
    assert os.path.isdir(env.path("Docs/Trips 2026")) and (sys.platform == "win32" or os.stat(env.path("Docs/Trips 2026")).st_mode & 0o777 == 0o755)
    assert {"added": 0, "changed": 0, "removed": 0, "folders": True} in env.state.bus.of("library")
    b = env.org.batches()[0]
    assert (b["op"], b["title"], b["canUndo"], b["counts"]["done"]) == ("newFolder", "New folder \u201cTrips 2026\u201d", True, 1)
    u, ub = env.run({"op": "undo", "batchId": r["batchId"]})
    assert [i["kind"] for i in u["items"]] == ["removeFolder"] and u["totals"]["count"] == 1 and ub["state"] == "done"
    assert not os.path.exists(env.path("Docs/Trips 2026")) and tree_hashes(env.root) == before
    env.run({"op": "undo", "batchId": ub["id"]})                                # redo
    assert os.path.isdir(env.path("Docs/Trips 2026"))


def test_new_folder_name_collisions(env):
    env.add("Trips/a.txt", "a")
    env.add("notes", "a file without extension")
    p = env.plan({"op": "newFolder", "dest": {"rootId": 1, "rel": ""}, "name": "trips"})
    assert p["items"][0]["status"] == "renamed" and p["items"][0]["dst"] == env.path("trips (2)") and p["title"] == "New folder \u201ctrips (2)\u201d"
    os.mkdir(env.path("Trips (2)"))                                             # taken between the preview and the click
    env.apply(p)
    assert os.path.isdir(env.path("trips (3)"))
    assert call(env, "createFolder", 1, None, "notes")["name"] == "notes (2)"
    assert call(env, "createFolder", 1, "", "v1.2")["name"] == "v1.2"
    assert call(env, "createFolder", 1, "", "v1.2")["name"] == "v1.2 (2)"
    assert not [n for n in os.listdir(env.root) if ".sift-" in n]


def test_undo_never_removes_a_folder_in_use_or_of_somebody_else(env):
    env.add("a.txt", "a")
    r = call(env, "createFolder", 1, "", "New")
    with open(env.path("New/mine.txt"), "w") as f:
        f.write("mine")
    p = env.plan({"op": "undo", "batchId": r["batchId"]})
    assert p["items"][0]["status"] == "skip" and p["items"][0]["reason"] == "not empty" and p["totals"]["count"] == 0
    assert os.path.exists(env.path("New/mine.txt")) and env.org.batches()[0]["canUndo"] is True
    os.remove(env.path("New/mine.txt"))
    p = env.plan({"op": "undo", "batchId": r["batchId"]})
    assert p["totals"]["count"] == 1
    with open(env.path("New/late.txt"), "w") as f:                              # filled between the preview and the click
        f.write("late")
    env.apply(p)
    assert os.path.exists(env.path("New/late.txt"))
    os.remove(env.path("New/late.txt"))
    os.rmdir(env.path("New"))
    os.mkdir(env.path("other"))                                                 # another folder takes the name
    os.rename(env.path("other"), env.path("New"))
    assert env.plan({"op": "undo", "batchId": r["batchId"]})["items"][0]["reason"] == "changed since"


def test_undo_right_when_a_batch_says_it_is_done(env, monkeypatch):
    """The batch event comes a moment before the batch's thread ends: Undo in that moment waits instead of being refused."""
    a, b = env.add("a.txt", "a"), env.add("b.txt", "b")
    nxt = env.plan({"op": "rename", "items": [{"id": b, "newName": "b2.txt"}]})
    said = threading.Event()
    publish = env.state.bus.publish

    def slow(type_, data):
        publish(type_, data)
        if type_ == "batch" and data["state"] != "applying" and not said.is_set():
            said.set()
            time.sleep(0.3)

    monkeypatch.setattr(env.state.bus, "publish", slow)
    p = env.plan({"op": "move", "ids": [a], "dest": {"rootId": 1, "rel": "x"}})
    bid = env.org.apply(p["planId"], p["planHash"])
    assert said.wait(10) and env.org.is_running(bid)
    assert env.org.plan({"op": "undo", "batchId": bid})["totals"]["count"] == 1
    env.apply(nxt)
    assert listing(env.root) == ["b2.txt", "x/a.txt"]


def test_changes_asked_for_at_the_same_moment(env, monkeypatch):
    """A double click: one change starts, the others are refused and leave nothing behind."""
    real, gate = ex_mod.Executor._run_op, threading.Event()

    def held(self, o):
        gate.wait(10)
        return real(self, o)

    monkeypatch.setattr(ex_mod.Executor, "_run_op", held)

    def together(*calls):
        start, ok, refused = threading.Barrier(len(calls)), [], []

        def one(fn):
            start.wait(10)
            try:
                ok.append(fn())
            except SiftError as e:
                refused.append(e)
                if len(refused) == len(calls) - 1:
                    gate.set()

        gate.clear()
        ts = [threading.Thread(target=one, args=(fn,)) for fn in calls]
        for t in ts:
            t.start()
        for t in ts:
            t.join(20)
        assert len(ok) == 1 and len(refused) == len(calls) - 1
        return ok[0], refused

    make = lambda: call(env, "createFolder", 1, "", "X")  # noqa: E731
    r, refused = together(make, make, make)
    assert r["name"] == "X" and [n for n in os.listdir(env.root)] == ["X"] and len(env.org.batches()) == 1
    assert all(e.code == "E_CONFLICT" and e.details["reason"] == "batch_running" for e in refused)
    p = env.plan({"op": "newFolder", "dest": {"rootId": 1, "rel": ""}, "name": "Y"})
    bid, refused = together(*[lambda: env.org.apply(p["planId"], p["planHash"])] * 2)          # the same preview twice
    env.org.wait(bid)
    assert refused[0].code in ("E_CONFLICT", "E_PLAN_STALE")
    assert sorted(os.listdir(env.root)) == ["X", "Y"] and len(env.org.batches()) == 2


def test_new_folder_refusals(env, tmp_path):
    env.add("a.txt", "a")
    os.symlink(str(tmp_path), env.path("link"))
    for rel, name, c in [("", "...", "E_BAD_REQUEST"), ("", "", "E_BAD_REQUEST"), ("", None, "E_BAD_REQUEST"), ("..", "x", "E_BAD_REQUEST"),
                         ("nope", "x", "E_NOT_FOUND"), ("a.txt", "x", "E_NOT_FOUND"), ("link", "x", "E_BAD_REQUEST")]:
        with pytest.raises(SiftError) as e:
            call(env, "createFolder", 1, rel, name)
        assert code(e) == c, (rel, name)
    with pytest.raises(SiftError):
        env.plan({"op": "newFolder", "dest": {"path": "/tmp"}, "name": "x"})
    assert sorted(os.listdir(env.root)) == ["a.txt", "link"]


# ------------------------------------------------------------------ suggested destinations
def test_suggest_destinations_from_where_similar_files_are(env):
    for i in range(6):
        env.add(f"Docs/Taxes/2024-{i}.pdf", str(i))
        env.add(f"Pictures/p{i}.jpg", str(i), kind="image")
        env.add(f"code/app/doc{i}.pdf", str(i))
    env.projects = [{"root": "code/app", "name": "app", "kind": "node"}]
    new = env.add("Downloads/new.pdf", "n")
    env.add("Downloads/other.pdf", "o")
    ids = env.state.writer.run(lambda c: [r["id"] for r in c.execute("SELECT id FROM files WHERE folder LIKE '%Taxes'")])
    env.tag([*ids, new], ["Taxes"])
    out = call(env, "suggestDestinations", [new])
    assert [d["rel"] for d in out] == ["Docs/Taxes"]
    assert (out[0]["why"], out[0]["reason"], out[0]["name"], out[0]["files"]) == ("tag", "6 files tagged \u201cTaxes\u201d here", "Taxes", 6)
    p, _ = env.run({"op": "move", "ids": [new], "dest": {k: out[0][k] for k in ("rootId", "rel")}})
    assert os.path.exists(env.path("Docs/Taxes/new.pdf"))
    assert call(env, "suggestDestinations", []) == [] and call(env, "suggestDestinations", [999]) == []
    with pytest.raises(SiftError):
        call(env, "suggestDestinations", ["1"])


# ------------------------------------------------------------------ auto-sort rules
def test_rules_setting_is_validated(shared):
    assert folders.KIND_GROUPS == tuple(shared["filetypes"]["groups"])
    assert settings_mod.validate({"organize.rules": [rule()]})
    for bad in ([{}], [rule(), rule()], [rule(rel="")], [rule(match={"kinds": ["x"]})], None):
        with pytest.raises(SiftError):
            settings_mod.validate({"organize.rules": bad})


def test_sort_only_plans_then_moves_and_undoes(env):
    a = env.add("Downloads/a.jpg", "a", kind="image", mtime=OLD)
    b = env.add("Downloads/x/a.jpg", "b", kind="image", mtime=NEW)
    env.add("Pictures/A.jpg", "already", kind="image")
    env.add("Pictures/Rome/r.jpg", "kept where the user put it", kind="image")
    env.add("Downloads/t.txt", "t")
    start, hashes = listing(env.root), tree_hashes(env.root)
    env.state.settings.v["organize.rules"] = [rule("photos"), rule("off", {"kinds": ["documents"]}, "Docs", enabled=False)]
    p = env.plan({"op": "sort"})
    assert listing(env.root) == start                                           # nothing moves before the preview is applied
    assert (p["op"], p["title"], p["totals"]["count"], p["warnings"]) == ("sort", "Sort 2 files", 2, [])
    assert {(i["id"], i["kind"], i["rule"]) for i in p["items"]} == {(a, "move", "photos"), (b, "move", "photos")}
    batch = env.apply(p)
    assert listing(os.path.join(env.root, "Pictures")) == ["A.jpg", "Rome/r.jpg", "a (2).jpg", "a (3).jpg"]
    assert env.plan({"op": "sort"})["totals"]["count"] == 0                      # sorted: a second run changes nothing
    env.run({"op": "undo", "batchId": batch["id"]})
    assert listing(env.root) == start and tree_hashes(env.root) == hashes
    assert env.plan({"op": "sort", "ruleIds": ["off"]})["totals"]["count"] == 1 and env.plan({"op": "sort", "ruleIds": []})["items"] == []


def test_sort_by_tag_age_year_and_first_rule(env):
    a = env.add("in/a.txt", "a", mtime=OLD)
    b = env.add("in/b.txt", "b", mtime=env.org.clock())
    c = env.add("in/c.txt", "c", mtime=OLD)
    env.tag([a, b], ["Work"])
    rules = [rule("tag", {"tags": ["work"], "olderThanDays": 30}, "Archive/Work"),
             rule("old", {"olderThanDays": 30}, "Archive", template="{yyyy}/{mm}")]
    p, batch = env.run({"op": "sort", "rules": rules})
    assert {i["id"]: i["rule"] for i in p["items"]} == {a: "tag", c: "old"}
    assert listing(env.root) == ["Archive/2020/09/c.txt", "Archive/Work/a.txt", "in/b.txt"]
    env.run({"op": "undo", "batchId": batch["id"]})
    assert listing(env.root) == ["in/a.txt", "in/b.txt", "in/c.txt"] and not os.path.exists(env.path("Archive"))


def test_sort_leaves_code_projects_and_private_files_alone(env):
    env.projects = [{"root": "code/app", "name": "App", "kind": "node"}]
    logo = env.add("code/app/img/logo.png", "l", kind="image")
    env.add("code/app/src/x.py", "x", kind="code")
    env.add("secret.png", "s", kind="image", sensitivity=1)
    loose = env.add("code/shot.png", "o", kind="image")
    p = env.plan({"op": "sort", "rules": [rule(match={"kinds": ["photos", "code"]})]})
    assert [i["id"] for i in p["items"]] == [loose]
    p = env.plan({"op": "sort", "rules": [rule(match={"project": "app"}, rel="App files")]})
    assert [i["id"] for i in p["items"]] == [logo]                               # the project's code stays with it
    env.projects = None                                                         # never scanned: Sift can't tell the projects
    p = env.plan({"op": "sort", "rules": [rule()]})
    assert p["items"] == [] and [w["code"] for w in p["warnings"]] == ["sort_not_ready"]


def test_sort_limits_and_missing_folders(env, monkeypatch, tmp_path):
    for i in range(5):
        env.add(f"in/{i}.png", str(i), kind="image")
    const = env.org.const
    monkeypatch.setattr(env.org, "const", lambda k, d=None: 3 if k == "limits.organizeMaxOps" else const(k, d))
    p = env.plan({"op": "sort", "rules": [rule()]})
    assert p["totals"]["count"] == 3 and [(w["code"], w["count"]) for w in p["warnings"]] == [("sort_more", 2)]
    gone = {**rule(), "dest": {"rootId": 7, "rel": "x"}}
    os.symlink(str(tmp_path), env.path("link"))
    p = env.plan({"op": "sort", "rules": [gone, rule("l", rel="link/x")]})
    assert p["items"] == [] and [(w["code"], w["count"]) for w in p["warnings"]] == [("sort_folder_gone", 2)]
    for bad in ({"rules": [{}]}, {"rules": "x"}, {"rules": [rule(), rule()]}, {"ruleIds": "r1"}):
        with pytest.raises(SiftError) as e:
            env.plan({"op": "sort", **bad})
        assert code(e) == "E_BAD_REQUEST"
