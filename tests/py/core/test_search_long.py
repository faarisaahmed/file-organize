"""Long documents (core/search_flow.py `_first_marks`): a text of more than LONG_TEXT characters is highlighted only up to
its first match. Hits, snippets, pages and lines must be those of the whole highlighted text, wherever the match is.
Owner: SEARCH-SPEED."""
from __future__ import annotations

import random

import pytest

from sift import paths
from sift.core import search_flow as sf
from sift.db import connection, migrate

NOW = 1766400000.0
PAGE = 1500
LEN = 120_000
# where the first match starts: the very start, inside the first part, at the ends of both parts (6,000 and 64,000 less
# the spare), just after them, and near the end of the text
PLACES = [0, 1, 79, 80, 81, 2000, 4200, 4218, 4219, 4220, 5990, 5998, 6000, 6100, 62_200, 62_218, 62_219, 63_995, 64_000, 64_100, 89_900]


class Db:
    def __init__(self, conn):
        self.conn = conn
        self.sql = []

    def all(self, sql, params=()):
        self.sql.append(sql)
        return self.conn.execute(sql, list(params or [])).fetchall()

    def check(self):
        pass


@pytest.fixture(scope="module")
def db():
    conn = connection.open_writer(":memory:")
    migrate.migrate(conn, paths.shared_dir() / "schema.sql", None)
    conn.execute("INSERT INTO roots(id, kind, path, name, added_at, state) VALUES (1, 'path', '/L', 'L', ?, 'ok')", (NOW,))
    rnd = random.Random(3)
    fill = ["alpha", "béta", "gamma\n", "déjà", "𝒙yz", "omega.", "x", "harbours", "wide"]

    def add(i, text, kind="pdf", ext="pdf", col="content"):
        conn.execute("INSERT INTO files(id, root_id, rel_path, path, name, folder, kind, ext, size, mtime, best_date, status, "
                     "indexed_at, first_seen, name_key) VALUES (?, 1, ?, ?, ?, '', ?, ?, 1, ?, ?, 'ok', ?, 0, ?)",
                     (i, f"f{i}.{ext}", f"/L/f{i}.{ext}", f"f{i}.{ext}", kind, ext, NOW - i, NOW - i, NOW, f"f{i}"))
        conn.execute(f"INSERT INTO doc_text(file_id, name, {col}) VALUES (?, ?, ?)", (i, f"f{i}", text))
        conn.executemany("INSERT INTO segments(file_id, col, char_start, char_end, page, symbol, line) VALUES (?, ?, ?, ?, ?, ?, ?)",
                         [(i, col, a, min(a + PAGE, len(text)), a // PAGE + 1, None, None) for a in range(0, len(text), PAGE)]
                         if kind == "pdf" else [(i, "symbol", 5, 9, None, "alpha", 1)])

    def text(at):
        out, n = [], 0
        while n < LEN:
            w = rnd.choice(fill) + " "
            out.append(w)
            n += len(w)
        s = "".join(out)[:LEN].replace("harbours", "seawalls")
        s = s[:max(0, at - 1)] + (" " if at else "") + "lease of the harbour " + s[at + 21:]
        return s[:70_000] + " lease lease harbour lease " + s[70_000:]

    for i, at in enumerate(PLACES, 1):
        add(i, text(at))
        add(100 + i, text(at), kind="code", ext="py")
        add(200 + i, text(at), col="transcript")
    conn.commit() if conn.in_transaction else None
    yield Db(conn)
    conn.close()


QUERIES = ["lease", "leas", "harbour", "lease harbour", '"lease of the harbour"', '"the harbour" lease', "lease OR nothere",
           "lease -zebra", "lease type:pdf", "said:lease", "harbour NEAR(lease harbour, 4)", "leese harbour", "lease missingword"]


@pytest.mark.parametrize("mode", ["typing", "submit"])
def test_the_same_reasons_as_from_the_whole_text(db, monkeypatch, mode):
    opts = {"mode": mode, "limit": 100}
    found = 0
    for q in QUERIES:
        db.sql.clear()
        got = sf.run_search(db, q, opts, NOW)
        short = any("temp.sift_first" in s for s in db.sql)
        with monkeypatch.context() as m:
            m.setattr(sf, "LONG_TEXT", 0)                    # always the whole text
            db.sql.clear()
            want = sf.run_search(db, q, opts, NOW)
            assert not any("temp.sift_first" in s for s in db.sql)
        got.pop("tookMs", None), want.pop("tookMs", None)
        assert got == want, (q, mode)
        assert short or not got["total"] or "NEAR" in q, (q, mode, got["total"])
        found += got["total"]
    assert found > 500


def test_the_place_of_the_first_match(db):
    hits = {h["id"]: h for h in sf.run_search(db, "lease type:pdf", {"mode": "submit", "limit": 100}, NOW)["hits"]}
    for i, at in enumerate(PLACES, 1):
        at = min(at, 70_001)                     # every text also has the word there
        r = hits[i]["reason"]
        assert r["page"] == at // PAGE + 1, (at, r)
