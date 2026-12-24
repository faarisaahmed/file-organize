"""Reconcile (§7.6): add / modify / delete / move, offline volume, dataless, mass-missing guard, volume change,
acceptMissing, exclusion changes, partial (FSEvents) passes."""
from __future__ import annotations

from engine_helper import own
import os
import shutil
import time
from types import SimpleNamespace

import pytest

import pipeline_fakes as F
from pl_helpers import FakeVolumes, add_and_scan, drain, make_pipeline, q, q1, write
from sift import fsutil
from sift.db import repo
from sift.pipeline import reconcile
from sift.stages.hash import STAGE as HASH
from pl_helpers import pstate, lib  # noqa: F401 (fixtures)


def stages():
    return {"meta": F.FakeMeta(), "text": F.FakeText(), "ocr": F.FakeOcr(), "speech": F.FakeSpeech(),
            "video": F.FakeVideo(), "hash": HASH}


def files(st, **where):
    sql = "SELECT * FROM files"
    if where:
        sql += " WHERE " + " AND ".join(f"{k} = ?" for k in where)
    return {r["rel_path"]: r for r in q(st, sql + " ORDER BY id", tuple(where.values()))}


def rescan(roots, rid, accept=False):
    roots.rescan(rid, accept_missing=accept)
    roots.run_pending()


def test_add_modify_delete(pstate, lib):
    write(lib / "a.txt", "alpha")
    write(lib / "b.txt", "bravo bravo")
    write(lib / "pic.png", b"\x89PNG....")
    sched, roots = make_pipeline(pstate, stages())
    r = add_and_scan(roots, lib)
    rows = files(pstate)
    assert set(rows) == {"a.txt", "b.txt", "pic.png"}
    assert rows["a.txt"]["kind"] == "text" and rows["a.txt"]["status"] == "ok"
    assert rows["a.txt"]["quick_hash"]
    # scan enqueues meta only
    assert {t["stage"] for t in q(pstate, "SELECT stage FROM tasks")} == {"meta"}
    drain(sched)
    a_id = rows["a.txt"]["id"]
    assert q1(pstate, "SELECT content FROM doc_text WHERE rowid = ?", (a_id,))["content"] == "alpha"
    # modify
    time.sleep(0.01)
    write(lib / "a.txt", "alpha changed", mtime=time.time() + 5)
    os.unlink(lib / "b.txt")
    rescan(roots, r["id"])
    rows = files(pstate)
    assert rows["a.txt"]["id"] == a_id and rows["a.txt"]["size"] == len("alpha changed")
    assert rows["b.txt"]["status"] == "missing" and rows["b.txt"]["missing_since"]
    t = q1(pstate, "SELECT state, priority FROM tasks WHERE file_id = ? AND stage = 'meta'", (a_id,))
    assert t["state"] == 0 and t["priority"] == 1
    drain(sched)
    assert q1(pstate, "SELECT content FROM doc_text WHERE rowid = ?", (a_id,))["content"] == "alpha changed"
    # comes back: same id, status ok
    write(lib / "b.txt", "bravo bravo")
    rescan(roots, r["id"])
    assert files(pstate)["b.txt"]["status"] == "ok"
    assert roots.list()[0]["fileCount"] == 3


def test_move_pairs_by_inode_and_quick_hash_among_gone_only(pstate, lib):
    write(lib / "x" / "report.pdf", "%PDF-1.4 unique report body")
    write(lib / "copyme.txt", "same bytes in two places")
    write(lib / "orig.txt", "original stays put")
    sched, roots = make_pipeline(pstate, stages())
    r = add_and_scan(roots, lib)
    ids = {k: v["id"] for k, v in files(pstate).items()}
    # rename within the root (same inode)
    (lib / "y").mkdir()
    os.rename(lib / "x" / "report.pdf", lib / "y" / "renamed.pdf")
    # copy + delete (new inode, same content): pairs with the gone row by quick_hash
    shutil.copyfile(lib / "copyme.txt", lib / "copied.txt")
    os.unlink(lib / "copyme.txt")
    # a copy of a file that still exists is a NEW row (pairing only among gone rows)
    shutil.copyfile(lib / "orig.txt", lib / "orig copy.txt")
    rescan(roots, r["id"])
    rows = files(pstate)
    assert rows["y/renamed.pdf"]["id"] == ids["x/report.pdf"]
    assert rows["copied.txt"]["id"] == ids["copyme.txt"]
    assert rows["orig.txt"]["id"] == ids["orig.txt"]
    assert rows["orig copy.txt"]["id"] not in ids.values()
    assert "x/report.pdf" not in rows and "copyme.txt" not in rows
    # moved rows keep their extracted text; name/path follow
    assert rows["y/renamed.pdf"]["name"] == "renamed.pdf"


def test_rename_and_edit_in_one_pass_keeps_id_and_requeues_meta(pstate, lib):
    write(lib / "draft.txt", "first draft")
    sched, roots = make_pipeline(pstate, stages())
    r = add_and_scan(roots, lib)
    drain(sched)
    fid = files(pstate)["draft.txt"]["id"]
    pstate.writer.run(lambda c: __import__("sift.db.repo", fromlist=["x"]).tag_files(c, [fid], ["work"]))
    pstate.writer.run(lambda c: c.execute("UPDATE files SET favorite = 1 WHERE id = ?", (fid,)))
    ino = os.stat(lib / "draft.txt").st_ino
    os.rename(lib / "draft.txt", lib / "final.txt")
    with open(lib / "final.txt", "a") as fh:                       # same inode, more bytes
        fh.write(" plus a second paragraph")
    assert os.stat(lib / "final.txt").st_ino == ino
    rescan(roots, r["id"])
    rows = files(pstate)
    assert "draft.txt" not in rows
    row = rows["final.txt"]
    assert row["id"] == fid and row["status"] == "ok" and row["favorite"] == 1
    assert row["size"] == len("first draft plus a second paragraph") and row["content_hash"] is None
    assert not q(pstate, "SELECT 1 FROM files WHERE status = 'missing'")
    assert [t["name"] for t in q(pstate, "SELECT t.name FROM tags t JOIN file_tags ft ON ft.tag_id = t.id "
                                         "WHERE ft.file_id = ?", (fid,))] == ["work"]
    meta = q1(pstate, "SELECT state, priority FROM tasks WHERE file_id = ? AND stage = 'meta'", (fid,))
    assert meta["state"] == 0                                       # content change: meta re-queued
    drain(sched)
    assert q1(pstate, "SELECT content FROM doc_text WHERE rowid = ?", (fid,))["content"] == \
        "first draft plus a second paragraph"


def test_move_between_roots_keeps_id(pstate, tmp_path, lib):
    other = tmp_path / "Other"
    other.mkdir()
    other = other.resolve()
    write(lib / "travel.txt", "moving between folders")
    sched, roots = make_pipeline(pstate, stages())
    r1 = add_and_scan(roots, lib)
    r2 = add_and_scan(roots, other)
    fid = files(pstate)["travel.txt"]["id"]
    os.rename(lib / "travel.txt", other / "travel.txt")
    rescan(roots, r1["id"])           # gone from root 1 -> missing
    rescan(roots, r2["id"])           # appears in root 2 -> paired with the missing row
    row = q1(pstate, "SELECT * FROM files WHERE id = ?", (fid,))
    assert row["root_id"] == r2["id"] and row["status"] == "ok" and row["path"] == own(other / "travel.txt")


def test_offline_volume_and_return(pstate, tmp_path, lib):
    write(lib / "a.txt", "a")
    sched, roots = make_pipeline(pstate, stages())
    r = add_and_scan(roots, lib)
    away = tmp_path / "unplugged"
    os.rename(lib, away)
    rescan(roots, r["id"])
    assert roots.list()[0]["state"] == "offline"
    assert files(pstate)["a.txt"]["status"] == "offline"
    act = q(pstate, "SELECT kind FROM activity")
    assert any(a["kind"] == "root_offline" for a in act)
    os.rename(away, lib)
    rescan(roots, r["id"])
    assert roots.list()[0]["state"] == "ok"
    assert files(pstate)["a.txt"]["status"] == "ok"


def test_dataless_is_checked_before_reads(pstate, lib, monkeypatch):
    write(lib / "cloud.pdf", "%PDF not downloaded")
    write(lib / "cloud2.pdf", "%PDF not downloaded")     # same size: hash would be enqueued
    write(lib / "local.txt", "local")
    real = fsutil.is_dataless
    monkeypatch.setattr(fsutil, "is_dataless", lambda st: True if st.st_size == len("%PDF not downloaded") else real(st))
    sched, roots = make_pipeline(pstate, stages())
    add_and_scan(roots, lib)
    rows = files(pstate)
    assert rows["cloud.pdf"]["error"] == "E_DATALESS" and rows["cloud.pdf"]["quick_hash"] is None
    assert rows["local.txt"]["error"] is None
    # stages that read the file see the flag too (fsutil.open_regular refuses dataless files) -> skipped
    q(pstate, "SELECT 1")
    pstate.writer.run(lambda c: __import__("sift.db.repo", fromlist=["x"]).enqueue(
        c, rows["cloud.pdf"]["id"], {"hash": 3}))
    drain(sched)
    t = q1(pstate, "SELECT state, error FROM tasks WHERE file_id = ? AND stage = 'hash'", (rows["cloud.pdf"]["id"],))
    assert t["state"] == 4 and t["error"] == "E_DATALESS"
    st = sched.status()
    assert st["failedByReason"].get("E_DATALESS") == 2
    assert st["failed"] == 0


def test_unlistable_subfolder_keeps_rows(pstate, lib):
    write(lib / "open" / "a.txt", "a")
    write(lib / "locked" / "b.txt", "b")
    sched, roots = make_pipeline(pstate, stages())
    r = add_and_scan(roots, lib)
    os.chmod(lib / "locked", 0)
    try:
        rescan(roots, r["id"])
    finally:
        os.chmod(lib / "locked", 0o755)
    rows = files(pstate)
    assert rows["locked/b.txt"]["status"] == "ok"
    assert rows["open/a.txt"]["status"] == "ok"


def test_mass_missing_guard_and_accept(pstate, lib):
    for i in range(60):
        write(lib / f"f{i:02}.txt", f"file {i}")
    sched, roots = make_pipeline(pstate, stages())
    r = add_and_scan(roots, lib)
    for i in range(55):
        os.unlink(lib / f"f{i:02}.txt")
    rescan(roots, r["id"])
    root = roots.list()[0]
    assert root["state"] == "needs_attention"
    assert root["attention"] == {"vanished": 55, "reason": "many_vanished"}
    assert not q(pstate, "SELECT id FROM files WHERE status = 'missing'")
    rescan(roots, r["id"], accept=True)
    assert roots.list()[0]["state"] == "ok"
    assert len(q(pstate, "SELECT id FROM files WHERE status = 'missing'")) == 55


def test_few_missing_below_guard(pstate, lib):
    for i in range(10):
        write(lib / f"f{i}.txt", f"file {i}")
    sched, roots = make_pipeline(pstate, stages())
    r = add_and_scan(roots, lib)
    for i in range(8):                      # 80% but fewer than massMin (50): marked
        os.unlink(lib / f"f{i}.txt")
    rescan(roots, r["id"])
    assert roots.list()[0]["state"] == "ok"
    assert len(q(pstate, "SELECT id FROM files WHERE status = 'missing'")) == 8


def test_volume_uuid_change(pstate, lib):
    write(lib / "a.txt", "a")
    vols = FakeVolumes()
    sched, roots = make_pipeline(pstate, stages(), volumes=vols)
    r = add_and_scan(roots, lib)
    assert q1(pstate, "SELECT volume_uuid FROM roots")["volume_uuid"] == "VOL-1"
    vols.by_prefix[own(lib)] = "VOL-2"
    os.unlink(lib / "a.txt")
    write(lib / "other.txt", "different disk")
    rescan(roots, r["id"])
    root = roots.list()[0]
    assert root["state"] == "needs_attention" and root["attention"]["reason"] == "volume_changed"
    assert files(pstate)["a.txt"]["status"] == "ok"
    assert "other.txt" not in files(pstate)
    rescan(roots, r["id"], accept=True)
    assert roots.list()[0]["state"] == "ok"
    assert q1(pstate, "SELECT volume_uuid FROM roots")["volume_uuid"] == "VOL-2"
    rows = files(pstate)
    assert rows["a.txt"]["status"] == "missing" and rows["other.txt"]["status"] == "ok"


def test_exclusion_and_names_only_changes(pstate, lib):
    write(lib / "keep" / "a.txt", "keep me")
    write(lib / "build" / "out.txt", "generated")
    write(lib / "private" / "diary.txt", "dear diary")
    sched, roots = make_pipeline(pstate, stages())
    r = add_and_scan(roots, lib)
    drain(sched)
    diary = files(pstate)["private/diary.txt"]["id"]
    assert q1(pstate, "SELECT content FROM doc_text WHERE rowid = ?", (diary,))["content"] == "dear diary"
    roots.set_settings(r["id"], {"exclude": ["build"], "namesOnly": ["private"]})
    roots.run_pending()
    rows = files(pstate)
    assert "build/out.txt" not in rows                       # newly excluded: deleted, not 'missing'
    assert rows["private/diary.txt"]["sensitivity"] == 1
    d = q1(pstate, "SELECT name, content FROM doc_text WHERE rowid = ?", (diary,))
    assert d["name"] and not d["content"]                    # names only: extracted text dropped
    assert not q(pstate, "SELECT * FROM tasks WHERE file_id = ? AND state IN (0, 1)", (diary,))
    # back to normal: re-indexed
    roots.set_settings(r["id"], {"exclude": [], "namesOnly": []})
    roots.run_pending()
    rows = files(pstate)
    assert rows["private/diary.txt"]["sensitivity"] == 0 and "build/out.txt" in rows
    drain(sched)
    assert q1(pstate, "SELECT content FROM doc_text WHERE rowid = ?", (diary,))["content"] == "dear diary"


def test_symlink_rows_are_names_only(pstate, lib, tmp_path):
    write(tmp_path / "home" / ".ssh" / "id_ed25519", "-----BEGIN OPENSSH " + "PRIVATE KEY-----\nxyz")
    (lib / "key").symlink_to(tmp_path / "home" / ".ssh" / "id_ed25519")
    (lib / "loop").symlink_to(lib, target_is_directory=True)
    sched, roots = make_pipeline(pstate, stages())
    add_and_scan(roots, lib)
    drain(sched)
    rows = files(pstate)
    assert set(rows) == {"key", "loop"}
    for r in rows.values():
        assert r["sensitivity"] == 1 and r["kind"] == "other" and r["quick_hash"] is None
    assert not q(pstate, "SELECT 1 FROM doc_text WHERE content LIKE '%PRIVATE%'")
    assert not q(pstate, "SELECT 1 FROM tasks")


def test_partial_pass_from_dirty_dirs(pstate, lib):
    write(lib / "a" / "one.txt", "one")
    write(lib / "b" / "two.txt", "two")
    sched, roots = make_pipeline(pstate, stages())
    r = add_and_scan(roots, lib)
    write(lib / "a" / "new.txt", "new file")
    os.unlink(lib / "b" / "two.txt")
    roots.on_dirty(r["id"], {"a"})
    roots.run_pending()
    rows = files(pstate)
    assert rows["a/new.txt"]["status"] == "ok"
    assert rows["b/two.txt"]["status"] == "ok"           # b not dirty: untouched until a full pass
    roots.on_dirty(r["id"], {"b"})
    roots.run_pending()
    assert files(pstate)["b/two.txt"]["status"] == "missing"


def test_private_key_content_is_never_stored(pstate, lib):
    write(lib / "notes.txt", "-----BEGIN RSA " + "PRIVATE KEY-----\nMIIE...")
    sched, roots = make_pipeline(pstate, stages())
    add_and_scan(roots, lib)
    drain(sched)
    row = files(pstate)["notes.txt"]
    assert row["sensitivity"] == 1
    assert not q(pstate, "SELECT 1 FROM doc_text WHERE content LIKE '%PRIVATE KEY%'")
    fid = row["id"]
    assert q1(pstate, "SELECT error FROM tasks WHERE file_id = ? AND stage = 'text' AND state = 2",
              (fid,))["error"] == "private_key"
    # later full passes (every launch, every 15 min) keep it names-only: no un-private, no re-read
    sched.pause()
    for _ in range(2):
        rescan(roots, r_id(pstate))
        row = files(pstate)["notes.txt"]
        assert row["sensitivity"] == 1
        assert not q(pstate, "SELECT 1 FROM tasks WHERE file_id = ? AND state IN (0, 1, 5)", (fid,))
    sched.resume()
    drain(sched)
    assert files(pstate)["notes.txt"]["sensitivity"] == 1
    # a stage version bump does not queue a re-read either
    from sift.pipeline import apply as A
    text = sched.stages["text"]
    old_version = text.version
    text.version = old_version + 1
    try:
        sched._write(lambda c: A.requeue_versions(c, sched.env, time.time()))
        assert not q(pstate, "SELECT 1 FROM tasks WHERE file_id = ? AND state IN (0, 1, 5)", (fid,))
    finally:
        text.version = old_version
    # the key is removed: the changed content is read again and the file is indexed
    time.sleep(0.01)
    write(lib / "notes.txt", "just notes now")
    os.utime(lib / "notes.txt", (time.time() + 5, time.time() + 5))
    rescan(roots, r_id(pstate))
    drain(sched)
    row = files(pstate)["notes.txt"]
    assert row["sensitivity"] == 0
    assert q1(pstate, "SELECT content FROM doc_text WHERE rowid = ?", (fid,))["content"] == "just notes now"
    # a path-private file whose rule no longer matches is still indexed (covered above); a key put back is caught
    write(lib / "notes.txt", "-----BEGIN EC " + "PRIVATE KEY-----\nxx")
    os.utime(lib / "notes.txt", (time.time() + 9, time.time() + 9))
    rescan(roots, r_id(pstate))
    drain(sched)
    assert files(pstate)["notes.txt"]["sensitivity"] == 1
    assert not q(pstate, "SELECT 1 FROM doc_text WHERE content LIKE '%PRIVATE KEY%'")


def r_id(st):
    return q1(st, "SELECT id FROM roots ORDER BY id LIMIT 1")["id"]


# ------------------------------------------------------------------ a file moved onto a path the index already has

def tags_at(st, fid):
    return [t["name"] for t in q(st, "SELECT t.name FROM tags t JOIN file_tags ft ON ft.tag_id = t.id WHERE ft.file_id = ? "
                                     "ORDER BY t.name", (fid,))]


def tag(st, fid, name):
    st.writer.run(lambda c: repo.tag_files(c, [fid], [name]))


def pending(st):
    return st.writer.run(lambda c: repo.get_setting(c, "import.pending", [])) or []


def two_reports(st, lib):
    """In/report.pdf and Docs/report.pdf, both tagged. -> (roots, root id, id of In's, id of Docs's)"""
    write(lib / "In" / "report.pdf", "the new report", mtime=1_700_000_000)
    write(lib / "Docs" / "report.pdf", "old", mtime=1_600_000_000)
    write(lib / "keep.txt", "k")
    _, roots = make_pipeline(st, stages())
    r = add_and_scan(roots, lib)
    ids = {k: v["id"] for k, v in files(st).items()}
    tag(st, ids["In/report.pdf"], "new")
    tag(st, ids["Docs/report.pdf"], "old")
    return roots, r["id"], ids["In/report.pdf"], ids["Docs/report.pdf"]


@pytest.mark.parametrize("passes", ["full", "both", "to first", "from first"])
def test_a_file_moved_onto_the_name_of_a_gone_file_keeps_its_row(pstate, lib, passes):
    roots, rid, new, old = two_reports(pstate, lib)
    os.unlink(lib / "Docs" / "report.pdf")
    rescan(roots, rid)
    assert files(pstate)["Docs/report.pdf"]["status"] == "missing"
    os.rename(lib / "In" / "report.pdf", lib / "Docs" / "report.pdf")
    for dirs in {"full": [None], "both": [{"In", "Docs"}], "to first": [{"Docs"}, {"In"}], "from first": [{"In"}, {"Docs"}]}[passes]:
        roots.rescan(rid) if dirs is None else roots.on_dirty(rid, dirs)
        roots.run_pending()
    rows = files(pstate)
    assert set(rows) == {"Docs/report.pdf", "keep.txt"}
    assert (rows["Docs/report.pdf"]["id"], rows["Docs/report.pdf"]["status"]) == (new, "ok")
    assert tags_at(pstate, new) == ["new"]
    # the tag of the gone file waits for that file: by content, for the 30 days it had
    assert [(e["tags"], e["size"], e.get("path"), e.get("relPath"), e["origin"]) for e in pending(pstate)] == [(["old"], 3, None, None, "import")]
    rescan(roots, rid)                                              # and nothing changes any more
    assert {k: v["id"] for k, v in files(pstate).items()} == {k: v["id"] for k, v in rows.items()}


def test_a_file_moved_onto_another_one_loses_neither_ones_tags(pstate, lib):
    """Finder's "Replace". An editor that saves by rename looks the same, so the row of the path stays; the tags of the
    file that was moved there come along."""
    roots, rid, new, old = two_reports(pstate, lib)
    pstate.writer.run(lambda c: repo.set_favorite(c, [new], True))
    os.replace(lib / "In" / "report.pdf", lib / "Docs" / "report.pdf")
    rescan(roots, rid)
    rows = files(pstate)
    assert rows["Docs/report.pdf"]["id"] == old and rows["Docs/report.pdf"]["favorite"] == 1
    assert rows["Docs/report.pdf"]["size"] == len("the new report")
    assert tags_at(pstate, old) == ["new", "old"]
    assert "In/report.pdf" not in rows and pending(pstate) == []        # it is not missing: it is Docs/report.pdf now
    os.replace(lib / "Docs" / "report.pdf", lib / "keep.txt")           # and once more: nothing in the way of the next move
    rescan(roots, rid)
    rows = files(pstate)
    assert set(rows) == {"keep.txt"} and tags_at(pstate, rows["keep.txt"]["id"]) == ["new", "old"]


def test_save_by_rename_keeps_the_row_and_tags_of_the_path(pstate, lib):
    roots, rid, new, old = two_reports(pstate, lib)
    write(lib / "Docs" / "report.pdf.sb-1", "old, edited")
    rescan(roots, rid)                                              # the editor's working file was seen by a scan
    os.replace(lib / "Docs" / "report.pdf.sb-1", lib / "Docs" / "report.pdf")
    rescan(roots, rid)
    rows = files(pstate)
    assert rows["Docs/report.pdf"]["id"] == old and tags_at(pstate, old) == ["old"]
    write(lib / "Docs" / "never seen", "old, edited again")
    os.replace(lib / "Docs" / "never seen", lib / "Docs" / "report.pdf")
    rescan(roots, rid)
    assert files(pstate)["Docs/report.pdf"]["id"] == old and tags_at(pstate, old) == ["old"]


@pytest.mark.parametrize("why", ["hard link", "reused inode", "edited too", "came back", "other volume"])
def test_only_a_proven_move_takes_over_the_name_of_a_gone_file(pstate, lib, why, monkeypatch):
    roots, rid, new, old = two_reports(pstate, lib)
    src, dst = lib / "In" / "report.pdf", lib / "Docs" / "report.pdf"
    os.unlink(dst)
    rescan(roots, rid)
    if why == "hard link":                                          # the same file is still at its own place
        os.link(src, dst)
    elif why == "reused inode":                                     # a new file got the number of a deleted one
        os.unlink(src)
        write(dst, "something else")
        ino = os.lstat(dst).st_ino
        pstate.writer.run(lambda c: c.execute("UPDATE files SET inode = ? WHERE id = ?", (ino, new)))
    elif why == "edited too":
        os.rename(src, dst)
        write(dst, "the new report, edited", mtime=1_700_000_500)
    elif why == "came back":                                        # the gone file itself, from a backup
        write(dst, "old", mtime=1_600_000_000)
    else:
        os.rename(src, dst)
        real = os.lstat

        def lstat(p, *a, **k):
            st = real(p, *a, **k)
            if str(p) != own(dst):
                return st
            return SimpleNamespace(**{n: getattr(st, n) for n in dir(st) if n.startswith("st_")} | {"st_dev": st.st_dev + 1})
        monkeypatch.setattr(reconcile.os, "lstat", lstat)
    rescan(roots, rid)
    monkeypatch.undo()
    rows = files(pstate)
    assert (rows["Docs/report.pdf"]["id"], rows["Docs/report.pdf"]["status"]) == (old, "ok")
    assert rows["In/report.pdf"]["id"] == new
    assert rows["In/report.pdf"]["status"] == ("ok" if why in ("hard link", "came back") else "missing")
    assert (tags_at(pstate, new), tags_at(pstate, old), pending(pstate)) == (["new"], ["old"], [])


def test_a_folder_restored_from_a_backup_keeps_every_row(pstate, lib):
    """Every file is back at its place with another inode: nothing was moved."""
    for i in range(300):
        write(lib / "d" / f"f{i:03}.txt", f"file {i}", mtime=1_700_000_000 + i)
    write(lib / "keep.txt", "k")
    _, roots = make_pipeline(pstate, stages())
    r = add_and_scan(roots, lib)
    before = {k: v["id"] for k, v in files(pstate).items()}
    shutil.copytree(lib / "d", lib.parent / "backup")
    shutil.rmtree(lib / "d")
    rescan(roots, r["id"], accept=True)
    assert files(pstate)["d/f000.txt"]["status"] == "missing"
    shutil.copytree(lib.parent / "backup", lib / "d")
    roots.on_dirty(r["id"], {"d"})
    roots.run_pending()
    rows = files(pstate)
    assert {k: v["id"] for k, v in rows.items()} == before and {v["status"] for v in rows.values()} == {"ok"}
