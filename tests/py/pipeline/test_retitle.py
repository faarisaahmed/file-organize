"""Stored titles worked out again after an update (sift.pipeline.retitle): the real index, writer, derive code and search.
Browser twin: tests/web/engine/retitle.test.mjs. Every password is invented. Owner: TITLES."""
from __future__ import annotations

import builtins
import json
import logging
import sqlite3
import sys
import threading
import time
from types import SimpleNamespace

import pytest

from engine_helper import NOW, ROOT

sys.path.insert(0, str(ROOT / "tests" / "py" / "api"))
from api_helpers import add_file, add_root, make_state  # noqa: E402

from sift import paths  # noqa: E402
from sift.core import derive as D  # noqa: E402
from sift.db import repo  # noqa: E402
from sift.db.writer import WriterStopped  # noqa: E402
from sift.pipeline import retitle as R  # noqa: E402

SECRET = "lighthouse4821"
LINE = f"WiFi Password: {SECRET}"
LABEL = "Wi-Fi password card"


@pytest.fixture
def api(data_dir, tmp_path, monkeypatch):
    assert paths.data_dir() == data_dir                              # never the user's own index
    monkeypatch.setattr(R, "START_S", 0.0)
    a = make_state(corpus=False)
    a.dir = tmp_path / "Docs"                                        # never created: nothing here may need the files
    add_root(a, a.dir)
    yield a
    a.close()


@pytest.fixture
def derived(monkeypatch):
    ids: list[int] = []
    real = D.derive

    def spy(f, *a, **k):
        ids.append(f["id"])
        return real(f, *a, **k)
    monkeypatch.setattr(D, "derive", spy)
    return ids


def set_old(c, fid, title):
    c.execute("UPDATE files SET smart_title = ? WHERE id = ?", (title, fid))
    c.execute("UPDATE doc_text SET title = ? WHERE file_id = ?", (title, fid))


def old_photo(api, name, title=LINE, rid=10, **cols):
    """A photo as the first release left it: its text, and the password in its stored title."""
    fid = add_file(api, rid, api.dir / str(rid), name, kind="image", **cols)

    def job(c):
        if not cols.get("sensitivity"):
            repo.set_doc(c, fid, ocr=LINE)
            repo.set_segments(c, fid, "ocr", [{"char_start": 0, "char_end": len(LINE), "box": [0.1, 0.1, 0.8, 0.2]}])
        set_old(c, fid, title)
    api.write(job)
    return fid


def finished(api, fid, *stages):
    for s in stages:
        api.write(lambda c: c.execute("INSERT INTO tasks(file_id, stage, state, priority, updated_at) VALUES (?, ?, 2, 2, 0) "
                                      "ON CONFLICT(file_id, stage) DO UPDATE SET state = 2", (fid, s)))


def vector(api, fid, col):
    api.write(lambda c: c.execute("INSERT INTO embeddings(file_id, col, char_start, char_end, model, vec) "
                                  "VALUES (?, ?, 0, 0, 'potion-base-8M@bf8b0566', x'00000000')", (fid, col)))


def refresh(api):
    t = R.start(api.state)
    if t is not None:
        t.join(60)
        assert not t.is_alive()
    return t


def mark(api):
    r = api.q("SELECT value FROM settings WHERE key = ?", (R.KEY,))
    return json.loads(r[0]["value"]) if r else None


def title(api, fid):
    r = api.q("SELECT f.smart_title AS a, d.title AS b FROM files f JOIN doc_text d ON d.file_id = f.id WHERE f.id = ?", (fid,))[0]
    assert r["a"] == r["b"]
    return r["a"]


def in_title(api, table, word):
    return [r["id"] for r in api.q(f"SELECT rowid AS id FROM {table} WHERE {table} MATCH ?", (f'title:"{word}"',))]


def test_a_stored_title_with_a_password_is_replaced_everywhere(api):
    fid = old_photo(api, "IMG_4821.jpg")
    for c in ("title", "ocr"):
        vector(api, fid, c)
    finished(api, fid, "embed")
    assert in_title(api, "fts_docs", SECRET) == in_title(api, "fts_names", SECRET) == [fid]
    assert api.call("search", SECRET, {})["hits"][0]["smartTitle"] == LINE
    seen, events = [], []
    api.state.writer.on_vectors(seen.append)
    api.state.services["scheduler"] = SimpleNamespace(
        notifier=SimpleNamespace(library=lambda **k: events.append(k)),
        maintenance=SimpleNamespace(note_changes=lambda n: events.append(n)), wake=lambda: events.append("wake"))
    refresh(api)
    assert title(api, fid) == LABEL
    assert in_title(api, "fts_docs", SECRET) == in_title(api, "fts_names", SECRET) == in_title(api, "fts_names", "house48") == []
    for t in ("fts_docs", "fts_names"):
        api.write(lambda c: c.execute(f"INSERT INTO {t}({t}, rank) VALUES ('integrity-check', 1)"))
    hits = api.call("search", SECRET, {})["hits"]
    assert [h["id"] for h in hits] == [fid]                          # found by the text in the photo ...
    assert hits[0]["reason"]["kind"] == "photo_text"                 # ... which says so
    assert hits[0]["smartTitle"] == LABEL
    assert api.call("search", f"title:{SECRET}", {})["hits"] == []
    assert SECRET not in json.dumps(api.call("home")["recent"])
    # the title's vector is gone (the matrix of the search service is told), the other stays, the file is embedded again
    assert [r["col"] for r in api.q("SELECT col FROM embeddings")] == ["ocr"]
    assert seen == [{fid}]
    assert api.q("SELECT state FROM tasks WHERE stage = 'embed'")[0]["state"] == 0
    assert events == [{"changed": 1, "ids": [fid]}, 1, "wake"]


def test_once_per_rule_version(api, derived):
    fid = old_photo(api, "IMG_1.jpg")
    derived.clear()
    refresh(api)
    assert derived == [fid]
    assert mark(api) == {"rules": R.TITLE_RULES, "done": True}
    api.write(lambda c: set_old(c, fid, LINE))
    assert refresh(api) is None and derived == [fid]
    # finished under the rules before these: again
    api.write(lambda c: repo.set_setting(c, R.KEY, {"rules": R.TITLE_RULES - 1, "done": True}))
    refresh(api)
    assert derived == [fid, fid] and title(api, fid) == LABEL
    # a damaged mark starts over
    api.write(lambda c: repo.set_setting(c, R.KEY, {"rules": R.TITLE_RULES, "after": "x"}))
    assert api.write(R.pending) == {"rules": R.TITLE_RULES, "after": 0, "upTo": fid}


def test_a_quit_in_the_middle_goes_on_at_the_next_start(api, derived, monkeypatch):
    monkeypatch.setattr(R, "PAGE", 10)
    ids = [old_photo(api, f"IMG_{1000 + i}.jpg") for i in range(35)]
    derived.clear()
    real, left = api.state.writer.submit, [2]

    def submit(fn, **k):                                             # Sift quits after the second batch
        if left[0] == 0:
            raise WriterStopped("writer stopped")
        left[0] -= 1
        return real(fn, **k)
    first = api.write(R.pending)
    monkeypatch.setattr(api.state.writer, "submit", submit)
    out = R.run(api.state, first, start_s=0)
    monkeypatch.setattr(api.state.writer, "submit", real)
    done = list(derived)
    assert out["batches"] == 2 and not out["done"] and 0 < len(done) <= 20
    assert mark(api) == {"rules": R.TITLE_RULES, "after": done[-1], "upTo": ids[-1]}
    later = old_photo(api, "IMG_9999.jpg")                           # added after the update: its title is current
    derived.clear()
    refresh(api)
    assert done + derived == ids and later not in derived
    assert {title(api, i) for i in ids} == {LABEL}
    assert mark(api)["done"] is True


def test_a_fresh_or_read_only_index_does_no_work(api, derived):
    assert R.start(api.state) is None
    assert mark(api) == {"rules": R.TITLE_RULES, "done": True}
    fid = old_photo(api, "IMG_1.jpg")
    derived.clear()
    assert R.start(api.state) is None and derived == []
    api.write(lambda c: c.execute("DELETE FROM settings WHERE key = ?", (R.KEY,)))
    api.state.readonly = True
    assert R.start(api.state) is None
    assert mark(api) is None and title(api, fid) == LINE


def test_files_that_cannot_be_read_now_are_refreshed_from_stored_text(api, monkeypatch):
    add_root(api, api.dir / "11", rid=11, state="needs_permission")
    add_root(api, api.dir / "12", rid=12, state="offline")
    ids = [old_photo(api, "IMG_1.jpg", rid=11), old_photo(api, "IMG_2.jpg", rid=12, status="offline"),
           old_photo(api, "IMG_3.jpg", status="missing", missing_since=5.0)]
    for i in ids:
        vector(api, i, "title")
        finished(api, i, "ocr", "embed")
    assert not api.dir.exists()
    opened = []
    real = builtins.open
    monkeypatch.setattr(builtins, "open", lambda f, *a, **k: (opened.append(f), real(f, *a, **k))[1])
    refresh(api)
    monkeypatch.undo()
    assert [f for f in opened if str(api.dir) in str(f)] == []
    assert [title(api, i) for i in ids] == [LABEL] * 3
    assert api.q("SELECT count(*) AS n FROM embeddings")[0]["n"] == 0
    # only the vectors are made again, once the file is back; nothing is read again
    assert {(r["stage"], r["state"]) for r in api.q("SELECT stage, state FROM tasks")} == {("ocr", 2), ("embed", 0)}


def test_batches_leave_room_for_urgent_writes_and_searches(api, monkeypatch):
    monkeypatch.setattr(R, "PAGE", 20)
    for i in range(120):
        old_photo(api, f"IMG_{1000 + i}.jpg")
    t = R.start(api.state)
    between = 0
    while t.is_alive():
        api.write(lambda c: c.execute("SELECT 1"))
        api.call("search", "lighthouse", {})
        m = mark(api)
        between += bool(m and not m.get("done"))
        time.sleep(0.01)
    assert between >= 3
    assert api.q("SELECT count(*) AS n FROM files WHERE smart_title = ?", (LABEL,))[0]["n"] == 120


def test_an_odd_file_is_passed_over_and_a_full_disk_is_tried_again(api, monkeypatch, caplog):
    ids = [old_photo(api, f"IMG_{i}.jpg") for i in range(3)]
    real, error = D.derive, [sqlite3.OperationalError("database or disk is full")]

    def derive(f, *a, **k):
        if f["id"] == ids[1]:
            raise error[0]
        return real(f, *a, **k)
    monkeypatch.setattr(D, "derive", derive)
    monkeypatch.setattr(R, "BATCH_S", 60.0)                          # one batch, however slow the machine
    refresh(api)
    assert mark(api) is None and [title(api, i) for i in ids] == [LINE] * 3      # the batch went back as a whole
    error[0] = ValueError(LINE)
    logger = logging.getLogger("sift")
    logger.addHandler(caplog.handler)
    try:
        refresh(api)
    finally:
        logger.removeHandler(caplog.handler)
    assert mark(api)["done"] is True
    assert [title(api, i) for i in ids] == [LABEL, LINE, LABEL]
    assert "title of a file not refreshed: ValueError" in caplog.text
    assert "lighthouse" not in caplog.text and "assword" not in caplog.text


def test_user_data_is_untouched(api):
    # the user renamed one photo, with the password in the name: that is their choice
    ids = [old_photo(api, "IMG_1.jpg"), old_photo(api, f"Router {SECRET}.jpg")]

    def mine(c):
        repo.tag_files(c, ids, [f"wifi {SECRET}", "home"], now=NOW)
        repo.set_favorite(c, ids[:1], True)
        repo.saved_create(c, "Mine", SECRET, now=NOW)
        repo.set_setting(c, "ui.sort", "newest")
    api.write(mine)
    sqls = ["SELECT id, root_id, rel_path, path, folder, name, name_key, favorite, sensitivity, status, first_seen FROM files",
            "SELECT * FROM tags", "SELECT * FROM file_tags", "SELECT * FROM saved_searches", "SELECT * FROM segments",
            "SELECT file_id, name, tags, path, symbols, meta, content, ocr, transcript FROM doc_text",
            f"SELECT * FROM settings WHERE key <> '{R.KEY}'"]
    was = [api.q(s) for s in sqls]
    refresh(api)
    assert [api.q(s) for s in sqls] == was
    assert [title(api, i) for i in ids] == [LABEL] * 2


def test_a_sensitive_file_stays_names_only(api):
    fid = old_photo(api, "IMG_1.jpg", title="Photo \u00b7 3 Mar 2024, 14:02", sensitivity=1, mtime=1709474520.0)
    refresh(api)
    assert title(api, fid) == "Photo \u00b7 3 Mar 2024"
    assert api.q("SELECT sensitivity FROM files")[0]["sensitivity"] == 1
    assert api.q("SELECT content || ocr || transcript AS t FROM doc_text")[0]["t"] == ""
    assert api.q("SELECT count(*) AS n FROM embeddings")[0]["n"] == api.q("SELECT count(*) AS n FROM tasks")[0]["n"] == 0


def test_the_app_starts_it(data_dir, monkeypatch):
    """sift.app's own start-up on an index of the first release (a real AppState, real services, no window)."""
    from sift import app
    monkeypatch.setattr(app.AppState, "arm_watchdog", lambda self, s: threading.Timer(0, lambda: None))
    monkeypatch.setattr(R, "START_S", 0.0)
    a = make_state(corpus=False)
    a.dir = data_dir / "nowhere"
    add_root(a, a.dir, state="offline")
    fid = old_photo(a, "IMG_1.jpg", status="offline")
    a.close()
    st = app.AppState()
    app._startup(st, 0)
    try:
        for _ in range(200):
            with st.readers.read() as c:
                got = c.execute("SELECT smart_title AS t FROM files WHERE id = ?", (fid,)).fetchone()["t"]
            if got == LABEL:
                break
            time.sleep(0.05)
        assert got == LABEL
    finally:
        st.shutdown("quit", exit_watchdog=False)
