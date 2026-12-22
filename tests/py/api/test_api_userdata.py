"""P05 user data (docs/SPEC.md §5.2, §5.4, §5.6, §11.1, §14.1 P05): tags/favorites/saved searches/settings RPCs,
export (save:true writes to Downloads) / import round trip and the three matching rules, never overwriting,
`import.pending` retry and expiry (organize entries never expire), the journal `userdata` snapshot after tag changes
(debounced) and the daily files, restore after an index rebuild."""
from __future__ import annotations

import json
import os
import time

import pytest

from api_helpers import NOW, add_file, add_root, make_state, wait_until
from sift import constants, paths
from sift.errors import E_BAD_REQUEST, E_CONFLICT, E_NOT_FOUND, E_READONLY_INDEX, SiftError
from sift.search import userdata as U


def _err(fn, *a):
    with pytest.raises(SiftError) as ei:
        fn(*a)
    return ei.value.code


@pytest.fixture
def fast_snapshots(monkeypatch):
    monkeypatch.setitem(constants.C["userdata"], "snapshotDebounceSec", 0.3)


# ---------------------------------------------------------------------------------------------- tags

def test_tag_rpcs(api):
    tags = {t["name"]: t for t in api.call("listTags")}
    assert "receipts" in tags and tags["receipts"]["count"] > 0
    api.call("tagFiles", [1, 2], ["Kestrel trip", "receipts"])
    tags = {t["name"]: t for t in api.call("listTags")}
    assert tags["Kestrel trip"]["count"] == 2
    # searchable as a filter and as words (doc_text.tags)
    r = api.call("search", 'tag:"kestrel trip"', {})
    assert {h["id"] for h in r["hits"]} == {1, 2}
    assert {h["id"] for h in api.call("search", "kestrel", {})["hits"]} >= {1, 2}
    api.call("untagFiles", [1], ["kestrel trip"])
    assert {t["name"]: t["count"] for t in api.call("listTags")}["Kestrel trip"] == 1
    api.call("untagFiles", [2], ["Kestrel trip"])
    assert "Kestrel trip" not in {t["name"] for t in api.call("listTags")}        # 0 files -> deleted
    api.call("tagFiles", [3], ["work-old"])
    api.call("renameTag", "work-old", "work")                                     # merges into the existing tag
    names = [t["name"] for t in api.call("listTags")]
    assert "work-old" not in names and "work" in names
    assert 3 in {h["id"] for h in api.call("search", "tag:work", {"limit": 200})["hits"]}
    api.call("deleteTag", "work")
    assert "work" not in [t["name"] for t in api.call("listTags")]
    assert _err(api.call, "renameTag", "nope-not-here", "x") == E_NOT_FOUND


@pytest.mark.parametrize("names", [["#hash"], ['say "hi"'], [""], ["   "], ["x" * 41], ["bad\x01"], [5], "notalist"])
def test_bad_tag_names_write_nothing(api, names):
    before = api.call("listTags")
    assert _err(api.call, "tagFiles", [1], names) == E_BAD_REQUEST
    assert api.call("listTags") == before


def test_tag_args_checked(api):
    assert _err(api.call, "tagFiles", ["1"], ["a"]) == E_BAD_REQUEST
    assert _err(api.call, "tagFiles", 1, ["a"]) == E_BAD_REQUEST
    assert _err(api.call, "setFavorite", [1], "yes") == E_BAD_REQUEST
    assert _err(api.call, "dismissLabel", 999999, "receipts") == E_NOT_FOUND
    assert _err(api.call, "dismissLabel", 1, "") == E_BAD_REQUEST


def test_favorite_and_dismiss(api):
    api.call("setFavorite", [7, 8], True)
    ids = {h["id"] for h in api.call("search", "is:favorite", {"limit": 200})["hits"]}
    assert {7, 8} <= ids
    api.call("setFavorite", [8], False)
    assert 8 not in {h["id"] for h in api.call("search", "is:favorite", {"limit": 200})["hits"]}
    api.call("dismissLabel", 7, "screenshots")
    assert "screenshots" not in api.call("getFile", 7)["suggestedTags"]
    assert api.q("SELECT dismissed, source FROM file_labels WHERE file_id = 7 AND label = 'screenshots'")[0] == \
        {"dismissed": 1, "source": "rule"}


def test_readonly_index_refuses_writes(api):
    from sift.db.writer import ReadOnlyWriter
    real = api.state.writer
    api.state.writer = ReadOnlyWriter()
    try:
        assert _err(api.call, "tagFiles", [1], ["x"]) == E_READONLY_INDEX
        assert _err(api.call, "saveSearch", "n", "q") == E_READONLY_INDEX
        assert api.call("search", "invoice", {})["total"] > 0           # reads still work
    finally:
        api.state.writer = real


# ---------------------------------------------------------------------------------------------- saved / settings

def test_saved_rpcs(api):
    assert [s["name"] for s in api.call("listSaved")] == ["Receipts 2024", "Big videos"]
    r = api.call("saveSearch", "Kestrel notes", "kestrel type:documents")
    assert isinstance(r["id"], int)
    assert _err(api.call, "saveSearch", "kestrel NOTES", "x") == E_CONFLICT
    api.call("renameSaved", r["id"], "Birds")
    assert _err(api.call, "renameSaved", r["id"], "big videos") == E_CONFLICT
    assert _err(api.call, "renameSaved", 98765, "zz") == E_NOT_FOUND
    saved = {s["name"]: s for s in api.call("listSaved")}
    assert saved["Birds"]["query"] == "kestrel type:documents" and saved["Birds"]["pinned"] is True
    assert {"id": r["id"], "name": "Birds", "query": "kestrel type:documents"} in [
        {k: s[k] for k in ("id", "name", "query")} for s in api.call("home")["saved"]]   # v2: + count, newCount
    api.call("deleteSaved", r["id"])
    assert "Birds" not in {s["name"] for s in api.call("listSaved")}
    assert _err(api.call, "saveSearch", "", "q") == E_BAD_REQUEST
    assert _err(api.call, "saveSearch", 3, "q") == E_BAD_REQUEST


def test_home_saved_counts_resolve_the_home_folder_like_search(api):
    """A saved `in:~/…` keeps its folder on Home: count (and newCount) are what search() finds, not the library."""
    top = api.q("SELECT folder FROM files WHERE status = 'ok' ORDER BY folder LIMIT 1")[0]["folder"]
    api.search.home, last = top.rsplit("/", 1)
    q = f'in:"~/{last}"'
    found = api.call("search", q)["total"]
    live = api.q("SELECT count(*) AS n FROM files WHERE status IN ('ok', 'offline')")[0]["n"]
    assert 0 < found < live
    sid = api.call("saveSearch", "Tilde", q)["id"]
    s = next(x for x in api.call("home")["saved"] if x["id"] == sid)
    assert s["count"] == found and s["newCount"] <= found


def test_a_stage_this_engine_cannot_run_is_not_pending(api):
    """tasks blocked 'unavailable:<stage>' wait for nothing: no pendingDeep in Hits or FileDetail (the UI would say
    "Still reading this file" for ever); a row waiting for a model download still counts."""
    fid = api.q("SELECT f.id FROM files f WHERE f.status = 'ok' AND f.kind = 'image' AND NOT EXISTS "
                "(SELECT 1 FROM tasks t WHERE t.file_id = f.id) ORDER BY f.id LIMIT 1")
    fid = fid[0]["id"] if fid else api.q("SELECT id FROM files WHERE status = 'ok' ORDER BY id LIMIT 1")[0]["id"]
    api.write(lambda c: c.execute("DELETE FROM tasks WHERE file_id = ?", (fid,)))

    def pending() -> tuple:
        hit = next(h for h in api.call("home")["recent"] + api.call("home")["added"] + _all_hits(api) if h["id"] == fid)
        return hit["pendingDeep"], api.call("getFile", fid)["pendingDeep"]

    def block(error: str) -> None:
        api.write(lambda c: c.execute(
            "INSERT OR REPLACE INTO tasks(file_id, stage, state, priority, error, updated_at) "
            "VALUES (?, 'labels', 5, 3, ?, 0)", (fid, error)))
    assert pending() == (False, False)
    block("unavailable:labels")
    assert pending() == (False, False)
    block("needs_model:mobileclip-s0")
    assert pending() == (True, True)


def _all_hits(api) -> list:
    out: list = []
    for off in range(0, 1000, 200):
        out += api.call("search", "", {"limit": 200, "offset": off})["hits"]
    return out


def test_settings_rpcs(api):
    from sift import settings as settings_mod
    api.write(lambda c: c.execute("INSERT INTO settings(key, value) VALUES ('import.pending', '[]') "
                                  "ON CONFLICT(key) DO NOTHING"))
    got = api.call("getSettings")
    assert set(got) == set(settings_mod.DEFAULTS)
    sub = api.state.bus.subscribe()
    out = api.call("setSettings", {"ui.sort": "newest"})
    assert out["ui.sort"] == "newest" and set(out) == set(settings_mod.DEFAULTS)
    ev = sub.get(2)
    assert ev and ev[0] == "settings" and ev[1]["ui.sort"] == "newest"
    sub.close()
    assert api.q("SELECT value FROM settings WHERE key = 'ui.sort'")[0]["value"] == '"newest"'
    for bad in ({"import.pending": []}, {"schema.fts_tokenizer_version": 2}, {"nope": 1}, {"ui.sort": "sideways"},
                {"history.keepDays": "90"}):
        assert _err(api.call, "setSettings", bad) == E_BAD_REQUEST
    assert _err(api.call, "setSettings", ["ui.sort"]) == E_BAD_REQUEST
    assert api.call("getSettings")["ui.sort"] == "newest"


# ---------------------------------------------------------------------------------------------- export / import

def test_export_document(api):
    api.call("setFavorite", [9], True)
    api.call("dismissLabel", 10, "receipts")
    doc = api.call("exportUserData")
    assert doc["format"] == "sift-userdata" and doc["version"] == 1 and doc["engine"] == "mac"
    assert doc["exportedAt"].endswith("Z") and "T" in doc["exportedAt"]
    assert {t["name"] for t in doc["tags"]} >= {"receipts", "tax 2023", "日本"}
    assert all(isinstance(t["createdAt"], float) for t in doc["tags"])
    assert {"name": "Receipts 2024", "query": "tag:receipts date:2024", "pinned": True} in doc["savedSearches"]
    by_id = {}
    for e in doc["files"]:
        assert set(e) == set(U.ENTRY_KEYS)
        assert e["tags"] or e["favorite"] or e["dismissedLabels"]
        r = api.q("SELECT id FROM files WHERE path = ?", (e["path"],))[0]
        by_id[r["id"]] = e
    assert by_id[9]["favorite"] is True and by_id[10]["dismissedLabels"] == ["receipts"]
    tagged = {r["file_id"] for r in api.q("SELECT DISTINCT file_id FROM file_tags")}
    assert tagged <= set(by_id)
    assert set(doc["settings"]) <= set(U.EXPORT_SETTINGS) and "ui.window" not in doc["settings"]
    json.dumps(doc)


def test_export_save_writes_to_downloads(api, tmp_path):
    r1 = api.call("exportUserData", {"save": True})
    r2 = api.call("exportUserData", {"save": True})
    day = time.strftime("%Y-%m-%d")
    assert r1["path"] == str(tmp_path / "Downloads" / f"Sift tags {day}.sift.json")
    assert r2["path"] == str(tmp_path / "Downloads" / f"Sift tags {day} (2).sift.json")
    doc = json.loads(open(r1["path"], encoding="utf-8").read())
    assert doc["format"] == "sift-userdata" and doc["files"]
    assert oct(os.stat(r1["path"]).st_mode & 0o777) == oct(0o600)


def _lib(api, tmp_path, rid=10, name="lib"):
    root = tmp_path / name
    root.mkdir(exist_ok=True)
    add_root(api, root, rid=rid, name=name)
    return root


def _fresh_index(api):
    """Close `api` and start again on a new, empty index in the same data dir (one engine per data dir)."""
    api.close()
    for suffix in ("", "-wal", "-shm"):
        p = paths.index_db().with_name(paths.index_db().name + suffix)
        if p.exists():
            os.unlink(p)
    return make_state(corpus=False)


def test_import_round_trip_and_matching_rules(api, tmp_path):
    src = api
    # source: three tagged files, one per matching rule, plus one that will stay unmatched
    sroot = _lib(src, tmp_path, name="Photos")
    by_path = add_file(src, 10, sroot, "a/by-path.txt", size=11)
    by_rel = add_file(src, 10, sroot, "b/by-rel.txt", size=22)
    by_hash = add_file(src, 10, sroot, "c/by-hash.txt", size=33, quick_hash="q" * 32)
    lost = add_file(src, 10, sroot, "d/lost.txt", size=44, quick_hash="z" * 32)
    src.call("tagFiles", [by_path, by_rel, by_hash, lost], ["trip"])
    src.call("tagFiles", [by_path], ["alpha"])
    src.call("setFavorite", [by_rel], True)
    src.call("dismissLabel", by_hash, "receipts")
    doc = src.call("exportUserData")
    doc["files"] = [e for e in doc["files"] if e["rootName"] == "Photos"]      # leave the corpus files out
    assert len(doc["files"]) == 4

    dst = _fresh_index(src)
    try:
        _round_trip(dst, doc, sroot, tmp_path)
    finally:
        dst.close()


def _round_trip(dst, doc, sroot, tmp_path):
    # same absolute path for rule 1; same root name + rel path elsewhere for rule 2; renamed copy for rule 3
    droot = tmp_path / "elsewhere" / "Photos"
    droot.mkdir(parents=True)
    add_root(dst, sroot, rid=1, name="Original")
    add_root(dst, droot, rid=2, name="Photos")
    p_id = add_file(dst, 1, sroot, "a/by-path.txt", size=11)
    r_id = add_file(dst, 2, droot, "b/by-rel.txt", size=22)
    h_id = add_file(dst, 2, droot, "renamed/whatever.txt", size=33, quick_hash="q" * 32)
    dst.call("tagFiles", [p_id], ["mine"])                     # existing data is never overwritten
    dst.call("saveSearch", "Receipts 2024", "my own query")
    res = dst.call("importUserData", doc)
    assert res == {"matched": 3, "pending": 1}
    tags = lambda fid: sorted(dst.call("getFile", fid)["tags"])  # noqa: E731
    assert tags(p_id) == ["alpha", "mine", "trip"]
    assert tags(r_id) == ["trip"] and dst.call("getFile", r_id)["favorite"] is True
    assert tags(h_id) == ["trip"]
    assert dst.q("SELECT dismissed FROM file_labels WHERE file_id = ? AND label = 'receipts'", (h_id,))[0]["dismissed"] == 1
    saved = {s["name"]: s["query"] for s in dst.call("listSaved")}
    assert saved["Receipts 2024"] == "my own query" and saved["Big videos"] == "type:video size:>100mb"
    trip = [t for t in doc["tags"] if t["name"] == "trip"][0]
    assert dst.q("SELECT created_at FROM tags WHERE name = 'trip'")[0]["created_at"] == trip["createdAt"]
    pending = dst.userdata.pending()
    assert len(pending) == 1 and pending[0]["relPath"] == "d/lost.txt" and pending[0]["origin"] == "import"
    # importing again changes nothing (union) and does not duplicate the pending entry
    assert dst.call("importUserData", doc) == {"matched": 3, "pending": 1}
    assert tags(p_id) == ["alpha", "mine", "trip"] and len(dst.userdata.pending()) == 1
    # favorite is OR-ed: a backup with favorite false does not clear it
    doc2 = json.loads(json.dumps(doc))
    for e in doc2["files"]:
        e["favorite"] = False
    dst.call("importUserData", doc2)
    assert dst.call("getFile", r_id)["favorite"] is True
    # the pending entry is applied after a later scan finds the file (retry_pending, called by P02)
    found = add_file(dst, 2, droot, "d/lost.txt", size=44, quick_hash="z" * 32)
    assert dst.userdata.retry_pending() == 1
    assert tags(found) == ["trip"] and dst.userdata.pending() == []


def test_import_validation(empty_api):
    for bad in (None, [], {"format": "other"}, {"format": "sift-userdata"}, {"format": "sift-userdata", "version": 2},
                {"format": "sift-userdata", "version": 1, "files": {}}):
        assert _err(empty_api.call, "importUserData", bad) == E_BAD_REQUEST
    res = empty_api.call("importUserData", {"format": "sift-userdata", "version": 1, "files": [
        "junk", {"relPath": "x"}, {"rootName": "r", "relPath": "x", "tags": ["#bad", 'q"uote']},
        {"rootName": "r", "relPath": "y", "tags": ["ok"]}]})
    assert res == {"matched": 0, "pending": 2}


def test_import_settings_only_where_default(empty_api):
    empty_api.call("setSettings", {"ui.sort": "newest"})
    empty_api.call("importUserData", {"format": "sift-userdata", "version": 1,
                                      "settings": {"ui.sort": "relevance", "reading.videoTextAuto": False,
                                                   "log.level": "debug", "history.keepDays": "bad"}})
    s = empty_api.call("getSettings")
    assert s["ui.sort"] == "newest"                  # the user's choice is kept
    assert s["reading.videoTextAuto"] is False       # was default -> taken from the backup
    assert s["log.level"] == "info" and s["history.keepDays"] == 90


def test_pending_expiry_and_organize_entries_never_expire(empty_api):
    ud = empty_api.userdata
    t0 = time.time()
    ud.clock = lambda: t0
    empty_api.call("importUserData", {"format": "sift-userdata", "version": 1, "files": [
        {"rootName": "gone", "relPath": "imported.txt", "tags": ["a"]}]})
    assert ud.add_pending([{"path": "/Volumes/Elsewhere/moved.txt", "tags": ["b"], "favorite": True}]) == 1
    assert {e["origin"] for e in ud.pending()} == {"import", "organize"}
    ud.clock = lambda: t0 + 29 * 86400
    ud.retry_pending()
    assert len(ud.pending()) == 2
    ud.clock = lambda: t0 + 31 * 86400
    ud.retry_pending()
    p = ud.pending()
    assert len(p) == 1 and p[0]["origin"] == "organize" and p[0]["path"] == "/Volumes/Elsewhere/moved.txt"
    ud.clock = lambda: t0 + 3650 * 86400
    ud.retry_pending()
    assert len(ud.pending()) == 1                   # organize entries never expire
    # pending entries are part of every export, so a backup keeps them too
    doc = empty_api.call("exportUserData")
    assert any(e.get("path") == "/Volumes/Elsewhere/moved.txt" and e.get("origin") == "organize" for e in doc["files"])


# ---------------------------------------------------------------------------------------------- snapshots

def _journal_doc(api):
    with api.state.journal_lock:
        r = api.state.journal.execute("SELECT at, doc FROM userdata WHERE id = 1").fetchone()
    return (r["at"], json.loads(r["doc"])) if r else None


def test_snapshot_after_tag_change_is_debounced(api, fast_snapshots):
    ud = api.userdata
    assert _journal_doc(api) is None
    api.call("tagFiles", [1], ["snap-a"])
    api.call("tagFiles", [2], ["snap-b"])
    api.call("setFavorite", [3], True)
    assert _journal_doc(api) is None                # not yet: 0.3 s after the LAST change
    assert wait_until(lambda: _journal_doc(api) is not None, 5)
    time.sleep(0.5)
    assert ud.snapshots == 1
    at, doc = _journal_doc(api)
    names = {t["name"] for t in doc["tags"]}
    assert {"snap-a", "snap-b"} <= names
    daily = paths.userdata_dir() / f"{time.strftime('%Y-%m-%d')}.json"
    assert json.loads(daily.read_text("utf-8")) == doc
    assert oct(os.stat(daily).st_mode & 0o777) == oct(0o600)
    api.call("saveSearch", "after", "x")            # saved-search changes schedule it too
    assert wait_until(lambda: "after" in {s["name"] for s in _journal_doc(api)[1]["savedSearches"]}, 5)


def test_daily_files_keep_14(api):
    folder = paths.userdata_dir()
    for d in range(1, 21):
        (folder / f"2026-01-{d:02d}.json").write_text("{}")
    (folder / "notes.txt").write_text("not a snapshot")
    api.userdata.snapshot()
    names = sorted(p.name for p in folder.iterdir() if U.DAILY_RE.match(p.name))
    assert len(names) == 14 and names[-1] == f"{time.strftime('%Y-%m-%d')}.json"
    assert (folder / "notes.txt").exists()


def test_restore_after_index_rebuild(api, tmp_path):
    api.userdata.snapshot()
    _, doc = _journal_doc(api)
    n_files = len(doc["files"])
    # the index is rebuilt (corrupt -> new empty file); the journal keeps the userdata row
    st = _fresh_index(api)
    try:
        assert {s["name"] for s in st.call("listSaved")} == {"Receipts 2024", "Big videos"}
        assert len(st.userdata.pending()) == n_files
        # a second start does not import it again
        assert st.userdata.restore_if_needed() is None
    finally:
        st.close()


def test_tag_changes_report_library_events(api):
    sub = api.state.bus.subscribe()
    api.call("tagFiles", [4, 5], ["lib-ev"])
    ev = sub.get(2)
    assert ev == ("library", {"added": 0, "changed": 2, "removed": 0, "ids": [4, 5]})
    api.call("deleteTag", "lib-ev")
    assert sub.get(2) == ("library", {"added": 0, "changed": 2, "removed": 0, "ids": [4, 5]})

    class Notifier:
        def __init__(self):
            self.calls = []

        def library(self, **kw):
            self.calls.append(kw)

    class Sched:
        notifier = Notifier()
    api.state.services["scheduler"] = Sched()
    api.call("setFavorite", [6], True)
    assert Sched.notifier.calls == [{"changed": 1, "ids": [6]}]          # the pipeline debounces it
    sub.close()
