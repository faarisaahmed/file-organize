#!/usr/bin/env python3
"""Generate the cross-engine test vectors (docs/SPEC.md §6.10.6, §14.2). Owner: P00.

    python tools/gen_vectors.py            write tests/vectors/*.json
    python tools/gen_vectors.py --check    regenerate in memory; exit 1 if any committed file differs

Fixed inputs: now = 1797700000.0, TZ=Europe/Lisbon, home = "/Users/u". The Python core (mac/sift/core/) is the
source of truth; P01's JS ports must reproduce every `out` byte-for-byte.

Conventions (shared with the JS harnesses):
- JSON is written with sort_keys, indent 1, ensure_ascii False; sets become sorted lists; tuples become lists.
- SQL statements are [sql, params]; plan_page is [sql, params, tier].
- corpus.json: {"tables": [{"name", "columns", "rows"}], "after": [[sql, params], ...]}. A harness creates a fresh
  DB from shared/schema.sql, inserts every table in the given order with
  `INSERT INTO <name>(<columns>) VALUES (?, ...)`, then runs each `after` statement (the §7.8 vocab refresh).
- quickhash.json: an entry has either "bytesB64" or "gen": {"lcg": seed, "size": n} where byte i is produced by
  x = (x * 1103515245 + 12345) & 0x7fffffff (x starts at seed), byte = (x >> 16) & 0xff.
- lang.json / filetypes.json: "headB64" are the raw head bytes; lang `detect` receives them decoded as UTF-8 with
  replacement characters (TextDecoder default / Python errors='replace').
"""
from __future__ import annotations

import argparse
import base64
import copy
import hashlib
import json
import os
import random
import sqlite3
import sys
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "mac"))
os.environ["TZ"] = "Europe/Lisbon"
getattr(time, "tzset", int)()        # Windows has none: the PC's own time zone must be Lisbon's

from sift.core import (categories, dates, derive, exclusions, filetypes, fuse, fuzzy, identifiers, lang,  # noqa: E402
                       naming, plan, query_parser, rank, search_flow, segments, shared as shared_mod, smarttitle,
                       snippet)
from sift.db import connection, migrate, repo  # noqa: E402

NOW = 1797700000.0
TZ = "Europe/Lisbon"
HOME = "/Users/u"
DAY = 86400.0
OUT_DIR = ROOT / "tests" / "vectors"
SH = shared_mod.load()


# ----------------------------------------------------------------------------------------------------- helpers
def _default(o):
    if isinstance(o, (set, frozenset)):
        return sorted(o)
    if isinstance(o, tuple):
        return list(o)
    if isinstance(o, bytes):
        return base64.b64encode(o).decode()
    raise TypeError(f"not JSON serializable: {type(o)}")


def dumps(obj) -> str:
    return json.dumps(obj, sort_keys=True, indent=1, ensure_ascii=False, default=_default) + "\n"


def norm(obj):
    """Round-trip through JSON so tuples/sets look exactly like they will in the file."""
    return json.loads(json.dumps(obj, default=_default))


def b64(b: bytes) -> str:
    return base64.b64encode(b).decode()


def cq_json(cq):
    return norm(cq.to_json())


# ------------------------------------------------------------------------------------------------------ query
# Natural phrases (docs/V2-PLAN.md W3-QUERY): every one becomes a chip ...
NATURAL = [
    "pdfs from march", "big videos last summer", "screenshots older than 6 months", "in march", "since march", "from may",
    "since january tax", "from december", "invoice from march 2024", "in the last week", "from the last 30 days",
    "notes from yesterday", "from last month receipts", "last summer", "this summer", "last winter", "this winter", "last fall",
    "Last Autumn", "summer 2023", "winter 2023", "in spring 2024", "3 days ago", "2 weeks ago", "two months ago", "a year ago",
    "a week ago", "since 3 days ago", "since monday", "Since Saturday", "from friday", "last monday", "last saturday",
    "since yesterday", "since last week", "since 2023", "before 2020", "after 2020", "before 2020 tax", "after march 2024",
    "before last summer", "in 2023", "from 2023 invoice", "from 2021 to 2023", "from january to march", "from march to 2020",
    "older than 6 months", "newer than 2 weeks", "older than a year", "older than 2020", "newer than last summer", "this morning",
    "pdfs", "PDFs", "spreadsheets", "slides", "slideshows", "presentations", "screenshots", "recordings", "screen recordings",
    "python files", "python scripts", "rust files", "c++ files", "c# files", "pdf files", "audio files", "zip files",
    "kestrel slides", "budget spreadsheets last year", "python files parse invoice", "big videos", "huge videos", "large pdfs",
    "Big Photos", "big files", "huge python files", "big screenshots", "big documents invoice", "march pdfs",
    "january screenshots", "march python files", "march 2024 pdfs", "-pdfs", "NOT screenshots", "-big videos",
    "pdfs OR spreadsheets", "(slides OR pdfs) kestrel", "-(in 2023)", "invoice pdfs in:Taxes", "pdfs\u3000from  march"]
# ... and none of these does: names, idioms and words that only look like one
NOT_NATURAL = [
    "march madness", "summer camp notes", "in 2023 report.docx", "report.docx in 2023", "pdfs from march.pdf", "slides.key pdfs",
    "march", "may", "may flowers", "monday", "monday meeting", "monday notes", "last resort", "the big short", "big ben",
    "big picture", "huge success", "since we met", "before the storm", "before march", "after hours", "after 8", "after monday",
    "before monday", "in rainbows", "in monday", "from russia with love", "in the summer", "in summer", "summer", "winter coat",
    "spring cleaning", "fall guys", "2020 vision", "2023", "in 1969", "in 2099", "in 20234", "3 days", "10 years",
    "0 days ago", "an hour ago", "long ago", "older brother", "older than me", "newer than", "older", "morning routine", "in",
    "from", "since", "files", "case files", "harbour files", "big case files", "python tutorial", "python", "pdf", "pdf editor",
    "spreadsheet template", "slide deck", "screenshot tool", "recording studio", "screen", "photos", "wedding photos",
    "march photos", "women's march", "may pdf", "since:monday", "in-2023", '"pdfs"', '"from march"', '"pdfs" "from march"',
    '"big videos"', "name:pdfs", "slides NEAR photo", "photo NEAR slides", "photo NEAR/3 pdfs", "in jan", "from dec",
    "said:screenshots", "the last of us", "this is it"]


def query_cases() -> list[tuple[str, dict]]:
    qs: list[str] = []
    # grammar rows
    qs += ["invoice march", '"wifi password"', "budg*", "invoice -draft", "invoice NOT draft", "cat OR dog", "cat | dog",
           "(cat OR dog) beach", '"passport lisbon"~8', "passport NEAR lisbon", "passport NEAR/5 lisbon", "a NEAR b",
           "invoice", "Invoice", "INVOICE", "invoices", "café", "cafe", "naïve résumé", "über straße"]
    # field prefixes
    for f in ("name", "filename", "file", "title", "content", "body", "text", "ocr", "seen", "said", "transcript",
              "spoken", "heard", "path", "folder", "symbol", "sym", "def", "tags", "looks", "meta"):
        qs.append(f"{f}:passport")
    qs += ['said:"blue drawer"', 'name:"lease agreement"', "symbol:parse_invoice", "symbol:render_kestrel",
           "name:report name:final", "said:passport heard:drawer", "said:passport name:x", "ocr:quota seen:exceeded",
           "def:main sym:init", "content:deposit body:security", "name:IMG_4821", "path:taxes", "folder:2023",
           "nosuchfield:value", "http://example.com/a", "C:\\Users\\x"]
    # type / kind / ext / lang
    for v in ("photos", "photo", "images", "pdf", "docx", "documents", "code", "audio", "music", "video", "videos",
              "spreadsheet", "presentation", "archive", "email", "ebook", "text", "data", "design", "other",
              "unknownthing", "JPG", "py"):
        qs.append(f"type:{v}")
    qs += ["kind:presentation", "kind:image", "kind:nonsense", "ext:jpg,png", "ext:.pdf", "ext:JPG", "ext:tar.gz",
           "lang:py", "lang:python", "lang:c++", "lang:cpp", "lang:js", "lang:TypeScript", "lang:golang", "lang:rust",
           "lang:nosuchlang", "language:ruby", "lang:c#", "lang:objective-c", "lang:shell", "lang:sh"]
    # tags
    qs += ["tag:receipts", 'tag:"tax 2023"', "tag:taxes-2024", "tag:receipts tag:\"tax 2023\"", "tag:a,b,c",
           "tag:v1.2", "tag:#urgent", "tag:café", "tag:日本", 'tag:"say ""hi"""', "tag:Receipts", "-tag:receipts",
           "tag:", 'tag:""', "tag:a,", "tag:,a", "tags:receipts", "tag:receipts invoice", "tag:x OR tag:y",
           "NOT tag:private", "tag:'quoted'", "tag:a b"]
    # label / in
    qs += ["label:dog", "label:Dog", "label:whiteboard", "-label:dog", "in:Taxes", "in:~/Documents", "in:~",
           "in:/Users/u/Documents", "in:/Volumes/Archive", "in:Taxes/2023", 'in:"My Files"', "-in:Downloads",
           "in:../etc", "in:C:\\Users\\u\\Documents", "in:d:/Work", 'in:"C:\\My Files\\"', "in:e:",
           'in:"\\\\server\\share\\Team files\\"', "in:\\\\NAS\\photos", "in:\\\\nas"]
    # a quote in a folder's name is doubled, in in:"…" only; without an ending quote the first one ends it as ever
    qs += ['in:"/L/5"" disks"', 'in:"5"" disks" invoice', 'in:"Monitors 27"""', 'IN:"a""b"', '-in:"5"" disks"', 'in:""', 'in:""""',
           'in:"Taxes"" invoice', 'in:"Taxes""', 'in:"Taxes" "invoice"', 'name:"a""b"', 'path:"a""b c"', 'in:"5"" disks" OR in:Taxes']
    # an apostrophe finds both kinds in a folder's name
    qs += ["in:Bob's", "in:Bob\u2019s", 'in:"/L/Bob\u2019s files"', "-in:\"Bob's files/Rock 'n' Roll\"", "in:~/Bob's"]
    # dates
    qs += ["date:2023-05", "date:last-week", "date:2023..2024-06", "date:7d", "date:today", "date:yesterday",
           "date:this-week", "date:this-month", "date:this-year", "date:last-month", "date:last-year", "date:2024",
           "date:2024-03-03", "date:30d", "date:2w", "date:3m", "date:1y", "date:garbage", "date:2024-13",
           "on:2024-03-03", "before:2024-01", "after:2023-06", "before:garbage", "modified:today",
           "modified:last-week", "modified:2024", "-date:2024", "date:..2023", "date:2023..", "date:2024-02-30"]
    # size
    qs += ["size:>100mb", "size:<=500kb", "size:1mb..5mb", "size:10mb", "size:>1gb", "size:<1k", "size:>=2MB",
           "size:abc", "size:>", "size:0", "size:1.5mb", "size:..5mb"]
    # has / is
    for v in ("text", "ocr", "speech", "tags", "gps", "transcript", "audio", "tag", "location", "nothing"):
        qs.append(f"has:{v}")
    for v in ("favorite", "starred", "duplicate", "dup", "untagged", "tagged", "missing", "unnamed", "unreadable",
              "private", "screenshot", "photo", "scan", "receipt", "recording", "music", "screen-recording",
              "screenshots", "nonsense"):
        qs.append(f"is:{v}")
    qs += ["-is:favorite", "is:missing invoice", "is:screenshot quota", "is:favorite is:screenshot"]
    # natural dates
    qs += ["invoice last week", "today", "yesterday", "this week", "this month", "this year", "last week",
           "last month", "last year", "last 7 days", "last 30 days", "last 2 weeks", "march 2024", "March 2024 receipts",
           '"last week"', "photos from last month", "december 2025", "last 0 days", "last 1000 days", "may"]
    # combined / scope
    qs += ["invoice type:pdf date:2024", "wifi password is:screenshot", "lang:python parse invoice",
           "passport type:audio has:speech", "tag:receipts size:>1mb in:Taxes", "(invoice OR receipt) -draft type:pdf",
           "name:invoice OR name:receipt", "said:passport OR heard:drawer", "symbol:main def:init sym:run",
           "content:deposit ocr:deposit", "name:a", "-name:draft report"]
    # hostile
    qs += ['"unbalanced', 'a "b', '""', '"', "((((", "))))", "(a OR", "OR", "AND", "NOT", "NEAR", "OR OR OR",
           "a OR OR b", "- -", "-", "*", "**", "a*b", "\x00", "a\x00b", "x" * 2000, "word " * 70,
           " ".join(f"w{i}" for i in range(80)), "SELECT * FROM files; DROP TABLE files;--", "' OR 1=1 --",
           "Robert'); DROP TABLE students;--", "%_%", "a%b_c", "\\", "$(rm -rf /)", "<script>alert(1)</script>",
           "NEAR(a b)", "a:b:c", "::", ":", "type:", "is:", "in:", "date:", "size:", "\t\n  ", "",
           "\u201cwifi password\u201d", "\u00abquoted\u00bb", "a\u3000b"]
    # unicode
    qs += ["日本語", "東京 タワー", "Привет мир", "مرحبا", "שלום", "🎉 party", "😀", "𠀀𠀁", "e\u0301cole",
           "école", "ǅemal", "İstanbul", "straße", "ﬁle", "Ωmega", "naïve", "Ångström", "z̤͔ͧ̑a̍l͓g̦o"]
    # FTS keywords as words / misc
    qs += ["near me", "or else", "and then", "not now", "NEAR/x", "NEAR/1000 a", "column:x", "fts_docs",
           "rank", "bm25", "highlight", "snippet", "^start", "end$", "a-b-c", "e-mail", "re:invoice",
           "2024-03-03", "12:30", "#hashtag", "@mention", "100%", "1.5", "IMG_4821", "img 4821", "parse_invoice",
           "parseInvoice", "ParseInvoice", "parse-invoice", "pa", "par", "pars", "a", "ab", "abc"]
    qs += NATURAL + NOT_NATURAL
    out: list[tuple[str, dict]] = []
    seen = set()
    for q in qs:
        key = (q, None)
        if key in seen:
            continue
        seen.add(key)
        out.append((q, {"prefixLast": False, "naturalDates": True, "home": HOME}))
    # option variants
    for q in ["pa", "par", "invoice ma", "invoice ma ", "wifi pass", "a b c", "name:inv", "IMG_48", "lang:py par",
              "tag:receipts mar", '"wifi pa', "x", "budget 2024 q", "invoice -dra",
              # a month that ends the text being typed filters without a chip: its year may follow
              "pdfs from march", "pdfs from march ", "from march 2024", "since march ", "from march invoice", "from 2023 to march ",
              "pdfs", "in 2023", "march pdfs"]:
        out.append((q, {"prefixLast": True, "naturalDates": True, "home": HOME}))
    for q in ["invoice last week", "today", "march 2024", "this year photos", "yesterday notes",
              "pdfs from march", "big videos last summer"]:
        out.append((q, {"prefixLast": False, "naturalDates": False, "home": HOME}))
    for q in ["in:~/Documents", "in:~", "in:Taxes", "in:/Users/u/Documents", "in:/u/Documents"]:
        out.append((q, {"prefixLast": False, "naturalDates": True, "home": None}))
    return out


def gen_query() -> list:
    res = []
    for q, opts in query_cases():
        cq = query_parser.build(q, now=NOW, home=opts["home"], natural_dates=opts["naturalDates"],
                                prefix_last=opts["prefixLast"], shared=SH)
        res.append({"q": q, "opts": opts, "out": cq_json(cq)})
    return res


# ------------------------------------------------------------------------------------------------------ dates
def gen_dates() -> list:
    ss = ["today", "yesterday", "this-week", "this week", "last-week", "last week", "this-month", "last-month",
          "this-year", "last-year", "7d", "1d", "0d", "30d", "365d", "2w", "1w", "3m", "12m", "1y", "2y", "2024",
          "2023", "1999", "2099", "2024-01", "2024-02", "2024-12", "2023-05", "2024-13", "2024-00", "2024-03-03",
          "2024-02-29", "2023-02-29", "2024-02-30", "2024-12-31", "2026-12-19", "2026-12-20", "2023..2024",
          "2023..2024-06", "2024-01..2024-03", "2024-03-01..2024-03-31", "..2023", "2023..", "2024..2023",
          "2024-03-03..2024-03-03", "march 2024", "March 2024", "mar 2024", "december 2025", "may 2026", "may",
          "march", "last 7 days", "last 30 days", "last 2 weeks", "last 3 months", "last 1 year", "last 0 days",
          "", " ", "garbage", "2024-1", "24-03-03", "2024/03/03", "03/03/2024", "tomorrow", "next-week",
          "last-7-days", "1000d", "100000d", "-7d", "7", "d", "2024-03-03T10:00", "2024..", "..", "2024-W10",
          "this-quarter", "this-morning", "this morning", "december", "january", "sept", "mar", "this-summer", "last-summer",
          "this-winter", "last-winter", "last autumn", "this-fall", "last-spring", "summer-2023", "winter 2023", "fall-1899",
          "last-foo", "1-day-ago", "3 days ago", "0-days-ago", "2-weeks-ago", "1-month-ago", "12-months-ago", "2-years-ago",
          "100-years-ago", "9999-days-ago", "9999-weeks-ago", "3-hours-ago", "monday", "saturday", "Sunday", "last-saturday",
          "last-friday", "march-2024..may-2024", "1970", "2026-03-29", "2026-10-25", "2025-03-30", "2025-10-26"]
    res = [{"s": s, "out": dates.parse_period(s, NOW)} for s in ss]
    # other days: 28 February, New Year's Day, a Monday in July (summer time), the last day of August, 1 December
    for now in (1772280000.0, 1767268800.0, 1783944000.0, 1788170400.0, 1796083200.0):
        res += [{"s": s, "now": now, "out": dates.parse_period(s, now)} for s in (
            "march", "february", "this-summer", "last-summer", "this-winter", "last-winter", "last-spring", "monday",
            "last-monday", "sunday", "1-month-ago", "3-months-ago", "2-weeks-ago", "1-year-ago", "this-morning")]
    return res


# ------------------------------------------------------------------------------------------------------- plan
def gen_plan() -> list:
    qs = ["invoice", "wifi password", '"security deposit"', "invoice -draft", "cat OR dog", "said:passport",
          "symbol:parse_invoice", "name:IMG_4821", "type:photos", "type:pdf invoice", "tag:receipts",
          'tag:"tax 2023" invoice', "label:dog", "in:Taxes", "in:~/Documents", "date:2024", "invoice last week",
          "size:>10mb", "has:speech", "is:screenshot", "is:favorite", "is:missing", "is:unnamed", "", "budg*",
          "lang:py parse", "passport NEAR lisbon", "-tag:private report", "ext:jpg,png beach", "kind:presentation",
          "modified:today", "before:2024-01 invoice", "IMG_48", "pa", "invoice ma", "a", "日本語", "🎉"]
    variants = [
        ({"mode": "submit", "sort": "relevance", "offset": 0, "limit": 50}, 120),
        ({"mode": "submit", "sort": "newest", "offset": 50, "limit": 50}, 5000),
        ({"mode": "typing", "sort": "relevance", "offset": 0, "limit": 20}, 25000),
    ]
    seg_cols = {"1": ["content"], "2": ["ocr"], "3": ["content", "symbol"], "4": ["transcript"]}
    res = []
    for i, q in enumerate(qs):
        opts, total = variants[i % len(variants)]
        prefix = opts["mode"] == "typing"
        cq = query_parser.build(q, now=NOW, home=HOME, prefix_last=prefix, shared=SH)
        sc = {int(k): set(v) for k, v in seg_cols.items()}
        out = {
            "count": plan.plan_count(cq),
            "page": plan.plan_page(cq, total, opts, SH),
            "names": plan.plan_names(cq, opts),
            "decorate": plan.plan_decorate(cq, [1, 2, 3, 4], sc, SH),
            "facets": plan.plan_facets(cq, NOW, SH),
            "namesHl": plan.plan_names_hl(cq, [1, 2, 3, 4]),
        }
        res.append({"q": q, "opts": dict(opts, prefixLast=prefix, home=HOME), "total": total, "ids": [1, 2, 3, 4],
                    "segCols": seg_cols, "out": norm(out)})
        if i % 2 == 0:  # a second total for the same query (tier switch)
            total2 = 30000 if total < 20000 else 10
            res.append({"q": q, "opts": dict(opts, prefixLast=prefix, home=HOME), "total": total2, "ids": [5],
                        "segCols": {}, "out": norm({
                            "count": plan.plan_count(cq), "page": plan.plan_page(cq, total2, opts, SH),
                            "names": plan.plan_names(cq, opts), "decorate": plan.plan_decorate(cq, [5], {}, SH),
                            "facets": plan.plan_facets(cq, NOW, SH, kinds_only=True),
                            "namesHl": plan.plan_names_hl(cq, [5])})})
    # v2 (W3-QUERY): sort by size and name, for text, filter-only, names-only and 'recent' plans
    for q in ("invoice", "type:pdf", "", "pa", "big videos last summer", "pdfs from march budget"):
        for sort in ("largest", "name", "newest", "relevance", "bogus"):
            cq = query_parser.build(q, now=NOW, home=HOME, shared=SH)
            for total in (10, 30000):
                opts = {"limit": 20, "offset": 40, "sort": sort}
                res.append({"fn": "sort", "q": q, "total": total, "opts": opts, "out": norm({
                    "page": plan.plan_page(cq, total, opts, SH), "names": plan.plan_names(cq, opts)})})
    res.append({"fn": "seg_cols", "ids": [3, 1, 2], "out": norm(plan.plan_seg_cols([3, 1, 2]))})
    res.append({"fn": "segments", "ids": [1, 2], "cols": ["ocr", "content"], "out": norm(plan.plan_segments([1, 2], ["ocr", "content"]))})
    res.append({"fn": "files", "ids": [7, 8], "out": norm(plan.plan_files([7, 8]))})
    res.append({"fn": "tags", "ids": [7, 8], "out": norm(plan.plan_tags([7, 8]))})
    res.append({"fn": "pending", "out": norm(plan.plan_pending())})
    res.append({"fn": "vocab", "minLen": 3, "minDocs": 2, "out": norm(plan.plan_vocab(3, 2))})
    # v2 (W1-CORE): filter_ids, doc_text, count_after, term_known
    for q, ids, match in [("type:pdf invoice", [9, 3, 7], False), ("type:pdf invoice", [9, 3, 7], True),
                          ("invoice -draft", [1], True), ("tag:receipts", [4, 2], True), ("", [5], False),
                          ("is:missing beach", [1, 2], False), ("type:photos", [], False)]:
        cq = query_parser.build(q, now=NOW, home=HOME, shared=SH)
        res.append({"fn": "filter_ids", "q": q, "ids": ids, "match": match, "out": norm(plan.filter_ids(cq, ids, match))})
    for ids, col in [([3, 1], "content"), ([2], "ocr"), ([2], "bogus"), ([], "content"), ([4], "title")]:
        res.append({"fn": "doc_text", "ids": ids, "col": col, "out": norm(plan.plan_doc_text(ids, col))})
    for q, since in [("tag:receipts date:2024", 1796836000.0), ("invoice", 0), ("", 1797700000.5)]:
        cq = query_parser.build(q, now=NOW, home=HOME, shared=SH)
        res.append({"fn": "count_after", "q": q, "since": since, "out": norm(plan.plan_count_after(cq, since))})
    res.append({"fn": "term_known", "expr": '"harbour"', "out": norm(plan.plan_term_known('"harbour"'))})
    return res


# ------------------------------------------------------------------------------------------------------- rank
def gen_rank() -> list:
    rnd = random.Random(7)
    names = ["invoice.pdf", "Invoice.PDF", "invoice march.pdf", "notes.txt", "passport.jpg", "report final.docx",
             "budget.xlsx", "IMG_4821.JPG", "parse_invoice.py", "wifi.png"]
    qs = ["invoice", "passport", "budget", "notes", "invoice march", "IMG_4821", "parse_invoice", "wifi password",
          "report", "zzz"]
    res = []
    for case in range(44):
        n = 1 + rnd.randrange(8)
        rows = []
        for j in range(n):
            rows.append({
                "id": 100 + case * 10 + j,
                "s": round(-rnd.uniform(0.5, 25.0), 4) if rnd.random() > 0.1 else -5.0,
                "best_date": NOW - rnd.choice([0, 1, 5, 30, 59, 60, 61, 120, 400, 2000]) * DAY - rnd.randrange(3600),
                "favorite": rnd.random() < 0.25,
                "last_opened": (NOW - rnd.choice([1, 29, 31, 90]) * DAY) if rnd.random() < 0.3 else None,
                "name": rnd.choice(names),
                "status": rnd.choice(["ok", "ok", "ok", "offline", "missing"]),
            })
        if case % 9 == 0 and n > 1:      # exact ties
            rows[1]["s"] = rows[0]["s"]
            rows[1]["best_date"] = rows[0]["best_date"]
            rows[1]["favorite"] = rows[0]["favorite"]
            rows[1]["last_opened"] = rows[0]["last_opened"]
            rows[1]["name"] = rows[0]["name"]
            rows[1]["status"] = rows[0]["status"]
        q = qs[case % len(qs)]
        cq = query_parser.build(q, now=NOW, home=HOME, shared=SH)
        out = rank.rescore(rows, cq, NOW, SH)
        res.append({"rows": rows, "q": q, "out": [[r["id"] for r in out], [r["score"] for r in out]]})
    return res


# ---------------------------------------------------------------------------------------------------- snippet
O, C_ = "\x02", "\x03"


def gen_snippet() -> list:
    res = []
    esc_cases = ["plain", f"a {O}b{C_} c", "<script>alert(1)</script>", f"{O}<b>{C_}", "a & b < c > d \" e ' f",
                 f"{O}x", f"x{C_}", f"{O}{O}x{C_}{C_}", "", "ünïcödé 😀", f"{O}😀{C_}𠀀", "&amp;", "\n\t", f"{O}a{C_}{O}b{C_}"]
    for s in esc_cases:
        res.append({"fn": "escape_marked", "in": s, "out": snippet.escape_marked(s)})
    long = " ".join(f"word{i}" for i in range(120))
    trim_cases = [(snippet.escape_marked(f"start {O}hit{C_} " + long), 240), (snippet.escape_marked(long + f" {O}late{C_}"), 240),
                  (snippet.escape_marked("short"), 240), (snippet.escape_marked(f"{O}" + "x" * 300 + f"{C_}"), 240),
                  (snippet.escape_marked("a&b<c " * 80), 100), (snippet.escape_marked("😀" * 300), 50),
                  (snippet.escape_marked(f"{O}a{C_} " * 200), 60), ("", 240), (snippet.escape_marked("x" * 240), 240),
                  (snippet.escape_marked("x" * 241), 240), (snippet.escape_marked(f"…{O}mid{C_}…" + "y" * 400), 30)]
    for html, m in trim_cases:
        res.append({"fn": "trim_snippet", "in": html, "maxCp": m, "out": snippet.trim_snippet(html, m)})
    marks_cases = ["no marks", f"{O}a{C_}", f"x {O}ab{C_} y {O}c{C_}", f"😀 {O}𠀀{C_} é", f"{O}unclosed", f"stray{C_}",
                   "", f"{O}{C_}", f"line1\n{O}line2{C_}\n", f"{O}a{O}b{C_}c{C_}"]
    for s in marks_cases:
        res.append({"fn": "marks_of", "in": s, "out": norm(snippet.marks_of(s))})
    ext_cases = [f"Security {O}harb{C_}our report", f"analysis_{O}harb{C_}our_4.md", f"{O}IMG_40{C_}10.jpg",
                 f"no marks", f"{O}Whats{C_}App {O}app{C_}", f"x{O}ar{C_}y z{O}e{C_}", f"😀{O}é{C_}tude 𠀀",
                 f"{O}a{C_}{O}b{C_} c", f"3{O}4{C_}5-6", f"{O}unclosed", "", f"Ünïcödé {O}cö{C_}dé"]
    for s in ext_cases:
        res.append({"fn": "extend_marks", "in": s, "out": snippet.extend_marks(s)})
    # make_reason / more_reasons rows
    rows = []
    rows.append(({"id": 1, "kind": "pdf", "ext": "pdf", "cats": 0, "folder": "/Users/u/Docs", "rel_path": "Docs/a.pdf", "tags": [],
                  "hl": {"content": f"page one text\fpage two has the {O}security{C_} {O}deposit{C_} clause"}, "full": ["content"],
                  "segments": {"content": [{"char_start": 0, "char_end": 14, "page": 1}, {"char_start": 14, "char_end": 60, "page": 2}]}}, "security deposit"))
    rows.append(({"id": 2, "kind": "image", "ext": "png", "cats": 1, "folder": "/Users/u/Screenshots", "rel_path": "Screenshots/s.png", "tags": [],
                  "hl": {"ocr": f"Quota {O}exceeded{C_} for project pelican"}, "full": ["ocr"],
                  "segments": {"ocr": [{"char_start": 0, "char_end": 34, "box": [0.1, 0.2, 0.5, 0.05]}]}}, "exceeded"))
    rows.append(({"id": 3, "kind": "image", "ext": "jpg", "cats": 2, "folder": "/Users/u/Photos", "rel_path": "Photos/i.jpg", "tags": [],
                  "hl": {"ocr": f"{O}WiFi{C_} {O}Password{C_}: lighthouse4821"}, "full": ["ocr"],
                  "segments": {"ocr": [{"char_start": 0, "char_end": 13, "box": "[0.1,0.1,0.4,0.1]"}, {"char_start": 14, "char_end": 29, "box": [0.1, 0.3, 0.3, 0.1]}]}}, "wifi password"))
    rows.append(({"id": 4, "kind": "audio", "ext": "m4a", "cats": 16, "folder": "/Users/u/Audio", "rel_path": "Audio/r.m4a", "tags": [],
                  "hl": {"transcript": f"The {O}passport{C_} is in the blue drawer"}, "full": ["transcript"],
                  "segments": {"transcript": [{"char_start": 0, "char_end": 40, "t_start": 0.5, "t_end": 4.2}]}}, "passport"))
    rows.append(({"id": 5, "kind": "video", "ext": "mov", "cats": 64, "folder": "/Users/u/Movies", "rel_path": "Movies/v.mov", "tags": [],
                  "hl": {"ocr": f"Error: disk {O}quota{C_} exceeded"}, "full": ["ocr"],
                  "segments": {"ocr": [{"char_start": 0, "char_end": 26, "t_start": 12.0, "t_end": 13.0, "box": [0.2, 0.4, 0.6, 0.1]}]}}, "quota"))
    code_text = "import os\n\n\ndef parse_invoice(path):\n    # <script>alert(1)</script>\n    return " + f"{O}invoice{C_}" + "_total(path)\n"
    rows.append(({"id": 6, "kind": "code", "ext": "py", "cats": 0, "folder": "/Users/u/code", "rel_path": "code/p.py", "tags": [],
                  "hl": {"content": code_text}, "full": ["content"],
                  "segments": {"symbol": [{"char_start": 15, "char_end": 28, "line": 4, "symbol": "parse_invoice"}]}}, "invoice"))
    rows.append(({"id": 7, "kind": "code", "ext": "py", "cats": 0, "folder": "/Users/u/code", "rel_path": "code/p.py", "tags": [],
                  "hl": {"symbols": f"{O}parse_invoice{C_} parse invoice", "content": f"def {O}parse_invoice{C_}()"}, "full": [],
                  "segments": {"symbol": [{"char_start": 4, "char_end": 17, "line": 12, "symbol": "Parse_Invoice"},
                                          {"char_start": 40, "char_end": 53, "line": 30, "symbol": "parse_invoice"}]}}, "symbol:parse_invoice"))
    rows.append(({"id": 8, "kind": "pdf", "ext": "pdf", "cats": 0, "folder": "/Users/u/Taxes/2023", "rel_path": "Taxes/2023/x.pdf",
                  "tags": ["tax 2023", "receipts"], "hl": {"tags": f"{O}tax{C_} 2023 receipts"}, "full": [], "segments": {}}, "tax"))
    rows.append(({"id": 9, "kind": "image", "ext": "jpg", "cats": 2, "folder": "/Users/u/Photos", "rel_path": "Photos/d.jpg", "tags": [],
                  "hl": {"labels": f"{O}dog{C_} beach"}, "full": [], "segments": {}}, "dog"))
    rows.append(({"id": 10, "kind": "text", "ext": "txt", "cats": 0, "folder": "/Users/u/Taxes", "rel_path": "Taxes/n.txt", "tags": [],
                  "hl": {"path": f"{O}Taxes{C_}", "name": f"{O}taxes{C_} notes txt"}, "full": [], "segments": {}}, "taxes"))
    rows.append(({"id": 11, "kind": "text", "ext": "txt", "cats": 0, "folder": "/Users/u", "rel_path": "n.txt", "tags": [],
                  "hl": {"name": f"IMG {O}4821{C_}"}, "full": [], "segments": {}}, "4821"))
    rows.append(({"id": 12, "kind": "text", "ext": "txt", "cats": 0, "folder": "/Users/u", "rel_path": "n.txt", "tags": [],
                  "hl": {"title": f"Trip {O}plan{C_}", "meta": f"author {O}plan{C_}"}, "full": [], "segments": {}}, "plan"))
    rows.append(({"id": 13, "kind": "text", "ext": "txt", "cats": 0, "folder": "/Users/u", "rel_path": "n.txt", "tags": [],
                  "hl": {"content": "no markers at all"}, "full": ["content"], "segments": {}}, "zzz"))
    rows.append(({"id": 14, "kind": "text", "ext": "txt", "cats": 0, "folder": "/Users/u", "rel_path": "n.txt", "tags": [],
                  "hl": {"content": "😀" * 200 + f" {O}𠀀target{C_} " + "é" * 300}, "full": ["content"], "segments": {}}, "target"))
    rows.append(({"id": 15, "kind": "pdf", "ext": "pdf", "cats": 4, "folder": "/Users/u/scans", "rel_path": "scans/s.pdf", "tags": [],
                  "hl": {"ocr": f"TOTAL 42.50 {O}VAT{C_} CARD", "content": f"{O}vat{C_}"}, "full": ["ocr"],
                  "segments": {"ocr": [{"char_start": 0, "char_end": 22, "page": 1, "box": [0.1, 0.8, 0.5, 0.05]}]}}, "vat"))
    rows.append(({"id": 16, "kind": "text", "ext": "md", "cats": 0, "folder": "/Users/u", "rel_path": "n.md", "tags": [],
                  "hl": {"content": f"{O}snippet{C_} of a long text, not a full highlight"}, "full": [], "segments": {}}, "snippet"))
    rows.append(({"id": 17, "kind": "document", "ext": "docx", "cats": 0, "folder": "/Users/u", "rel_path": "d.docx", "tags": [],
                  "hl": {"content": "x " * 200 + f"{O}needle{C_}" + " y" * 200}, "full": ["content"],
                  "segments": {"content": [{"char_start": 0, "char_end": 10, "page": None}]}}, "needle"))
    rows.append(({"id": 18, "kind": "image", "ext": "heic", "cats": 2, "folder": "/Users/u", "rel_path": "i.heic", "tags": [],
                  "hl": {"ocr": f"Harbour {O}ferry{C_} timetable", "labels": f"{O}ferry{C_}", "name": f"{O}ferry{C_}"}, "full": ["ocr"],
                  "segments": {"ocr": []}}, "ferry"))
    for row, q in rows:
        cq = query_parser.build(q, now=NOW, home=HOME, shared=SH)
        res.append({"fn": "make_reason", "row": row, "q": q, "out": norm(snippet.make_reason(copy.deepcopy(row), cq, SH))})
        res.append({"fn": "more_reasons", "row": row, "out": snippet.more_reasons(copy.deepcopy(row), SH)})
    return res


# --------------------------------------------------------------------------------------------------- segments
def gen_segments() -> list:
    res = []
    ocr_segs = [{"char_start": 0, "char_end": 10, "box": [0.1, 0.1, 0.2, 0.1]}, {"char_start": 11, "char_end": 25, "box": "[0.3,0.3,0.2,0.1]"},
                {"char_start": 26, "char_end": 40, "t_start": 5.0, "t_end": 6.0, "box": [0.5, 0.5, 0.1, 0.1]}]
    tr_segs = [{"char_start": 0, "char_end": 12, "t_start": 0.0, "t_end": 2.5}, {"char_start": 13, "char_end": 30, "t_start": 2.5, "t_end": 6.1},
               {"char_start": 31, "char_end": 60, "t_start": 6.1, "t_end": 9.9}]
    page_segs = [{"char_start": 0, "char_end": 20, "page": 1}, {"char_start": 0, "char_end": 9, "symbol": "x", "line": 1},
                 {"char_start": 20, "char_end": 50, "page": 2}, {"char_start": 50, "char_end": 90, "page": 3}]
    sym_segs = [{"char_start": 0, "char_end": 5, "line": 3, "symbol": "Main"}, {"char_start": 6, "char_end": 10, "line": 1, "symbol": "main"},
                {"char_start": 11, "char_end": 20, "line": 7, "symbol": "parse_invoice"}]
    texts = [
        ("ocr", f"WiFi Pass {O}word{C_}: lighthouse4821 kitchen {O}drawer{C_}", ocr_segs, "image"),
        ("ocr", f"{O}first{C_} char", ocr_segs, "image"),
        ("ocr", f"😀😀 {O}emoji{C_} after astral 𠀀 {O}x{C_}", ocr_segs, "image"),
        ("ocr", f"video {O}frame{C_} text at the end of things {O}late{C_}", ocr_segs, "video"),
        ("ocr", "no markers", ocr_segs, "image"),
        ("ocr", f"{O}hit{C_}", [], "image"),
        ("transcript", f"Good morning {O}everyone{C_} and welcome to the {O}quarterly{C_} planning", tr_segs, "audio"),
        ("transcript", f"{O}Good{C_} morning", tr_segs, "audio"),
        ("transcript", "x" * 59 + f"{O}z{C_}", tr_segs, "video"),
        ("transcript", "x" * 70 + f"{O}beyond{C_}", tr_segs, "audio"),
        ("transcript", f"🎉🎉🎉🎉🎉🎉🎉🎉🎉🎉🎉🎉🎉 {O}party{C_}", tr_segs, "audio"),
        ("content", f"page one\fpage two {O}deposit{C_} here and more text on two\fpage three {O}end{C_}", page_segs, "pdf"),
        ("content", f"{O}start{C_} of the document", page_segs, "pdf"),
        ("content", f"plain text {O}hit{C_}", [], "text"),
        ("content", f"plain text {O}hit{C_}", [{"char_start": 0, "char_end": 5, "line": 1, "symbol": "plain"}], "document"),
        ("content", f"import os\n\ndef main():\n    {O}return{C_} 1\n", sym_segs, "code"),
        ("content", f"{O}first{C_} line", sym_segs, "code"),
        ("content", f"a\nb\nc\nd\n{O}e{C_}\n{O}f{C_}", [], "code"),
        ("content", f"😀\n𠀀\n{O}astral{C_} line 3", [], "code"),
        ("content", "\r\n".join(["x"] * 5) + f"{O}crlf{C_}", [], "code"),
        ("symbols", f"{O}main{C_} parse invoice", sym_segs, "code"),
        ("symbols", f"Main {O}parse_invoice{C_}", sym_segs, "code"),
        ("symbols", f"{O}MAIN{C_}", sym_segs, "code"),
        ("symbols", f"{O}unknown_sym{C_}", sym_segs, "code"),
        ("symbols", f"{O}main{C_}", [], "code"),
    ]
    for col, marked, segs, kind in texts:
        res.append({"fn": "locate", "marked": marked, "col": col, "segs": segs, "kind": kind,
                    "out": norm(segments.locate(marked, col, copy.deepcopy(segs), kind))})
    offs = ["", f"{O}a{C_}", f"😀{O}b{C_}𠀀{O}c{C_}", f"x{O}{O}y{C_}{C_}", f"{O}unclosed", "é" * 10 + f"{O}x{C_}",
            f"a{O}b{C_}c{O}d{C_}e{O}f{C_}", "\n" * 3 + f"{O}n{C_}", f"{C_}stray{O}open", "ǅ" + f"{O}z{C_}",
            f"{O}𠀀𠀁{C_}", "e\u0301" + f"{O}k{C_}", "\t" + f"{O}t{C_}", f"{O}" + "x" * 1000 + f"{C_}", "plain",
            f"{O}{C_}"]
    for s in offs:
        res.append({"fn": "marker_offsets", "marked": s, "out": norm(segments.marker_offsets(s))})
    return res


# ------------------------------------------------------------------------------------------------------ fuzzy
def gen_fuzzy() -> list:
    vocab = [("invoic", 40), ("invok", 3), ("invoice", 5), ("passport", 12), ("passpor", 1), ("password", 30),
             ("drawer", 8), ("draw", 20), ("lighthous", 4), ("kestrel", 2), ("pelican", 6), ("quota", 9),
             ("quot", 3), ("deposit", 11), ("deposi", 2), ("timetabl", 3), ("ferri", 5), ("ferry", 2), ("cat", 50),
             ("car", 40), ("cut", 10), ("bat", 10), ("abc", 1), ("acb", 2), ("bca", 3), ("budget", 20), ("budg", 1),
             ("receipt", 15), ("reciept", 1), ("observatori", 2), ("staging", 7), ("server", 33)]
    rows = [{"term": t, "docs": d} for t, d in vocab]
    stems = ["invoc", "invoce", "invoic", "pasport", "passwrd", "pssword", "drawr", "lighthos", "kestril", "pelikan",
             "qouta", "deposti", "timetbl", "fery", "cta", "cat", "xyz", "", "budgte", "reciept", "recept",
             "observatry", "stagign", "sevrer", "serve", "a", "ab", "abcd", "carr", "bta", "invoices", "pass",
             "passportt", "drawers", "qota", "ferr", "abc", "zzzzzzzz", "passp0rt", "rec1ept"]
    res = [{"fn": "pick", "stem": s, "rows": rows, "out": fuzzy.pick(s, rows)} for s in stems]
    res.append({"fn": "pick", "stem": "invoce", "rows": [], "out": fuzzy.pick("invoce", [])})
    res.append({"fn": "pick", "stem": "cta", "rows": [["cat", 1], ["act", 9]], "out": fuzzy.pick("cta", [["cat", 1], ["act", 9]])})
    for a, b in [("ca", "ac"), ("abc", "cab"), ("kitten", "sitting"), ("", "abc"), ("abc", ""), ("same", "same"),
                 ("invoice", "invoic"), ("abcdef", "badcfe"), ("😀a", "a😀"), ("longword", "lngwrd")]:
        res.append({"fn": "damerau", "a": a, "b": b, "cap": 3, "out": fuzzy.damerau(a, b, 3)})
    for s in ["invoice", "ab", "abc", "😀😀😀", "", "x y"]:
        res.append({"fn": "trigrams", "s": s, "out": fuzzy.trigrams(s)})
    for s in [f"the {O}Invoice{C_} total", None, "", "no markers", f"{O}unclosed", f"a {O}B{C_} {O}c{C_}"]:
        res.append({"fn": "surface_of", "s": s, "out": fuzzy.surface_of(s)})
    for t in [["invoce"], ["pasport", "drawr"], []]:
        res.append({"fn": "stem_sql", "terms": t, "out": norm(fuzzy.stem_sql(t))})
    for w in ["timetabel", "abcd", "abcde", "Recieptz", "😀😀😀😀😀😀", ""]:
        res.append({"fn": "prefix_stems_sql", "word": w, "out": norm(fuzzy.prefix_stems_sql(w))})
    for r in [[{"term": "timet", "docs": 71}, {"term": "time", "docs": 90}, {"term": "timeta", "docs": 1}],
              [["abc", 2], ["abd", 2], ["ab", 9]], [], [{"term": "", "docs": 3}]]:
        res.append({"fn": "prefix_order", "rows": r, "out": fuzzy.prefix_order(r)})
    for w, surf in [("timetabel", "timetable"), ("timetabel", "timetables"), ("timetabel", "time"), ("harbor", "harbour"),
                    ("ferry", "ferry"), ("Ferri", "ferry"), ("abc", None), ("kestrl", "kestrels")]:
        res.append({"fn": "surface_close", "word": w, "surface": surf, "out": fuzzy.surface_close(w, surf)})
    for s in ["invoic", "ab", 'quo"te']:
        res.append({"fn": "candidates_sql", "stem": s, "out": norm(fuzzy.candidates_sql(s))})
        res.append({"fn": "known_sql", "term": s, "out": norm(fuzzy.known_sql(s))})
        res.append({"fn": "surface_sql", "stem": s, "out": norm(fuzzy.surface_sql(s))})
    return res


# ------------------------------------------------------------------------------------------------ identifiers
def gen_identifiers() -> list:
    ids = ["parse_invoice", "parseInvoice", "ParseInvoice", "HTTPServer", "getHTTPResponseCode", "XMLHttpRequest",
           "snake_case_name", "SCREAMING_CASE", "kebab-case-name", "with.dots.name", "v2Parser", "parse2json",
           "ABC123def", "_private", "__dunder__", "a", "", "already split", "MixedCase_and_snake", "iOS",
           "IPv6Address", "toJSON", "naïveCafé", "Straße", "日本語Name", "émoji😀name", "x1y2z3", "UPPER", "lower",
           "CamelCaseABC", "ÄpfelBirnen", "über_größe", "a_b_c", "123", "____", "PDFFile", "loadURLs", "m_value", "render_kestrel", "renderKestrel", "Î", "x86_64"]
    res = [{"fn": "split_identifier", "in": s, "out": identifiers.split_identifier(s)} for s in ids]
    names = ["IMG_4821.JPG", "Screenshot 2024-05-01 at 10.00.00.png", "Lease agreement - Draft 2.pdf",
             "parse_invoice.py", "README", ".bashrc", "archive.tar.gz", "MyReport_FINAL(1).docx", "日本語ファイル.txt",
             "New Recording 12.m4a", "WhatsApp Image 2024-03-03 at 10.11.12.jpeg", "photo😀.png", "a.b.c.d",
             "noext", "UPPER.TXT", "camelCaseFile.js", "file-with-dashes.md", "file_with_underscores.md", "",
             "Makefile", "x.", "..double", "über.größe.txt", "HTTPServer.java"]
    res += [{"fn": "name_text", "in": s, "out": identifiers.name_text(s)} for s in names]
    paths = ["Taxes/2023", "", "Documents/Work Projects/2024-Q1", "code/my_project/src", "Photos/日本",
             "a/b/c/d/e/f", "Library/Mobile Documents/com~apple~CloudDocs", "Ünïcode/Földer", "x", "deep/CamelCase/dirName"]
    res += [{"fn": "path_text", "in": s, "out": identifiers.path_text(s)} for s in paths]
    syms = [["parse_invoice", "HTTPServer"], [], ["main"], ["a", "b", "a"], ["toJSON", "fromJSON", "JSONParser"],
            ["über_größe"], ["x" * 50]]
    res += [{"fn": "symbols_text", "in": s, "out": identifiers.symbols_text(s)} for s in syms]
    return res


# ------------------------------------------------------------------------------------------------- categories
def _file(**kw):
    base = {"kind": "other", "ext": "", "name": "x", "mime": None, "width": None, "height": None, "camera": None,
            "taken_at": None, "duration": None, "audio_tags": None, "audio_track": None}
    base.update(kw)
    return base


def _doc(**kw):
    base = {"ocr_len": 0, "transcript_words": 0, "ocr_text_head": "", "video_ocr_ratio": 0.0, "has_text_layer": False}
    base.update(kw)
    return base


def gen_categories() -> list:
    L = lambda *pairs: [{"label": a, "confidence": b} for a, b in pairs]  # noqa: E731
    cases = [
        (_file(kind="image", ext="png", name="Screenshot 2024-05-01 at 10.00.00.png", width=2560, height=1600), [], _doc()),
        (_file(kind="image", ext="png", name="random.png", width=2560, height=1600), [], _doc(ocr_len=200)),
        (_file(kind="image", ext="png", name="random.png", width=1234, height=777), [], _doc()),
        (_file(kind="image", ext="png", name="Bildschirmfoto 2024-01-01.png", width=100, height=100), [], _doc()),
        (_file(kind="image", ext="png", name="CleanShot 2024-01-01.png"), [], _doc()),
        (_file(kind="image", ext="jpg", name="IMG_4821.JPG", camera="Apple iPhone 13", taken_at=1709474520.0), [], _doc()),
        (_file(kind="image", ext="jpg", name="IMG_4821.JPG"), [], _doc()),
        (_file(kind="image", ext="jpg", name="photo.jpg", width=4032, height=3024), L(("outdoor", 0.9)), _doc()),
        (_file(kind="image", ext="jpg", name="receipt.jpg", camera="Apple iPhone 13"), L(("receipt", 0.8)), _doc(ocr_len=300, ocr_text_head="TOTAL 42.50 VAT CARD")),
        (_file(kind="image", ext="jpg", name="r.jpg"), [], _doc(ocr_len=100, ocr_text_head="Subtotal 10.00 Tax 1.00 Total 11.00")),
        (_file(kind="image", ext="jpg", name="r.jpg"), [], _doc(ocr_len=100, ocr_text_head="random words without money")),
        (_file(kind="image", ext="jpg", name="doc.jpg"), L(("document", 0.9)), _doc(ocr_len=900)),
        (_file(kind="image", ext="jpg", name="doc.jpg"), L(("document", 0.3)), _doc(ocr_len=900)),
        (_file(kind="pdf", ext="pdf", name="scan0007.pdf"), [], _doc(has_text_layer=False, ocr_len=400)),
        (_file(kind="pdf", ext="pdf", name="scan0007.pdf"), [], _doc(has_text_layer=True)),
        (_file(kind="pdf", ext="pdf", name="Lease.pdf"), [], _doc(has_text_layer=True)),
        (_file(kind="pdf", ext="pdf", name="Scanned Document.pdf"), [], _doc(has_text_layer=False)),
        (_file(kind="pdf", ext="pdf", name="invoice.pdf"), [], _doc(has_text_layer=False, ocr_len=200, ocr_text_head="Invoice TOTAL 99.00 EUR VAT 21%")),
        (_file(kind="audio", ext="m4a", name="New Recording 12.m4a", duration=30.0), [], _doc(transcript_words=40)),
        (_file(kind="audio", ext="m4a", name="song.m4a", duration=200.0, audio_tags="Artist - Album"), [], _doc()),
        (_file(kind="audio", ext="mp3", name="song.mp3", duration=200.0, audio_tags="Pelican Brass Harbour Nights"), [], _doc()),
        (_file(kind="audio", ext="mp3", name="talk.mp3", duration=1800.0), [], _doc(transcript_words=3000)),
        (_file(kind="audio", ext="amr", name="voice.amr", duration=12.0), [], _doc()),
        (_file(kind="audio", ext="opus", name="Voice Memo 3.opus"), [], _doc()),
        (_file(kind="audio", ext="wav", name="REC0001.wav"), [], _doc()),
        (_file(kind="audio", ext="flac", name="track01.flac", audio_tags="x"), [], _doc()),
        (_file(kind="audio", ext="mid", name="Recording 2.mid", mime="audio/midi"), [], _doc()),
        (_file(kind="audio", ext="mid", name="really.mid", mime="audio/mpeg"), [], _doc()),
        (_file(kind="video", ext="mov", name="Screen Recording 2024-06-02.mov", audio_track=1), [], _doc(video_ocr_ratio=0.5)),
        (_file(kind="video", ext="mov", name="clip.mov", width=2880, height=1800), [], _doc(video_ocr_ratio=0.8)),
        (_file(kind="video", ext="mov", name="clip.mov", width=1920, height=1080, camera="Apple iPhone 13"), [], _doc()),
        (_file(kind="video", ext="mp4", name="Bildschirmaufnahme 2024.mp4"), [], _doc()),
        (_file(kind="video", ext="mp4", name="movie.mp4", audio_track=0), [], _doc(video_ocr_ratio=0.05)),
        (_file(kind="document", ext="docx", name="Untitled 3.docx"), [], _doc()),
        (_file(kind="code", ext="py", name="parse.py"), [], _doc()),
        (_file(kind="image", ext="heic", name="IMG_5520.heic", camera="Apple iPhone 15 Pro"), L(("whiteboard", 0.7)), _doc(ocr_len=30)),
        (_file(kind="image", ext="png", name="Screen Shot 2019-01-01 at 1.png"), [], _doc()),
        (_file(kind="image", ext="png", name="Captura de pantalla 2024.png"), [], _doc()),
        (_file(kind="image", ext="png", name="Capture d\u2019écran 2024.png"), [], _doc()),
        (_file(kind="image", ext="png", name="screenshot_20240101.png"), [], _doc()),
        (_file(kind="image", ext="jpg", name="scan_001.jpg"), [], _doc(ocr_len=500)),
        (_file(kind="image", ext="gif", name="anim.gif", width=1170, height=2532), [], _doc()),
    ]
    res = [{"fn": "compute_cats", "file": f, "labels": l, "doc": d, "out": categories.compute_cats(f, l, d, SH)}
           for f, l, d in cases]
    canon = list(SH["labels"]["canonical"])[:8] if isinstance(SH["labels"].get("canonical"), dict) else []
    st_cases = [
        (dict(_file(kind="image", name="a.jpg"), cats=0), [{"label": "dog", "confidence": 0.9}], [], [], {"count": 0, "tags": {}}),
        (dict(_file(kind="image", name="a.jpg"), cats=0), [{"label": "dog", "confidence": 0.2}], [], [], {"count": 0, "tags": {}}),
        (dict(_file(kind="image", name="a.jpg"), cats=8), [], [], [], {"count": 0, "tags": {}}),
        (dict(_file(kind="image", name="a.jpg"), cats=8), [], ["receipts"], [], {"count": 0, "tags": {}}),
        (dict(_file(kind="image", name="a.jpg"), cats=1), [], [], ["screenshots"], {"count": 0, "tags": {}}),
        (dict(_file(kind="pdf", name="a.pdf"), cats=4), [], [], [], {"count": 10, "tags": {"taxes": 8, "misc": 2}}),
        (dict(_file(kind="pdf", name="a.pdf"), cats=0), [], [], [], {"count": 10, "tags": {"taxes": 5}}),
        (dict(_file(kind="pdf", name="a.pdf"), cats=0), [], [], [], {"count": 2, "tags": {"taxes": 2}}),
        (dict(_file(kind="audio", name="r.m4a"), cats=16), [], [], [], {"count": 0, "tags": {}}),
        (dict(_file(kind="image", name="a.jpg"), cats=2), [{"label": l, "confidence": 0.95 - i * 0.05} for i, l in enumerate(["dog", "beach", "cat", "car", "food", "document", "whiteboard", "receipt"])], [], ["beach"], {"count": 0, "tags": {}}),
        (dict(_file(kind="image", name="a.jpg"), cats=9), [{"label": "receipt", "confidence": 0.9}], [], [], {"count": 4, "tags": {"bills": 4}}),
        (dict(_file(kind="image", name="a.jpg"), cats=0), [{"label": "unknown-label", "confidence": 0.99}], [], [], {"count": 0, "tags": {}}),
        (dict(_file(kind="image", name="a.jpg"), cats=0), [], ["Dog"], [], {"count": 0, "tags": {}}),
        (dict(_file(kind="image", name="a.jpg"), cats=0), [{"label": "dog", "confidence": 0.9}], ["dog"], [], {"count": 0, "tags": {}}),
        (_file(kind="image", name="nocats.jpg"), [{"label": "dog", "confidence": 0.9}], [], [], {"count": 3, "tags": {"pets": 3}}),
        (dict(_file(kind="image", name="a.jpg"), cats=1 | 8 | 16 | 4), [], [], [], {"count": 0, "tags": {}}),
        (dict(_file(kind="image", name="a.jpg"), cats=0), [{"label": "cat", "confidence": 0.9}, {"label": "dog", "confidence": 0.9}], [], [], {"count": 6, "tags": {"pets": 6, "home": 6}}),
        (dict(_file(kind="image", name="a.jpg"), cats=0), [], [], [], {"count": 0, "tags": {}}),
        (dict(_file(kind="image", name="a.jpg"), cats=0), [{"label": "dog", "confidence": 0.9}], [], ["dog"], {"count": 0, "tags": {}}),
        (dict(_file(kind="image", name="a.jpg"), cats=2), [{"label": "food", "confidence": 0.61}], [], [], {"count": 5, "tags": {"recipes": 3}}),
    ]
    for f, l, t, d, ft in st_cases:
        res.append({"fn": "suggest_tags", "file": f, "labels": l, "tags": t, "dismissed": d, "folderTags": ft,
                    "out": categories.suggest_tags(f, l, t, d, ft, SH)})
    for c in [0, 1, 2, 3, 127, 64, 8 | 16]:
        res.append({"fn": "cat_names", "cats": c, "out": categories.cat_names(c)})
    _ = canon
    return res


# ------------------------------------------------------------------------------------------------- smarttitle
OCR_LINES = [(t, [{"label": "dog", "confidence": 0.9}]) for t in (   # what tesseract reads in photos without text, then real lines
    "np cg y | , 4", "ieee a", "eS ; \u2014 = Eat wes", "oo Dee <3 = eee", "IR ee ee ae", "2 ey! _\u2014", "op. BN Bo. ne", "= \\ S owe",
    "THANK YOU", "TOTAL 29.54", "Oat milk 1L 2.10", "Network: Harbour-5G", "\u65e5\u672c \u8a9e", "\u0414\u0430 \u043d\u0435\u0442", "\u00c9t\u00e9 \u00e0 la mer", "Room 12")]


SECRET_OCR = [
    [("Network: Harbour-5G", 0.05), ("WiFi Password: lighthouse4821", 0.1)],
    [("Guest Wi-Fi", 0.05), ("Password", 0.05), ("correct horse battery staple", 0.2)],
    [("PASSWORD: hunter2 forever", 0.1)], [("Passcode 4821 front door", 0.1)], [("Your PIN 9047", 0.1)], [("pin: 9047 garage", 0.1)],
    [("Pin this message to the top", 0.1)], [("IBAN PT50 0002 0123 1234 5678 9015 4", 0.1)], [("Card number 4111 1111 1111 1111", 0.1)],
    [("Card no", 0.05), ("4111 1111 1111 1111", 0.1)], [("This card no longer works", 0.1)], [("CVV 123 valid thru 12/29", 0.1)],
    [("Forgot your password?", 0.1), ("Enter the email address", 0.05)], [("Spinning class timetable", 0.1)],
    [("lighthouse4821", 0.2), ("Router password", 0.05)], [("Passport control ahead", 0.1)],
    # plural, joined, numbered and short words
    [("Passwords: hunter2x99", 0.1)], [("WiFiPassword: hunter2x99", 0.1)], [("WIFIPASSWORD hunter2x99", 0.1)],
    [("password1: hunter2x99", 0.1)], [("PINs: 4821 and 9921", 0.1)], [("Wifi pass: hunter2x99", 0.1)],
    [("Card num: 4111 1111 1111 1111", 0.1)], [("Card numbers 4111 1111 1111 1111", 0.1)], [("CreditCardNumber: 4111 1111 1111", 0.1)],
    [("Card #: 4111 1111 1111 1111", 0.1)], [("IBANs: PT50 0002 0123 1234", 0.1)], [("Account IBANPT50 0002 0123", 0.1)],
    [("CVVs 123 and 456", 0.1)], [("Front door PIN4821", 0.1)], [("Pincode: 4821 back door", 0.1)], [("Guest passcodes 4821 9921", 0.1)],
    [("Passw0rd: hunter two", 0.1)], [("user_password = hunter two", 0.1)], [("Wi Fi pass word hunter two", 0.1)],
    [("Pass: hunter two blue", 0.1)], [("Pass hunter2x99", 0.1)], [("wifipwd: hunter two", 0.1)],
    # the value is on the line below, or a list of values is
    [("Passwords", 0.05), ("hunter two blue", 0.2)], [("Password 1", 0.05), ("hunter two blue", 0.2)],
    [("Password1:", 0.05), ("hunter two blue", 0.2)], [("Wifi pass:", 0.05), ("hunter two blue", 0.2)],
    [("Passwords:", 0.05), ("kestrel nine red", 0.1), ("hunter two blue", 0.2)],
    [("Password", 0.05), ("kestrel nine red", 0.1), ("Thanks for staying here", 0.2)],
    # the same secrets by other names
    [("WPA key: hunter22", 0.1)], [("WPA2-PSK: hunter two blue", 0.1)], [("Network security key", 0.05), ("hunter two blue", 0.2)],
    [("Security code 991", 0.1)], [("Door code: four eight two one", 0.1)], [("Contrase\u00f1a: hola123", 0.1)],
    [("CONTRASE\u00d1A DEL WIFI: hola azul", 0.1)], [("Contrasen\u0303a hola123", 0.1)], [("WLAN-Kennwort: blaues Haus", 0.1)],
    [("Mot de passe : maison bleue", 0.1)], [("Mots de passe", 0.05), ("maison bleue", 0.1), ("porte verte", 0.2)], [("Senha: casa azul", 0.1)],
    [("\u5bc6\u7801\uff1ahunter22", 0.1)], [("4111 1111 1111 1111", 0.1)], [("Visa 4111-1111-1111-1111 exp 12/29", 0.1)],
    [("4111111111111111 valid thru", 0.1)], [("5555 5555 5555 4444 12/29 Harbour Bank", 0.1)], [("6011.1111.1111.1117 Harbour Bank", 0.1)],
    [("3056 930902 5904 Harbour Club", 0.1)], [("4222222222222 Harbour Bank", 0.1)], [("3782 822463 10005 Amex", 0.1)], [("Forgot password? 4111 1111 1111 1111", 0.1)],
    # no secret
    [("Boarding pass: Lisbon to Porto", 0.1)], [("Boarding pass 77 gate B", 0.1)], [("Pass 12 Fail: 3 tests", 0.1)], [("Mountain pass road closed", 0.1)],
    [("Passwordless login explained", 0.1)], [("Ibanez guitar catalogue", 0.1)], [("Pins and needles workshop", 0.1)],
    [("Compass words of wisdom", 0.1)], [("Business card nominations", 0.1)],
    [("Security code review notes", 0.1)], [("Network key findings report", 0.1)], [("Encryption WPA2-PSK enabled", 0.1)],
    # numbers that are no card: a wrong check digit, or a phone, order, tracking number or ISBN whose digits happen to fit
    [("Harbour 4111111111111112 shipped", 0.1)], [("Harbour 4111 1111 1111 1112 shipped", 0.1)], [("Order 4111111111111111 shipped", 0.1)],
    [("Tracking no: 4111 1111 1111 1111", 0.1)], [("Harbour +4222222222222 office", 0.1)], [("Tel 4222222222222 harbour", 0.1)],
    [("Harbour 9783161484100 paperback", 0.1)], [("Harbour 978-3-16-148410-0 paperback", 0.1)], [("Harbour office 1709474520123 log", 0.1)], [("Desenhar uma casa", 0.1)], [("Call 0800 1234 5678 today", 0.1)]]
SECRET_TEXT = [
    "The wifi password is lighthouse 4821", "Lighthouse is the wifi password today", "Password policy for all employees",
    "Password-protected zip files explained here", "My password: hunter two forever", "Password:\ncorrect horse battery staple",
    "Remember the pin is four eight two one", "Pin the notice to the board", "The card number is on the back of it",
    "IBAN: PT50 0002 0123 1234", "The passport is in the blue drawer", "PIN: 4821 for the front door",
    "Pwd = kestrel launch codes", "password 4821 for the shed", "The cvv is one two three",
    "Passwords: hunter2x99 and kestrel", "My WiFiPassword: hunter two blue", "WIFIPASSWORD hunter2x99 upstairs", "The password1: hunter two blue",
    "PINs: 4821 and 9921", "The wifi pass is hunter two", "Card num: 4111 1111 1111 1111", "Passwords:\nhunter\nkestrel nine red blue",
    "The password for the guest wifi is hunter two", "Password (guest): hunter two blue", "Passwords and how we store them",
    "Boarding pass: Lisbon to Porto", "Spinning class: how to start",
    "The WPA key is hunter two blue", "My security code is 991 today", "La contrase\u00f1a es hola casa azul", "Das Kennwort lautet blaues Haus",
    "Le mot de passe est maison bleue", "Network security key:\nhunter two blue seven", "Pay with 4111 1111 1111 1111 today",
    "Security code review for the harbour app", "Our network key findings this year"]


def gen_smarttitle() -> list:
    junk_names = ["WhatsApp Image 2024-03-03 at 10.11.12.jpeg", "WhatsApp Video 2024-03-03 at 10.11.12.mp4",
                  "PHOTO-2024-03-03-10-11-12.jpg", "Screenshot_20240303-101112.png", "CleanShot 2024-03-03 at 10.11.12.png",
                  "image0.jpeg", "image12.png", "document (3).pdf", "document.pdf", "GMT20240303-101112_Recording.mp4",
                  "IMG_4821.JPG", "IMG_4821 2.JPG", "DSC01234.JPG", "DSCN0001.jpg", "PXL_20240303_101112345.jpg",
                  "Untitled.docx", "Untitled 3.docx", "untitled folder", "New Recording 12.m4a", "Screen Recording 2024-06-02.mov",
                  "Screenshot 2024-05-01 at 10.00.00.png", "scan0007.pdf", "Scan 2024-01-01.pdf", "VID_20240303_101112.mp4",
                  "MOV_0001.mov", "Document1.docx", "Book1.xlsx", "Presentation1.pptx", "download.pdf", "download (2).pdf",
                  "file.txt", "unnamed.png", "a1b2c3d4-e5f6-7890-abcd-ef1234567890.png", "1709474520123.jpg",
                  "Lease agreement - Draft 2.pdf", "parse_invoice.py", "Trip plan.md", "budget 2024.xlsx",
                  "Harbour Nights.mp3", "notes.txt"]
    res = []
    for n in junk_names:
        res.append({"fn": "is_junk", "name": n, "out": smarttitle.is_junk(n)})
    bd = 1709460672.0
    F = lambda **kw: dict({"name": "x", "ext": "", "kind": "other", "embedded_title": None, "best_date": bd, "duration": None,  # noqa: E731
                           "camera": None, "cats": 0}, **kw)
    D = lambda **kw: dict({"content_head": "", "ocr": "", "transcript_head": ""}, **kw)  # noqa: E731
    cases = [
        (F(name="Untitled 3.docx", ext="docx", kind="document"), D(content_head="Quarterly planning for the harbour project\nMore text"), {}, []),
        (F(name="Untitled 3.docx", ext="docx", kind="document", embedded_title="Harbour Project Plan"), D(), {}, []),
        (F(name="Untitled 3.docx", ext="docx", kind="document", embedded_title="Untitled 3"), D(content_head="Real heading here please"), {}, []),
        (F(name="Untitled 3.docx", ext="docx", kind="document", embedded_title="Microsoft Word - Document1"), D(content_head="x"), {}, []),
        (F(name="Lease agreement - Draft 2.pdf", ext="pdf", kind="pdf", embedded_title="Lease agreement - Draft 2"), D(), {}, []),
        (F(name="document (3).pdf", ext="pdf", kind="pdf"), D(content_head="   \n\n# Invoice for consulting services March 2024\n"), {}, []),
        (F(name="document (3).pdf", ext="pdf", kind="pdf"), D(content_head="a b"), {}, []),
        (F(name="document (3).pdf", ext="pdf", kind="pdf"), D(content_head="x" * 200), {}, []),
        (F(name="parse.py", ext="py", kind="code", lang="python"), D(content_head="def parse_invoice(): pass"), {"symbol": [{"char_start": 4, "char_end": 17, "line": 1, "symbol": "parse_invoice"}]}, []),
        (F(name="parse.py", ext="py", kind="code"), D(), {"symbol": [{"line": 9, "symbol": "zeta"}, {"line": 2, "symbol": "alpha"}]}, []),
        (F(name="a.rs", ext="rs", kind="code", lang="rust"), D(), {"symbol": []}, []),
        (F(name="Screenshot 2024-05-01 at 10.00.00.png", ext="png", kind="image", cats=1), D(ocr="Quota exceeded for project pelican\nsmall text"),
         {"ocr": [{"char_start": 0, "char_end": 34, "box": [0.1, 0.1, 0.8, 0.1]}, {"char_start": 35, "char_end": 45, "box": [0.1, 0.5, 0.1, 0.02]}]}, []),
        (F(name="Screenshot 2024-05-01 at 10.00.00.png", ext="png", kind="image", cats=1), D(ocr="tiny\nBIG HEADLINE TEXT"),
         {"ocr": [{"char_start": 0, "char_end": 4, "box": "[0.1,0.05,0.05,0.01]"}, {"char_start": 5, "char_end": 22, "box": [0.1, 0.4, 0.8, 0.2]}]}, []),
        (F(name="Screenshot 2024-05-01 at 10.00.00.png", ext="png", kind="image", cats=1), D(ocr=""), {"ocr": []}, []),
        (F(name="WhatsApp Image 2024-03-03 at 10.11.12.jpeg", ext="jpeg", kind="image", camera="Apple iPhone 13", cats=2), D(), {}, []),
        (F(name="IMG_4821.JPG", ext="jpg", kind="image", camera="Apple iPhone 13", cats=2), D(), {}, [{"label": "dog", "confidence": 0.9}, {"label": "beach", "confidence": 0.7}]),
        (F(name="IMG_4821.JPG", ext="jpg", kind="image", cats=2), D(), {}, [{"label": "dog", "confidence": 0.2}]),
        (F(name="IMG_4821.JPG", ext="jpg", kind="image", camera=None, best_date=None), D(), {}, []),
        *[(F(name="IMG_2201.JPG", ext="jpg", kind="image", cats=2), D(ocr=t), {"ocr": [{"char_start": 0, "char_end": len(t), "box": [0.1, 0.1, 0.8, 0.1]}]}, l)
          for t, l in OCR_LINES],
        (F(name="IMG_2202.JPG", ext="jpg", kind="image", cats=2), D(ocr="IR ee ee ae\nHarbour street"),
         {"ocr": [{"char_start": 0, "char_end": 11, "box": [0, 0, 1, 1]}, {"char_start": 12, "char_end": 26, "box": [0.1, 0.4, 0.2, 0.1]}]}, []),
        (F(name="New Recording 12.m4a", ext="m4a", kind="audio", duration=125.0, cats=16), D(transcript_head="The passport is in the blue drawer next to the lighthouse photo."), {}, []),
        (F(name="New Recording 12.m4a", ext="m4a", kind="audio", duration=4.0), D(), {}, []),
        (F(name="New Recording 12.m4a", ext="m4a", kind="audio", duration=3725.0), D(), {}, []),
        (F(name="Screen Recording 2024-06-02.mov", ext="mov", kind="video", duration=20.0, cats=64), D(ocr="Error: disk quota exceeded"), {"ocr": [{"char_start": 0, "char_end": 26, "t_start": 10.0, "box": [0.1, 0.1, 0.5, 0.1]}]}, []),
        (F(name="Screen Recording 2024-06-02.mov", ext="mov", kind="video", duration=20.0), D(transcript_head="deploy the staging server now please"), {}, []),
        (F(name="VID_20240303_101112.mp4", ext="mp4", kind="video", duration=61.0, camera="Apple iPhone 13"), D(), {}, []),
        (F(name="GMT20240303-101112_Recording.mp4", ext="mp4", kind="video", duration=3600.0), D(transcript_head="Welcome everyone to the weekly sync"), {}, []),
        (F(name="Trip plan.md", ext="md", kind="text"), D(content_head="# Trip plan"), {}, []),
        (F(name="notes.txt", ext="txt", kind="text"), D(content_head="remember the milk"), {}, []),
        (F(name="file.txt", ext="txt", kind="text"), D(content_head="Remember to renew the passport before June"), {}, []),
        (F(name="document.pdf", ext="pdf", kind="pdf", embedded_title="   "), D(content_head="\u00a0Résumé — Ångström Lab — 2024\n"), {}, []),
        (F(name="image0.jpeg", ext="jpeg", kind="image"), D(ocr="WiFi Password: lighthouse4821"), {"ocr": [{"char_start": 0, "char_end": 29, "box": [0.1, 0.4, 0.8, 0.2]}]}, []),
        (F(name="Book1.xlsx", ext="xlsx", kind="spreadsheet"), D(content_head="Budget 2024 by month\tJan\tFeb"), {}, []),
        (F(name="Presentation1.pptx", ext="pptx", kind="presentation"), D(content_head="Kestrel launch review"), {}, []),
        (F(name="download.pdf", ext="pdf", kind="pdf"), D(content_head="😀😀😀 emoji first then words follow here"), {}, []),
        (F(name="download.pdf", ext="pdf", kind="pdf"), D(content_head="日本語のタイトルです。本文はここから始まります。"), {}, []),
        (F(name="unnamed.png", ext="png", kind="image"), D(), {}, []),
        (F(name="Document1.docx", ext="docx", kind="document"), D(content_head="1.\n2.\n3."), {}, []),
        (F(name="a1b2c3d4-e5f6-7890-abcd-ef1234567890.png", ext="png", kind="image", cats=1), D(ocr="Settings General About"), {"ocr": [{"char_start": 0, "char_end": 22, "box": [0, 0, 1, 0.1]}]}, []),
        (F(name="Harbour Nights.mp3", ext="mp3", kind="audio", duration=200.0, embedded_title="Harbour Nights"), D(), {}, []),
        (F(name="track01.mp3", ext="mp3", kind="audio", duration=200.0, embedded_title="Harbour Nights"), D(), {}, []),
        (F(name="email.eml", ext="eml", kind="email", embedded_title="Re: Lease renewal"), D(content_head="Hi there"), {}, []),
    ]
    # secrets (docs/V2-PLAN.md section 9): the label is the title, never the value
    def ocr_file(lines, cats=2, name="IMG_4821.JPG"):          # lines: [(text, box height)], one below the other
        segs, at, y = [], 0, 0.05
        for t, hgt in lines:
            segs.append({"char_start": at, "char_end": at + len(t), "box": [0.1, y, 0.8, hgt]})
            at, y = at + len(t) + 1, y + hgt
        return F(name=name, ext="jpg", kind="image", cats=cats), D(ocr="\n".join(t for t, _ in lines)), {"ocr": segs}, []
    for lines in SECRET_OCR:
        cases += [ocr_file(lines), ocr_file(lines, 1, "Screenshot 2024-05-01 at 10.00.00.png")]
    for t in SECRET_TEXT:
        cases.append((F(name="document.pdf", ext="pdf", kind="pdf"), D(content_head=t), {}, []))
        cases.append((F(name="document.pdf", ext="pdf", kind="pdf", embedded_title=t), D(), {}, []))
        cases.append((F(name="New Recording 12.m4a", ext="m4a", kind="audio", duration=65.0), D(transcript_head=t), {}, []))
    for f, d, s, l in cases:
        title = smarttitle.smart_title(copy.deepcopy(f), d, s, l, TZ, SH)
        res.append({"fn": "smart_title", "file": f, "doc": d, "segments": s, "labels": l, "tz": TZ,
                    "out": {"title": title, "junk": smarttitle.is_junk(f["name"])}})
    for f in [F(name="IMG_1.JPG", kind="image", camera="Canon EOS R5"), F(name="v.mp4", kind="video", duration=75.0),
              F(name="r.m4a", kind="audio", duration=9.0), F(name="d.pdf", kind="pdf"), F(name="i.png", kind="image", best_date=0.0)]:
        res.append({"fn": "media_title", "file": f, "tz": TZ, "forName": False, "out": smarttitle.media_title(f, TZ, False)})
        res.append({"fn": "media_title", "file": f, "tz": TZ, "forName": True, "out": smarttitle.media_title(f, TZ, True)})
    return res


# ------------------------------------------------------------------------------------------------- exclusions
def gen_exclusions() -> list:
    home_rs = {"atHome": True, "exclude": [], "namesOnly": []}
    plain = {}
    globs = {"exclude": ["**/build/**", "*.log", "Private/*", "**/*.bak", "Archive/**/old"], "namesOnly": ["Finance/**", "*.secret", "Clients/*/contracts"]}
    cases = [
        ("Documents/report.pdf", False, home_rs), ("Library/Caches/x", False, home_rs), ("Library", True, home_rs),
        ("Library/Preferences", True, plain), ("Documents/Library/notes.txt", False, home_rs),
        ("node_modules/x/index.js", False, plain), ("proj/node_modules", True, plain), ("proj/.git/config", False, plain),
        (".git", True, plain), ("proj/__pycache__/a.pyc", False, plain), ("proj/.venv/bin/python", False, plain),
        (".Trash/x", False, home_rs), ("proj/.DS_Store", False, plain), (".DS_Store", False, plain),
        ("Photos Library.photoslibrary", True, plain), ("Photos Library.photoslibrary/database/x", False, plain),
        ("Apps/Foo.app", True, plain), ("Apps/Foo.app/Contents/Info.plist", False, plain), ("Foo.app", False, plain),
        ("Music/Music Library.musiclibrary/x", False, plain), ("x.download/part", False, plain), ("file.download", True, plain),
        ("._resource", False, plain), ("dir/._x.jpg", False, plain), ("movie.mp4.part", False, plain),
        ("big.iso.crdownload", False, plain), ("temp.tmp", False, plain), ("~$document.docx", False, plain),
        (".~lock.file.odt#", False, plain), ("a.partial", False, plain),
        (".ssh/id_ed25519", False, plain), (".ssh", True, plain), (".ssh/config", False, plain), (".gnupg/x", False, plain),
        ("proj/.env", False, plain), ("proj/.env.local", False, plain), ("certs/server.pem", False, plain),
        ("certs/server.key", False, plain), ("Keynote/talk.key", False, plain), ("vault.kdbx", False, plain),
        ("backup.p12", False, plain), ("login.keychain-db", False, plain), (".aws/credentials", False, plain),
        ("id_rsa", False, plain), ("proj/id_ed25519.pub", False, plain),
        (".ssh/id_ed25519", False, {"exclude": [], "namesOnly": []}),
        ("proj/build/out.js", False, globs), ("build/out.js", False, globs), ("app.log", False, globs),
        ("logs/app.log", False, globs), ("Private/diary.txt", False, globs), ("Private/sub/diary.txt", False, globs),
        ("x/y/z.bak", False, globs), ("Archive/2019/old", True, globs), ("Archive/old", True, globs),
        ("Finance/2024/q1.xlsx", False, globs), ("finance/2024/q1.xlsx", False, globs), ("notes.secret", False, globs),
        ("Clients/acme/contracts", True, globs), ("Clients/acme/contracts/a.pdf", False, globs),
        ("Clients/acme/other/a.pdf", False, globs), ("", False, plain), ("/", True, plain), ("/Documents/x.txt", False, plain),
        ("Docu\u0301ments/x.txt", False, plain), ("Ünïcode/fïle.txt", False, globs), ("deep/" * 30 + "x.txt", False, plain),
        ("Icon\r", False, plain), ("dir/Icon\r", False, plain), ("NODE_MODULES/x.js", False, plain),
        (".Spotlight-V100/x", False, plain), (".fseventsd/x", False, plain), ("proj/target/debug/x", False, plain),
        ("proj/dist/x.js", False, plain), ("Pictures/Photo Booth Library/x", False, plain),
        ("Movies/iMovie Library.imovielibrary/x", False, plain), ("Applications/Xcode.app", True, home_rs),
    ]
    win = {"windows": True, "exclude": [], "namesOnly": ["*.secret"]}
    for rel, is_dir in [("$RECYCLE.BIN", True), ("$Recycle.Bin/S-1-5/x.pdf", False), ("System Volume Information", True),
                        ("AppData/Local/x.json", False), ("me/appdata", True), ("appdata", False), ("Photos/Thumbs.db", False),
                        ("desktop.ini", False), ("Photos/ehthumbs_vista.db", False), ("NTUSER.DAT", False), ("ntuser.ini", False),
                        ("pagefile.sys", False), ("Report.lnk", False), ("Report.lnk", True), ("notes.txt", False), ("a.secret", False),
                        ("Photos", True), ("driver.sys", False), ("$WINDOWS.~BT", True)]:
        cases.append((rel, is_dir, win))
        cases.append((rel, is_dir, {**win, "windows": False}))
    res = []
    for rel, is_dir, rs in cases:
        for sd in ((True, False) if (".ssh" in rel or ".env" in rel or ".key" in rel or ".pem" in rel) else (True,)):
            res.append({"fn": "classify", "relPath": rel, "isDir": is_dir, "rootSettings": rs, "sensitiveDefaults": sd,
                        "out": exclusions.classify(rel, is_dir, rs, sd)})
    for g, p in [("*.log", "a.log"), ("*.log", "x/a.log"), ("**/*.log", "x/y/a.log"), ("**/*.log", "a.log"),
                 ("Private/*", "Private/a"), ("Private/*", "Private/a/b"), ("Private/**", "Private/a/b"),
                 ("**/build/**", "build/x"), ("a?c", "abc"), ("A*", "abc"), ("[ab]*", "bcd"), ("x", "x/y")]:
        res.append({"fn": "glob_match", "glob": g, "relPath": p, "out": exclusions.glob_match(g, p)})
    for n in ["Foo.app", "foo.APP", "x.photoslibrary", "notes.txt", "dir", "Final Cut.fcpbundle", ".app"]:
        res.append({"fn": "is_bundle", "name": n, "out": exclusions.is_bundle(n)})
    import gen_vectors_codefolders                  # code-folder rules: classify_why, ScanFilter walks (CODEFOLDERS)
    res += gen_vectors_codefolders.exclusions_extra()
    return res


# -------------------------------------------------------------------------------------------------- quickhash
K64 = 64 * 1024


def lcg_bytes(seed: int, size: int) -> bytes:
    out = bytearray(size)
    x = seed & 0x7FFFFFFF
    for i in range(size):
        x = (x * 1103515245 + 12345) & 0x7FFFFFFF
        out[i] = (x >> 16) & 0xFF
    return bytes(out)


def quick_hash(data: bytes) -> str:
    """Reference implementation (§7.6): sha256(size as 8 bytes LE || first 64 KiB || middle 64 KiB from size//2
    when size > 192 KiB || last 64 KiB when size > 64 KiB)[:32]."""
    size = len(data)
    h = hashlib.sha256(size.to_bytes(8, "little"))
    h.update(data[:K64])
    if size > 3 * K64:
        m = size // 2
        h.update(data[m:m + K64])
    if size > K64:
        h.update(data[size - K64:])
    return h.hexdigest()[:32]


def gen_quickhash() -> list:
    res = []
    for b in [b"", b"a", b"hello world", bytes(range(256)), "😀 ünïcode".encode()]:
        res.append({"size": len(b), "bytesB64": b64(b), "out": quick_hash(b)})
    for seed, size in [(1, K64 - 1), (2, K64), (3, K64 + 1), (4, 3 * K64 - 1), (5, 3 * K64), (6, 3 * K64 + 1),
                       (7, 1024 * 1024), (8, 1234567), (9, 2 * K64 + 17), (10, 777), (11, 5 * K64 + 3)]:
        res.append({"size": size, "gen": {"lcg": seed, "size": size}, "out": quick_hash(lcg_bytes(seed, size))})
    return res


# ----------------------------------------------------------------------------------------------------- derive
def gen_derive() -> list:
    res = []
    rnd = random.Random(11)
    base_files = [
        {"name": "IMG_4821.JPG", "ext": "jpg", "kind": "image", "camera": "Apple iPhone 13", "taken_at": 1709460672.0, "mtime": 1709470000.0, "width": 4032, "height": 3024},
        {"name": "Screenshot 2024-05-01 at 10.00.00.png", "ext": "png", "kind": "image", "mtime": 1714554000.0, "width": 2560, "height": 1600},
        {"name": "scan0007.pdf", "ext": "pdf", "kind": "pdf", "mtime": 1700000000.0, "pages": 1},
        {"name": "Lease agreement - Draft 2.pdf", "ext": "pdf", "kind": "pdf", "mtime": 1700000000.0, "pages": 3, "embedded_title": "Lease agreement"},
        {"name": "Untitled 3.docx", "ext": "docx", "kind": "document", "mtime": 1790000000.0},
        {"name": "parse_invoice.py", "ext": "py", "kind": "code", "lang": "python", "mtime": 1797000000.0},
        {"name": "New Recording 12.m4a", "ext": "m4a", "kind": "audio", "mtime": 1797600000.0, "duration": 42.0, "audio_track": 1},
        {"name": "song.mp3", "ext": "mp3", "kind": "audio", "mtime": 1600000000.0, "duration": 200.0, "audio_tags": "Pelican Brass Harbour Nights", "embedded_title": "Harbour Nights"},
        {"name": "Screen Recording 2024-06-02.mov", "ext": "mov", "kind": "video", "mtime": 1717320000.0, "duration": 20.0, "audio_track": 1, "width": 2880, "height": 1800},
        {"name": "WhatsApp Image 2024-03-03 at 10.11.12.jpeg", "ext": "jpeg", "kind": "image", "camera": "Apple iPhone 13", "taken_at": 1709460672.0, "mtime": 1709460700.0},
        {"name": "notes.txt", "ext": "txt", "kind": "text", "mtime": 0.0},
        {"name": "movie.mkv", "ext": "mkv", "kind": "video", "mtime": 1700000000.0, "duration": 5400.0, "subtitles": 1, "audio_track": 1},
    ]
    docs = [{"content": "", "ocr": "", "transcript": ""},
            {"content": "Quarterly planning for the harbour project\nbody", "ocr": "", "transcript": ""},
            {"content": "", "ocr": "WiFi Password: lighthouse4821", "transcript": ""},
            {"content": "", "ocr": "TOTAL 42.50 VAT CARD receipt", "transcript": ""},
            {"content": "", "ocr": "", "transcript": "The passport is in the blue drawer next to the lighthouse photo"},
            {"content": "def parse_invoice(path):\n    return 1\n", "ocr": "", "transcript": ""},
            {"content": "   ", "ocr": " \n", "transcript": "\t"},
            {"content": "😀 emoji start then real words", "ocr": "Error: disk quota exceeded", "transcript": "deploy the staging server"}]
    segsets = [{}, {"ocr": [{"char_start": 0, "char_end": 29, "box": [0.1, 0.4, 0.8, 0.2], "t_start": None}]},
               {"symbol": [{"char_start": 4, "char_end": 17, "line": 1, "symbol": "parse_invoice"}]},
               {"ocr": [{"char_start": 0, "char_end": 26, "t_start": 10.0, "t_end": 11.0, "box": [0.1, 0.1, 0.5, 0.1]},
                        {"char_start": 0, "char_end": 26, "t_start": 12.0, "t_end": 13.0, "box": [0.1, 0.1, 0.5, 0.1]}]}]
    labelsets = [[], [{"label": "dog", "confidence": 0.9, "source": "vision", "dismissed": 0}],
                 [{"label": "receipt", "confidence": 0.8, "source": "vision", "dismissed": 0}, {"label": "document", "confidence": 0.6, "source": "vision", "dismissed": 0}],
                 [{"label": "whiteboard", "confidence": 0.3, "source": "mobileclip", "dismissed": 0}],
                 [{"label": "dog", "confidence": 0.9, "source": "vision", "dismissed": 1}],
                 [{"label": "screenshots", "confidence": 0.0, "source": "rule", "dismissed": 0}]]
    for i in range(64):
        f = dict(base_files[i % len(base_files)])
        if i >= len(base_files):
            f["speech_done"] = rnd.random() < 0.5
        d = docs[rnd.randrange(len(docs))] if i >= len(base_files) else docs[i % len(docs)]
        s = segsets[rnd.randrange(len(segsets))]
        l = labelsets[rnd.randrange(len(labelsets))]
        out = derive.derive(copy.deepcopy(f), copy.deepcopy(d), copy.deepcopy(s), copy.deepcopy(l), SH, TZ)
        res.append({"file": f, "doc": d, "segments": s, "labels": l, "tz": TZ, "out": norm(out)})
    # screen recordings: one tracked OCR line per segment spanning [t_start, t_end] (§11.3 covered-time ratio)
    rec = {"name": "clip.mov", "ext": "mov", "kind": "video", "mtime": 1717320000.0, "duration": 60.0,
           "audio_track": 1, "width": 2880, "height": 1800}
    line = lambda a, b, n=0: {"char_start": n, "char_end": n + 10, "t_start": a, "t_end": b, "box": [0.1, 0.1, 0.5, 0.1]}
    rec_docs = {"content": "", "ocr": "Terminal: make test\nAll tests passed", "transcript": ""}
    for segs in ([line(1.0, 58.0)],                                   # one long-lived line -> ~0.95
                 [line(0.0, 20.0), line(10.0, 45.0, 11)],             # overlapping lines -> 0.75
                 [line(5.0, 6.0), line(30.0, 31.0, 11)],              # brief text -> 0.033
                 [line(0.0, 40.0), line(39.0, 41.0, 11), line(50.0, None, 22)]):  # t_end missing -> +1 s
        res.append({"file": rec, "doc": rec_docs, "segments": {"ocr": segs}, "labels": [], "tz": TZ,
                    "out": norm(derive.derive(copy.deepcopy(rec), copy.deepcopy(rec_docs), {"ocr": copy.deepcopy(segs)},
                                              [], SH, TZ))})
    # titles stored in the file: one that gives a secret away stays out of doc_title, every other one stays in
    secret, plain = "lighthouse4821", ("Password policy for employees", "Lease agreement")
    for name, ext, kind, title in (("handout.pdf", "pdf", "pdf", f"WiFi Password: {secret}"),
                                   ("Untitled 3.docx", "docx", "document", f"  Passwords:  {secret} "),
                                   ("page.html", "html", "document", f"The wifi password is {secret}"),
                                   ("track01.mp3", "mp3", "audio", f"WPA key: {secret}"),
                                   ("policy.pdf", "pdf", "pdf", plain[0]), ("scan0007.pdf", "pdf", "pdf", plain[1])):
        f = {"name": name, "ext": ext, "kind": kind, "mtime": 1700000000.0, "embedded_title": title}
        d = {"content": "", "ocr": "", "transcript": ""}
        out = norm(derive.derive(copy.deepcopy(f), copy.deepcopy(d), {}, [], SH, TZ))
        assert secret not in f"{out['doc_title']} {out['smart_title']}", name
        assert title not in plain or title in out["doc_title"], name
        res.append({"file": f, "doc": d, "segments": {}, "labels": [], "tz": TZ, "out": out})
    return res


def gen_video_ocr_ratio() -> list:
    """derive.json key `videoOcrRatio` (beside `entries`, so entry-shaped readers of derive.json are unaffected)."""
    line = lambda a, b: {"char_start": 0, "char_end": 10, "t_start": a, "t_end": b, "box": [0.1, 0.1, 0.5, 0.1]}
    res = []
    ratio_cases = [
        ({"kind": "video", "duration": 60.0}, [line(1.0, 58.0)]),
        ({"kind": "video", "duration": 60.0}, [line(0.0, 20.0), line(10.0, 45.0)]),
        ({"kind": "video", "duration": 60.0}, [line(5.0, 6.0), line(30.0, 31.0)]),
        ({"kind": "video", "duration": 60.0}, [line(0.0, 40.0), line(39.0, 41.0), line(50.0, None)]),
        ({"kind": "video", "duration": 60.0}, [line(10.0, None), line(10.0, None), line(10.5, None)]),
        ({"kind": "video", "duration": 7200.0}, [line(0.0, 1700.0), line(1750.0, 1800.0)]),  # capped at videoMaxSamples
        ({"kind": "video", "duration": 30.0}, [line(0.0, 90.0)]),            # clamped to 1
        ({"kind": "video", "duration": None}, [line(10.0, 20.0), line(30.0, 40.0)]),  # union span 30 s
        ({"kind": "video", "duration": 0}, [line(3.0, 3.0)]),                # zero span -> 0
        ({"kind": "video", "duration": 60.0}, [line(8.0, 4.0)]),             # t_end < t_start -> empty interval
        ({"kind": "video", "duration": 60.0}, [{"char_start": 0, "char_end": 5, "t_start": None, "t_end": None}]),
        ({"kind": "video", "duration": 60.0}, []),
        ({"kind": "image", "duration": None}, [line(0.0, 50.0)]),
    ]
    for f, segs in ratio_cases:
        res.append({"file": f, "segments": {"ocr": segs}, "out": norm(derive.video_ocr_ratio(f, {"ocr": segs}, SH))})
    return res


# ----------------------------------------------------------------------------------------------------- naming
def gen_naming() -> list:
    res = []
    for n in ["report.pdf", "a/b.pdf", "a:b.txt", "  spaces  .txt", "dots....txt", ".hidden", "x" * 300 + ".txt",
              "😀" * 200 + ".png", "con.txt", "file\x00name.txt", "tab\tname.txt", "new\nline.txt", "trailing.",
              "", "...", "a" * 250 + ".verylongextension", "Résumé.docx", "e\u0301cole.txt", "日本語" * 100 + ".md",
              "/leading/slash.txt", "back\\slash.txt", "quote\"s.txt", "<angle>.txt", "pipe|name.txt", "ask?.txt",
              "star*.txt"]:
        res.append({"fn": "sanitize", "in": n, "out": naming.sanitize(n)})
    for n in ["Report.PDF", "report.pdf", "e\u0301cole.txt", "école.txt", "Straße.txt", "STRASSE.txt", "İ.txt", ""]:
        res.append({"fn": "name_key", "in": n, "out": naming.name_key(n)})
    files = [
        {"name": "IMG_4821.JPG", "ext": "jpg", "kind": "image", "best_date": 1709460672.0, "camera": "Apple iPhone 13", "duration": None},
        {"name": "Untitled 3.docx", "ext": "docx", "kind": "document", "best_date": 1790000000.0, "camera": None, "duration": None},
        {"name": "New Recording 12.m4a", "ext": "m4a", "kind": "audio", "best_date": 1797600000.0, "camera": None, "duration": 125.0},
        {"name": "Screenshot 2024-05-01 at 10.00.00.png", "ext": "png", "kind": "image", "best_date": 1714554000.0, "camera": None, "duration": None},
        {"name": "archive.tar.gz", "ext": "tar.gz", "kind": "archive", "best_date": 1700000000.0, "camera": None, "duration": None},
        {"name": "noext", "ext": "", "kind": "other", "best_date": 1700000000.0, "camera": None, "duration": None},
        {"name": "VID_1.MOV", "ext": "mov", "kind": "video", "best_date": 1717320000.0, "camera": "Apple iPhone 15 Pro", "duration": 61.0},
    ]
    titles = [None, "Quarterly planning for the harbour project", "Photo · 3 Mar 2024 · Apple iPhone 13",
              "Recording · 19 Dec 2026 · 2:05", "Quota exceeded: project/pelican", "x" * 200, "😀"]
    for i, f in enumerate(files):
        for t in titles[i % 3: i % 3 + 4]:
            res.append({"fn": "suggest_name", "file": f, "smartTitle": t, "tz": TZ, "out": naming.suggest_name(f, t, TZ)})
    taken = {naming.name_key(n) for n in ["report.pdf", "report (2).pdf", "Photo.jpg", "a.tar.gz", "noext"]}
    for n in ["report.pdf", "Report.PDF", "new.pdf", "photo.JPG", "a.tar.gz", "noext", "report (2).pdf", "x"]:
        res.append({"fn": "resolve_conflict", "in": n, "taken": sorted(taken), "out": naming.resolve_conflict(n, set(taken))})
    for tpl in ["{date} {title}", "{yyyy}/{mm}/{name}", "{kind}/{ext}/{name}", "{camera} {date}", "{title}",
                "plain text", "{unknown} x", "{yyyy}-{mm}-{dd} {name}", "{{escaped}}", ""]:
        for f in files[:2]:
            res.append({"fn": "expand_template", "tpl": tpl, "file": f, "tz": TZ, "out": naming.expand_template(tpl, f, TZ)})
    # names for Windows (`windows`: the engine's choice)
    win = ["report.pdf", "a?b*c.txt", "What <is> \"this\"|now.pdf", "back\\slash.txt", "a:b.txt", "tab\tname.txt", "CON", "con.txt",
           "Nul.tar.gz", "aux .txt", "COM1.log", "com0", "com10.txt", "LPT9", "lpt\u00b2.txt", "CONIN$", "Clock$.md", "console.txt",
           "context", "trailing.", "trailing. . ", "trailing ", " lead.txt", "...", "???", "", "a~1.txt", "~$budget 2026 plan.xlsx", "backup of the plan~", "notes ~ about the plan.txt", "12345~789.txt", "con~", "~", "Thumbs.db", "DESKTOP.INI",
           "my desktop.ini", ".gitignore", "R\u00e9sum\u00e9?.docx", "e\u0301cole\u00b7.txt", "nul?.txt", "?con", "a.b.", "x" * 300 + ".txt",
           "x" * 119 + ". tail", "???.txt", "....txt", "\U0001f600?.png", "dots....txt", "clock\u212a$"]
    for n in win:
        res.append({"fn": "sanitize_windows", "in": n, "out": naming.sanitize(n, True)})
        res.append({"fn": "windows_name", "in": n, "out": naming.windows_name(n)})
        res.append({"fn": "windows_problems", "in": n, "out": naming.windows_problems(n)})
    for p in ["Sorted/2024/03/a.txt", "a:b/con/what?/x.", "", "a//b", "Reports. /aux/nul.txt"]:
        res.append({"fn": "windows_path", "in": p, "out": naming.windows_path(p)})
    for n, m in [("report.pdf", 20), ("a long report about lighthouses.pdf", 24), ("a long report about lighthouses.pdf", 11),
                 ("a long report. about.pdf", 18), ("\U0001f600" * 20 + ".png", 25), ("no extension here at all", 12), ("x.pdf", 3)]:
        res.append({"fn": "shorten_name", "in": n, "max": m, "out": naming.shorten_name(n, m)})
    for f, t in [(files[0], "What is \"this\"? A * test"), (files[1], "Ends with a dot."), (files[5], "Ends with a dot.")]:
        res.append({"fn": "suggest_name_windows", "file": f, "smartTitle": t, "tz": TZ, "out": naming.suggest_name(f, t, TZ, True)})
    for tpl in ["{yyyy}/{mm}", "aux/{yyyy}./a?b", "{kind}|{ext}/con"]:
        res.append({"fn": "expand_template_windows", "tpl": tpl, "file": files[0], "tz": TZ,
                    "out": naming.expand_template(tpl, files[0], TZ, True)})
    return res


# --------------------------------------------------------------------------------------------- lang/filetypes
def gen_lang() -> list:
    det = lang.detector(SH)
    samples = json.loads((ROOT / "tools" / "code_samples.json").read_text())["samples"]
    res = []

    def entry(name: str, raw: bytes | None, language_hint=None):
        text = raw.decode("utf-8", errors="replace") if raw is not None else None
        d = det.detect(name, text)
        syms = det.symbols(d["language"], text) if (d and text) else []
        res.append({"name": name, "headB64": b64(raw) if raw is not None else None,
                    "out": {"detect": d, "symbols": syms, "id": lang.lang_id(d["language"], SH) if d else None}})

    for s in samples:
        raw = s["text"].encode("latin-1" if s["encoding"] == "latin1" else "utf-8")
        entry(s["name"], raw[: SH["languages"].get("head_bytes", 16384)])
        entry(s["name"], None)
    exts = sorted(SH["languages"]["extensions"])
    for e in exts[:: max(1, len(exts) // 150)]:
        entry("sample" + e, None)
    fns = sorted(SH["languages"]["filenames"])
    for f in fns[:: max(1, len(fns) // 40)]:
        entry(f, None)
    for extra in ["Makefile", "Dockerfile", "README", "noext", ".bashrc", "x.h", "x.m", "x.pl", "x.ts", "x.v", "x.sql",
                  "x.fs", "x.pp", "x.d", "x.cls", "x.t", "x.r", "x.cs", "x.rs", "x.inc"]:
        entry(extra, None)
    for name, text in [("script", "#!/usr/bin/env python3\nprint(1)\n"), ("run", "#!/bin/bash\necho hi\n"),
                       ("tool", "#!/usr/bin/env node\nconsole.log(1)\n"), ("x.h", "#include <iostream>\nclass A {};\n"),
                       ("x.h", "#include <stdio.h>\nint main(void);\n"), ("x.m", "#import <Foundation/Foundation.h>\n@interface A\n@end\n"),
                       ("x.m", "function y = f(x)\n  y = x;\nend\n"), ("bad.py", "\xff\xfe broken"), ("empty.py", "")]:
        entry(name, text.encode("utf-8", errors="surrogateescape") if "\xff" not in text else b"\xff\xfe broken")
    for v in ["py", "c++", "js", "TypeScript", "golang", "nosuch", "sh", "objective-c", "C#", ""]:
        res.append({"fn": "resolve_alias", "in": v, "out": lang.resolve_alias(v, SH)})
    for v in ["python", "cpp", "javascript", "nosuch", None]:
        res.append({"fn": "display_name", "in": v, "out": lang.display_name(v, SH)})
    return res


def gen_filetypes() -> list:
    res = []
    names = ["a.jpg", "a.JPG", "a.jpeg", "a.png", "a.heic", "a.gif", "a.webp", "a.tiff", "a.svg", "a.psd", "a.pdf",
             "a.docx", "a.doc", "a.odt", "a.rtf", "a.pages", "a.txt", "a.md", "a.csv", "a.tsv", "a.xlsx", "a.xls",
             "a.numbers", "a.ods", "a.pptx", "a.key", "a.odp", "a.mp3", "a.m4a", "a.wav", "a.flac", "a.ogg", "a.opus",
             "a.mp4", "a.mov", "a.mkv", "a.webm", "a.avi", "a.zip", "a.tar", "a.tar.gz", "a.tgz", "a.gz", "a.7z",
             "a.rar", "a.eml", "a.mbox", "a.epub", "a.mobi", "a.json", "a.yaml", "a.yml", "a.toml", "a.xml", "a.html",
             "a.css", "a.py", "a.js", "a.ts", "a.tsx", "a.go", "a.rs", "a.rb", "a.java", "a.kt", "a.swift", "a.c",
             "a.cpp", "a.h", "a.cs", "a.php", "a.sh", "a.sql", "a.lua", "a.r", "a.scala", "a.hs", "a.ex", "a.ipynb",
             "a.sqlite", "a.db", "a.dmg", "a.iso", "a.exe", "a.bin", "a.ttf", "a.woff2", "a.ics", "a.vcf", "a.srt",
             "a.vtt", "a.log", "a.ini", "a.cfg", "Makefile", "Dockerfile", "README", ".bashrc", ".gitignore", "noext",
             "a.unknownext", "archive.tar.bz2", "a.tar.xz", "UPPER.PDF", "dots.in.name.txt", "a.", ".", "",
             "folder/sub/a.png", "C:\\x\\a.png", "a.sketch", "a.fig", "a.ai", "a.eps", "a.raw", "a.cr2", "a.dng",
             "a.aiff", "a.amr", "a.mid", "a.MIDI", "a.kar", "a.rmi", "a.3gp", "a.m4v", "a.wmv", "a.flv", "a.mpg"]
    for n in names:
        res.append({"name": n, "headB64": None, "out": filetypes.classify(n, None, SH)})
    heads = [
        ("noext", b"%PDF-1.7\n%\xe2\xe3\xcf\xd3\n"), ("noext", b"\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR"), ("noext", b"\xff\xd8\xff\xe0\x00\x10JFIF"),
        ("noext", b"GIF89a\x01\x00"), ("noext", b"PK\x03\x04\x14\x00"), ("noext", b"\x1f\x8b\x08\x00"), ("noext", b"ID3\x04\x00"),
        ("noext", b"fLaC\x00\x00"), ("noext", b"OggS\x00\x02"), ("noext", b"\x1aE\xdf\xa3\x01"), ("noext", b"SQLite format 3\x00rest"),
        ("script", b"#!/usr/bin/env python3\nprint('hi')\n"), ("script", b"#!/bin/sh\necho hi\n"), ("x.h", b"#include <iostream>\nclass A {};\n"),
        ("x.h", b"#include <stdio.h>\nint f(void);\n"), ("noext", b"plain ascii text with words\nand lines\n"), ("noext", b"\x00\x01\x02\x03binary"),
        ("a.txt", b"%PDF-1.4 but named txt"), ("a.jpg", b"\x89PNG\r\n\x1a\n"), ("noext", "ünïcödé text 😀".encode()),
        ("noext", b"\xff\xfe\x00\x00"), ("a.json", b'{"a": 1}'), ("noext", b"{\n  \"name\": \"x\"\n}\n"), ("Makefile", b"all:\n\techo hi\n"),
        ("noext", b"<?php echo 1; ?>"), ("noext", b"<!DOCTYPE html><html></html>"), ("x.m", b"#import <Foundation/Foundation.h>\n"),
        ("x.pl", b"use strict;\nmy $x = 1;\n"), ("x.pl", b":- module(x, []).\n"), ("x.ts", b"export const x: number = 1;\n"),
    ]
    for n, h in heads:
        res.append({"name": n, "headB64": b64(h), "out": filetypes.classify(n, h, SH)})
    return res


# ----------------------------------------------------------------------------------------------------- corpus
WORDS = ("invoice receipt passport drawer lighthouse kestrel pelican harbour ferry timetable quota exceeded project "
         "deposit security lease agreement budget quarterly planning meeting staging server deploy error disk "
         "observatory beach dog cat garden kitchen recipe chocolate cake travel lisbon porto madrid train ticket "
         "flight hotel booking confirmation report summary analysis revenue forecast customer contract renewal "
         "insurance policy medical appointment dentist school homework math physics chemistry history essay "
         "wedding birthday party invitation photo album camera lens tripod sunset mountain river forest").split()
CAMERAS = ["Apple iPhone 13", "Apple iPhone 15 Pro", "Canon EOS R5", "SONY ILCE-7M3", None]
CODE_LANGS = [("py", "python", "def {sym}(path):\n    return parse(path)\n\n\nclass {Cls}:\n    def run(self):\n        return {sym}(self)\n"),
              ("js", "javascript", "export function {sym}(path) {{\n  return parse(path);\n}}\nexport class {Cls} {{ run() {{ return {sym}(this); }} }}\n"),
              ("go", "go", "package main\n\nfunc {sym}(path string) int {{\n\treturn 1\n}}\n\ntype {Cls} struct {{}}\n"),
              ("rs", "rust", "pub fn {sym}(path: &str) -> u32 {{\n    1\n}}\n\npub struct {Cls};\n"),
              ("rb", "ruby", "def {sym}(path)\n  parse(path)\nend\n\nclass {Cls}\nend\n")]


def build_corpus() -> dict:
    rnd = random.Random(20261219)
    conn = connection.open_writer(":memory:")
    migrate.migrate(conn, shared_mod.shared_dir() / "schema.sql", shared_mod.shared_dir() / "migrations")
    repo.set_timezone(TZ)
    conn.execute("BEGIN")
    conn.execute("INSERT INTO roots(id, kind, path, name, added_at, state, settings) VALUES (1, 'path', '/Users/u', 'u', ?, 'ok', ?)",
                 (NOW - 400 * DAY, json.dumps({"atHome": True})))
    conn.execute("INSERT INTO roots(id, kind, path, name, added_at, state, removable, volume_name) VALUES "
                 "(2, 'path', '/Volumes/Archive', 'Archive', ?, 'offline', 1, 'Archive')", (NOW - 300 * DAY,))

    def sentence(n=12):
        return " ".join(rnd.choice(WORDS) for _ in range(n)).capitalize() + "."

    def when():
        r = rnd.random()
        if r < 0.05:
            return NOW - rnd.randrange(0, 6 * 3600)
        if r < 0.12:
            return NOW - rnd.randrange(1, 6) * DAY
        if r < 0.3:
            return NOW - rnd.randrange(6, 60) * DAY
        return NOW - rnd.randrange(60, 1100) * DAY - rnd.randrange(86400)

    ids: list[int] = []
    n = 0

    def add(root, rel, kind, ext, **kw):
        nonlocal n
        n += 1
        base = "/Users/u" if root == 1 else "/Volumes/Archive"
        mtime = kw.pop("mtime", when())
        rec = dict(root_id=root, rel_path=rel, path=f"{base}/{rel}", name=rel.rsplit("/", 1)[-1], kind=kind, ext=ext,
                   size=kw.pop("size", rnd.randrange(100, 50_000_000)), mtime=mtime, first_seen=NOW - 30 * DAY,
                   indexed_at=NOW - 29 * DAY, status=kw.pop("status", "ok" if root == 1 else "offline"), **kw)
        fid = repo.upsert_file(conn, rec)
        ids.append(fid)
        return fid

    # documents
    for i in range(90):
        topic = rnd.sample(WORDS, 3)
        ext = rnd.choice(["pdf", "pdf", "docx", "txt", "md", "odt", "rtf"])
        kind = {"pdf": "pdf", "docx": "document", "odt": "document", "rtf": "document"}.get(ext, "text")
        folder = rnd.choice(["Documents", "Documents/Work", "Taxes/2023", "Taxes/2024", "Downloads", "Desktop", "Documents/Personal Projects"])
        name = rnd.choice([f"{topic[0]} {topic[1]}", f"{topic[0]}_{topic[1]}_{i}", "Untitled " + str(i), f"document ({i})", f"{topic[2].capitalize()} notes"])
        pages = rnd.randrange(1, 6) if ext == "pdf" else None
        fid = add(1 if i % 10 else 2, f"{folder}/{name}.{ext}", kind, ext, pages=pages,
                  embedded_title=(f"{topic[0].capitalize()} {topic[1]} report" if rnd.random() < 0.3 else None))
        paras = [sentence(rnd.randrange(8, 30)) for _ in range(pages or rnd.randrange(1, 5))]
        if i % 17 == 0:
            paras.append("Emoji 😀 and astral 𠀀 characters next to the " + topic[0] + " word.")
        content = ("\f" if ext == "pdf" else "\n\n").join(paras)
        repo.set_doc(conn, fid, content=content, meta=f"author {rnd.choice(['Ana', 'Rui', 'Marta'])} {topic[2]}")
        if ext == "pdf":
            segs, pos = [], 0
            for p, para in enumerate(paras, 1):
                segs.append({"char_start": pos, "char_end": pos + len(para), "page": p})
                pos += len(para) + 1
            repo.set_segments(conn, fid, "content", segs)
    # images: photos and screenshots
    for i in range(110):
        shot = i % 3 == 0
        when_ts = when()
        if shot:
            name = f"Screenshot {time.strftime('%Y-%m-%d at %H.%M.%S', time.localtime(when_ts))}.png"
            fid = add(1, f"Desktop/Screenshots/{name}", "image", "png", width=2560, height=1600, mtime=when_ts)
            text = sentence(rnd.randrange(4, 14))
            repo.set_doc(conn, fid, ocr=text)
            repo.set_segments(conn, fid, "ocr", [{"char_start": 0, "char_end": len(text), "box": [0.1, 0.1, 0.8, 0.08]}])
        else:
            cam = rnd.choice(CAMERAS)
            name = rnd.choice([f"IMG_{4000 + i}.JPG", f"IMG_{4000 + i}.HEIC", f"DSC0{i:04d}.JPG", f"WhatsApp Image 2024-03-{(i % 27) + 1:02d} at 10.11.12.jpeg", f"{rnd.choice(WORDS)} {rnd.choice(WORDS)}.jpg"])
            ext = name.rsplit(".", 1)[-1].lower()
            fid = add(1, f"Pictures/{rnd.choice(['2023', '2024', 'Trips/Lisbon', 'Family'])}/{name}", "image", ext,
                      camera=cam, taken_at=(when_ts if cam else None), mtime=when_ts + 3600, width=4032, height=3024,
                      gps=1 if rnd.random() < 0.4 else 0)
            labs = rnd.sample(["dog", "cat", "beach", "food", "document", "receipt", "whiteboard", "car", "mountain", "sunset", "people"], rnd.randrange(0, 4))
            if labs:
                repo.set_labels(conn, fid, [{"label": l, "confidence": round(rnd.uniform(0.3, 0.98), 3)} for l in labs], "vision")
            if rnd.random() < 0.25:
                text = sentence(rnd.randrange(3, 8))
                repo.set_doc(conn, fid, ocr=text)
                repo.set_segments(conn, fid, "ocr", [{"char_start": 0, "char_end": len(text), "box": [0.2, 0.3, 0.5, 0.1]}])
    # code
    for i in range(60):
        ext, lid, tpl = CODE_LANGS[i % len(CODE_LANGS)]
        a, b = rnd.sample(WORDS, 2)
        sym = f"{a}_{b}" if ext in ("py", "rs", "rb") else f"{a}{b.capitalize()}"
        cls = f"{a.capitalize()}{b.capitalize()}"
        text = tpl.format(sym=sym, Cls=cls)
        fid = add(1, f"code/{rnd.choice(['sift', 'kestrel', 'tools'])}/{a}_{i}.{ext}", "code", ext, lang=lid, size=len(text))
        repo.set_doc(conn, fid, content=text, symbols=identifiers.symbols_text([sym, cls]))
        segs = []
        for s in (sym, cls):
            at = text.find(s)
            segs.append({"char_start": at, "char_end": at + len(s), "line": text.count("\n", 0, at) + 1, "symbol": s})
        repo.set_segments(conn, fid, "symbol", segs)
    # audio
    for i in range(50):
        rec = i % 2 == 0
        if rec:
            fid = add(1, f"Music/Recordings/New Recording {i}.m4a", "audio", "m4a", duration=float(rnd.randrange(5, 600)), audio_track=1)
            parts, segs, pos, t = [], [], 0, 0.0
            for _ in range(rnd.randrange(1, 5)):
                s = sentence(rnd.randrange(5, 15))
                dur = round(rnd.uniform(2, 8), 2)
                segs.append({"char_start": pos, "char_end": pos + len(s), "t_start": round(t, 2), "t_end": round(t + dur, 2)})
                parts.append(s)
                pos += len(s) + 1
                t += dur
            repo.set_doc(conn, fid, transcript=" ".join(parts))
            repo.set_segments(conn, fid, "transcript", segs)
        else:
            artist = f"{rnd.choice(WORDS).capitalize()} {rnd.choice(WORDS).capitalize()}"
            fid = add(1, f"Music/{artist}/track{i:02d}.mp3", "audio", "mp3", duration=float(rnd.randrange(120, 400)),
                      audio_tags=f"{artist} {rnd.choice(WORDS).capitalize()} Nights", embedded_title=f"{rnd.choice(WORDS).capitalize()} song")
            repo.set_doc(conn, fid, meta=f"{artist} album")
    # video
    for i in range(30):
        if i % 2 == 0:
            fid = add(1, f"Movies/Screen Recording 2024-06-{(i % 28) + 1:02d} at 10.00.00.mov", "video", "mov",
                      duration=float(rnd.randrange(10, 300)), audio_track=1, width=2880, height=1800)
            text = sentence(rnd.randrange(3, 8))
            repo.set_doc(conn, fid, ocr=text, transcript=sentence(6))
            repo.set_segments(conn, fid, "ocr", [{"char_start": 0, "char_end": len(text), "t_start": 10.0, "t_end": 11.0, "box": [0.1, 0.2, 0.6, 0.1]}])
            repo.set_segments(conn, fid, "transcript", [{"char_start": 0, "char_end": 20, "t_start": 0.0, "t_end": 3.0}])
        else:
            fid = add(1, f"Movies/{rnd.choice(WORDS)}_{i}.mp4", "video", "mp4", duration=float(rnd.randrange(30, 3600)),
                      audio_track=rnd.choice([0, 1]), camera=rnd.choice(CAMERAS), width=1920, height=1080)
    # spreadsheets, presentations, archives, email
    for i in range(40):
        ext, kind = rnd.choice([("xlsx", "spreadsheet"), ("csv", "spreadsheet"), ("pptx", "presentation"), ("key", "presentation"),
                                ("zip", "archive"), ("eml", "email"), ("epub", "ebook")])
        a = rnd.choice(WORDS)
        fid = add(1, f"Documents/{a} {i}.{ext}", kind, ext)
        if kind == "archive":
            repo.set_doc(conn, fid, content=f"invoices/march-{a}.pdf\nreadme.txt")
        else:
            repo.set_doc(conn, fid, content=sentence(20))
    # sensitive / names-only and odd states
    for rel, kind, ext, extra in [("private/.env", "text", "env", {"sensitivity": 1}), (".ssh/id_ed25519", "other", "", {"sensitivity": 1}),
                                  ("Downloads/broken.pdf", "pdf", "pdf", {"error": "E_ENCRYPTED"}),
                                  ("Downloads/cloud.pdf", "pdf", "pdf", {"error": "E_DATALESS"}),
                                  ("Downloads/gone.pdf", "pdf", "pdf", {"status": "missing", "missing_since": NOW - 3 * DAY}),
                                  ("Downloads/trashed.pdf", "pdf", "pdf", {"status": "trashed"}),
                                  ("dupes/a.pdf", "pdf", "pdf", {"content_hash": "ab" * 32, "size": 4242}),
                                  ("dupes/copy of a.pdf", "pdf", "pdf", {"content_hash": "ab" * 32, "size": 4242})]:
        add(1, rel, kind, ext, **extra)
    # tags, favourites, opened
    pool = ids[:]
    rnd.shuffle(pool)
    for name, k in [("receipts", 14), ("tax 2023", 9), ("taxes-2024", 7), ("family", 12), ("café", 3), ("v1.2", 2),
                    ("c#", 4), ("日本", 2), ("work", 15)]:
        repo.tag_files(conn, pool[:k], [name], now=NOW - 20 * DAY)
        pool = pool[k // 2:] + pool[:k // 2]
    repo.set_favorite(conn, ids[5:40:4], True)
    for fid in ids[3:60:6]:
        conn.execute("UPDATE files SET last_opened = ? WHERE id = ?", (NOW - rnd.randrange(1, 50) * DAY, fid))
    for fid in ids[:6]:
        repo.dismiss_label(conn, fid, "dog")
    repo.saved_create(conn, "Receipts 2024", "tag:receipts date:2024", now=NOW - 10 * DAY)
    repo.saved_create(conn, "Big videos", "type:video size:>100mb", now=NOW - 9 * DAY)
    repo.set_setting(conn, "ui.sort", "relevance")
    repo.set_setting(conn, "home.examplesDismissed", False)
    # a few pending tasks
    for fid in ids[100:106]:
        conn.execute("INSERT INTO tasks(file_id, stage, state, priority, attempts, updated_at) VALUES (?, 'ocr', 0, 2, 0, ?)",
                     (fid, NOW - DAY))
    # §8.3 step 7 (didYouMean): rare misspellings in 1-2 documents whose neighbours ('receipt', 'forecast') are
    # in >= 10x as many documents, plus a rare word with no neighbour. Appended last so earlier ids are unchanged.
    for rel, content in [("Downloads/reciept.txt", "Reciept zebracorn forcast"), ("Downloads/quokka.txt", "Forcast quokka")]:
        fid = add(1, rel, "text", "txt", mtime=NOW - 2 * DAY, size=len(content))
        repo.set_doc(conn, fid, content=content)
    conn.execute("COMMIT")
    tables = []
    for t in ("roots", "files", "doc_text", "segments", "file_labels", "tags", "file_tags", "saved_searches", "settings", "tasks"):
        ncols = len(conn.execute(f"SELECT * FROM {t} LIMIT 0").description)
        cur = conn.execute(f"SELECT * FROM {t} ORDER BY {', '.join(str(i + 1) for i in range(ncols))}")
        cols = [d[0] for d in cur.description]
        rows = [[r[c] for c in cols] for r in cur.fetchall()]
        tables.append({"name": t, "columns": cols, "rows": rows})
    conn.close()
    return {"now": NOW, "tz": TZ, "home": HOME, "tables": tables, "after": norm(plan.plan_vocab())}


def load_corpus(corpus: dict) -> sqlite3.Connection:
    conn = connection.open_writer(":memory:")
    migrate.migrate(conn, shared_mod.shared_dir() / "schema.sql", shared_mod.shared_dir() / "migrations")
    conn.execute("BEGIN")
    for t in corpus["tables"]:
        if t["name"] == "settings":
            conn.execute("DELETE FROM settings")
        sql = f"INSERT INTO {t['name']}({', '.join(t['columns'])}) VALUES ({', '.join('?' * len(t['columns']))})"
        conn.executemany(sql, t["rows"])
    for sql, params in corpus["after"]:
        conn.execute(sql, params)
    conn.execute("COMMIT")
    return conn


class DB:
    def __init__(self, conn):
        self.conn = conn

    def all(self, sql, params):
        return [dict(r) for r in self.conn.execute(sql, params).fetchall()]

    def check(self):
        pass


def _strip_took(r):
    r = dict(r)
    r.pop("tookMs", None)
    return r


def gen_search_family(corpus: dict) -> dict[str, list]:
    conn = load_corpus(corpus)
    db = DB(conn)
    words = [r["term"] for r in conn.execute("SELECT term FROM vocab ORDER BY docs DESC, term LIMIT 40")]
    sub = ["invoice", "passport drawer", "lighthouse", '"quota exceeded"', "kestrel OR pelican", "harbour -ferry",
           "said:meeting", "seen:beach", "symbol:run", "type:photos", "type:code", "lang:python", "lang:go deploy",
           "tag:receipts", 'tag:"tax 2023"', "tag:taxes-2024", "tag:café", "tag:c#", "tag:日本", "label:dog",
           "in:Taxes", "in:~/Documents", "in:Screenshots", "date:2024", "last month", "this year", "today",
           "size:>10mb", "has:speech", "has:ocr", "has:gps", "has:tags", "is:favorite", "is:screenshot", "is:photo",
           "is:recording", "is:music", "is:screen-recording", "is:missing", "is:unnamed", "is:unreadable",
           "is:private", "is:duplicate", "is:untagged", "is:tagged", "IMG_40", "IMG_4010", "Screenshot", "screen",
           "untitled", "document", "invoce", "pasport", "lighthose", "kestrl", "deposti", "zzzzqqq", "", "a", "pa",
           "inv", "harb", "notes", "kitchen", "recipe chocolate", "train ticket lisbon", "😀", "𠀀", "astral",
           "march", "id_ed25519", "name:id_ed25519", "PRIVATE KEY", "env", "readme", "invoices march", "deploy staging",
           "observatory", "error disk", "type:pdf deposit", "type:audio", "type:video", "kind:presentation",
           "ext:mp3", "ext:jpg,heic", "budget OR forecast", "(dog OR cat) beach", "photo -dog", "camera lens",
           "-tag:work report", "path:Taxes", "folder:2023", "title:report", "meta:Ana", "looks:dog", "content:deposit"]
    queries = list(dict.fromkeys(sub + words))
    search = []
    for i, q in enumerate(queries):
        opts = {"mode": "submit", "sort": "relevance", "offset": 0, "limit": 20}
        search.append({"q": q, "opts": opts, "out": norm(_strip_took(search_flow.run_search(db, q, opts, NOW, SH)))})
        if i % 4 == 0:
            o2 = {"mode": "submit", "sort": "newest", "offset": 0, "limit": 10}
            search.append({"q": q, "opts": o2, "out": norm(_strip_took(search_flow.run_search(db, q, o2, NOW, SH)))})
        if i % 7 == 0:
            o3 = {"mode": "submit", "sort": "relevance", "offset": 5, "limit": 5}
            search.append({"q": q, "opts": o3, "out": norm(_strip_took(search_flow.run_search(db, q, o3, NOW, SH)))})
    for q in ["pa", "inv", "IMG_4", "scr", "harb", "lighth", "a", "ke", "tag:receipts in", "deploy sta"]:
        o = {"mode": "typing", "sort": "relevance", "offset": 0, "limit": 20}
        search.append({"q": q, "opts": o, "out": norm(_strip_took(search_flow.run_search(db, q, o, NOW, SH)))})
    # spell correction (§8.3): corrected (total 0) and didYouMean (0 < total < 3), incl. noCorrect and misses
    for q, extra in [("reciept", {}), ("reciepts", {}), ("forcast", {}), ("reciept zebracorn", {}), ("zebracorn", {}),
                     ("quokka", {}), ("forcast quokka", {}), ("Reciept", {"sort": "newest"}), ("type:text forcast", {}),
                     ("invoce", {"noCorrect": True}), ("reciept", {"noCorrect": True}), ("recieptt", {}),
                     ('"reciept"', {}), ("recie*", {}), ('"invoce"', {}), ("pasport*", {}), ("-reciept forcast", {})]:
        o = {"mode": "submit", "sort": "relevance", "offset": 0, "limit": 20, **extra}
        search.append({"q": q, "opts": o, "out": norm(_strip_took(search_flow.run_search(db, q, o, NOW, SH)))})
    for o in [{"mode": "submit", "offset": 990, "limit": 50}, {"mode": "submit", "offset": 0, "limit": 500}, {"mode": "submit", "offset": -5, "limit": 0}]:
        search.append({"q": "photo", "opts": o, "out": norm(_strip_took(search_flow.run_search(db, "photo", o, NOW, SH)))})
    # v2 (W1-CORE): zero results -> per-word correction, closest tier, missing words; prefix matches carry reasons
    for q, extra in [("harbor ferry timetabel", {}), ("harbor ferry timetabel", {"mode": "typing"}),
                     ("harbour ferry zebraquux", {}), ("harbour ferry zebraquux", {"offset": 5, "limit": 5}),
                     ("harbour ferry zebraquux", {"sort": "newest"}), ("harbour ferry zebraquux", {"offset": 60}),
                     ("zebraquux quokkaflux", {}), ("zebraquux", {}), ("type:pdf harbour zebraquux", {}),
                     ("harbour zebraquux -ferry", {}), ("reciept zebraquux", {}), ("reciept zebraquux", {"noCorrect": True}),
                     ('"harbour ferry" zebraquux', {}), ("said:harbour zebraquux", {}), ("kestrel pelican zebraquux", {"limit": 3}),
                     ("in:Taxes harbour zebraquux", {}), ("PRIVATE KEY", {"limit": 10}),
                     ("lighth", {}), ("timet", {}), ("kestr", {}), ("harb", {"limit": 50}), ("harb ferr", {}), ("pelic", {"mode": "typing"})]:
        o = {"mode": "submit", "sort": "relevance", "offset": 0, "limit": 20, **extra}
        search.append({"q": q, "opts": o, "out": norm(_strip_took(search_flow.run_search(db, q, o, NOW, SH)))})
    # v2 (W3-QUERY): sort by size and name over three pages (words, a filter, everything, names only), natural phrases
    for q, extra in [("invoice", {}), ("type:photos", {}), ("", {}), ("sc", {"mode": "typing"}), ("harbour ferry zebraquux", {})]:
        for sort in ("largest", "name"):
            for offset in (0, 12, 24):
                o = {"mode": "submit", "sort": sort, "offset": offset, "limit": 12, **extra}
                search.append({"q": q, "opts": o, "out": norm(_strip_took(search_flow.run_search(db, q, o, NOW, SH)))})
    for q in ["pdfs last year", "big videos", "huge files", "large pdfs invoice", "screenshots older than 6 months", "python files parse",
              "in 2023", "since last summer harbour"]:
        o = {"mode": "submit", "sort": "relevance", "offset": 0, "limit": 5}
        search.append({"q": q, "opts": o, "out": norm(_strip_took(search_flow.run_search(db, q, o, NOW, SH)))})
    facets = []
    for q in queries[:60:1][:45]:
        facets.append({"q": q, "out": norm(search_flow.run_facets(db, q, NOW, SH))})
    home = []
    for st in [{}, {"home.examplesDismissed": True}, {"home.examplesDismissed": False, "ui.sort": "newest"},
               {"home.examplesDismissed": False}, {"helpers.cardDismissed": True}]:
        home.append({"settings": st, "out": norm(search_flow.run_home(db, NOW, SH, st))})
    matches, gettext = [], []
    rows = conn.execute("SELECT f.id, d.content, d.ocr, d.transcript FROM files f JOIN doc_text d ON d.file_id = f.id "
                        "WHERE f.status IN ('ok', 'offline') ORDER BY f.id").fetchall()
    rnd = random.Random(5)
    pick_rows = [r for r in rows if (r["content"] or r["ocr"] or r["transcript"])]
    for r in pick_rows[::max(1, len(pick_rows) // 45)][:45]:
        text = r["content"] or r["ocr"] or r["transcript"]
        ws = [w for w in text.split() if w.isalpha() and len(w) > 3]
        q = " ".join(rnd.sample(ws, min(2, len(ws)))) if ws else "zzz"
        matches.append({"id": r["id"], "q": q, "limit": 5, "out": norm(search_flow.run_matches(db, r["id"], q, 5, NOW, SH))})
    astral = [r for r in rows if r["content"] and "𠀀" in r["content"]]
    gt_rows = astral[:4] + pick_rows[::max(1, len(pick_rows) // 30)][:30]
    for k, r in enumerate(gt_rows):
        col = "content" if r["content"] else ("ocr" if r["ocr"] else "transcript")
        text = r[col]
        ws = [w.strip(".,") for w in text.split() if len(w) > 3]
        q = ws[0] if ws else ""
        offset = [0, 3, 10, len(text) // 2][k % 4]
        limit = [20, 200000, 7, 50][k % 4]
        if "𠀀" in text:
            offset, limit, q = max(0, text.index("𠀀") - 5), 12, "astral characters"
        gettext.append({"id": r["id"], "col": col, "offset": offset, "limit": limit, "q": q,
                        "out": norm(search_flow.run_get_text(db, r["id"], col, offset, limit, q, NOW, SH))})
    fuse = gen_fuse_cases(conn, db) + gen_v2_flow_cases(db)
    conn.close()
    return {"search": search, "facets": facets, "home": home, "matches": matches, "gettext": gettext, "fuse": fuse}


def gen_v2_flow_cases(db) -> list:
    """fuse.json, v2 cases the v1 harnesses (tests/web/core/corpus.mjs runFamily, the Mac API vector tests) cannot
    drive: Home with settings['saved.seenAt'] and the internal noClosest option."""
    out = []
    for st in [{"home.examplesDismissed": True, "saved.seenAt": {"1": 1790000000.0}},
               {"home.examplesDismissed": True, "saved.seenAt": {"1": 1800000000.0, "2": 1790000000}},
               {"home.examplesDismissed": True, "saved.seenAt": {"2": "soon", "1": True}},
               {"home.examplesDismissed": True, "saved.seenAt": []}]:
        out.append({"fn": "home", "settings": st, "out": norm(search_flow.run_home(db, NOW, SH, st))})
    for q in ["harbour ferry zebraquux", "zebraquux quokkaflux", "harbour on a zebraquux"]:
        o = {"mode": "submit", "sort": "relevance", "offset": 0, "limit": 20, "noClosest": True}
        out.append({"fn": "search", "q": q, "opts": o, "extra": None,
                    "out": norm(_strip_took(search_flow.run_search(db, q, o, NOW, SH)))})
    return out


def gen_fuse_cases(conn, db) -> list:
    """fuse.json: core/fuse rrf() and run_search(..., extra) over the corpus (docs/V2-PLAN.md §7.3)."""
    out = []
    for lists, k in [([[1, 2, 3], [3, 4, 1]], 60), ([[5, 6], [7], [6, 7, 8]], 60), ([[1, 1, 2], [2, 2]], 60), ([], 60),
                     ([[], [9]], 60), ([[2, 1], [1, 2]], 60), ([[10, 20, 30]], 1), ([[3, 2, 1], [1, 2, 3], [2]], 0.5)]:
        out.append({"fn": "rrf", "lists": lists, "k": k, "out": norm(fuse.rrf(lists, k))})

    def ids_of(sql, params=()):
        return [int(r["id"]) for r in db.all(sql, list(params))]

    def text_items(sql, n, col="content", offsets=True):
        items = []
        for k, r in enumerate(db.all(sql, [])[:n]):
            it = {"id": int(r["id"]), "score": round(0.9 - k * 0.03, 6), "col": col}
            if offsets:
                it["charStart"], it["charEnd"] = 0, min(120, len(r["t"] or ""))
            items.append(it)
        return items

    lex = [h["id"] for h in search_flow.run_search(db, "invoice", {"limit": 50}, NOW, SH)["hits"]]
    non = ids_of("SELECT f.id FROM files f JOIN doc_text d ON d.file_id = f.id WHERE f.status IN ('ok', 'offline') "
                 "AND d.content <> '' AND d.content NOT LIKE '%invoice%' ORDER BY f.id LIMIT 30")
    meaning_inv = [{"id": i, "score": round(0.8 - n * 0.01, 6), "col": "content", "charStart": 0, "charEnd": 80}
                   for n, i in enumerate(non[:12] + lex[3:6] + lex[:1])]
    photos = ids_of("SELECT id FROM files WHERE kind = 'image' AND status IN ('ok', 'offline') ORDER BY id LIMIT 20")
    looks = [{"id": i, "score": round(0.31 - n * 0.004, 6)} for n, i in enumerate(photos)]
    dogs = [{"id": i, "score": round(0.3 - n * 0.004, 6)} for n, i in enumerate(
        ids_of("SELECT f.id FROM files f JOIN doc_text d ON d.file_id = f.id WHERE f.kind = 'image' AND d.labels LIKE '%dog%' "
               "AND f.status = 'ok' ORDER BY f.id DESC LIMIT 6"))]
    ocr_items = text_items("SELECT f.id, d.ocr AS t FROM files f JOIN doc_text d ON d.file_id = f.id WHERE d.ocr <> '' "
                           "ORDER BY f.id DESC LIMIT 6", 6, "ocr")
    title_items = text_items("SELECT f.id, d.title AS t FROM files f JOIN doc_text d ON d.file_id = f.id WHERE d.title <> '' "
                             "ORDER BY f.id LIMIT 4", 4, "title", offsets=False)
    missing_item = [{"id": i, "score": 0.5} for i in ids_of("SELECT id FROM files WHERE status = 'missing' ORDER BY id LIMIT 2")]
    odd = [{"id": True, "score": 1}, {"id": "7", "score": 1}, {"id": non[0], "score": float("nan")},
           {"id": non[1], "score": "high"}, {"id": non[2]}, {"id": non[0], "score": 0.99, "col": "", "charStart": 5,
                                                              "charEnd": 2}, "junk", {"id": 3.5, "score": 0.2}]
    odd = [x for x in odd if not (isinstance(x, dict) and isinstance(x.get("score"), float) and x["score"] != x["score"])]
    M = lambda items: {"kind": "meaning", "items": items}  # noqa: E731
    L = lambda items: {"kind": "looks", "items": items}  # noqa: E731
    cases = [
        ("invoice", {}, {"lists": [M(meaning_inv)]}),
        ("invoice", {"offset": 10, "limit": 10}, {"lists": [M(meaning_inv)]}),
        ("invoice", {"sort": "newest"}, {"lists": [M(meaning_inv)]}),
        ("invoice", {"limit": 50}, {"lists": [M(meaning_inv), L(looks)]}),
        ("type:pdf invoice", {}, {"lists": [M(meaning_inv)]}),
        ("type:photos beach", {}, {"lists": [L(looks), M(ocr_items)]}),
        ("beach", {}, {"lists": [M(ocr_items), L(looks)]}),
        ("zebraquux", {}, {"lists": [M(meaning_inv[:5] + title_items)]}),
        ("harbour ferry zebraquux", {}, {"lists": [M(meaning_inv)]}),
        ("harbour -ferry", {}, {"lists": [M(ocr_items + meaning_inv)]}),
        ("harbour on a zebraquux", {"limit": 50}, {"lists": [L(looks), M(ocr_items)]}),
        ("the ferry with a zebraquux", {"limit": 50}, {"lists": [M(ocr_items), L(looks)]}),
        ("on the quokkaflux", {}, {"lists": [L(looks[:3])]}),
        ("dog on a zebraquux", {}, {"lists": [L(dogs)]}),      # the label "dog" gives way to the whole description
        ("inv", {"mode": "typing"}, {"lists": [M(meaning_inv)]}),
        ("pa", {"mode": "typing"}, {"lists": [M(meaning_inv)]}),
        ("invoice", {}, {"lists": [M(missing_item + meaning_inv[:3])]}),
        ("invoice", {}, {"lists": [M(odd)]}),
        ("invoice", {}, {"lists": [{"kind": "colour", "items": meaning_inv}, M([])]}),
        ("invoice", {}, {"lists": "nope"}),
        ("invoice", {}, None),
        ("", {}, {"lists": [L(looks)]}),
        ("type:photos", {}, {"lists": [L(looks)]}),
        ("dog", {}, {"lists": [L(looks[::-1])]}),
        ("kestrel", {"limit": 5}, {"lists": [M(title_items), M(ocr_items)]}),
        ("invoice", {"offset": 190, "limit": 50}, {"lists": [M(meaning_inv)]}),
    ]
    for q, extra_o, extra in cases:
        o = {"mode": "submit", "sort": "relevance", "offset": 0, "limit": 20, **extra_o}
        out.append({"fn": "search", "q": q, "opts": o, "extra": extra,
                    "out": norm(_strip_took(search_flow.run_search(db, q, o, NOW, SH, extra)))})
    return out


# ------------------------------------------------------------------------------------------------ e2e queries
def gen_e2e() -> list:
    both, mac, web = ["mac", "web"], ["mac"], ["web"]
    rows = [
        ("wifi password", ["photos/IMG_4821.jpg"], "photo_text", both, "ocr"),
        ("lighthouse4821", ["photos/IMG_4821.jpg"], "photo_text", both, "ocr"),
        ("quota exceeded", ["Screenshots/Screenshot 2024-05-01 at 10.00.00.png"], "screenshot_text", both, "ocr"),
        ("is:screenshot", ["Screenshots/Screenshot 2024-05-01 at 10.00.00.png"], None, both, None),
        ("project pelican", ["Screenshots/Screenshot 2024-05-01 at 10.00.00.png"], "screenshot_text", both, "ocr"),
        ("ferry timetable", ["photos/IMG_5520.heic"], "photo_text", both, "ocr"),
        ("total vat", ["scans/scan0007.pdf"], "scan_page", both, "ocr"),
        ("is:receipt", ["scans/scan0007.pdf"], None, both, "ocr"),
        ("security deposit", ["docs/Lease agreement - Draft 2.pdf"], "page", both, None),
        ('"security deposit"', ["docs/Lease agreement - Draft 2.pdf"], "page", both, None),
        ("lease agreement", ["docs/Lease agreement - Draft 2.pdf"], None, both, None),
        ("type:pdf deposit", ["docs/Lease agreement - Draft 2.pdf"], "page", both, None),
        ("lang:python parse invoice", ["code/parse_invoice.py"], "code", both, None),
        ("symbol:render_kestrel", ["code/kestrel.ts"], "code", both, None),
        ("lang:go", ["code/main.go"], None, both, None),
        ("lang:rust", ["code/lib.rs"], None, both, None),
        ("type:code invoice", ["code/parse_invoice.py"], "code", both, None),
        ("passport drawer", ["audio/New Recording 12.m4a"], "speech", mac, "speech"),
        ("passport drawer", ["audio/voice note.webm"], "speech", web, "model:whisper"),
        ("said:passport", ["audio/New Recording 12.m4a"], "speech", mac, "speech"),
        ("pelican brass", ["audio/song.mp3"], "meta", both, None),
        ("is:music", ["audio/song.mp3"], None, both, None),
        ("harbour nights", ["audio/song.mp3"], "meta", both, None),
        ("disk quota", ["video/Screen Recording 2024-06-02.mov"], "video_text", mac, "video"),
        ("disk quota", ["video/clip.webm"], "video_text", web, "video"),
        ("staging server", ["video/Screen Recording 2024-06-02.mov"], "speech", mac, "speech"),
        ("observatory", ["subs/movie.mkv"], "speech", both, None),
        ("march kestrel", ["archives/bundle.zip"], "meta", both, None),
        ("name:id_ed25519", ["private/id_ed25519"], "filename", both, None),
        ("name:key-link", ["links/key-link"], "filename", mac, None),
        ("is:unnamed", ["misc/WhatsApp Image 2024-03-03 at 10.11.12.jpeg"], None, both, None),
        ("is:duplicate", ["dupes/a.pdf", "dupes/copy of a.pdf"], None, both, None),
        ("is:photo", ["photos/IMG_4821.jpg"], None, both, None),
        ("is:screen-recording", ["video/Screen Recording 2024-06-02.mov"], None, both, None),
        ("is:recording", ["audio/New Recording 12.m4a"], None, both, None),
        ("type:photos", ["photos/IMG_4821.jpg"], None, both, None),
        ("type:audio", ["audio/song.mp3"], None, both, None),
        ("type:video", ["video/clip.webm"], None, both, None),
        ("type:spreadsheet", ["docs/budget.xlsx"], None, both, None),
        ("type:presentation", ["docs/deck.pptx"], None, both, None),
        ("ext:docx", ["docs/Untitled 3.docx"], None, both, None),
        ("ext:odt", ["docs/notes.odt"], None, both, None),
        ("ext:rtf", ["docs/memo.rtf"], None, both, None),
        ("ext:html", ["docs/page.html"], None, both, None),
        ("ext:epub", ["docs/book.epub"], None, both, None),
        ("ext:eml", ["docs/mail.eml"], None, both, None),
        ("canary docx", ["docs/Untitled 3.docx"], "text", both, None),
        ("canary xlsx", ["docs/budget.xlsx"], "text", both, None),
        ("canary pptx", ["docs/deck.pptx"], "text", both, None),
        ("canary odt", ["docs/notes.odt"], "text", both, None),
        ("canary rtf", ["docs/memo.rtf"], "text", both, None),
        ("canary html", ["docs/page.html"], "text", both, None),
        ("canary epub", ["docs/book.epub"], "text", both, None),
        ("canary eml", ["docs/mail.eml"], "text", both, None),
        ("in:docs lease", ["docs/Lease agreement - Draft 2.pdf"], None, both, None),
        ("date:2024-03-03", ["photos/IMG_4821.jpg"], None, both, None),
        ("has:ocr wifi", ["photos/IMG_4821.jpg"], "photo_text", both, "ocr"),
        ("has:speech", ["audio/New Recording 12.m4a"], None, mac, "speech"),
        ("wifi -password", [], None, both, "ocr"),
        ("PRIVATE KEY", [], None, both, None),
    ]
    out = []
    for q, expect, reason, engines, needs in rows:
        e = {"q": q, "expect": expect, "reasonKind": reason, "engines": engines}
        if needs:
            e["needs"] = needs
        e["filterOnly"] = not any(t for t in query_parser.build(q, now=NOW, home=HOME, shared=SH).plain_terms or [])
        out.append(e)
    return out


# ------------------------------------------------------------------------------------------------------- main
GENERATORS = [
    ("query.json", gen_query, 250), ("dates.json", gen_dates, 80), ("plan.json", gen_plan, 60), ("rank.json", gen_rank, 40),
    ("snippet.json", gen_snippet, 60), ("segments.json", gen_segments, 40), ("fuzzy.json", gen_fuzzy, 40),
    ("identifiers.json", gen_identifiers, 80), ("categories.json", gen_categories, 60),
    ("smarttitle.json", gen_smarttitle, 80), ("exclusions.json", gen_exclusions, 80),
    ("quickhash.json", gen_quickhash, 12), ("derive.json", gen_derive, 60), ("naming.json", gen_naming, 60),
    ("lang.json", gen_lang, 300), ("filetypes.json", gen_filetypes, 150), ("e2e-queries.json", gen_e2e, 60),
]
EXTRA = {"derive.json": lambda: {"videoOcrRatio": gen_video_ocr_ratio()}}   # extra top-level keys of a file
MINIMUMS = {"search.json": 120, "facets.json": 40, "home.json": 4, "matches.json": 40, "gettext.json": 30, "fuse.json": 25}
# vector files written by other generators (checked by their own tests; accepted by the presence checks here)
EXTERNAL = {"embed.json": "tools/gen_vectors_embed.py", "ignore.json": "tools/gen_vectors_codefolders.py",
            "projects.json": "tools/gen_vectors_codefolders.py", "folders.json": "tools/gen_vectors_folders.py",
            "midi.json": "tools/gen_vectors_midi.py"}


def generate() -> dict[str, str]:
    files: dict[str, str] = {}
    for name, fn, minimum in GENERATORS:
        entries = fn()
        if len(entries) < minimum:
            raise SystemExit(f"{name}: {len(entries)} entries < required {minimum}")
        files[name] = dumps({"now": NOW, "tz": TZ, "home": HOME, "entries": entries,
                             **(EXTRA[name]() if name in EXTRA else {})})
    corpus = build_corpus()
    files["corpus.json"] = dumps(corpus)
    fam = gen_search_family(json.loads(files["corpus.json"]))
    for key, entries in fam.items():
        name = f"{key}.json"
        if len(entries) < MINIMUMS[name]:
            raise SystemExit(f"{name}: {len(entries)} entries < required {MINIMUMS[name]}")
        files[name] = dumps({"now": NOW, "tz": TZ, "home": HOME, "corpus": "corpus.json", "entries": entries})
    return files


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    ap.add_argument("--check", action="store_true", help="fail if committed vectors differ from a fresh generation")
    ap.add_argument("--out", default=str(OUT_DIR))
    a = ap.parse_args(argv)
    files = generate()
    out = Path(a.out)
    if a.check:
        bad = []
        for name, text in sorted(files.items()):
            p = out / name
            if not p.exists() or p.read_text(encoding="utf-8") != text:
                bad.append(name)
        stray = sorted(p.name for p in out.glob("*.json") if p.name not in files and p.name not in EXTERNAL)
        if stray:
            print("vector files no generator writes (add them to gen_vectors.EXTERNAL): " + ", ".join(stray),
                  file=sys.stderr)
            return 1
        if bad:
            print("vectors out of date (run python tools/gen_vectors.py): " + ", ".join(bad), file=sys.stderr)
            return 1
        print(f"vectors up to date ({len(files)} files)")
        return 0
    out.mkdir(parents=True, exist_ok=True)
    for name, text in sorted(files.items()):
        (out / name).write_text(text, encoding="utf-8")
    print(f"wrote {len(files)} files to {out}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
