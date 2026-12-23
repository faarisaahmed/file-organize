"""Spec rules of the core modules that are easier to state than to read off vectors (docs/SPEC.md §8, §11)."""
from __future__ import annotations

import random

from sift.core import exclusions, naming, query_parser, segments, snippet

NOW = 1797700000.0


def test_parser_never_raises_on_random_input(shared):
    rnd = random.Random(1)
    alphabet = 'abc XYZ:"()-*|~/\\\x00\x02\x03éü😀𠀀 OR AND NOT NEAR tag:is:type:date:..<>=,#'
    for _ in range(2000):
        q = "".join(rnd.choice(alphabet) for _ in range(rnd.randrange(0, 60)))
        cq = query_parser.build(q, now=NOW, home="/Users/u", prefix_last=rnd.random() < 0.5, shared=shared)
        j = cq.to_json()
        assert isinstance(j["params"], list)
        assert j["where"].count("?") == len(j["params"])


def test_tag_is_always_a_filter_and_status_default(shared):
    cq = query_parser.build('tag:"tax 2023" tag:receipts', now=NOW, shared=shared)
    assert cq.match is None
    assert cq.where.count("COLLATE NOCASE") == 2
    assert "tax 2023" in cq.params and "receipts" in cq.params
    assert "f.status IN ('ok', 'offline')" in cq.where
    assert "f.status IN ('ok', 'offline')" not in query_parser.build("is:missing", now=NOW, shared=shared).where


def test_chip_spans_are_code_points(shared):
    q = "😀😀 type:pdf"
    cq = query_parser.build(q, now=NOW, shared=shared)
    chip = cq.chips[0]
    s, e = chip["span"]
    assert list(q)[s:e] == list(chip["raw"])


def test_scope_requires_every_positive_term_in_one_group(shared):
    assert query_parser.build("said:passport heard:drawer", now=NOW, shared=shared).scope == "transcript"
    assert query_parser.build("said:passport drawer", now=NOW, shared=shared).scope is None
    assert query_parser.build("name:a filename:b", now=NOW, shared=shared).scope == "name"


def test_home_none_makes_tilde_a_warning(shared):
    cq = query_parser.build("in:~/Documents", now=NOW, home=None, shared=shared)
    assert cq.warnings


def test_escape_marked_only_mark_tags():
    html = snippet.escape_marked("<b>x</b> \x02hit\x03 & 'q'")
    assert html.replace("<mark>", "").replace("</mark>", "").count("<") == 0
    assert "<mark>hit</mark>" in html


def test_locate_code_lines_counts_newlines():
    hits = segments.locate("a\nb\n\x02c\x03", "content", [], "code")
    assert hits[0]["line"] == 3 and hits[0]["charStart"] == 4


def test_locate_symbols_maps_a_word_hit_to_the_symbol_it_belongs_to():
    # "parse invoice" marks the two FTS tokens of "parse_invoice" (and its split words); why-it-matched must name
    # the symbol and its definition line, not the bare word (P13 e2e: `berth allocation` in harbour_master.py)
    segs = [{"symbol": "InvoiceTotals", "line": 10}, {"symbol": "parse_invoice", "line": 4}]
    marked = "\x02parse\x03_\x02invoice\x03 \x02parse\x03 \x02invoice\x03 InvoiceTotals invoice totals"
    hits = segments.locate(marked, "symbols", segs, "code")
    assert hits[0] == {"charStart": 0, "symbol": "parse_invoice", "line": 4}
    assert hits[1]["symbol"] == "parse_invoice" and hits[1]["line"] == 4
    # a standalone split word with no symbol of that name keeps the word, without a line
    assert hits[2] == {"charStart": 14, "symbol": "parse"}
    # an exact symbol token still wins over its surroundings; code points, not UTF-16 units
    hits = segments.locate("𝔸 \x02InvoiceTotals\x03", "symbols", segs, "code")
    assert hits == [{"charStart": 2, "symbol": "InvoiceTotals", "line": 10}]


def test_resolve_conflict_never_returns_taken_key():
    taken = {naming.name_key(n) for n in ["a.txt", "a (2).txt", "a (3).txt"]}
    out = naming.resolve_conflict("A.TXT", set(taken))
    assert naming.name_key(out) not in taken


def test_sensitive_defaults_toggle():
    assert exclusions.classify(".ssh/id_ed25519", False, {}, True) == "names_only"
    assert exclusions.classify(".ssh/id_ed25519", False, {}, False) == "index"
    assert exclusions.classify("node_modules/x.js", False, {}, False) == "skip"


def test_tier_is_total_against_rank_cap_for_every_query(shared):
    """§6.1/§8.2: 'recent' means total > rankCap; filter-only and empty queries are 'ranked' below it."""
    from sift.core import plan
    cap = int(shared["constants"]["search"]["rankCap"])
    for q in ("", "type:pdf", "is:screenshot", "invoice"):
        cq = query_parser.build(q, now=NOW, home="/Users/u", shared=shared)
        for total, want in ((0, "ranked"), (26, "ranked"), (cap, "ranked"), (cap + 1, "recent")):
            sql, _params, tier = plan.plan_page(cq, total, {"limit": 50, "offset": 0}, shared)
            assert tier == want == plan.tier_for(total, shared), (q, total)
            if not cq.match:
                assert "ORDER BY f.best_date DESC" in sql and "bm25" not in sql


# ------------------------------------------------------------------ v2 settings (docs/V2-PLAN.md §7.1, W1-CORE)
V2_SETTINGS = {"search.recent": [], "search.rememberRecent": True, "search.meaning": True, "saved.seenAt": {},
               "ui.sidebar": "auto", "ui.sidebarCollapsed": [], "ui.sidebarHidden": []}


def test_v2_settings_defaults_and_validators():
    import pytest
    from sift import settings
    from sift.errors import SiftError
    for k, v in V2_SETTINGS.items():
        assert settings.DEFAULTS[k] == v, k
    ok = [{"search.recent": ["q%d" % i for i in range(20)]}, {"search.rememberRecent": False}, {"search.meaning": False},
          {"saved.seenAt": {"1": 1797700000, "12": 0.5}}, {"ui.sidebar": "hidden"}, {"ui.sidebar": "shown"},
          {"ui.sidebarCollapsed": ["tags", "saved"]}, {"ui.sidebarHidden": ["place:music", "folder:/" + "x" * 4000]}]
    for p in ok:
        assert settings.validate(p) == p
    bad = [{"search.recent": [""]}, {"search.recent": ["q%d" % i for i in range(21)]}, {"search.recent": "x"},
           {"search.recent": [1]}, {"search.meaning": 1}, {"search.rememberRecent": None}, {"saved.seenAt": []},
           {"saved.seenAt": {"x": 1}}, {"saved.seenAt": {"1": -1}}, {"saved.seenAt": {"1": True}},
           {"saved.seenAt": {"\u00b2": 1}}, {"saved.seenAt": None}, {"ui.sidebar": "auto "}, {"ui.sidebar": None},
           {"ui.sidebarCollapsed": [""]}, {"ui.sidebarCollapsed": {}}, {"ui.sidebarHidden": [""]}, {"ui.sidebarHidden": "x"}]
    for p in bad:
        with pytest.raises(SiftError):
            settings.validate(p)


def test_v2_settings_round_trip_through_the_index(data_dir):
    """Mac: the new keys persist through the index settings table and come back on the next start; bad stored rows
    fall back to the defaults; the history keys never reach an export."""
    from sift import settings
    from sift.search import userdata
    stored: dict = {}
    s = settings.Settings()
    s.attach_db({}, lambda patch: stored.update(patch))
    patch = {"search.recent": ["harbour ferry", "invoice"], "search.rememberRecent": False, "search.meaning": False,
             "saved.seenAt": {"1": 1797700000.0}, "ui.sidebar": "hidden", "ui.sidebarCollapsed": ["tags"],
             "ui.sidebarHidden": ["place:music"]}
    out = s.update(patch)
    for k, v in patch.items():
        assert out[k] == v and stored[k] == v
    s2 = settings.Settings()
    s2.attach_db(stored, lambda patch: None)
    assert {k: s2.get(k) for k in patch} == patch
    s3 = settings.Settings()
    s3.attach_db({"ui.sidebar": "sideways", "search.recent": "x", "saved.seenAt": {"a": 1}}, lambda patch: None)
    assert s3.get("ui.sidebar") == "auto" and s3.get("search.recent") == [] and s3.get("saved.seenAt") == {}
    s3.get("search.recent").append("mutated")                     # get() returns a copy
    assert s3.get("search.recent") == [] and settings.DEFAULTS["search.recent"] == []
    assert settings.NEVER_EXPORT == ("search.recent", "saved.seenAt", "ui.sidebarHidden", "organize.rules")
    assert not set(settings.NEVER_EXPORT) & set(userdata.EXPORT_SETTINGS)


def test_add_root_emits_settings_event_with_first_run(data_dir, tmp_path):
    """B1 (Mac): writing ui.firstRunAt when the first folder is added is followed by a `settings` event."""
    import os
    import sys
    from pathlib import Path
    sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "pipeline"))
    import pl_helpers as P
    lib = Path(os.path.realpath(tmp_path)) / "Lib"
    lib.mkdir()
    P.write(lib / "a.txt", "a")
    st = P.new_state(data_dir)
    try:
        sub = st.bus.subscribe()
        _sched, roots = P.make_pipeline(st, {}, start=False)
        roots.add({"source": "path", "path": str(lib)})
        got = []
        while True:
            ev = sub.get(timeout=0.2)
            if ev is None:
                break
            got.append(ev)
        events = [d for t, d in got if t == "settings"]
        assert events and isinstance(events[-1]["ui.firstRunAt"], float)
    finally:
        P.close_state(st)
