"""Undo (§11.8), dedupe (§11.4), history (listBatches, prune), recoverBatch leave."""
from __future__ import annotations

import os
import time

import pytest

from org_helpers import listing, tree_hashes
from sift.db import repo
from sift.organize import fsops
from sift.words import say
from sift.errors import SiftError


def test_trash_then_undo_restores_file_and_row_with_tags(env):
    a = env.add("Taxes/scan.pdf", "pdf bytes", kind="pdf")
    env.tag([a], ["taxes-2024"])
    env.state.writer.run(lambda c: c.execute("UPDATE doc_text SET content = 'hello kestrel' WHERE file_id = ?", (a,)))
    _, b = env.run({"op": "trash", "ids": [a]})
    assert env.row(a)["status"] == "trashed"
    u, ub = env.run({"op": "undo", "batchId": b["id"]})
    assert u["title"] == say("Undo \u201cMove 1 file to Trash\u201d")
    assert [i["kind"] for i in u["items"]] == ["restore"] and u["items"][0]["displaySrc"] == say("Trash")
    assert ub["state"] == "done" and listing(env.root) == ["Taxes/scan.pdf"] and listing(str(env.trash_dir)) == []
    r = env.row(a)
    assert (r["status"], r["rel_path"], r["path"]) == ("ok", "Taxes/scan.pdf", env.path("Taxes/scan.pdf"))
    assert env.tags(a) == ["taxes-2024"]
    doc = env.state.writer.run(lambda c: c.execute("SELECT content FROM doc_text WHERE file_id = ?", (a,)).fetchone())
    assert doc["content"] == "hello kestrel"
    assert env.org.journal.batch(b["id"])["state"] == "undone"
    assert env.ops(b["id"])[0]["state"] == "undone"
    hist = {x["id"]: x for x in env.org.batches()}
    assert hist[b["id"]]["undoneBy"] == ub["id"] and not hist[b["id"]]["canUndo"]
    assert hist[ub["id"]]["undoOf"] == b["id"] and hist[ub["id"]]["canUndo"]
    with pytest.raises(SiftError):
        env.plan({"op": "undo", "batchId": b["id"]})


def test_redo_is_an_undo_of_the_undo(env):
    a = env.add("a.txt", "a")
    _, b = env.run({"op": "trash", "ids": [a]})
    _, ub = env.run({"op": "undo", "batchId": b["id"]})
    r, rb = env.run({"op": "undo", "batchId": ub["id"]})
    assert [i["kind"] for i in r["items"]] == ["trash"] and rb["state"] == "done"
    assert listing(env.root) == [] and env.row(a)["status"] == "trashed"


def test_undo_restore_suffixes_when_the_original_name_is_taken(env):
    a = env.add("a.txt", "mine")
    _, b = env.run({"op": "trash", "ids": [a]})
    with open(env.path("a.txt"), "w") as f:
        f.write("new one")
    u, ub = env.run({"op": "undo", "batchId": b["id"]})
    assert u["items"][0]["status"] == "renamed"
    assert open(env.path("a.txt")).read() == "new one" and open(env.path("a (2).txt")).read() == "mine"
    assert env.row(a)["rel_path"] == "a (2).txt"


def test_undo_skips_a_file_replaced_at_result_path(env):
    a, c = env.add("a.txt", "aaa"), env.add("c.txt", "ccc")
    _, b = env.run({"op": "rename", "items": [{"id": a, "newName": "b.txt"}, {"id": c, "newName": "d.txt"}]})
    tmp = env.path(".swap")
    with open(tmp, "w") as f:
        f.write("zzz")                                  # same size, different file (new inode)
    os.replace(tmp, env.path("b.txt"))
    u = env.plan({"op": "undo", "batchId": b["id"]})
    by = {os.path.basename(i["src"]): i for i in u["items"]}
    assert by["b.txt"]["status"] == "skip" and by["b.txt"]["note"] == "changed since, will not be undone"
    assert by["d.txt"]["status"] == "ok"
    assert [i["seq"] for i in u["items"]] == [1, 2] and u["items"][0]["src"] == env.path("d.txt")  # reverse order
    ub = env.apply(u)
    assert ub["state"] == "partial"
    assert sorted(listing(env.root)) == ["b.txt", "c.txt"] and open(env.path("b.txt")).read() == "zzz"


def test_undo_when_the_trash_item_is_gone_purges_the_row(env):
    a = env.add("a.txt", "a")
    _, b = env.run({"op": "trash", "ids": [a]})
    os.unlink(os.path.join(str(env.trash_dir), "a.txt"))   # the user emptied the Trash
    u = env.plan({"op": "undo", "batchId": b["id"]})
    assert u["items"][0]["reason"] == say("no longer in the Trash") and u["totals"]["count"] == 0
    assert env.row(a) is None


def _dupes(env):
    h = "c" * 64
    k = env.add("Documents/a.pdf", "same bytes", content_hash=h, mtime=1_700_000_000)
    d1 = env.add("Downloads/a.pdf", "same bytes", content_hash=h, mtime=1_700_100_000)
    d2 = env.add("Desktop/a copy.pdf", "same bytes", content_hash=h, mtime=1_600_000_000)
    return k, d1, d2


def test_dedupe_keep_one_unions_tags_and_star_and_undo_keeps_union(env):
    k, d1, d2 = _dupes(env)
    env.tag([d1], ["home", "work"])
    env.state.writer.run(lambda c: c.execute("UPDATE files SET favorite = 1 WHERE id = ?", (d1,)))
    p = env.plan({"op": "dedupe", "keepId": k})
    assert p["op"] == "dedupe" and p["title"] == say("Move 2 duplicates to Trash")
    notes = {i["id"]: i.get("note") for i in p["items"]}
    assert notes == {d1: "tags home, work and \u2606 move to the kept file", d2: None}
    before = tree_hashes(env.root)
    b = env.apply(p)
    assert b["state"] == "done"
    assert listing(env.root) == ["Documents/a.pdf"]
    assert tree_hashes(env.root, str(env.trash_dir)) == before
    assert env.tags(k) == ["home", "work"] and env.row(k)["favorite"] == 1
    _, ub = env.run({"op": "undo", "batchId": b["id"]})
    assert ub["state"] == "done" and len(listing(env.root)) == 3
    assert env.tags(d1) == ["home", "work"] and env.tags(d2) == []
    assert env.tags(k) == ["home", "work"] and env.row(k)["favorite"] == 1


def test_dedupe_rehashes_before_trashing(env):
    k, d1, d2 = _dupes(env)
    p = env.plan({"op": "dedupe", "keepId": k})
    st = os.stat(env.path("Downloads/a.pdf"))
    with open(env.path("Downloads/a.pdf"), "r+b") as f:  # same size and mtime, different bytes
        f.write(b"SAME")
    os.utime(env.path("Downloads/a.pdf"), (st.st_atime, st.st_mtime))
    b = env.apply(p)
    states = {o["file_id"]: (o["state"], o["error"]) for o in env.ops(b["id"])}
    assert states[d1] == ("skipped", "E_FILE_CHANGED") and states[d2][0] == "done"
    assert os.path.exists(env.path("Downloads/a.pdf"))


def test_dedupe_skips_all_when_the_kept_file_is_missing(env):
    k, d1, d2 = _dupes(env)
    p = env.plan({"op": "dedupe", "keepId": k})
    os.rename(env.path("Documents/a.pdf"), env.path("Documents/moved.pdf"))
    b = env.apply(p)
    assert b["counts"]["done"] == 0 and len(listing(env.root)) == 3


def test_dedupe_never_trashes_the_same_physical_file(env):
    h = "d" * 64
    k = env.add("a.txt", "z", content_hash=h)
    os.link(env.path("a.txt"), env.path("hard.txt"))
    st = os.lstat(env.path("hard.txt"))
    hl = env.state.writer.run(lambda c: __import__("sift.db.repo", fromlist=["x"]).upsert_file(c, {
        "root_id": 1, "rel_path": "hard.txt", "path": env.path("hard.txt"), "name": "hard.txt", "kind": "text",
        "size": 1, "mtime": st.st_mtime, "inode": st.st_ino, "content_hash": h}))
    p = env.plan({"op": "dedupe", "keepId": k})
    assert p["items"] == [] and hl


@pytest.mark.parametrize("strategy,keep", [("oldest", "Desktop/a copy.pdf"), ("newest", "Downloads/a.pdf"),
                                           ("notDownloads", "Desktop/a copy.pdf")])
def test_dedupe_strategies(env, strategy, keep):
    _dupes(env)
    h2 = "e" * 64
    env.add("Downloads/x.bin", "xx", content_hash=h2, mtime=1_500_000_000)
    env.add("Music/x.bin", "xx", content_hash=h2, mtime=1_700_000_000)
    p = env.plan({"op": "dedupe", "strategy": strategy})
    kept = {os.path.relpath(p_, env.root) for p_ in [i["src"] for i in p["items"]]}
    assert keep not in kept and len(p["items"]) == 3
    if strategy == "notDownloads":
        assert "Downloads/x.bin" in kept and "Music/x.bin" not in kept


def test_list_batches_shape_and_limit(env):
    a = env.add("a.txt", "a")
    _, b = env.run({"op": "rename", "items": [{"id": a, "newName": "b.txt"}]})
    out = env.org.batches(10)
    assert out[0] == {"id": b["id"], "op": "rename", "state": "done", "title": "Rename 1 file",
                      "createdAt": b["created_at"], "appliedAt": b["applied_at"],
                      "counts": {"total": 1, "done": 1, "skipped": 0, "failed": 0}, "undoOf": None,
                      "undoneBy": None, "canUndo": True}
    assert len(b["id"]) == 26


def test_prune_drops_old_batches_and_their_trashed_rows(env):
    a, c = env.add("a.txt", "a"), env.add("c.txt", "c")
    _, b1 = env.run({"op": "trash", "ids": [a]})
    _, u1 = env.run({"op": "undo", "batchId": b1["id"]})
    _, b2 = env.run({"op": "trash", "ids": [c]})
    env.org.journal.set_batch(b1["id"], created_at=time.time() - 100 * 86400)
    env.org.journal.set_batch(b2["id"], created_at=time.time() - 100 * 86400)
    ids = env.org.prune(time.time() - 90 * 86400)
    env.state.writer.flush()
    assert set(ids) == {b1["id"], b2["id"]}
    assert env.org.journal.batch(u1["id"])["undo_of"] is None       # ON DELETE SET NULL
    assert env.row(c) is None and env.row(a)["status"] == "ok"      # trashed row purged; restored row kept
    assert listing(str(env.trash_dir)) == ["c.txt"]                 # files untouched


def test_recover_leave_and_errors(env):
    a = env.add("a.txt", "a")
    _, b = env.run({"op": "rename", "items": [{"id": a, "newName": "b.txt"}]})
    with pytest.raises(SiftError) as ei:
        env.org.recover(b["id"], "finish")
    assert ei.value.code == "E_BAD_REQUEST"
    with pytest.raises(SiftError):
        env.org.recover(b["id"], "explode")
    with pytest.raises(SiftError) as ei:
        env.org.recover("01NOSUCHBATCH0000000000000", "leave")
    assert ei.value.code == "E_NOT_FOUND"
    plan = env.org.recover(b["id"], "undo")
    assert plan["op"] == "undo"


def test_undo_restores_both_names_after_a_rename_onto_a_name_of_the_same_batch(env):
    a, c = env.add("report.pdf", "A"), env.add("report (2).pdf", "B")
    p, b = env.run({"op": "rename", "items": [{"id": a, "newName": "report old.pdf"}, {"id": c, "newName": "report.pdf"}]})
    assert [os.path.basename(i["dst"]) for i in p["items"]] == ["report old.pdf", "report (3).pdf"]
    assert listing(env.root) == ["report (3).pdf", "report old.pdf"]        # what the preview said
    env.run({"op": "undo", "batchId": b["id"]})
    assert open(env.path("report.pdf")).read() == "A" and open(env.path("report (2).pdf")).read() == "B"
    assert listing(env.root) == ["report (2).pdf", "report.pdf"]


def test_undo_updates_the_index_when_the_folder_is_spelled_otherwise(env):
    """A rule or a move that says "docs" for the folder "Docs": the scan writes the row as the disk spells it."""
    if fsops.is_case_sensitive(env.root):
        pytest.skip("two different folders here")
    os.makedirs(env.path("Docs"))
    a, c = env.add("In/a.txt", "a"), env.add("In/c.txt", "c")
    _, b = env.run({"op": "move", "ids": [a, c], "dest": {"rootId": 1, "rel": "docs"}})
    env.state.writer.run(lambda cn: [repo.move_file_row(cn, i, 1, f"Docs/{n}", env.path(f"Docs/{n}")) for i, n in ((a, "a.txt"), (c, "c.txt"))])
    _, ub = env.run({"op": "undo", "batchId": b["id"]})
    assert ub["state"] == "done" and listing(env.root) == ["In/a.txt", "In/c.txt"]
    assert [env.row(i)["rel_path"] for i in (a, c)] == ["In/a.txt", "In/c.txt"]
    _, rb = env.run({"op": "undo", "batchId": ub["id"]})                 # redo: the names in Docs are free again
    assert rb["state"] == "done" and sorted(os.listdir(env.path("Docs"))) == ["a.txt", "c.txt"]
