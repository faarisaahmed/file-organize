#!/usr/bin/env python3
"""Generate the folder core vectors (docs/progress/V2-W4-FOLDERS-ENGINE.md). Owner: W4-FOLDERS-ENGINE.

    python tools/gen_vectors_folders.py            write tests/vectors/folders.json
    python tools/gen_vectors_folders.py --check    fail if it differs from a fresh generation

Entries: {fn, args, out}. Every `out` comes from mac/sift/core/folders.py; engine/core/folders.js must match
(tests/js/core/folders.test.mjs).
"""
from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "mac"))

from sift.core import folders  # noqa: E402

OUT = ROOT / "tests" / "vectors" / "folders.json"
NOW = 1797700000.0
NAMES = ["Week 10", "week 2", "Week 1", "week 02", "2024", "2023", "Älbum", "album", "Zoo", "_x", "1 2 3", "1 2", "10", "9", "Ω", "ß", "ss"]


def natural(names: list) -> list:
    return sorted(names, key=lambda n: (folders.natural_key(n), n))


def rows_of(pairs: list) -> list:
    return [{"folder": f, "n": n} for f, n in pairs]


def rule(rid: str = "r1", match=None, dest=None, **kw) -> dict:
    return {"id": rid, "name": "Rule", "enabled": True, "match": match or {"kinds": ["photos"]},
            "dest": dest or {"rootId": 1, "rel": "Pictures"}, **kw}


def cases() -> list:
    out: list = []

    def add(fn: str, *args) -> None:
        f = natural if fn == "natural" else getattr(folders, fn)
        out.append({"fn": fn, "args": json.loads(json.dumps(args)), "out": f(*args)})

    add("natural", NAMES)
    for n in ["Dr. Smith", "  Trip  to   Rome ", "a/b:c", ".hidden", "...", "", "x" * 200, "é" * 200, "日本" * 80, "a\x00b\nc", "a·b", "v1.2",
              None, 5, "e\u0301t\u00e9"]:
        add("clean_folder_name", n)
    for n in ["con", "a<b>?", "name. ", "...", "PROGRA~1", "v1.2.", "Fine"]:
        add("clean_folder_name", n, True)
    add("free_folder_name", "New", [])
    add("free_folder_name", "New", ["new"])
    add("free_folder_name", "v1.2", ["v1.2", "v1.2 (2)"])
    for r in ["", None, "a//b/", "./a/./b", "a/../b", "..", 5, "a\x00", "e\u0301", "/a/"]:
        add("clean_rel", r)
    for a in [("/R", "/R"), ("/R/a/B", "/r"), ("/Rx/a", "/R"), ("/R/a", "/R/a/b"), ("/Û/x", "/û"), ("/😀/x y", "/😀")]:
        add("rel_of", *a)
    for b in ["/Users/u/Documents", "/R/My Docs", "/R/a(b)", '/R/a"b', '/R/5" disks', '/R/27"', "/R/日本", "/R/a-b_c.d", "/R/e\u0301"]:
        add("folder_query", b)

    add("plan_folder_counts", "/R/a")
    add("plan_folder_gone", "/R/a")
    for deep in (False, True):
        add("plan_folder_total", "/R/a", deep)
        for s in ("name", "newest", "largest", "relevance"):
            add("plan_folder_files", "/R/a", s, 50, 100, deep)
    rows = rows_of([("/R", 3), ("/R/a", 2), ("/R/a/b", 4), ("/R/A/c", 1), ("/R/week 10", 1), ("/R/Week 9", 2), ("/R/gone", 2),
                    ("/R/deep/er/est", 7), ("/Rx", 9)])
    gone = rows_of([("/R", 1), ("/R/gone", 2), ("/r/a", 1)])
    add("folder_view", "/R", rows, gone)
    add("folder_view", "/R", rows, gone, ["a", "Gone", "Empty", "Week 10"], {"A": "node", "empty": "git", "other": "x"})
    add("folder_view", "/R/deep", rows_of([("/R/deep/er/est", 7)]), [], [], {})
    add("folder_view", "/E", [], [])

    for t in ["Invoice_ACME-0231.pdf", "IMG_2031", None, "", "Über Große STRASSE straße", "final draft copy", "日本語の文書 test", "a1b2c3 word"]:
        add("words_of", t)
    files = [{"name": "Invoice ACME 1.pdf", "smart_title": None, "ext": "pdf", "cats": 8},
             {"name": "scan0002.pdf", "smart_title": "ACME invoice March", "ext": "pdf", "cats": 12},
             {"name": "notes.docx", "smart_title": "", "ext": "docx", "cats": 0}]
    feats = [folders.similar_features(files, [["Work", "2024"], ["Work"], []]),
             folders.similar_features(files[:1], [[]]),
             {"tags": ["taxes"], "words": [], "exts": ["pdf"], "cats": []},
             {"tags": ["a", "b"], "words": ["acme"], "exts": ["pdf", "docx"], "cats": ["music"]},
             {"tags": [], "words": [], "exts": ["jpg"], "cats": ["screenshot", "photo"]}]
    add("similar_features", files, [["Work", "2024"], ["Work"], []])
    add("similar_features", files[:1], [[]])
    add("similar_features", [{"name": "x", "smart_title": None, "ext": "", "cats": 0}], [["b", "a"]])
    add("similar_features", [files[0]] * 9 + [files[2]], [["zz"]] * 3 + [["10", "9"]] * 4 + [[]] * 3)
    for f in feats:
        add("plan_similar", f, [4, 5], [1, 2])
    add("plan_similar", feats[0], [4], [])
    add("plan_totals", ["/R/a", "/R/b"])

    def hit(folder: str, n: int, root: int = 1) -> dict:
        return {"root_id": root, "folder": folder, "n": n}
    found = [["tag", [hit("/R/Taxes", 8), hit("/R/Downloads", 9), hit("/R", 5), hit("/R/a", 1)]],
             ["name", [hit("/R/taxes", 2), hit("/R/Clients/ACME", 6), hit("/R/code/app/docs", 50), hit("/S/ACME", 6, 2)]],
             ["category", [hit("/R/Receipts", 1200), hit("/R/_Sift Trash/x", 9), hit("/R/Desktop/x", 30), hit("/Q/x", 30, 9)]],
             ["type", [hit("/R/Taxes", 9), hit("/R/Books", 400), hit("/R/b", 10)]]]
    totals = rows_of([("/R/Taxes", 10), ("/R/Downloads", 400), ("/R", 20), ("/R/a", 90), ("/R/Clients/ACME", 7),
                      ("/R/code/app/docs", 50), ("/S/ACME", 6), ("/R/Receipts", 1300), ("/R/Books", 401), ("/R/b", 5000)])
    ctx = {"bases": {"1": "/R", "2": "/S"}, "from": ["/R/Downloads"], "projects": {"1": ["code/app"]}, "inProject": False}
    key = {"tag": "tags", "name": "words", "category": "cats", "type": "exts"}
    for f in feats:
        add("rank_destinations", f, [x for x in found if f[key[x[0]]]], totals, ctx)
    add("rank_destinations", feats[0], found, totals, {**ctx, "inProject": True, "from": ["/R/Taxes", "/R/Downloads"]}, 20)
    add("rank_destinations", feats[0], found, totals, {**ctx, "projects": {"1": [""]}}, 20)
    add("rank_destinations", feats[0], [], [], ctx)

    good = [rule(), rule(match={"tags": ["Taxes"]}, template=None), rule(match={"olderThanDays": 365}, dest={"rootId": 1, "rel": ""}, template="{yyyy}"),
            rule(match={"project": "app", "kinds": ["documents"]}, **{"from": {"rootId": 2, "rel": "code"}}), rule(template="{yyyy}/{mm}", **{"from": None})]
    bad = [None, [], {}, rule(rid=""), rule(rid="a b"), rule(rid="x" * 41), rule(name=5), rule(name="n" * 81), rule(enabled=1), rule(match={"foo": 1}),
           {**rule(), "match": {}}, rule(match={"kinds": []}), rule(match={"kinds": ["nope"]}), rule(match={"kinds": "photos"}), rule(match={"tags": [""]}),
           rule(match={"tags": [" "]}), rule(match={"olderThanDays": 0}), rule(match={"olderThanDays": True}), rule(match={"olderThanDays": 1.5}),
           rule(match={"project": ""}), rule(dest={"rootId": "1", "rel": "a"}), rule(dest={"rootId": 0, "rel": "a"}), rule(dest={"rootId": 1, "rel": "../a"}),
           rule(dest={"rootId": 1, "rel": ""}), rule(dest={"rootId": 1}), rule(dest={"rootId": 1, "rel": None}), rule(dest={"path": "/x"}),
           rule(dest={"rootId": 1, "rel": "_SIFT trash/a"}), rule(template="{dd}"), rule(template=1), rule(**{"from": {"rootId": 1, "rel": ".."}}),
           rule(**{"from": 5}), rule(extra=1)]
    for r in good + bad:
        add("rule_problem", r)
    add("valid_rules", [])
    add("valid_rules", [rule("a"), rule("b")])
    add("valid_rules", [rule("a"), rule("a")])
    add("valid_rules", [rule(f"r{i}") for i in range(51)])
    add("valid_rules", {"a": 1})
    for r in good:
        add("rule_source", r)
        add("plan_rule", r, "/S/code" if r.get("from") else "/R", NOW)
    add("plan_rule", rule(match={"tags": ["a", "b"], "kinds": ["photos", "videos"], "olderThanDays": 30}, **{"from": {"rootId": 1, "rel": "Downloads"}}),
        "/R/Downloads", NOW)

    bases = {"1": "/R", "2": "/S"}
    projects = {"1": [{"root": "code/app", "name": "App"}, {"root": "code/lib", "name": "lib"}], "2": []}

    def f(i: int, folder: str, root: int = 1) -> dict:
        return {"id": i, "root_id": root, "folder": folder, "kind": "image"}
    allf = [f(1, "/R"), f(2, "/R/Pictures"), f(3, "/R/Pictures/Rome"), f(4, "/R/Downloads"), f(5, "/R/code/app/img"), f(6, "/R/CODE/lib"),
            f(7, "/R/code"), f(8, "/S/x", 2), f(9, "/Z", 9), f(10, "/R/Pictures2")]
    inbox = [f(1, "/R/Docs/Inbox"), f(2, "/R/Docs/Inbox/a")]
    P = {"rootId": 1, "rel": "Pictures"}
    for rs, rows_, lim in [
            ([rule()], [allf], 100), ([rule(template="{yyyy}")], [allf], 100), ([rule()], [allf], 2),
            ([rule("a"), rule("b", dest={"rootId": 1, "rel": "Other"})], [allf[:4], allf], 100),
            ([rule(match={"project": "app"})], [allf], 100), ([rule(match={"project": "nope"})], [allf], 100),
            ([rule(dest={"rootId": 1, "rel": ""}, template="{yyyy}")], [allf], 100),
            ([rule(dest={"rootId": 1, "rel": ""}, template="{yyyy}", **{"from": {"rootId": 1, "rel": "Downloads"}})], [[allf[3]]], 100),
            ([rule(dest={"rootId": 1, "rel": "Docs"}, **{"from": {"rootId": 1, "rel": "docs/Inbox"}})], [inbox], 100),
            ([rule(dest={"rootId": 1, "rel": "docs/inbox"}, template="{yyyy}/{mm}", **{"from": {"rootId": 1, "rel": "Docs/Inbox"}})], [inbox], 100),
            ([rule(dest=P, **{"from": {"rootId": 2, "rel": ""}})], [[allf[7]]], 100), ([], [], 100)]:
        add("pick_moves", rs, rows_, bases, projects, lim)
    add("pick_moves", [rule()], [allf], bases, {"1": [{"root": "", "name": "all"}]}, 100)
    return out


def generate() -> dict:
    return {"folders.json": json.dumps({"entries": cases()}, sort_keys=True, indent=1, ensure_ascii=False) + "\n"}


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    ap.add_argument("--check", action="store_true")
    a = ap.parse_args(argv)
    text = generate()[OUT.name]
    if a.check:
        if not OUT.exists() or OUT.read_text(encoding="utf-8") != text:
            print("folders.json is out of date (run python tools/gen_vectors_folders.py)", file=sys.stderr)
            return 1
    else:
        OUT.write_text(text, encoding="utf-8")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
