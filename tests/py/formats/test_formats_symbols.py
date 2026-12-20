"""symbol_defs (name + 1-based line + code-point span) for >= 10 languages (docs/SPEC.md §5.1 segments 'symbol',
§14.1 P03)."""
from __future__ import annotations

import make_fixtures as mf
import pytest

from formats_helpers import run_stages
from sift.core.lang import detector
from sift.formats.symbols import symbol_defs, symbols_column

EXPECTED = {
    "parse_invoice.py": [("parse_invoice", 4), ("InvoiceTotals", 10), ("grand_total", 11)],
    "kestrel.ts": [("render_kestrel", 3)],
    "cart.js": [("addToCartPelican", 1)],
    "main.go": [("lighthouseBeacon", 5)],
    "lib.rs": [("ferry_timetable_rs", 3)],
    "ledger.rb": [("reconcile_ledger_rb", 2)],
    "Invoice.java": [("totalInvoiceJava", 2)],
    "Route.kt": [("planRouteKotlin", 1)],
    "Album.swift": [("shufflePhotosSwift", 4)],
    "quota.c": [("check_quota_c", 3)],
    "Budget.cs": [("ForecastBudgetCs", 3)],
    "receipt.php": [("print_receipt_php", 2)],
    "deploy.sh": [("deploy_staging_sh", 2)],
    "report.sql": [("quarterly_report_sql", 1)],
    "tide.lua": [("tide_table_lua", 1)],
    "Voyage.scala": [("chartCourseScala", 2)],
    "Parser.hs": [("parseManifestHs", 3)],
    "server.ex": [("start_beacon_ex", 2)],
}


@pytest.mark.parametrize("name", sorted(EXPECTED))
def test_symbol_defs(name):
    src = mf.CODE[name]
    lang = detector().detect(name, src)["language"]
    defs = symbol_defs(lang, src, 2_000_000)
    got = {(n, line) for n, line, _a, _b in defs}
    for want in EXPECTED[name]:
        assert want in got, (name, want, got)
    lines = src.split("\n")
    for n, line, a, b in defs:
        assert src[a:b] == n                                # the span covers the name itself
        assert n in lines[line - 1]
    starts = [a for _n, _l, a, _b in defs]
    assert len(starts) == len(set(starts))                  # segments PK (file_id, col, char_start)


def test_at_least_ten_languages():
    langs = {detector().detect(n, mf.CODE[n])["language"] for n in EXPECTED}
    assert len(langs) >= 10


def test_symbols_column_splits_identifiers():
    col = symbols_column([("parseInvoice", 1, 0, 12), ("grand_total", 2, 20, 31)])
    assert "parseInvoice" in col and "grand_total" in col
    assert "parse" in col and "invoice" in col.lower() and "grand total" in col


def test_max_symbols_and_chars():
    src = "".join(f"def fn_{i}():\n    pass\n" for i in range(50))
    assert len(symbol_defs("Python", src, 2_000_000, max_symbols=10)) == 10
    short = symbol_defs("Python", src, 40)
    assert all(b <= 40 for _n, _l, _a, b in short)


def test_symbol_segments_from_stage(fixtures_tree):
    root, manifest = fixtures_tree
    for e in manifest["entries"]:
        if (e["expect"] or {}).get("reasonKind") != "code" or "line" not in e["expect"] \
                or not e["query"].startswith("symbol:"):
            continue
        _m, t, _ = run_stages(root / e["file"])
        segs = {s["symbol"]: s for s in t.segments["symbol"]}
        sym = e["query"].split(":", 1)[1]
        assert segs[sym]["line"] == e["expect"]["line"], e
