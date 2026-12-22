"""FTS write coalescing on the Mac (docs/V2-PLAN.md §8, W3-MAC): one doc_text write per applied result, none when
nothing changed, and exactly the rows and FTS contents the v1 writer left.

`Legacy` below is that v1 writer (write the stage columns, derive, write title and labels, once per input that changed),
kept here as the reference. Both apply the same stage results, built from every file of tests/vectors/corpus.json."""
from __future__ import annotations

import json

import pytest

from sift.core import derive as D
from sift.core import identifiers as I
from sift.core import shared as sh
from sift.db import connection, migrate, repo
from sift.pipeline import apply as A
from sift.stages.base import FILES_WHITELIST, Stage, StageResult
from engine_helper import ROOT

NOW = 1797700000.0
STAGES = ("meta", "text", "ocr", "labels", "speech")
FILE_COLS = ("name", "kind", "ext", "lang", "size", "mtime", "ctime", "taken_at", "duration", "width", "height", "pages",
             "camera", "embedded_title", "audio_tags", "audio_track")


class Legacy:
    """repo/apply as they were before coalescing (doc_text and files writes only)."""

    @staticmethod
    def write_doc(conn, fid, cols):
        names = list(cols)
        conn.execute(f"INSERT INTO doc_text(file_id, {', '.join(names)}) VALUES (?, {', '.join('?' * len(names))}) "
                     f"ON CONFLICT(file_id) DO UPDATE SET {', '.join(f'{n} = excluded.{n}' for n in names)}",
                     [fid] + [cols[n] for n in names])

    @staticmethod
    def flags(conn, fid):
        f, doc, segs, labels = repo.derive_inputs(conn, fid)
        o = D.derive(f, doc, segs, labels, None, repo._tz)
        conn.execute("UPDATE files SET best_date = ?, has_text = ?, has_ocr = ?, has_speech = ?, cats = ?, junk_name = ?, "
                     "smart_title = ? WHERE id = ?", (o["best_date"], o["has_text"], o["has_ocr"], o["has_speech"],
                                                      o["cats"], o["junk_name"], o["smart_title"], fid))
        ex = conn.execute("SELECT title, labels FROM doc_text WHERE file_id = ?", (fid,)).fetchone()
        if ex["title"] != o["doc_title"] or ex["labels"] != o["doc_labels"]:
            conn.execute("UPDATE doc_text SET title = ?, labels = ? WHERE file_id = ?", (o["doc_title"], o["doc_labels"], fid))

    @classmethod
    def upsert(cls, conn, rec):
        cols = {k: v for k, v in rec.items() if k != "id"}
        cols["folder"] = repo._folder_of(cols["path"])
        cols["name_key"] = repo._naming.name_key(cols["name"])
        cols["best_date"] = D.best_date(cols)
        fid = conn.execute(f"INSERT INTO files({', '.join(cols)}) VALUES ({', '.join('?' * len(cols))})",
                           list(cols.values())).lastrowid
        cls.write_doc(conn, fid, {"name": I.name_text(cols["name"]), "path": I.path_text(repo._rel_folder(cols["rel_path"]))})
        cls.flags(conn, fid)
        return fid

    @classmethod
    def apply(cls, conn, fid, stage, r):
        upd = {k: v for k, v in (r.files or {}).items() if k in FILES_WHITELIST}
        if upd:
            conn.execute(f"UPDATE files SET {', '.join(f'{k} = ?' for k in upd)} WHERE id = ?", [*upd.values(), fid])
        if r.doc:
            cls.write_doc(conn, fid, {k: repo._strip_markers(v or "") for k, v in r.doc.items()})
            cls.flags(conn, fid)
        for col, segs in (r.segments or {}).items():
            repo.set_segments(conn, fid, col, segs, flags=False)
            cls.flags(conn, fid)
        if r.labels is not None:
            repo.set_labels(conn, fid, r.labels, "vision", flags=False)
            cls.flags(conn, fid)
        conn.execute("UPDATE tasks SET state = 2 WHERE file_id = ? AND stage = ?", (fid, stage))
        cls.flags(conn, fid)


def _open():
    conn = connection.open_writer(":memory:")
    migrate.migrate(conn, sh.shared_dir() / "schema.sql", sh.shared_dir() / "migrations")
    return conn


def _corpus():
    doc = json.loads((ROOT / "tests" / "vectors" / "corpus.json").read_text(encoding="utf-8"))
    t = {x["name"]: [dict(zip(x["columns"], r)) for r in x["rows"]] for x in doc["tables"]}
    docs = {d["file_id"]: d for d in t["doc_text"]}
    by = {"segments": {}, "file_labels": {}}
    for name, d in by.items():
        for r in t[name]:
            d.setdefault(r["file_id"], []).append(r)
    return t["roots"], [(f, docs.get(f["id"], {}), by["segments"].get(f["id"], []), by["file_labels"].get(f["id"], []))
                        for f in t["files"]]


def _results(f, d, segs, labels):
    """The stage results that would have made this corpus row, in the order the pipeline applies them."""
    def seg(col):
        return [{k: s[k] for k in ("char_start", "char_end", "t_start", "t_end", "page", "line", "box", "symbol")}
                for s in segs if s["col"] == col]
    meta = {k: f[k] for k in ("lang", "ctime", "taken_at", "duration", "width", "height", "pages", "camera", "embedded_title")
            if f.get(k) is not None}
    yield "meta", StageResult(files=meta, doc={"meta": d.get("meta")})
    text = StageResult(doc={k: d.get(k) for k in ("content", "symbols", "meta")},
                       segments={"content": seg("content"), "symbol": seg("symbol")})
    yield "text", text
    yield "ocr", StageResult(doc={"ocr": d.get("ocr")}, segments={"ocr": seg("ocr")})
    yield "speech", StageResult(doc={"transcript": d.get("transcript")}, segments={"transcript": seg("transcript")})
    vis = [{"label": x["label"], "confidence": x["confidence"], "source": "vision"} for x in labels]
    yield "labels", StageResult(labels=vis)
    yield "text", text                                   # read again, nothing new
    yield "labels", StageResult(labels=[])
    yield "text", StageResult(doc={"content": "\x02Harbour\x03 lease, second version " + (d.get("content") or "")[:50]},
                              segments={"content": [], "symbol": []})


def _dump(conn):
    out = {t: [tuple(r.values()) for r in conn.execute(f"SELECT * FROM {t} ORDER BY 1, 2, 3")]
           for t in ("files", "doc_text", "segments", "file_labels")}
    for fts in ("fts_docs", "fts_names"):
        conn.execute(f"INSERT INTO {fts}({fts}, rank) VALUES ('integrity-check', 1)")      # the index matches doc_text
        conn.execute(f"CREATE VIRTUAL TABLE IF NOT EXISTS temp.v_{fts} USING fts5vocab(main, {fts}, 'instance')")
        out[fts] = sorted(tuple(r.values()) for r in conn.execute(f"SELECT * FROM temp.v_{fts}"))
    return out


class _Any(Stage):
    def __init__(self, name):
        self.name = name

    def applies(self, f):
        return False


@pytest.fixture
def env():
    return A.Env(stages={s: _Any(s) for s in STAGES}, now=lambda: NOW)


def _run(conn, env, fid, stage, result):
    conn.execute("INSERT INTO tasks(file_id, stage, state, priority, updated_at) VALUES (?, ?, 1, 1, ?) "
                 "ON CONFLICT(file_id, stage) DO UPDATE SET state = 1, updated_at = excluded.updated_at", (fid, stage, NOW))
    return A.apply_result(conn, {"file_id": fid, "stage": stage, "claimed_at": NOW}, result, env)


def _writes(conn, fn):
    """The statements that wrote doc_text while fn() ran. (The trace repeats a statement for every step of its triggers;
    the number of row writes comes from a trigger of our own.)"""
    conn.execute("CREATE TEMP TABLE IF NOT EXISTS w(n)")
    for op in ("INSERT", "UPDATE"):
        conn.execute(f"CREATE TEMP TRIGGER IF NOT EXISTS w_{op} AFTER {op} ON main.doc_text BEGIN INSERT INTO w VALUES (1); END")
    conn.execute("DELETE FROM w")
    seen = []
    conn.set_trace_callback(seen.append)
    try:
        fn()
    finally:
        conn.set_trace_callback(None)
    seen = list(dict.fromkeys(s for s in seen if s.startswith(("UPDATE doc_text", "INSERT INTO doc_text"))))
    assert len(seen) == conn.execute("SELECT count(*) AS n FROM w").fetchone()["n"], seen
    return seen


def test_corpus_rows_and_fts_are_identical_to_the_v1_writer(env):
    roots, files = _corpus()
    new, old = _open(), _open()
    assert len(files) >= 40
    for conn in (new, old):
        for r in roots:
            conn.execute(f"INSERT INTO roots({', '.join(r)}) VALUES ({', '.join('?' * len(r))})", list(r.values()))
    n_new = n_old = 0
    for f, d, segs, labels in files:
        rec = {k: f[k] for k in ("root_id", "rel_path", "path", *FILE_COLS) if k in f and f[k] is not None}
        rec["first_seen"] = 1.0
        ids = []
        w = _writes(new, lambda: ids.append(repo.upsert_file(new, rec)))
        assert len(w) == 1, w
        n_new += 1
        n_old += len(_writes(old, lambda: ids.append(Legacy.upsert(old, rec))))
        assert ids[0] == ids[1]
        fid = ids[0]
        for stage, result in _results(f, d, segs, labels):
            old.execute("INSERT OR REPLACE INTO tasks(file_id, stage, state, priority, updated_at) VALUES (?, ?, 1, 1, ?)",
                        (fid, stage, NOW))
            w = _writes(new, lambda: _run(new, env, fid, stage, result))
            assert len(w) <= 1, w
            n_new += len(w)
            n_old += len(_writes(old, lambda: Legacy.apply(old, fid, stage, result)))
            a, b = ([dict(c.execute(f"SELECT * FROM {t} WHERE {k} = ?", (fid,)).fetchone())
                     for t, k in (("files", "id"), ("doc_text", "file_id"))] for c in (new, old))
            a[0]["indexed_at"] = b[0]["indexed_at"] = None            # not written by Legacy
            assert a == b, (f["rel_path"], stage)
    new.execute("UPDATE files SET indexed_at = NULL")
    got, want = _dump(new), _dump(old)
    for k in want:
        assert got[k] == want[k], k
    assert len(want["fts_docs"]) > 1000 and len(want["fts_names"]) > 1000
    assert n_new < n_old * 0.6, (n_new, n_old)


def test_nothing_changed_writes_nothing(db, fresh_root, env):
    fid = repo.upsert_file(db, {"root_id": 1, "rel_path": "a/lease.txt", "path": "/Users/u/a/lease.txt", "name": "lease.txt",
                                "ext": "txt", "kind": "text", "mtime": 1.7e9, "first_seen": 1.0})
    res = StageResult(doc={"content": "the lease of the flat"}, segments={"content": [{"char_start": 0, "char_end": 9}]})
    seen = []
    env.on_changed = lambda f, doc: seen.append(doc)
    assert len(_writes(db, lambda: _run(db, env, fid, "text", res))) == 1
    assert _writes(db, lambda: _run(db, env, fid, "text", res)) == []
    assert seen == [True, False]
    assert _writes(db, lambda: repo.set_flags(db, fid)) == []
    assert _writes(db, lambda: repo.set_doc(db, fid, content="the lease of the flat")) == []
    w = _writes(db, lambda: repo.set_doc(db, fid, ocr="stamp"))
    assert len(w) == 1 and "content" not in w[0], w              # only the columns that differ


def test_rename_and_private_write_once(db, fresh_root, env):
    fid = repo.upsert_file(db, {"root_id": 1, "rel_path": "a/IMG_1.jpg", "path": "/Users/u/a/IMG_1.jpg", "name": "IMG_1.jpg",
                                "ext": "jpg", "kind": "image", "mtime": 1.7e9, "first_seen": 1.0})
    _run(db, env, fid, "ocr", StageResult(doc={"ocr": "Boarding pass LIS to OPO"}))
    assert len(_writes(db, lambda: repo.move_file_row(db, fid, 1, "b/Boarding pass.jpg", "/Users/u/b/Boarding pass.jpg"))) == 1
    d = db.execute("SELECT name, path, ocr FROM doc_text WHERE file_id = ?", (fid,)).fetchone()
    assert "Boarding pass" in d["name"] and d["path"] == "b" and d["ocr"]
    assert len(_writes(db, lambda: A._make_private(db, fid))) == 1
    d = db.execute("SELECT * FROM doc_text WHERE file_id = ?", (fid,)).fetchone()
    assert not (d["ocr"] or d["content"] or d["meta"]) and "Boarding" in d["name"]
    db.execute("INSERT INTO fts_docs(fts_docs, rank) VALUES ('integrity-check', 1)")
    assert not db.execute("SELECT 1 FROM fts_docs WHERE fts_docs MATCH 'lis'").fetchall()
