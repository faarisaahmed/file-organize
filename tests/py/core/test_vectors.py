"""Every core module against tests/vectors/*.json (docs/SPEC.md §6.10.6, §14.1 P00). Owner: P00.

The vectors were produced by tools/gen_vectors.py from this very code, so these tests pin behaviour: a change in
mac/sift/core/ must come with regenerated vectors (and P01's JS ports must follow).
"""
from __future__ import annotations

import base64
import copy
import json
import sys
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[3]
VEC = ROOT / "tests" / "vectors"
sys.path.insert(0, str(ROOT / "tools"))

from sift.core import (categories, dates, derive, exclusions, filetypes, fuse, fuzzy, identifiers, lang, naming,  # noqa: E402
                       plan, query_parser, rank, search_flow, segments, smarttitle, snippet)

NOW, HOME = 1797700000.0, "/Users/u"


def load(name):
    return json.loads((VEC / name).read_text(encoding="utf-8"))["entries"]


def norm(o):
    import gen_vectors
    return gen_vectors.norm(o)


def ids(entries, key="q"):
    return [f"{i}:{str(e.get(key, e.get('fn', '')))[:30]!r}" for i, e in enumerate(entries)]


def test_vector_files_present_and_sized():
    import gen_vectors
    want = {n: m for n, _, m in gen_vectors.GENERATORS} | gen_vectors.MINIMUMS
    for name, minimum in want.items():
        assert len(load(name)) >= minimum, name
    assert (VEC / "corpus.json").exists()


def test_every_vector_file_has_a_generator():
    """Every tests/vectors/*.json is written by tools/gen_vectors.py or registered in gen_vectors.EXTERNAL (embed.json:
    tools/gen_vectors_embed.py, W1-ENGINE); an externally generated file may be absent until its generator runs."""
    import gen_vectors
    known = {n for n, _, _ in gen_vectors.GENERATORS} | set(gen_vectors.MINIMUMS) | {"corpus.json"}
    assert "embed.json" in gen_vectors.EXTERNAL and not set(gen_vectors.EXTERNAL) & known
    for p in sorted(VEC.glob("*.json")):
        assert p.name in known or p.name in gen_vectors.EXTERNAL, f"{p.name}: no generator (register it in EXTERNAL)"


@pytest.mark.parametrize("e", load("query.json"), ids=ids(load("query.json")))
def test_query(e, shared):
    o = e["opts"]
    cq = query_parser.build(e["q"], now=NOW, home=o["home"], natural_dates=o["naturalDates"],
                            prefix_last=o["prefixLast"], shared=shared)
    assert norm(cq.to_json()) == e["out"]


def test_dates():
    for e in load("dates.json"):
        assert norm(dates.parse_period(e["s"], e.get("now", NOW))) == e["out"], e


def test_natural_phrases_and_words_that_are_none():
    """docs/V2-PLAN.md W3-QUERY: the committed vectors hold a chip for every phrase of NATURAL and none for NOT_NATURAL."""
    import gen_vectors
    out = {e["q"]: e["out"] for e in load("query.json") if e["opts"]["naturalDates"] and not e["opts"]["prefixLast"]}
    for q in gen_vectors.NATURAL:
        assert any(c["natural"] for c in out[q]["chips"]), q
    for q in gen_vectors.NOT_NATURAL:
        assert not [c for c in out[q]["chips"] if c["natural"]], q
    want = {"pdfs from march": ["PDFs", "March 2026"], "big videos last summer": ["Big videos", "Last summer"],
            "screenshots older than 6 months": ["Screenshots", "Older than 6 months"]}
    for q, labels in want.items():
        assert [c["label"] for c in out[q]["chips"]] == labels and out[q]["match"] is None, q


def test_natural_chips_do_not_depend_on_order(shared):
    """The search field keeps chips before the words: raws + rest must read the same as what was typed; the phrase of a
    removed chip goes back in quotes and is plain text."""
    import gen_vectors
    build = lambda q: query_parser.build(q, now=NOW, home=HOME, shared=shared)  # noqa: E731
    for q in gen_vectors.NATURAL:
        cq = build(q)
        if "OR" in q or "NOT" in q or "(" in q or any(c["negated"] for c in cq.chips):
            continue
        rest = q
        for c in reversed(cq.chips):
            rest = rest[:c["span"][0]] + rest[c["span"][1]:]
        q2 = " ".join([c["raw"] for c in cq.chips] + rest.split())
        again = build(q2)
        assert [(c["raw"], c["label"]) for c in again.chips] == [(c["raw"], c["label"]) for c in cq.chips], q
        assert [again.match, again.where, again.params] == [cq.match, cq.where, cq.params], q
        for c in cq.chips:
            if c["natural"]:
                assert build(f'"{c["raw"]}"').chips == [], c["raw"]


def test_big_and_huge_are_a_share_of_their_kind(shared):
    import sqlite3
    db = sqlite3.connect(":memory:")
    db.execute("CREATE TABLE files(id INTEGER PRIMARY KEY, kind TEXT, size INTEGER, status TEXT, best_date REAL, name TEXT)")
    db.executemany("INSERT INTO files VALUES (?, ?, ?, 'ok', ?, ?)",
                   [(i, "video", i * 1000, float(1000 - i), f"v{i}.mp4") for i in range(1, 41)] +
                   [(100, "pdf", 10**9, 5.0, "A.pdf"), (101, "pdf", 5, 9.0, "b.pdf"), (102, "pdf", 6, 7.0, "C.pdf")])

    def ids(q, sort="relevance"):
        sql, params, _ = plan.plan_page(query_parser.build(q, now=NOW, shared=shared), 3, {"limit": 50, "sort": sort}, shared)
        return [r[0] for r in db.execute(sql, params)]
    assert sorted(ids("big videos")) == list(range(31, 41))
    assert sorted(ids("huge videos")) == [39, 40]
    assert ids("big pdfs") == [100] and ids("huge archives") == []
    assert ids("pdfs", "largest") == [100, 102, 101]
    assert ids("pdfs", "name") == [100, 101, 102]
    assert ids("pdfs") == ids("pdfs", "newest") == [101, 102, 100]


def test_no_smart_title_holds_a_secret():
    values = ("lighthouse", "4821", "horse", "hunter", "9047", "PT50", "4111", "123", "kestrel", "nine red", "9921", "0002", "four eight", "one two")
    seen = 0
    for e in load("smarttitle.json"):
        if e["fn"] != "smart_title":
            continue
        text = " ".join([e["doc"]["content_head"], e["doc"]["ocr"], e["doc"]["transcript_head"], e["file"]["embedded_title"] or ""])
        if smarttitle._SECRET.search(text):
            seen += 1
            assert not [v for v in values if v in (e["out"]["title"] or "").lower().replace("pt50", "PT50")], (text, e["out"])
    assert seen > 150


def test_plan(shared):
    for e in load("plan.json"):
        fn = e.get("fn")
        if fn == "seg_cols":
            assert norm(plan.plan_seg_cols(e["ids"])) == e["out"]
        elif fn == "segments":
            assert norm(plan.plan_segments(e["ids"], e["cols"])) == e["out"]
        elif fn == "files":
            assert norm(plan.plan_files(e["ids"])) == e["out"]
        elif fn == "tags":
            assert norm(plan.plan_tags(e["ids"])) == e["out"]
        elif fn == "pending":
            assert norm(plan.plan_pending()) == e["out"]
        elif fn == "vocab":
            assert norm(plan.plan_vocab(e["minLen"], e["minDocs"])) == e["out"]
        elif fn == "filter_ids":
            cq = query_parser.build(e["q"], now=NOW, home=HOME, shared=shared)
            assert norm(plan.filter_ids(cq, e["ids"], e["match"])) == e["out"], e
        elif fn == "doc_text":
            assert norm(plan.plan_doc_text(e["ids"], e["col"])) == e["out"], e
        elif fn == "count_after":
            cq = query_parser.build(e["q"], now=NOW, home=HOME, shared=shared)
            assert norm(plan.plan_count_after(cq, e["since"])) == e["out"], e
        elif fn == "sort":
            cq = query_parser.build(e["q"], now=NOW, home=HOME, shared=shared)
            assert norm({"page": plan.plan_page(cq, e["total"], e["opts"], shared),
                         "names": plan.plan_names(cq, e["opts"])}) == e["out"], e
        elif fn == "term_known":
            assert norm(plan.plan_term_known(e["expr"])) == e["out"]
        else:
            o = e["opts"]
            cq = query_parser.build(e["q"], now=NOW, home=o["home"], prefix_last=o["prefixLast"], shared=shared)
            opts = {k: o[k] for k in ("mode", "sort", "offset", "limit")}
            sc = {int(k): set(v) for k, v in e["segCols"].items()}
            got = {"count": plan.plan_count(cq), "page": plan.plan_page(cq, e["total"], opts, shared),
                   "names": plan.plan_names(cq, opts), "decorate": plan.plan_decorate(cq, e["ids"], sc, shared),
                   "facets": plan.plan_facets(cq, NOW, shared, kinds_only=(e["ids"] == [5])),
                   "namesHl": plan.plan_names_hl(cq, e["ids"])}
            assert norm(got) == e["out"], e["q"]


def test_rank(shared):
    for e in load("rank.json"):
        cq = query_parser.build(e["q"], now=NOW, home=HOME, shared=shared)
        out = rank.rescore(copy.deepcopy(e["rows"]), cq, NOW, shared)
        assert [[r["id"] for r in out], [r["score"] for r in out]] == e["out"]


def test_snippet(shared):
    for e in load("snippet.json"):
        fn = e["fn"]
        if fn == "escape_marked":
            assert snippet.escape_marked(e["in"]) == e["out"]
        elif fn == "trim_snippet":
            assert snippet.trim_snippet(e["in"], e["maxCp"]) == e["out"]
        elif fn == "marks_of":
            assert norm(snippet.marks_of(e["in"])) == e["out"]
        elif fn == "make_reason":
            cq = query_parser.build(e["q"], now=NOW, home=HOME, shared=shared)
            assert norm(snippet.make_reason(copy.deepcopy(e["row"]), cq, shared)) == e["out"]
        elif fn == "more_reasons":
            assert snippet.more_reasons(copy.deepcopy(e["row"]), shared) == e["out"]
        elif fn == "extend_marks":
            assert snippet.extend_marks(e["in"]) == e["out"], e
        else:
            raise AssertionError(f"unknown fn {fn}")


def test_snippet_never_emits_markup_other_than_mark(shared):
    for e in load("snippet.json"):
        if e["fn"] == "make_reason" and e["out"]:
            html = e["out"]["snippetHtml"]
            assert "<" not in html.replace("<mark>", "").replace("</mark>", "")


def test_segments():
    for e in load("segments.json"):
        if e["fn"] == "locate":
            assert norm(segments.locate(e["marked"], e["col"], copy.deepcopy(e["segs"]), e["kind"])) == e["out"]
        else:
            assert norm(segments.marker_offsets(e["marked"])) == e["out"]


def test_fuzzy():
    for e in load("fuzzy.json"):
        fn = e["fn"]
        if fn == "pick":
            assert fuzzy.pick(e["stem"], e["rows"]) == e["out"]
        elif fn == "prefix_stems_sql":
            assert norm(fuzzy.prefix_stems_sql(e["word"])) == e["out"], e
        elif fn == "prefix_order":
            assert fuzzy.prefix_order(e["rows"]) == e["out"], e
        elif fn == "surface_close":
            assert fuzzy.surface_close(e["word"], e["surface"]) == e["out"], e
        elif fn == "damerau":
            assert fuzzy.damerau(e["a"], e["b"], e["cap"]) == e["out"]
        elif fn == "trigrams":
            assert fuzzy.trigrams(e["s"]) == e["out"]
        elif fn == "surface_of":
            assert fuzzy.surface_of(e["s"]) == e["out"]
        elif fn == "stem_sql":
            assert norm(fuzzy.stem_sql(e["terms"])) == e["out"]
        elif fn == "candidates_sql":
            assert norm(fuzzy.candidates_sql(e["stem"])) == e["out"]
        elif fn == "known_sql":
            assert norm(fuzzy.known_sql(e["term"])) == e["out"]
        elif fn == "surface_sql":
            assert norm(fuzzy.surface_sql(e["stem"])) == e["out"]


def test_identifiers():
    fns = {"split_identifier": identifiers.split_identifier, "name_text": identifiers.name_text,
           "path_text": identifiers.path_text, "symbols_text": identifiers.symbols_text}
    for e in load("identifiers.json"):
        assert fns[e["fn"]](e["in"]) == e["out"], e


def test_categories(shared):
    for e in load("categories.json"):
        if e["fn"] == "compute_cats":
            assert categories.compute_cats(e["file"], e["labels"], e["doc"], shared) == e["out"], e["file"]["name"]
        elif e["fn"] == "suggest_tags":
            assert categories.suggest_tags(e["file"], e["labels"], e["tags"], e["dismissed"], e["folderTags"], shared) == e["out"]
        else:
            assert categories.cat_names(e["cats"]) == e["out"]


def test_smarttitle(shared):
    for e in load("smarttitle.json"):
        if e["fn"] == "is_junk":
            assert smarttitle.is_junk(e["name"]) == e["out"], e["name"]
        elif e["fn"] == "smart_title":
            t = smarttitle.smart_title(copy.deepcopy(e["file"]), e["doc"], e["segments"], e["labels"], e["tz"], shared)
            assert {"title": t, "junk": smarttitle.is_junk(e["file"]["name"])} == e["out"], e["file"]["name"]
        else:
            assert smarttitle.media_title(e["file"], e["tz"], e["forName"]) == e["out"]


def test_exclusions():
    for e in load("exclusions.json"):
        if e["fn"] == "classify":
            assert exclusions.classify(e["relPath"], e["isDir"], e["rootSettings"], e["sensitiveDefaults"]) == e["out"], e
        elif e["fn"] == "glob_match":
            assert exclusions.glob_match(e["glob"], e["relPath"]) == e["out"], e
        elif e["fn"] == "classify_why":
            assert list(exclusions.classify_why(e["relPath"], e["isDir"], e["rootSettings"], e["sensitiveDefaults"])) \
                == e["out"], e
            assert exclusions.classify(e["relPath"], e["isDir"], e["rootSettings"], e["sensitiveDefaults"]) == e["out"][0]
        elif e["fn"] == "generated_name":
            assert exclusions.generated_name(e["name"]) == e["out"], e
        elif e["fn"] == "sniff_generated":
            assert exclusions.sniff_generated(e["name"], e["head"]) == e["out"], e
        elif e["fn"] == "scan":
            import gen_vectors_codefolders
            assert norm(gen_vectors_codefolders.walk_tree(e)) == e["out"], e["name"]
        else:
            assert exclusions.is_bundle(e["name"]) == e["out"], e


def test_quickhash():
    import gen_vectors
    for e in load("quickhash.json"):
        data = base64.b64decode(e["bytesB64"]) if "bytesB64" in e else gen_vectors.lcg_bytes(e["gen"]["lcg"], e["gen"]["size"])
        assert len(data) == e["size"]
        assert gen_vectors.quick_hash(data) == e["out"]


def test_derive(shared):
    for e in load("derive.json"):
        out = derive.derive(copy.deepcopy(e["file"]), copy.deepcopy(e["doc"]), copy.deepcopy(e["segments"]),
                            copy.deepcopy(e["labels"]), shared, e["tz"])
        assert norm(out) == e["out"], e["file"]["name"]


def test_video_ocr_ratio(shared):
    es = json.loads((VEC / "derive.json").read_text(encoding="utf-8"))["videoOcrRatio"]
    assert len(es) >= 10 and any(e["out"] >= 0.9 for e in es)        # a long-lived line covers most of the video
    for e in es:
        assert norm(derive.video_ocr_ratio(e["file"], e["segments"], shared)) == e["out"], e


def test_naming():
    for e in load("naming.json"):
        fn = e["fn"]
        if fn == "sanitize":
            assert naming.sanitize(e["in"]) == e["out"], e
        elif fn == "name_key":
            assert naming.name_key(e["in"]) == e["out"], e
        elif fn == "suggest_name":
            assert naming.suggest_name(e["file"], e["smartTitle"], e["tz"]) == e["out"], e
        elif fn == "resolve_conflict":
            assert naming.resolve_conflict(e["in"], set(e["taken"])) == e["out"], e
        elif fn == "expand_template":
            assert naming.expand_template(e["tpl"], e["file"], e["tz"]) == e["out"], e
        elif fn == "sanitize_windows":
            assert naming.sanitize(e["in"], True) == e["out"], e
        elif fn == "windows_name":
            assert naming.windows_name(e["in"]) == e["out"], e
        elif fn == "windows_problems":
            assert naming.windows_problems(e["in"]) == e["out"], e
        elif fn == "windows_path":
            assert naming.windows_path(e["in"]) == e["out"], e
        elif fn == "shorten_name":
            assert naming.shorten_name(e["in"], e["max"]) == e["out"], e
        elif fn == "suggest_name_windows":
            assert naming.suggest_name(e["file"], e["smartTitle"], e["tz"], True) == e["out"], e
        elif fn == "expand_template_windows":
            assert naming.expand_template(e["tpl"], e["file"], e["tz"], True) == e["out"], e
        else:
            raise AssertionError(f"unknown fn {fn}")


def test_lang(shared):
    det = lang.detector(shared)
    for e in load("lang.json"):
        if e.get("fn") == "resolve_alias":
            assert lang.resolve_alias(e["in"], shared) == e["out"]
            continue
        if e.get("fn") == "display_name":
            assert lang.display_name(e["in"], shared) == e["out"]
            continue
        raw = base64.b64decode(e["headB64"]) if e["headB64"] is not None else None
        text = raw.decode("utf-8", errors="replace") if raw is not None else None
        d = det.detect(e["name"], text)
        syms = det.symbols(d["language"], text) if (d and text) else []
        assert norm({"detect": d, "symbols": syms, "id": lang.lang_id(d["language"], shared) if d else None}) == e["out"], e["name"]


def test_lang_detects_labelled_samples(shared):
    """The web-formats labelled corpus: the detector must name the expected language for most samples."""
    det = lang.detector(shared)
    samples = json.loads((ROOT / "tools" / "code_samples.json").read_text())["samples"]
    ok = 0
    for s in samples:
        raw = s["text"].encode("latin-1" if s["encoding"] == "latin1" else "utf-8")
        d = det.detect(s["name"], raw.decode("utf-8", errors="replace"))
        ok += bool(d and d["language"] == s["language"])
    assert ok / len(samples) >= 0.95, ok


def test_filetypes(shared):
    for e in load("filetypes.json"):
        head = base64.b64decode(e["headB64"]) if e["headB64"] is not None else None
        assert filetypes.classify(e["name"], head, shared) == e["out"], e["name"]


# ------------------------------------------------------------------ search family over corpus.json
@pytest.fixture(scope="module")
def corpus_db():
    import gen_vectors
    corpus = json.loads((VEC / "corpus.json").read_text(encoding="utf-8"))
    conn = gen_vectors.load_corpus(corpus)
    yield gen_vectors.DB(conn)
    conn.close()


def test_corpus_size():
    corpus = json.loads((VEC / "corpus.json").read_text(encoding="utf-8"))
    files = next(t for t in corpus["tables"] if t["name"] == "files")
    assert 350 <= len(files["rows"]) <= 450


def test_search(corpus_db, shared):
    for e in load("search.json"):
        r = search_flow.run_search(corpus_db, e["q"], e["opts"], NOW, shared)
        r.pop("tookMs", None)
        assert norm(r) == e["out"], (e["q"], e["opts"])


def test_largest_and_name_order_every_page(corpus_db, shared):
    """Largest first and Name order the whole result, page after page, for words, filters and names-only queries."""
    keys = {"largest": lambda h: (-h["size"], -h["id"]), "name": lambda h: (h["name"].lower() if h["name"].isascii() else h["name"], h["id"])}
    for q, mode in (("invoice", "submit"), ("type:pdf", "submit"), ("", "submit"), ("sc", "typing")):
        for sort, key in keys.items():
            hits, offset = [], 0
            while True:
                r = search_flow.run_search(corpus_db, q, {"mode": mode, "sort": sort, "offset": offset, "limit": 9}, NOW, shared)
                hits += r["hits"]
                offset += 9
                if offset >= min(r["total"], 120):
                    break
            assert len(hits) > 18 and len({h["id"] for h in hits}) == len(hits), (q, sort)
            shown = [h for h in hits if sort == "largest" or h["name"].isascii()]
            assert [h["id"] for h in shown] == [h["id"] for h in sorted(shown, key=key)], (q, sort)


def test_the_search_service_and_the_setting_take_the_four_sorts_only():
    from sift import settings
    from sift.errors import E_BAD_REQUEST, SiftError
    from sift.search.service import SearchService
    assert plan.SORTS == ("relevance", "newest", "largest", "name")
    svc = object.__new__(SearchService)
    for bad in ("size", "Largest", "", 3, ["name"]):
        with pytest.raises(SiftError) as e:
            svc.search("invoice", {"sort": bad})
        assert e.value.code == E_BAD_REQUEST, bad
        with pytest.raises(SiftError):
            settings.validate({"ui.sort": bad})
    for s in plan.SORTS:
        assert settings.validate({"ui.sort": s}) == {"ui.sort": s}


def test_facets(corpus_db, shared):
    for e in load("facets.json"):
        assert norm(search_flow.run_facets(corpus_db, e["q"], NOW, shared)) == e["out"], e["q"]


def test_home(corpus_db, shared):
    for e in load("home.json"):
        assert norm(search_flow.run_home(corpus_db, NOW, shared, e["settings"])) == e["out"]


def test_matches(corpus_db, shared):
    for e in load("matches.json"):
        assert norm(search_flow.run_matches(corpus_db, e["id"], e["q"], e["limit"], NOW, shared)) == e["out"], e


def test_fuse(corpus_db, shared):
    """fuse.json: core/fuse rrf(), run_search(..., extra) and the v2 Home / noClosest cases (docs/V2-PLAN.md §7.3)."""
    es = load("fuse.json")
    assert sum(1 for e in es if e["fn"] == "search") >= 15
    for e in es:
        if e["fn"] == "rrf":
            assert norm(fuse.rrf(e["lists"], e["k"])) == e["out"], e
        elif e["fn"] == "home":
            assert norm(search_flow.run_home(corpus_db, NOW, shared, e["settings"])) == e["out"], e["settings"]
        else:
            r = search_flow.run_search(corpus_db, e["q"], e["opts"], NOW, shared, e["extra"])
            r.pop("tookMs", None)
            assert norm(r) == e["out"], (e["q"], e["opts"])


def test_gettext(corpus_db, shared):
    for e in load("gettext.json"):
        got = search_flow.run_get_text(corpus_db, e["id"], e["col"], e["offset"], e["limit"], e["q"], NOW, shared)
        assert norm(got) == e["out"], e


@pytest.mark.slow
def test_gen_vectors_is_deterministic_and_committed():
    import gen_vectors
    files = gen_vectors.generate()
    for name, text in files.items():
        assert (VEC / name).read_text(encoding="utf-8") == text, f"{name} differs: run python tools/gen_vectors.py"


def test_matches_give_one_hit_per_place(corpus_db, shared):
    """P13: a multi-word query whose words sit in the same OCR line / transcript segment / code line is one entry in
    "Why it matched" (both words are marked in its snippet), never the same line repeated once per word."""
    for e in load("matches.json"):
        out = search_flow.run_matches(corpus_db, e["id"], e["q"], e["limit"], NOW, shared)
        seen = []
        for m in out:
            place = (m["col"], m.get("t"), m.get("page"), m.get("line"), tuple(m.get("box") or ()), m.get("symbol"))
            for p, start in seen:
                assert not (p == place and m["charStart"] - start < 120), (e["q"], out)
            seen.append((place, m["charStart"]))
