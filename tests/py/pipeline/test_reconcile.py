"""Reconcile (§7.6): add / modify / delete / move, offline volume, dataless, mass-missing guard, volume change,
acceptMissing, exclusion changes, partial (FSEvents) passes."""
from __future__ import annotations

from engine_helper import own
import os
import shutil
import time

import pipeline_fakes as F
from pl_helpers import FakeVolumes, add_and_scan, drain, make_pipeline, q, q1, write
from sift import fsutil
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
