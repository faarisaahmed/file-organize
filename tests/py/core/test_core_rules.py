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
