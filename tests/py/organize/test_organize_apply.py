"""Apply (§11.6 apply steps, §11.7): journal first, preflight, final name at execution, EXCL, index rows,
case-only two-step, trash keeps the row, outside-root moves, events, batch_running."""
from __future__ import annotations

import os
import threading
import time

import pytest

from engine_helper import WINDOWS
from org_helpers import listing, sha, tree_hashes
from sift.db import repo
from sift.search import userdata
from sift.words import say
from sift.errors import SiftError
from sift.organize import executor as ex_mod
from sift.organize import fsops


def test_rename_applies_and_moves_the_row(env):
    a = env.add("IMG_0001.txt", "hello")
    env.tag([a], ["home"])
    p, b = env.run({"op": "rename", "items": [{"id": a, "newName": "Router sticker.txt"}]})
    assert b["state"] == "done" and b["counts"] == {"total": 1, "done": 1, "skipped": 0, "failed": 0}
    assert listing(env.root) == ["Router sticker.txt"]
    r = env.row(a)
    assert (r["path"], r["rel_path"], r["name"], r["status"]) == (env.path("Router sticker.txt"),
                                                                   "Router sticker.txt", "Router sticker.txt", "ok")
    assert env.tags(a) == ["home"]
    doc = env.state.writer.run(lambda c: c.execute("SELECT name FROM doc_text WHERE file_id = ?", (a,)).fetchone())
    assert "Router" in doc["name"]
    op = env.ops(b["id"])[0]
    assert op["state"] == "done" and op["result_path"] == env.path("Router sticker.txt")
    assert op["post"]["inode"] == op["pre"]["inode"] and op["post"]["size"] == 5
    assert env.state.bus.of("batch")[-1] == {"batchId": b["id"], "state": "done", "done": 1, "total": 1, "failed": 0}
    assert env.state.bus.of("library")[-1]["ids"] == [a]


def test_journal_is_written_before_any_file_is_touched(env, monkeypatch):
    a = env.add("a.txt", "a")
    seen = {}
    real = fsops.rename_excl

    def spy(src, dst):
        bid = env.org._running
        ops = env.org.journal.ops(bid)
        seen["batch"] = env.org.journal.batch(bid)["state"]
        seen["op"] = (ops[0]["state"], ops[0]["result_path"])
        return real(src, dst)

    monkeypatch.setattr(fsops, "rename_excl", spy)
    env.run({"op": "rename", "items": [{"id": a, "newName": "b.txt"}]})
    assert seen == {"batch": "applying", "op": ("intent", env.path("b.txt"))}


def test_preflight_skips_a_changed_file(env):
    a = env.add("a.txt", "a")
    p = env.plan({"op": "rename", "items": [{"id": a, "newName": "b.txt"}]})
    with open(env.path("a.txt"), "ab") as f:
        f.write(b"more")
    b = env.apply(p)
    assert b["state"] == "partial" and b["counts"]["skipped"] == 1
    assert env.ops(b["id"])[0]["error"] == "E_FILE_CHANGED"
    assert listing(env.root) == ["a.txt"]


def test_final_name_is_decided_at_execution(env):
    a = env.add("a.txt", "mine")
    p = env.plan({"op": "rename", "items": [{"id": a, "newName": "x.txt"}]})
    with open(env.path("x.txt"), "w") as f:              # appears between preview and apply
        f.write("theirs")
    b = env.apply(p)
    assert b["state"] == "done"
    assert open(env.path("x.txt")).read() == "theirs"
    assert open(env.path("x (2).txt")).read() == "mine"
    assert env.ops(b["id"])[0]["result_path"] == env.path("x (2).txt")


def test_rename_excl_never_overwrites(env, monkeypatch, tmp_path):
    src, dst = tmp_path / "s", tmp_path / "d"
    src.write_text("s")
    dst.write_text("d")
    with pytest.raises(FileExistsError):
        fsops.rename_excl(str(src), str(dst))
    assert dst.read_text() == "d" and src.read_text() == "s"
    # the executor's listing misses the existing name (a race): EEXIST makes it pick the next suffix
    a = env.add("a.txt", "mine")
    p = env.plan({"op": "rename", "items": [{"id": a, "newName": "x.txt"}]})
    with open(env.path("x.txt"), "w") as f:
        f.write("theirs")
    monkeypatch.setattr(fsops, "list_keys", lambda folder, keyf: set())
    monkeypatch.setattr(env.org, "names_in_folder", lambda folder: [])
    b = env.apply(p)
    assert b["state"] == "done" and open(env.path("x.txt")).read() == "theirs"
    assert open(env.path("x (2).txt")).read() == "mine"


def test_case_only_rename_goes_through_a_temp_name(env, monkeypatch):
    a = env.add("photo.jpg", "p")
    calls = []
    real = fsops.rename_excl
    monkeypatch.setattr(fsops, "rename_excl", lambda s, d: (calls.append((os.path.basename(s), os.path.basename(d))),
                                                            real(s, d))[1])
    p, b = env.run({"op": "rename", "items": [{"id": a, "newName": "Photo.jpg"}]})
    assert b["state"] == "done" and os.listdir(env.root) == ["Photo.jpg"]
    tmp = ".photo.jpg.sift-0001"
    assert calls == [("photo.jpg", tmp), (tmp, "Photo.jpg")]
    assert env.ops(b["id"])[0]["temp_path"] == env.path(tmp)
    assert env.row(a)["name"] == "Photo.jpg"


def test_move_with_template_and_undo_removes_created_folders(env):
    a = env.add("a.jpg", "a", kind="image", taken_at=1709460000.0)
    b_ = env.add("b.jpg", "b", kind="image", taken_at=1717200000.0)  # 2024-06-01
    p, b = env.run({"op": "move", "ids": [a, b_], "dest": {"rootId": 1, "rel": "Sorted"}, "template": "{yyyy}/{mm}"})
    assert b["state"] == "done"
    assert listing(env.root) == ["Sorted/2024/03/a.jpg", "Sorted/2024/06/b.jpg"]
    assert env.row(a)["rel_path"] == "Sorted/2024/03/a.jpg" and env.row(a)["folder"] == env.path("Sorted/2024/03")
    assert oct(os.stat(env.path("Sorted")).st_mode & 0o777) == ("0o777" if WINDOWS else "0o755")
    kinds = [o["kind"] for o in env.ops(b["id"])]
    assert kinds.count("mkdir") == 4 and b["counts"]["total"] == 2
    u, ub = env.run({"op": "undo", "batchId": b["id"]})
    assert ub["state"] == "done" and listing(env.root) == ["a.jpg", "b.jpg"]
    assert not os.path.exists(env.path("Sorted"))
    assert env.row(a)["rel_path"] == "a.jpg"


def test_move_to_another_root(env, tmp_path):
    other = tmp_path / "other"
    other.mkdir()
    env.add_root(str(other), 2, "Other")
    a = env.add("a.txt", "a")
    env.run({"op": "move", "ids": [a], "dest": {"rootId": 2, "rel": ""}})
    r = env.row(a)
    assert (r["root_id"], r["rel_path"], r["path"]) == (2, "a.txt", os.path.join(os.path.realpath(other), "a.txt"))


def test_move_outside_every_root_keeps_user_data_in_import_pending(env, tmp_path):
    outside = tmp_path / "outside"
    outside.mkdir()
    a = env.add("a.txt", "a", quick_hash="q" * 32)
    plain = env.add("plain.txt", "p")
    env.tag([a], ["taxes-2024"])
    env.state.writer.run(lambda c: c.execute("UPDATE files SET favorite = 1 WHERE id = ?", (a,)))
    p, b = env.run({"op": "move", "ids": [a, plain], "dest": {"path": str(outside)}})
    assert [w["code"] for w in p["warnings"]] == ["outside_root"]
    assert b["state"] == "done" and env.row(a) is None and env.row(plain) is None
    pend = env.setting("import.pending")
    assert len(pend) == 1
    e = pend[0]
    assert e["origin"] == "organize" and e["tags"] == ["taxes-2024"] and e["favorite"] is True
    assert e["path"] == os.path.join(os.path.realpath(outside), "a.txt") and e["quickHash"] == "q" * 32


def test_trash_keeps_the_row_and_hides_it(env):
    a = env.add("dir/a.txt", "a")
    env.tag([a], ["home"])
    p, b = env.run({"op": "trash", "ids": [a]})
    assert p["title"] == say("Move 1 file to Trash") and p["items"][0]["dst"] is None
    assert b["state"] == "done" and listing(str(env.trash_dir)) == ["a.txt"]
    r = env.row(a)
    assert r["status"] == "trashed" and r["rel_path"] == f"_Sift Trash/{b['id']}/dir/a.txt"
    assert r["path"] == os.path.join(str(env.trash_dir), "a.txt")
    assert env.ops(b["id"])[0]["result_path"] == r["path"]
    assert env.tags(a) == ["home"]


def test_trash_failure_leaves_the_file(env):
    a = env.add("a.txt", "a")
    env.org.trash.fail = {"a.txt"}
    p, b = env.run({"op": "trash", "ids": [a]})
    assert b["state"] == "failed" and env.ops(b["id"])[0]["state"] == "failed"
    assert os.path.exists(env.path("a.txt")) and env.row(a)["status"] == "ok"


def test_second_apply_while_running_is_refused(env, monkeypatch):
    a, c = env.add("a.txt", "a"), env.add("c.txt", "c")
    gate = threading.Event()
    real = ex_mod.Executor._run_op

    def slow(self, o):
        gate.wait(5)
        return real(self, o)

    monkeypatch.setattr(ex_mod.Executor, "_run_op", slow)
    p1 = env.plan({"op": "rename", "items": [{"id": a, "newName": "a2.txt"}]})
    p2 = env.plan({"op": "rename", "items": [{"id": c, "newName": "c2.txt"}]})
    bid = env.org.apply(p1["planId"], p1["planHash"])
    with pytest.raises(SiftError) as ei:
        env.org.apply(p2["planId"], p2["planHash"])
    assert ei.value.code == "E_CONFLICT" and ei.value.details["reason"] == "batch_running"
    assert any(b["id"] == bid and not b["canUndo"] for b in env.org.batches())
    gate.set()
    env.org.wait(bid)
    env.apply(p2)
    assert listing(env.root) == ["a2.txt", "c2.txt"]


def test_no_file_lost_over_a_mixed_batch(env):
    ids = [env.add(f"f{i}.txt", f"content {i}") for i in range(6)]
    before = tree_hashes(env.root)
    env.run({"op": "move", "ids": ids[:3], "dest": {"rootId": 1, "rel": "sub"}})
    env.run({"op": "trash", "ids": ids[3:5]})
    env.run({"op": "rename", "items": [{"id": ids[5], "newName": "f0.txt"}]})
    assert tree_hashes(env.root, str(env.trash_dir)) == before
    assert sorted(listing(env.root)) == ["f0.txt", "sub/f0.txt", "sub/f1.txt", "sub/f2.txt"]


def _gone(env, rel, content, **data):
    """A file the last scan did not find any more: its row waits as 'missing'."""
    fid = env.add(rel, content, quick_hash=fsops.quick_hash_bytes(content.encode()))
    if data.get("tags"):
        env.tag([fid], data["tags"])
    os.unlink(env.path(rel))
    env.state.writer.run(lambda c: repo.mark_missing(c, [fid], time.time()))
    return fid


@pytest.mark.parametrize("op", ["rename", "move", "restore"])
def test_a_file_that_takes_the_name_of_a_gone_file_keeps_its_own_row(env, op):
    a = env.add("In/report.pdf" if op != "rename" else "Docs/draft.pdf", "mine")
    env.tag([a], ["mine"])
    env.state.writer.run(lambda c: repo.set_favorite(c, [a], True))
    if op == "restore":
        _, b = env.run({"op": "trash", "ids": [a]})
        # the old name belongs to a file that came and went meanwhile
        gone = _gone(env, "In/report.pdf", "other content", tags=["old"])
        req, want = {"op": "undo", "batchId": b["id"]}, "In/report.pdf"
    else:
        gone = _gone(env, "Docs/report.pdf", "other content", tags=["old"])
        want = "Docs/report.pdf"
        req = {"op": "move", "ids": [a], "dest": {"rootId": 1, "rel": "Docs"}} if op == "move" else \
            {"op": "rename", "items": [{"id": a, "newName": "report.pdf"}]}
    p, b = env.run(req)
    assert p["items"][0]["status"] == "ok" and b["state"] == "done"
    assert listing(env.root) == [want]
    r = env.row(a)
    assert (r["rel_path"], r["status"], r["favorite"], env.tags(a)) == (want, "ok", 1, ["mine"])
    assert env.row(gone) is None
    # what the user had said about the gone file waits for that file (by its content), never for this name
    pend = env.setting("import.pending")
    assert [(e["tags"], e["quickHash"], e.get("path"), e.get("relPath")) for e in pend] == \
        [(["old"], fsops.quick_hash_bytes(b"other content"), None, None)]
    assert env.state.writer.run(lambda c: userdata.retry_pending_in(c, time.time())) == (0, 1)
    assert env.tags(a) == ["mine"]
    back = env.add("Elsewhere/again.pdf", "other content", quick_hash=fsops.quick_hash_bytes(b"other content"))
    assert env.state.writer.run(lambda c: userdata.retry_pending_in(c, time.time())) == (1, 0)
    assert env.tags(back) == ["old"] and env.tags(a) == ["mine"]


def test_undo_gives_the_name_back_after_another_file_came_and_went(env):
    a = env.add("In/invoice.pdf", "1")
    _, b = env.run({"op": "move", "ids": [a], "dest": {"rootId": 1, "rel": "Docs"}})
    _gone(env, "In/invoice.pdf", "22")
    u, ub = env.run({"op": "undo", "batchId": b["id"]})
    assert ub["state"] == "done" and listing(env.root) == ["In/invoice.pdf"]
    assert (env.row(a)["rel_path"], env.row(a)["status"]) == ("In/invoice.pdf", "ok")
