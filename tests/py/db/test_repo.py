"""Repository helpers (docs/SPEC.md §6.6, §14.1 P00)."""
from __future__ import annotations

import pytest

from sift.db import repo
from sift.errors import SiftError


def _add(db, rel, **kw):
    rec = dict(root_id=1, rel_path=rel, path="/Users/u/" + rel, name=rel.rsplit("/", 1)[-1], kind=kw.pop("kind", "text"),
               ext=kw.pop("ext", rel.rsplit(".", 1)[-1] if "." in rel else ""), mtime=kw.pop("mtime", 1700000000.0),
               size=kw.pop("size", 10), first_seen=1.0, **kw)
    return repo.upsert_file(db, rec)


def _row(db, fid):
    f = dict(db.execute("SELECT * FROM files WHERE id = ?", (fid,)).fetchone())
    d = dict(db.execute("SELECT * FROM doc_text WHERE file_id = ?", (fid,)).fetchone())
    return f, d


def test_upsert_computes_folder_name_key_and_doc(db, fresh_root):
    fid = _add(db, "Taxes/2023/Invoice_March.pdf", kind="pdf")
    f, d = _row(db, fid)
    assert f["folder"] == "/Users/u/Taxes/2023"
    assert f["name_key"] == "invoice_march.pdf"
    assert "invoice" in d["name"].lower() and "march" in d["name"].lower()
    assert "taxes" in d["path"].lower()
    assert _add(db, "Taxes/2023/Invoice_March.pdf", kind="pdf", size=99) == fid
    assert _row(db, fid)[0]["size"] == 99


def test_upsert_requires_fields(db, fresh_root):
    with pytest.raises(SiftError):
        repo.upsert_file(db, {"root_id": 1})
    with pytest.raises(SiftError):
        repo.upsert_file(db, {"root_id": 1, "rel_path": "x"})


def test_set_flags_is_idempotent(db, fresh_root):
    fid = _add(db, "Screenshots/Screenshot 2024-05-01 at 10.00.00.png", kind="image", ext="png", width=2560, height=1600)
    repo.set_doc(db, fid, ocr="Quota exceeded for project pelican")
    repo.set_segments(db, fid, "ocr", [{"char_start": 0, "char_end": 34, "box": [0.1, 0.1, 0.8, 0.1]}])
    repo.set_labels(db, fid, [{"label": "document", "confidence": 0.7}], "vision")
    before = _row(db, fid)
    repo.set_flags(db, fid)
    repo.set_flags(db, fid)
    assert _row(db, fid) == before
    f, d = before
    assert f["has_ocr"] == 1 and f["cats"] & 1 and f["junk_name"] == 1
    assert f["smart_title"]


def test_set_doc_refuses_derived_and_unknown_columns(db, fresh_root):
    fid = _add(db, "a.txt")
    for col in ("title", "labels", "tags"):
        with pytest.raises(ValueError):
            repo.set_doc(db, fid, **{col: "x"})
    with pytest.raises(ValueError):
        repo.set_doc(db, fid, nope="x")


def test_set_doc_strips_markers(db, fresh_root):
    fid = _add(db, "a.txt")
    repo.set_doc(db, fid, content="a\x02b\x03c")
    assert _row(db, fid)[1]["content"] == "abc"


def test_size_collisions(db, fresh_root):
    a = _add(db, "a.bin", size=500)
    b = _add(db, "b.bin", size=500)
    c = _add(db, "c.bin", size=501)
    z = _add(db, "z.bin", size=0)
    z2 = _add(db, "z2.bin", size=0)
    assert repo.size_collisions(db, a) == [b]
    assert repo.size_collisions(db, c) == []
    assert repo.size_collisions(db, z) == []
    db.execute("UPDATE files SET content_hash = 'x' WHERE id = ?", (b,))
    assert repo.size_collisions(db, a) == []
    _ = z2


def test_tags_and_doc_tags_column(db, fresh_root):
    a, b = _add(db, "a.txt"), _add(db, "b.txt")
    repo.tag_files(db, [a, b], ["tax 2023", "Receipts"], now=5.0)
    assert {t["name"] for t in repo.list_tags(db)} == {"tax 2023", "Receipts"}
    assert "receipts" in _row(db, a)[1]["tags"].lower()
    repo.untag_files(db, [a], ["receipts"])
    assert "receipts" not in (_row(db, a)[1]["tags"] or "").lower()
    repo.rename_tag(db, "tax 2023", "tax-2023")
    assert {t["name"] for t in repo.list_tags(db)} == {"tax-2023", "Receipts"}
    repo.delete_tag(db, "Receipts")
    assert {t["name"] for t in repo.list_tags(db)} == {"tax-2023"}
    for bad in ["", "x" * 41, 'a"b', "#lead", "tab\tname"]:
        with pytest.raises(SiftError):
            repo.validate_tag(bad)


def test_enqueue_rules(db, fresh_root):
    fid = _add(db, "a.pdf", kind="pdf")
    repo.enqueue(db, fid, {"text": 3, "ocr": 5}, args={"ocr": {"pages": [1, 2]}}, blocked={"ocr": "needs_model"})
    rows = {r["stage"]: r for r in db.execute("SELECT * FROM tasks WHERE file_id = ?", (fid,))}
    assert rows["text"]["state"] == 0 and rows["ocr"]["state"] == 5 and rows["ocr"]["error"] == "needs_model"
    assert rows["ocr"]["args"] == '{"pages": [1, 2]}'
    repo.enqueue(db, fid, {"text": 1})
    assert db.execute("SELECT priority FROM tasks WHERE file_id = ? AND stage = 'text'", (fid,)).fetchone()["priority"] == 1
    db.execute("UPDATE tasks SET state = 2, attempts = 2 WHERE file_id = ? AND stage = 'text'", (fid,))
    repo.enqueue(db, fid, {"text": 0})
    r = db.execute("SELECT state, priority FROM tasks WHERE file_id = ? AND stage = 'text'", (fid,)).fetchone()
    assert (r["state"], r["priority"]) == (2, 1)                    # done rows are left alone
    repo.enqueue(db, fid, {"text": 4}, reset=True)
    r = db.execute("SELECT state, priority, attempts FROM tasks WHERE file_id = ? AND stage = 'text'", (fid,)).fetchone()
    assert (r["state"], r["priority"], r["attempts"]) == (0, 4, 0)


def test_enqueue_reset_clears_backoff_delay(db, fresh_root):
    fid = _add(db, "a.txt")
    repo.enqueue(db, fid, {"text": 3})
    db.execute("UPDATE tasks SET not_before = 9e9, attempts = 1, error = 'E_IO' WHERE file_id = ?", (fid,))
    repo.enqueue(db, fid, {"text": 3})                              # no reset: the back-off delay stays
    assert db.execute("SELECT not_before FROM tasks WHERE file_id = ?", (fid,)).fetchone()["not_before"] == 9e9
    repo.enqueue(db, fid, {"text": 3}, reset=True)                  # content changed: runs now
    r = db.execute("SELECT state, not_before, attempts, error FROM tasks WHERE file_id = ?", (fid,)).fetchone()
    assert (r["state"], r["not_before"], r["attempts"], r["error"]) == (0, 0, 0, None)
    db.execute("UPDATE tasks SET not_before = 9e9, version = 0 WHERE file_id = ?", (fid,))
    repo.enqueue(db, fid, {"text": 3})                              # stage version changed: runs now too
    assert db.execute("SELECT not_before FROM tasks WHERE file_id = ?", (fid,)).fetchone()["not_before"] == 0


def test_tag_files_never_leaves_an_empty_tag(db, fresh_root):
    a = _add(db, "a.txt")
    repo.tag_files(db, [999999], ["ghosttag"], now=5.0)            # unknown id only: skipped, no tag row
    assert repo.list_tags(db) == []
    assert db.execute("SELECT count(*) AS n FROM tags").fetchone()["n"] == 0
    repo.tag_files(db, [a, 999999], ["mixed"], now=6.0)             # known + unknown: tag on the known file only
    assert [(t["name"], t["count"]) for t in repo.list_tags(db)] == [("mixed", 1)]
    assert [r["file_id"] for r in db.execute("SELECT file_id FROM file_tags")] == [a]
    assert _row(db, a)[1]["tags"] == "mixed"


def test_missing_move_and_favorites(db, fresh_root):
    fid = _add(db, "old/a.txt")
    repo.mark_missing(db, [fid], 100.0)
    repo.mark_missing(db, [fid], 200.0)
    f = _row(db, fid)[0]
    assert (f["status"], f["missing_since"]) == ("missing", 100.0)
    repo.move_file_row(db, fid, 1, "new/b.txt", "/Users/u/new/b.txt")
    f, d = _row(db, fid)
    assert (f["status"], f["missing_since"], f["name"], f["folder"]) == ("ok", None, "b.txt", "/Users/u/new")
    assert "new" in d["path"]
    repo.set_favorite(db, [fid], True)
    assert _row(db, fid)[0]["favorite"] == 1


def test_labels_dismiss_and_settings(db, fresh_root):
    fid = _add(db, "IMG_1.JPG", kind="image", ext="jpg")
    repo.set_labels(db, fid, [{"label": "dog", "confidence": 0.9}, {"label": "cat", "confidence": 0.4}], "vision")
    assert "dog" in _row(db, fid)[1]["labels"]
    repo.dismiss_label(db, fid, "dog")
    assert "dog" in repo.dismissed_labels(db, fid)
    assert "dog" not in (_row(db, fid)[1]["labels"] or "")
    with pytest.raises(ValueError):
        repo.set_labels(db, fid, [], "bogus")
    repo.set_setting(db, "ui.sort", "newest")
    assert repo.get_setting(db, "ui.sort") == "newest"
    assert repo.all_settings(db)["ui.sort"] == "newest"


def test_saved_searches(db):
    sid = repo.saved_create(db, "Receipts", "tag:receipts", now=1.0)
    repo.saved_rename(db, sid, "My receipts")
    assert [s["name"] for s in repo.saved_list(db)] == ["My receipts"]
    repo.saved_delete(db, sid)
    assert repo.saved_list(db) == []


def test_activity_pruning(db):
    for i in range(30):
        repo.add_activity(db, "couldnt_read", None, {"i": i})
    repo.prune_activity(db, keep=10)
    assert db.execute("SELECT count(*) AS n FROM activity").fetchone()["n"] == 10


def test_insert_file_writes_the_same_row_as_upsert(db, fresh_root):
    import sqlite3
    recs = [("Taxes/2023/Invoice_March.pdf", "pdf", 0), ("IMG_4821.JPG", "image", 0), ("a/.env", "text", 1),
            ("Screenshots/Screenshot 2024-01-02 at 10.11.12.png", "image", 0), ("p/yarn.lock", "data", 2),
            ("Cafe\u0301/Untitled 3.txt", "text", 0), ("noext", "other", 0), ("rec/Voice 001.m4a", "audio", 0)]
    for i, (rel, kind, sens) in enumerate(recs):
        rec = dict(root_id=1, rel_path=rel, path="/Users/u/" + rel, name=rel.rsplit("/", 1)[-1], kind=kind,
                   ext=rel.rsplit(".", 1)[-1].lower() if "." in rel else "", mime=None, lang=None, mtime=1700000000.0 + i,
                   ctime=1600000000.0, size=10 + i, inode=i, sensitivity=sens, status="ok", first_seen=5.0, error=None)
        want = _row(db, repo.upsert_file(db, rec))
        db.execute("DELETE FROM files")
        fid, cols = repo.insert_file(db, rec)
        got = _row(db, fid)
        for a, b in zip(want, got):
            a.pop("id", None), b.pop("id", None), a.pop("file_id", None), b.pop("file_id", None)
            assert a == b, rel
        assert cols["best_date"] == got[0]["best_date"]
        word = "march" if i == 0 else None
        if word:
            assert db.execute("SELECT rowid FROM fts_docs WHERE fts_docs MATCH ?", (word,)).fetchone()["rowid"] == fid
        with pytest.raises(sqlite3.IntegrityError):
            repo.insert_file(db, rec)
        db.execute("DELETE FROM files")
