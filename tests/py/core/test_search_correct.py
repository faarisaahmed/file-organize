"""Spell correction in search_flow (docs/SPEC.md §8.3): step 6 `corrected` (no results) and step 7 `didYouMean`
(0 < total < fuzzy.didYouMeanBelow, neighbour in >= didYouMeanRatio x the term's own documents), on a tiny
hand-built index so each threshold is exercised exactly."""
from __future__ import annotations

import pytest

from engine_helper import NOW
from sift.core import plan, search_flow
from sift.db import repo


class DB:
    def __init__(self, conn):
        self.conn = conn

    def all(self, sql, params):
        return [dict(r) for r in self.conn.execute(sql, params).fetchall()]

    def check(self):
        pass


def _index(db, docs: list[str]):
    db.execute("INSERT INTO roots(id, kind, path, name, added_at) VALUES (1, 'path', '/Users/u', 'u', 0)")
    for i, text in enumerate(docs, 1):
        fid = repo.upsert_file(db, dict(root_id=1, rel_path=f"d/f{i}.txt", path=f"/Users/u/d/f{i}.txt",
                                        name=f"f{i}.txt", kind="text", ext="txt", mtime=NOW - i, size=len(text)))
        repo.set_doc(db, fid, content=text)
    for sql, params in plan.plan_vocab():
        db.execute(sql, params)
    return DB(db)


def run(d, q, **opts):
    o = {"mode": "submit", "sort": "relevance", "offset": 0, "limit": 20, **opts}
    return search_flow.run_search(d, q, o, NOW, None)


@pytest.fixture
def idx(db):
    # 'receipts' in 12 documents, the misspelling 'reciept' in exactly one, 'forecast' in 4, 'forcast' in one
    docs = [f"monthly receipts batch {i}" for i in range(12)]
    docs += ["the reciept zebracorn", "forcast weather", "forecast one", "forecast two", "forecast three",
             "forecast four"]
    return _index(db, docs)


def test_did_you_mean_when_neighbour_is_ten_times_as_common(idx):
    r = run(idx, "reciept")
    assert r["total"] == 1 and r["corrected"] is None
    assert r["didYouMean"] == "receipts"
    r = run(idx, "reciept zebracorn")
    assert r["total"] == 1 and r["didYouMean"] == "receipts zebracorn"


def test_no_did_you_mean_below_ratio(idx):
    r = run(idx, "forcast")               # forecast: 4 docs < 10 x 1
    assert r["total"] == 1 and r["didYouMean"] is None and r["corrected"] is None


def test_no_did_you_mean_at_or_above_threshold_or_without_neighbour(idx):
    r = run(idx, "receipts")              # 12 results: >= didYouMeanBelow
    assert r["total"] == 12 and r["didYouMean"] is None
    r = run(idx, "zebracorn")             # 1 result, no neighbour
    assert r["total"] == 1 and r["didYouMean"] is None


def test_phrases_prefixes_and_no_correct_are_left_alone(idx):
    assert run(idx, '"reciept"')["didYouMean"] is None
    assert run(idx, "reciept", noCorrect=True)["didYouMean"] is None
    r = run(idx, '"recepits"')            # phrase with no results: no correction either
    assert r["total"] == 0 and r["corrected"] is None
    assert run(idx, "recepitz*")["corrected"] is None


def test_corrected_when_nothing_matches(idx):
    r = run(idx, "recepits")              # unknown word, 0 results -> re-run with the surface word
    assert r["corrected"] == "receipts" and r["total"] == 12 and r["didYouMean"] is None
    r = run(idx, "recepits zzzzqqqq")     # one unknown term without a correction -> no correction at all
    assert r["corrected"] is None and r["total"] == 0
