"""P05 search service and search/files RPCs (docs/SPEC.md §8, §9.3, §14.1 P05): the service gives exactly the
core.search_flow results (vectors over corpus.json, through the reader pool and the RPC dispatcher), the three
tiers, supersession keyed on (method, channel) with conn.interrupt(), matches, getText (raw text + code-point
marks, astral characters), getFile."""
from __future__ import annotations

import copy
import threading
import time

import pytest

from api_helpers import NOW, add_file, add_root, norm, run_in_thread, vectors, wait_until
from sift.core import shared as sh
from sift.errors import E_BAD_REQUEST, E_NOT_FOUND, E_SUPERSEDED, SiftError
from sift.search.service import SearchService

INFINITE = ("WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c) "
            "SELECT count(*) AS n FROM c")


def _strip(r: dict) -> dict:
    r = dict(r)
    r.pop("tookMs", None)
    return r


# ---------------------------------------------------------------------------------------------- vectors

def test_search_rpc_matches_core_vectors(api):
    api.search.home = None                        # vectors were generated without a home folder
    for e in vectors("search.json"):
        got = api.call("search", e["q"], e["opts"])
        assert norm(_strip(got)) == e["out"], (e["q"], e["opts"])


def test_facets_home_matches_gettext_rpcs_match_core_vectors(api):
    api.search.home = None
    for e in vectors("facets.json"):
        assert norm(api.call("facets", e["q"])) == e["out"], e["q"]
    for e in vectors("home.json"):
        api.state.settings.update({"home.examplesDismissed": bool(e["settings"].get("home.examplesDismissed"))})
        assert norm(api.call("home")) == e["out"]
    for e in vectors("matches.json"):
        assert norm(api.call("matches", e["id"], e["q"], {"limit": e["limit"]})) == e["out"], e
    for e in vectors("gettext.json"):
        opts = {"col": e["col"], "offset": e["offset"], "limit": e["limit"]}
        if e["q"] is not None:
            opts["q"] = e["q"]
        assert norm(api.call("getText", e["id"], opts)) == e["out"], e


# ---------------------------------------------------------------------------------------------- tiers

def test_three_tiers(api, shared):
    r = api.call("search", "ke", {"mode": "typing"})
    assert r["tier"] == "names" and r["total"] > 0
    r = api.call("search", "invoice", {"mode": "submit"})
    assert r["tier"] == "ranked" and r["total"] > 0 and r["hits"][0]["reason"] is not None
    r = api.call("search", "type:photos", {})
    assert r["tier"] == "ranked"                  # filter-only: newest first; total <= rankCap labels it 'ranked' (§8.2)
    dates = [h["date"] for h in r["hits"]]
    assert dates == sorted(dates, reverse=True)
    # a text query with more matches than rankCap is ordered by date (tier 'recent', §8.2)
    small = copy.deepcopy(dict(shared))
    small["constants"] = copy.deepcopy(shared["constants"])
    small["constants"]["search"]["rankCap"] = 2
    svc = SearchService(api.state.readers, shared=small, clock=lambda: NOW)
    r = svc.search("invoice", {"mode": "submit"})
    assert r["total"] > 2 and r["tier"] == "recent"
    dates = [h["date"] for h in r["hits"]]
    assert dates == sorted(dates, reverse=True)


def test_page_limits_are_clamped(api):
    r = api.call("search", "", {"limit": 500})
    assert r["limit"] == 200 and len(r["hits"]) <= 200
    r = api.call("search", "", {"offset": 990, "limit": 50})
    assert r["limit"] == 10 and r["offset"] == 990
    r = api.call("search", "", {"offset": 5000, "limit": 50})
    assert r["hits"] == [] and r["limit"] == 0


@pytest.mark.parametrize("args", [
    [5], ["x", "notadict"], ["x", {"bogus": 1}], ["x", {"mode": "fast"}], ["x", {"sort": "sideways"}],
    ["x", {"limit": True}], ["x", {"limit": "10"}], ["x", {"offset": "5"}], ["x", {"channel": ""}],
    ["x" * 3000],
])
def test_search_bad_arguments(api, args):
    with pytest.raises(SiftError) as ei:
        api.call("search", *args)
    assert ei.value.code == E_BAD_REQUEST


def test_wrong_arg_count_is_bad_request(api):
    with pytest.raises(SiftError) as ei:
        api.call("search")
    assert ei.value.code == E_BAD_REQUEST
    with pytest.raises(SiftError) as ei:
        api.call("getFile", 1, 2)
    assert ei.value.code == E_BAD_REQUEST


# ---------------------------------------------------------------------------------------------- supersession

def _slow(db, stop: threading.Event, started: threading.Event):
    """A cooperative long search: db.check() between short statements, as search_flow does."""
    db.all("SELECT 1 AS x", [])
    started.set()
    while not stop.is_set():
        db.check()
        db.all("SELECT 1 AS x", [])
        time.sleep(0.01)
    return "finished"


def test_newer_search_supersedes_older_on_same_channel_between_statements(api):
    svc, stop, started = api.search, threading.Event(), threading.Event()
    t, box = run_in_thread(lambda: svc.run(lambda db: _slow(db, stop, started), ("search", "main")))
    assert started.wait(5)
    r = svc.search("invoice", {})                 # newer search on 'main'
    assert r["total"] > 0
    t.join(5)
    stop.set()
    assert isinstance(box.get("error"), SiftError) and box["error"].code == E_SUPERSEDED


def test_running_statement_is_interrupted(api):
    svc, started = api.search, threading.Event()

    def forever(db):
        started.set()
        return db.all(INFINITE, [])

    t, box = run_in_thread(lambda: svc.run(forever, ("search", "main")))
    assert started.wait(5)
    time.sleep(0.1)                               # the statement is running now
    t0 = time.monotonic()
    svc.search("invoice", {})
    t.join(5)
    assert not t.is_alive(), "the running statement was not interrupted"
    assert time.monotonic() - t0 < 5
    assert isinstance(box.get("error"), SiftError) and box["error"].code == E_SUPERSEDED
    assert svc.interrupts >= 1
    # the interrupted reader connection went back to the pool in a usable state
    for _ in range(6):
        assert svc.search("invoice", {})["total"] > 0


def test_facets_never_cancels_search_and_channels_are_independent(api):
    svc = api.search
    stop, started = threading.Event(), threading.Event()
    t, box = run_in_thread(lambda: svc.run(lambda db: _slow(db, stop, started), ("search", "main")))
    assert started.wait(5)
    svc.facets("invoice", {"channel": "main"})   # facets on the same channel
    svc.search("invoice", {"channel": "other"})  # search on another channel
    time.sleep(0.1)
    assert t.is_alive()
    stop.set()
    t.join(5)
    assert box.get("result") == "finished", box
    # and a newer facets supersedes an older facets
    stop2, started2 = threading.Event(), threading.Event()
    t2, box2 = run_in_thread(lambda: svc.run(lambda db: _slow(db, stop2, started2), ("facets", "main")))
    assert started2.wait(5)
    svc.search("invoice", {})                     # a search does not cancel facets
    time.sleep(0.05)
    assert t2.is_alive()
    svc.facets("invoice", {})
    t2.join(5)
    stop2.set()
    assert isinstance(box2.get("error"), SiftError) and box2["error"].code == E_SUPERSEDED


def test_superseded_rpc_answers_499_over_http(api, client):
    svc, started = api.search, threading.Event()

    def forever(db):
        started.set()
        return db.all(INFINITE, [])

    real = svc.search

    def slow_search(q, opts=None):
        if q == "slow":
            return svc.run(forever, ("search", "main"))
        return real(q, opts)

    svc.search = slow_search
    t, box = run_in_thread(lambda: client.rpc("search", "slow", {}))
    assert started.wait(5)
    time.sleep(0.1)
    ok = client.rpc("search", "invoice", {})
    assert ok.status_code == 200 and ok.json()["ok"] is True
    t.join(5)
    r = box["result"]
    assert r.status_code == 499 and r.json()["e"]["code"] == E_SUPERSEDED


def test_pending_counts_are_cached_two_seconds(api):
    svc = api.search
    r1 = svc.search("invoice", {})
    assert r1["pending"]["ocr"] == 6
    api.write(lambda c: c.execute("UPDATE tasks SET state = 2"))
    assert svc.search("invoice", {})["pending"]["ocr"] == 6      # cached
    svc._pending = (time.monotonic() - 3, svc._pending[1])
    assert svc.search("invoice", {})["pending"]["ocr"] == 0


# ---------------------------------------------------------------------------------------------- matches / getText / getFile

def test_matches_rpc(api):
    e = vectors("matches.json")[0]
    got = api.call("matches", e["id"], e["q"])
    assert isinstance(got, list)
    with pytest.raises(SiftError) as ei:
        api.call("matches", 999999, "x")
    assert ei.value.code == E_NOT_FOUND
    assert api.call("matches", e["id"], "type:pdf") == []          # no text: nothing to locate


def test_get_text_raw_with_marks_and_astral(api, tmp_path):
    from sift.db import repo
    rid = add_root(api, tmp_path)
    fid = add_file(api, rid, tmp_path, "astral.txt", kind="text")
    text = "\U0001F600 <b>caf\u00e9</b> \U00020000 kestrel & \"quotes\"\nsecond kestrel line \U0001F431"
    api.write(lambda c: repo.set_doc(c, fid, content=text))
    r = api.call("getText", fid, {"q": "kestrel"})
    assert r["text"] == text                       # raw text, never HTML-escaped
    assert r["total"] == len(text) and r["truncated"] is False
    assert len(r["marks"]) == 2
    for a, b in r["marks"]:
        assert text[a:b].lower() == "kestrel"      # code-point offsets (astral chars count as one)
    # a slice: offsets relative to the slice, clipped
    r2 = api.call("getText", fid, {"q": "kestrel", "offset": 3, "limit": 20})
    assert r2["text"] == text[3:23] and r2["truncated"] is True and r2["offset"] == 3
    for a, b in r2["marks"]:
        assert 0 <= a < b <= len(r2["text"])
    with pytest.raises(SiftError) as ei:
        api.call("getText", fid, {"col": "name"})
    assert ei.value.code == E_BAD_REQUEST
    # limit above 200000 is clamped (not refused); non-integers and negatives are still refused
    for big in (200001, 10 ** 9):
        r3 = api.call("getText", fid, {"limit": big})
        assert r3["text"] == text and r3["truncated"] is False
    for bad in (-1, 1.5, "10", True):
        with pytest.raises(SiftError) as ei:
            api.call("getText", fid, {"limit": bad})
        assert ei.value.code == E_BAD_REQUEST, bad
    with pytest.raises(SiftError) as ei:
        api.call("getText", 999999, {})
    assert ei.value.code == E_NOT_FOUND


FILE_DETAIL_KEYS = {"id", "rootId", "name", "smartTitle", "junkName", "kind", "group", "ext", "lang", "folder", "relPath",
                    "size", "date", "mtime", "duration", "width", "height", "favorite", "status", "error",
                    "pendingDeep", "hasThumb", "reason", "moreReasons", "score", "path", "mime", "ctime", "takenAt",
                    "pages", "gps", "camera", "tags", "labels", "suggestedTags", "symbols", "categories", "stages",
                    "duplicates", "available", "unavailableReason", "textStats"}


def test_get_file_shape_and_values(api, tmp_path):
    from sift.db import repo
    rid = add_root(api, tmp_path)
    a = add_file(api, rid, tmp_path, "dupes/a.pdf", kind="pdf", size=100, inode=11)
    b = add_file(api, rid, tmp_path, "dupes/copy of a.pdf", kind="pdf", size=100, inode=12)
    same = add_file(api, rid, tmp_path, "dupes/hardlink.pdf", kind="pdf", size=100, inode=11)
    api.write(lambda c: c.execute("UPDATE files SET content_hash = 'h1' WHERE id IN (?, ?, ?)", (a, b, same)))
    api.write(lambda c: repo.tag_files(c, [a], ["work"]))
    api.write(lambda c: repo.set_labels(c, a, [{"label": "receipt", "confidence": 0.9},
                                               {"label": "dog", "confidence": 0.2}], "vision"))
    api.write(lambda c: repo.set_doc(c, a, content="hello world"))
    api.write(lambda c: repo.set_segments(c, a, "symbol", [{"char_start": 0, "char_end": 5, "line": 3,
                                                             "symbol": "hello"}]))
    api.write(lambda c: repo.enqueue(c, a, {"ocr": 2}))
    d = api.call("getFile", a)
    assert set(d) == FILE_DETAIL_KEYS
    assert d["path"] == str(tmp_path / "dupes/a.pdf") and d["relPath"] == "dupes/a.pdf"
    assert d["tags"] == ["work"]
    assert [l["label"] for l in d["labels"]] == ["receipt"]        # >= minShowConfidence only
    assert d["duplicates"] == [{"id": b, "path": str(tmp_path / "dupes/copy of a.pdf")}]   # same inode excluded
    assert d["symbols"] == [{"name": "hello", "line": 3}]
    assert d["stages"]["ocr"] == "queued" and d["pendingDeep"] is True
    assert d["textStats"]["content"] == len("hello world")
    assert d["available"] is True and d["unavailableReason"] is None
    assert d["hasThumb"] is True and d["group"] == "documents"
    assert "receipts" in d["suggestedTags"]
    api.write(lambda c: repo.dismiss_label(c, a, "receipts"))
    d = api.call("getFile", a)
    assert "receipts" not in d["suggestedTags"]
    with pytest.raises(SiftError) as ei:
        api.call("getFile", 424242)
    assert ei.value.code == E_NOT_FOUND
    for bad in ("1", -1, 0, True, 2 ** 60, None):
        with pytest.raises(SiftError) as ei:
            api.call("getFile", bad)
        assert ei.value.code == E_BAD_REQUEST


def test_get_file_offline_and_missing(api):
    offline = api.q("SELECT id FROM files WHERE root_id = 2 LIMIT 1")[0]["id"]      # corpus root 2 is offline
    d = api.call("getFile", offline)
    assert d["available"] is False and "Archive" in d["unavailableReason"]
    api.write(lambda c: c.execute("UPDATE files SET status = 'missing' WHERE id = 5"))
    d = api.call("getFile", 5)
    assert d["available"] is False and d["unavailableReason"] == "This file was moved or deleted."


def test_search_runs_on_readers_not_writer(api):
    """Searching while the writer is busy with a long job must not wait for it (§8.9)."""
    gate, entered = threading.Event(), threading.Event()

    def long_job(c):
        entered.set()
        gate.wait(5)

    fut = api.state.writer.submit(long_job, urgent=True)
    assert entered.wait(5)
    t0 = time.monotonic()
    assert api.call("search", "invoice", {})["total"] > 0
    assert time.monotonic() - t0 < 2
    gate.set()
    fut.result(5)
