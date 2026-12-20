"""Tests for query_parser.py (+ end-to-end checks through search.py on an in-memory DB).

    python -m unittest test_query_parser -v        (stdlib only; pytest also collects these)
"""
import datetime as dt
import random
import sqlite3
import unittest

import query_parser as qp
import search as S

NOW = dt.datetime(2026, 12, 19, 15, 30)       # a Saturday
HOME = "/Users/u"


def build(q, **kw):
    kw.setdefault("now", NOW)
    kw.setdefault("home", HOME)
    return qp.build(q, **kw)


def ts(*a):
    return dt.datetime(*a).timestamp()


class TextCompilation(unittest.TestCase):
    def m(self, q, **kw):
        return build(q, **kw).match

    def test_words_are_anded_and_quoted(self):
        self.assertEqual(self.m("budget forecast"), '"budget" AND "forecast"')

    def test_phrase(self):
        self.assertEqual(self.m('"budget forecast" q3'), '"budget forecast" AND "q3"')

    def test_exclude(self):
        self.assertEqual(self.m("invoice -draft"), '("invoice") NOT ("draft")')
        self.assertEqual(self.m("invoice NOT draft -\"old copy\""), '("invoice") NOT ("draft" OR "old copy")')

    def test_or_binds_tighter_than_and(self):
        self.assertEqual(self.m("a b OR c d"), '"a" AND ("b" OR "c") AND "d"')
        self.assertEqual(self.m("cat | dog"), '("cat" OR "dog")')

    def test_lowercase_operators_are_words(self):
        self.assertEqual(self.m("to be or not to be"), '"to" AND "be" AND "or" AND "not" AND "to" AND "be"')

    def test_groups(self):
        self.assertEqual(self.m("(a b) OR (c d)"), '(("a" AND "b") OR ("c" AND "d"))')
        self.assertEqual(self.m("x (a OR b"), '"x" AND ("a" OR "b")')          # missing ')'
        self.assertEqual(self.m("x ) a"), '"x" AND "a"')                       # stray ')'

    def test_prefix(self):
        self.assertEqual(self.m("budg*"), '"budg"*')
        self.assertEqual(self.m('"budget fore"*'), '"budget fore"*')
        self.assertEqual(self.m("*"), None)

    def test_prefix_last_for_typeahead(self):
        self.assertEqual(self.m("budget fore", prefix_last=True), '"budget" AND "fore"*')
        self.assertEqual(self.m("budget fore ", prefix_last=True), '"budget" AND "fore"')   # trailing space = word done
        self.assertEqual(self.m('"budget fore', prefix_last=True), '"budget fore"*')        # open quote while typing
        self.assertEqual(self.m("budget type:im", prefix_last=True), '"budget"')            # filters are not prefixed
        self.assertEqual(self.m("im type:im", prefix_last=True), '"im"')

    def test_near(self):
        self.assertEqual(self.m('"passport lisbon"~8'), 'NEAR("passport" "lisbon", 8)')
        self.assertEqual(self.m("passport NEAR lisbon"), 'NEAR("passport" "lisbon", 10)')
        self.assertEqual(self.m("passport NEAR/3 lisbon trip"), 'NEAR("passport" "lisbon", 3) AND "trip"')
        self.assertEqual(self.m("NEAR passport NEAR"), '"passport"')                         # stray operators
        self.assertEqual(self.m('"solo"~5'), '"solo"')

    def test_field_scopes(self):
        self.assertEqual(self.m("name:invoice"), '{name}: "invoice"')
        self.assertEqual(self.m('title:"q3 plan" said:passport'), '{title}: "q3 plan" AND {transcript}: "passport"')
        self.assertEqual(self.m("text:total"), '{content ocr}: "total"')
        self.assertEqual(self.m("symbol:pars*"), '{symbols}: "pars"*')

    def test_unknown_key_is_plain_text(self):
        self.assertEqual(self.m("http://example.com 12:30"), '"http://example.com" AND "12:30"')

    def test_quotes_are_escaped(self):
        t = qp.Term('say "hi"', phrase=True)
        self.assertEqual(qp._term_match(t), '"say ""hi"""')

    def test_stray_quote_is_ignored(self):
        self.assertEqual(self.m('5" screen'), '"5" AND "screen"')
        self.assertEqual(self.m('tangerine" OR ('), '"tangerine"')

    def test_smart_quotes(self):
        self.assertEqual(self.m("\u201cbudget forecast\u201d"), '"budget forecast"')

    def test_tokenless_terms_dropped_with_warning(self):
        cq = build('--- "&&&" c++ -')
        self.assertEqual(cq.match, '"c++"')
        self.assertTrue(cq.warnings)

    def test_only_negatives_become_sql(self):
        cq = build("-draft")
        self.assertIsNone(cq.match)
        self.assertEqual(cq.where, "f.id NOT IN (SELECT rowid FROM fts_docs WHERE fts_docs MATCH ?)")
        self.assertEqual(cq.params, ['"draft"'])

    def test_empty(self):
        for q in ("", "   ", None, '""', "()", "OR", "- -", "AND OR NOT"):
            cq = build(q)
            self.assertIsNone(cq.match, q)
            self.assertEqual(cq.where, "1", q)

    def test_term_cap(self):
        cq = build(" ".join(f"w{i}" for i in range(500)))
        self.assertEqual(cq.match.count(" AND "), qp.MAX_TERMS - 1)
        self.assertTrue(cq.warnings)


class Filters(unittest.TestCase):
    def test_type_and_synonyms(self):
        cq = build("type:image")
        self.assertEqual((cq.where, cq.params), ("(f.kind IN (?))", ["image"]))
        self.assertEqual(build("kind:photos").params, ["image"])
        self.assertEqual(build("type:pdf").where, "(f.ext IN (?))")
        cq = build("type:image,video,spreadsheet")
        self.assertEqual(cq.params, ["image", "video", "xlsx", "xls", "csv", "tsv", "numbers", "ods"])

    def test_ext_lang_tag(self):
        self.assertEqual(build("ext:.PDF,docx").params, ["pdf", "docx"])
        self.assertEqual(build("lang:py").params, ["python"])
        cq = build('tag:receipts tag:"tax 2023"')
        self.assertEqual(cq.params, ["receipts", "tax 2023"])
        self.assertEqual(cq.where.count("file_tags"), 2)             # both tags required

    def test_in_folder(self):
        cq = build("in:Taxes")
        self.assertEqual(cq.params, ["%/Taxes/%"])
        cq = build("in:~/Documents/")
        self.assertEqual(cq.params, ["/Users/u/Documents", "/Users/u/Documents/%"])
        cq = build('in:"100%_done"')
        self.assertEqual(cq.params, ["%/100\\%\\_done/%"])           # LIKE wildcards neutralised

    def test_dates(self):
        cq = build("before:2024-01 after:2023")
        self.assertEqual(cq.where, "f.mtime < ? AND f.mtime >= ?")
        self.assertEqual(cq.params, [ts(2024, 1, 1), ts(2023, 1, 1)])
        self.assertEqual(build("date:2023-05").params, [ts(2023, 5, 1), ts(2023, 6, 1)])
        self.assertEqual(build("date:2023-05-17").params, [ts(2023, 5, 17), ts(2023, 5, 18)])
        self.assertEqual(build("date:2023..2024-06").params, [ts(2023, 1, 1), ts(2024, 7, 1)])
        self.assertEqual(build("date:today").params, [ts(2026, 12, 19), ts(2026, 12, 20)])
        self.assertEqual(build("date:yesterday").params, [ts(2026, 12, 18), ts(2026, 12, 19)])
        self.assertEqual(build("date:last-week").params, [ts(2026, 12, 7), ts(2026, 12, 14)])   # Mon..Mon
        self.assertEqual(build('date:"last month"').params, [ts(2026, 11, 1), ts(2026, 12, 1)])
        self.assertEqual(build("date:this-year").params, [ts(2026, 1, 1), ts(2027, 1, 1)])
        self.assertEqual(build("date:7d").params, [ts(2026, 12, 12), ts(2026, 12, 20)])
        self.assertEqual(build("date:march").params, [ts(2026, 3, 1), ts(2026, 4, 1)])
        self.assertEqual(build("date:jan-2024").params, [ts(2024, 1, 1), ts(2024, 2, 1)])
        self.assertEqual(build("after:yesterday").params, [ts(2026, 12, 18)])

    def test_natural_date_phrases(self):
        cq = build("invoice last week")
        self.assertEqual(cq.match, '"invoice"')
        self.assertEqual(cq.params, [ts(2026, 12, 7), ts(2026, 12, 14)])
        self.assertEqual(cq.chips, ["Date: last week"])
        self.assertEqual(build("photos last 30 days").params, [ts(2026, 11, 19), ts(2026, 12, 20)])
        self.assertEqual(build("notes yesterday").match, '"notes"')
        # quoting, or natural_dates=False, searches the literal words
        self.assertEqual(build('"last week"').match, '"last week"')
        self.assertEqual(build("last week", natural_dates=False).match, '"last" AND "week"')
        self.assertEqual(build("last christmas").match, '"last" AND "christmas"')

    def test_bad_dates_warn_and_are_ignored(self):
        for q in ("before:garbage", "date:2023-13-45", "after:", "date:..", "date:99999999999999999999d"):
            cq = build(q)
            self.assertEqual(cq.where, "1", q)
            self.assertTrue(cq.warnings, q)

    def test_size(self):
        self.assertEqual((build("size:>10mb").where, build("size:>10mb").params), ("f.size > ?", [10_000_000]))
        self.assertEqual(build("size:<=500kb").params, [500_000])
        self.assertEqual(build("size:1.5gb..2gb").params, [1_500_000_000, 2_000_000_000])
        self.assertEqual(build("size:10mb").params, [9_000_000, 11_000_000])
        self.assertTrue(build("size:big").warnings)
        self.assertTrue(build("size:>1;drop").warnings)

    def test_has_is(self):
        self.assertEqual(build("has:speech").where, "f.has_speech = 1")
        self.assertEqual(build("has:text").where, "(f.has_text = 1 OR f.has_ocr = 1)")
        self.assertIn("HAVING COUNT(*) > 1", build("is:duplicate").where)
        self.assertIn("NOT EXISTS", build("is:untagged").where)
        self.assertTrue(build("is:banana").warnings)

    def test_negated_and_ored_filters(self):
        self.assertEqual(build("-type:image").where, "NOT ((f.kind IN (?)))")
        cq = build("type:image OR lang:python")
        self.assertEqual(cq.where, "((f.kind IN (?)) OR f.lang IN (?))")
        self.assertEqual(cq.params, ["image", "python"])

    def test_mixed_text_or_filter_uses_subselect(self):
        cq = build("invoice OR type:image")
        self.assertIsNone(cq.match)
        self.assertEqual(cq.where, "(f.id IN (SELECT rowid FROM fts_docs WHERE fts_docs MATCH ?) OR (f.kind IN (?)))")
        self.assertEqual(cq.params, ['"invoice"', "image"])

    def test_filter_values_never_reach_sql_text(self):
        evil = "x'); DROP TABLE files;--"
        for q in (f"tag:\"{evil}\"", f"ext:{evil}", f"lang:{evil}", f"in:\"{evil}\"", f"type:{evil}"):
            cq = build(q)
            self.assertNotIn("DROP", cq.where, q)


def make_db():
    conn = S.connect(":memory:")
    S.init_db(conn)
    import gen_corpus
    for rec in gen_corpus.needles(NOW.timestamp()):
        rec = dict(rec)
        S.upsert_file(conn, rec)
    conn.commit()
    S.rebuild_vocab(conn)
    conn.commit()
    return conn


class EndToEnd(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.conn = make_db()

    def names(self, q, **kw):
        res = S.search(self.conn, q, now=NOW, home=HOME, **kw)
        return [r["name"] for r in res["results"]]

    def test_content_ocr_speech(self):
        self.assertEqual(self.names("budget forecast zanzibar"), ["notes.txt"])
        self.assertEqual(self.names("wifi password"), ["IMG_4821.heic"])
        self.assertEqual(self.names("renew passport"), ["New Recording 12.m4a"])

    def test_timecodes(self):
        r = S.search(self.conn, "renew passport", now=NOW)["results"][0]
        self.assertEqual(r["hits"][0]["t_start"], 125.0)
        r = S.search(self.conn, "kubernetes migration", now=NOW)["results"][0]
        self.assertEqual((r["hits"][0]["col"], r["hits"][0]["t_start"]), ("ocr", 61.0))
        r = S.search(self.conn, '"trip to lisbon and pick up"', now=NOW)["results"][0]      # phrase spans 2 segments
        self.assertEqual(r["hits"][0]["t_start"], 125.0)

    def test_filename_outranks_content(self):
        self.assertEqual(self.names("xylophonist"), ["xylophonist contract.pdf", "misc-2.pdf"])

    def test_stemming_and_diacritics(self):
        self.assertEqual(self.names("resume zoe"), ["Résumé Zoë.docx"])
        self.assertEqual(self.names("receipts"), ["scan0007.pdf"])
        self.assertEqual(self.names("compounding interests"), ["finance.py"])

    def test_code_symbols(self):
        self.assertEqual(self.names("loan amortization"), ["finance.py"])
        self.assertEqual(self.names("monthly payment lang:python"), ["finance.py"])
        self.assertEqual(self.names("calculate_compound_interest"), ["finance.py"])

    def test_filters(self):
        self.assertEqual(self.names("type:audio"), ["New Recording 12.m4a"])
        self.assertEqual(sorted(self.names("is:duplicate")), ["boarding pass (1).pdf", "boarding pass.pdf"])
        self.assertEqual(self.names("boarding tag:travel"), ["boarding pass.pdf"])
        self.assertEqual(self.names("acme in:Taxes"), ["scan0007.pdf"])
        self.assertEqual(self.names("acme in:~/Documents"), ["scan0007.pdf"])
        self.assertEqual(self.names("acme in:~/Pictures"), [])
        self.assertEqual(self.names("has:speech type:video"), ["screen-recording-0412.mov"])
        self.assertEqual(self.names("passport -type:audio"), [])
        self.assertEqual(self.names("date:today"), [])
        self.assertEqual(self.names("last week kind:code"), ["finance.py"] if NOW.weekday() < 2 else [])

    def test_exclusion_only(self):
        self.assertNotIn("notes.txt", self.names("-budget", limit=50))
        self.assertEqual(len(self.names("-budget", limit=50)), 10)

    def test_typos_and_substrings(self):
        res = S.search(self.conn, "pasport lisbn", now=NOW)
        self.assertEqual([r["name"] for r in res["results"]], ["New Recording 12.m4a"])
        self.assertIn("passport", res["corrected"])
        self.assertEqual(self.names("ylophon")[0], "xylophonist contract.pdf")          # substring of a name
        self.assertEqual(self.names("xylofonist")[0], "xylophonist contract.pdf")       # typo
        self.assertEqual(self.names("amortiz"), ["finance.py"])                         # truncated word

    def test_typeahead_is_stable(self):
        word = "amortization"
        for k in range(3, len(word) + 1):
            self.assertEqual(self.names(word[:k], prefix_last=True, fuzzy=False), ["finance.py"], word[:k])

    def test_short_prefixes_never_hit_the_content_index(self):
        # 1-2 letters alone: only file names with a word starting with them
        self.assertEqual(self.names("xy", prefix_last=True), ["xylophonist contract.pdf"])
        self.assertEqual(self.names("co", prefix_last=True), ["xylophonist contract.pdf"])      # 2nd word of the name
        self.assertEqual(self.names("zq", prefix_last=True, fuzzy=False), [])
        # after other words: ignored until it is 3 letters long
        self.assertEqual(self.names("budget fo", prefix_last=True), ["notes.txt"])
        self.assertEqual(self.names("budget xq", prefix_last=True), ["notes.txt"])
        self.assertEqual(self.names("budget xqz", prefix_last=True, fuzzy=False), [])
        self.assertEqual(self.names("xy type:audio", prefix_last=True), [])

    def test_prefix_queries_get_snippets_and_timecodes(self):
        r = S.search(self.conn, "renew passp", now=NOW, prefix_last=True)["results"][0]
        self.assertEqual(r["name"], "New Recording 12.m4a")
        self.assertIn("<mark>passport</mark>", r["snippet"]["html"])
        self.assertEqual(r["hits"][0]["t_start"], 125.0)
        r = S.search(self.conn, "kubern type:video", now=NOW, prefix_last=True)["results"][0]
        self.assertEqual(r["hits"][0]["t_start"], 61.0)

    def test_sorts_and_pagination(self):
        allr = self.names("type:document", limit=50)
        self.assertEqual(self.names("type:document", limit=3, offset=2), allr[2:5])
        self.assertEqual(self.names("pass sort", sort="newest", fuzzy=False), [])
        by_name = self.names("boarding", sort="name")
        self.assertEqual(by_name, sorted(by_name, key=str.lower))
        old_cap, S.RANK_CAP = S.RANK_CAP, 0                    # force the broad-query tiers
        try:
            res = S.search(self.conn, "xylophonist", now=NOW)
            self.assertTrue(res["broad"])
            self.assertEqual([r["name"] for r in res["results"]], ["xylophonist contract.pdf", "misc-2.pdf"])
            self.assertIn("<mark>", res["results"][1]["snippet"]["html"])
            self.assertEqual([r["name"] for r in S.search(self.conn, "xylophonist", now=NOW, limit=1, offset=1)["results"]], ["misc-2.pdf"])
        finally:
            S.RANK_CAP = old_cap

    def test_html_is_escaped(self):
        S.upsert_file(self.conn, {"path": "/Users/u/x<script>.txt", "kind": "document", "mtime": 1.0,
                                  "content": "<img src=x onerror=alert(1)> pwned marker"})
        r = S.search(self.conn, "pwned", now=NOW)["results"][0]
        self.assertNotIn("<img", r["snippet"]["html"])
        self.assertIn("<mark>pwned</mark>", r["snippet"]["html"])
        self.assertNotIn("<script>", r["name_html"])
        S.delete_file(self.conn, "/Users/u/x<script>.txt")

    def test_update_and_delete_keep_index_consistent(self):
        c = self.conn
        rec = {"path": "/Users/u/tmp/a.txt", "kind": "document", "mtime": 1.0, "content": "aardvark alpha", "tags": ["t1"]}
        S.upsert_file(c, rec)
        self.assertEqual(self.names("aardvark"), ["a.txt"])
        S.upsert_file(c, dict(rec, content="bumblebee beta", tags=["t2"]))               # re-index same path
        self.assertEqual(self.names("aardvark", fuzzy=False), [])
        self.assertEqual(self.names("bumblebee tag:t2"), ["a.txt"])
        self.assertEqual(self.names("bumblebee tag:t1"), [])
        S.delete_file(c, rec["path"])
        self.assertEqual(self.names("bumblebee", fuzzy=False), [])
        self.assertEqual(self.names("a.txt", fuzzy=False), [])
        # FTS5 self-check of both external-content indexes against doc_text
        c.execute("INSERT INTO fts_docs(fts_docs, rank) VALUES('integrity-check', 1)")
        c.execute("INSERT INTO fts_names(fts_names, rank) VALUES('integrity-check', 1)")


class Robustness(unittest.TestCase):
    """No input string may raise, and none may change the database."""

    NASTY = [
        '"', '""', '"""', "'", "(", ")", "((((", "))))", "()", "-", "--", "- -", "*", "**", "a*b*", "^", "^a", "a^2",
        "{name}: x", "name:", "name::", ":", "::", "a:b:c", "type:", "type:,", "tag:\"\"", "tag:\"", "in:", "in:/",
        "in:~", "in:%", "in:_", "size:", "size:>", "size:..", "size:1..", "date:..2020", "before:", "is:", "has:",
        "OR", "OR OR", "a OR", "OR a", "a OR OR b", "AND", "NOT", "NOT NOT a", "a NOT", "-(", "-()", "-(a", "a -(b OR",
        "NEAR", "NEAR/", "NEAR/5", "a NEAR", "NEAR a", "a NEAR/999999 b", "a NEAR type:image", '"a b"~', '"a b"~0',
        '"a b"~99999', "NEAR(a b, 5)", "a AND AND b", "a\x00b", "a\tb\nc", "\\", "a\\b", "%", "_", "100%", "a;b",
        "'; DROP TABLE files; --", '"; DROP TABLE files; --', "x' OR '1'='1", 'x" OR "1"="1', "1=1", "/* c */ a",
        "a) OR (b", "((a OR b) -c) OR -d", "-a OR -b", "-a -b -c", "a OR -b", "(-a)", "name:-x", "-name:x",
        "tag:a OR -tag:b", "rank:1", "rowid:1", "fts_docs:x", "*:*", "a AND", "é", "日本語 テキスト", "🙂", "a" * 5000,
        "- " * 500, "(" * 500, '"' * 501, "x " * 2000, "last", "last 5", "last 0 days", "this", "today today",
        "last 99999999 days", "date:0000", "date:9999-12-31", "date:10000", "size:99999999999999999999999gb",
    ]

    @classmethod
    def setUpClass(cls):
        cls.conn = make_db()
        cls.n = cls.conn.execute("SELECT COUNT(*) FROM files").fetchone()[0]

    def run_query(self, q):
        for kw in ({}, {"prefix_last": True}):
            res = S.search(self.conn, q, now=NOW, home=HOME, limit=5, **kw)
            self.assertIsInstance(res["results"], list)

    def test_nasty_inputs(self):
        for q in self.NASTY:
            with self.subTest(q=q[:40]):
                self.run_query(q)
        self.assertEqual(self.conn.execute("SELECT COUNT(*) FROM files").fetchone()[0], self.n)

    def test_fuzz(self):
        rng = random.Random(20261219)
        atoms = ['"', "'", "(", ")", "-", "*", ":", " ", " ", " ", "OR", "AND", "NOT", "NEAR", "NEAR/3", "~5", "..",
                 ">", "<", "=", ",", "/", "\\", "%", "_", "^", "{", "}", "+", ";", "--", "|", "\x00", "é", "passport",
                 "budget", "type", "tag", "in", "size", "date", "before", "is", "has", "name", "said", "last", "week",
                 "image", "10mb", "2023", "duplicate", "text", "~", "x"]
        n = 4000
        for _ in range(n):
            q = "".join(rng.choice(atoms) for _ in range(rng.randint(1, 14)))
            try:
                self.run_query(q)
            except Exception as e:                      # pragma: no cover
                self.fail(f"query {q!r} raised {type(e).__name__}: {e}")
        self.assertEqual(self.conn.execute("SELECT COUNT(*) FROM files").fetchone()[0], self.n)
        tables = {r[0] for r in self.conn.execute("SELECT name FROM sqlite_master WHERE type='table'")}
        self.assertIn("files", tables)

    def test_match_is_always_wellformed(self):
        """Every MATCH string we emit must be accepted by FTS5 (checked directly, not via search())."""
        rng = random.Random(7)
        atoms = ['"', "(", ")", "-", "*", ":", " ", " ", "OR", "NOT", "NEAR", "~3", "name", "a", "b", "c d", "^", "{"]
        for _ in range(3000):
            q = "".join(rng.choice(atoms) for _ in range(rng.randint(1, 12)))
            cq = build(q)
            if cq.match is not None:
                try:
                    self.conn.execute("SELECT COUNT(*) FROM fts_docs WHERE fts_docs MATCH ?", (cq.match,)).fetchone()
                except sqlite3.Error as e:               # pragma: no cover
                    self.fail(f"{q!r} -> {cq.match!r}: {e}")


if __name__ == "__main__":
    unittest.main(verbosity=2)
