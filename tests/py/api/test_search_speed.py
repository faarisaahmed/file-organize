"""What keeps the Mac's searches fast besides the statements (search/service.py, db/connection.py): the warm-up after the
first Home, the index over the names, the reader that is lent again. Owner: SEARCH-SPEED."""
from __future__ import annotations

from types import SimpleNamespace

from api_helpers import wait_until
from sift.core import search_flow
from sift.db import connection
from sift.search import service


def test_first_home_warms_the_index_up_once(api, monkeypatch):
    seen = []
    real = search_flow.run_search
    monkeypatch.setattr(search_flow, "run_search", lambda db, q, o, *a, **k: (seen.append((q, o.get("mode"))), real(db, q, o, *a, **k))[1])
    api.call("home")
    warm = lambda: [x for x in seen if x[0] == service.WARM_QUERY]  # noqa: E731 - Home itself may search too
    wait_until(lambda: len(warm()) == 2)
    api.call("home")
    assert warm() == [(service.WARM_QUERY, "typing"), (service.WARM_QUERY, "submit")]


def test_a_warm_up_that_fails_says_nothing(api, monkeypatch):
    def broken(*a, **k):
        raise RuntimeError("closing")
    monkeypatch.setattr(search_flow, "run_search", broken)
    api.search._warm()


def test_the_index_over_the_names_changes_no_result(api):
    before = api.call("search", "in", {"mode": "typing"})
    api.state.services["models"] = SimpleNamespace(is_ready=lambda m: False)
    api.search.attach_meaning(api.state)
    api.write(lambda c: None)                                       # after the statement that makes the index
    with api.state.readers.read() as c:
        assert c.execute("SELECT count(*) AS n FROM sqlite_master WHERE name = 'doc_text_name'").fetchone()["n"] == 1
    after = api.call("search", "in", {"mode": "typing"})
    before.pop("tookMs"), after.pop("tookMs")
    assert before == after and before["total"]


def test_the_reader_given_back_last_is_lent_again(api):
    pool = api.state.readers
    with pool.read() as a, pool.read() as b:
        assert a is not b
    with pool.read() as c:
        assert c is a                                               # `a` came back after `b`
        assert c.execute("PRAGMA mmap_size").fetchone()["mmap_size"] == connection.MMAP_BYTES
