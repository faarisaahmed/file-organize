"""Compile a list of USER queries with the real Python parser (pyengine/query_parser.py) into
site/_bench/query-vectors.json = [{q, match, where, params}].  The browser runs exactly these compiled
queries, and the same file is the kind of shared test-vector file a JS port of the parser would be tested with.
With a corpus size it also builds a NATIVE reference DB from the same JSONL and records totals/top hits/timings:
    .venv/bin/python -B tools/make_vectors.py            -> vectors only
    .venv/bin/python -B tools/make_vectors.py 20000      -> + results/native-20000.json (and results/native-20000.db)
"""
import datetime as dt, json, os, sqlite3, statistics, sys, time
HERE = os.path.dirname(os.path.abspath(__file__)); ROOT = os.path.join(HERE, "..")
sys.path.insert(0, os.path.join(ROOT, "pyengine"))
import query_parser as qp, search as S

NOW = dt.datetime.fromtimestamp(1797700000.0); HOME = "/Users/u"
QUERIES = [
    # term
    "zanzibar", "passport", "invoice", "the",
    "budget forecast",
    # phrase
    '"quarterly budget forecast"', '"renew the passport"', '"kubernetes migration plan"',
    # prefix
    "kube*", "inv*", "pa*",
    # boolean
    "invoice OR receipt -draft", "(kubernetes OR docker) deploy -python", "passport NOT lisbon",
    # proximity
    '"passport lisbon"~8',
    # field-restricted
    "said:passport", "ocr:total", "name:scan", "symbol:\"compound interest\"",
    # text + structured filters
    "invoice type:pdf", "report size:>1mb", "tag:receipts total", "function lang:javascript", "meeting type:audio after:2025",
    "budget in:Taxes", "deadline -type:image date:2026",
    # filter-only
    "type:video", "tag:travel ext:pdf", "is:duplicate",
]
NAMES = ["ylophon", "creenshot 2024-0", "IMG_48", "boarding pa", "final-v"]      # trigram substring on names
EXPAND = ["voic", "ubernet", "assp"]                                           # infix inside content words via vocab_tri

vectors = []
for q in QUERIES:
    cq = qp.build(q, now=NOW, home=HOME)
    vectors.append({"q": q, "match": cq.match, "where": cq.where, "params": cq.params, "warnings": cq.warnings})
for t in NAMES: vectors.append({"q": "name~ " + t, "kind": "names", "text": t})
for t in EXPAND: vectors.append({"q": "infix " + t, "kind": "expand", "text": t})
os.makedirs(os.path.join(ROOT, "site", "_bench"), exist_ok=True)
json.dump(vectors, open(os.path.join(ROOT, "site", "_bench", "query-vectors.json"), "w"), indent=1, ensure_ascii=False)
print(len(vectors), "vectors")

if len(sys.argv) > 1:
    N = int(sys.argv[1]); corpus = os.path.join(ROOT, "site", "_bench", f"corpus-{N}")
    os.makedirs(os.path.join(ROOT, "results"), exist_ok=True)
    dbp = os.path.join(ROOT, "results", f"native-{N}.db")
    for ext in ("", "-wal", "-shm"):
        if os.path.exists(dbp + ext): os.remove(dbp + ext)
    conn = S.connect(dbp); S.init_db(conn)
    man = json.load(open(os.path.join(corpus, "manifest.json")))
    t0 = time.perf_counter(); cpu0 = time.process_time(); n = 0; sql = 0.0
    for part in man["parts"]:
        for line in open(os.path.join(corpus, part), encoding="utf-8"):
            rec = json.loads(line); t = time.perf_counter(); S.upsert_file(conn, rec); n += 1
            if n % 500 == 0: conn.commit()
            sql += time.perf_counter() - t
    conn.commit()
    ref = {"sqlite": sqlite3.sqlite_version, "docs": n, "index_wall_s": round(time.perf_counter() - t0, 2), "index_cpu_s": round(time.process_time() - cpu0, 2), "index_sql_s": round(sql, 2)}
    t = time.perf_counter(); S.rebuild_vocab(conn); conn.commit(); ref["vocab_s"] = round(time.perf_counter() - t, 2)
    t = time.perf_counter(); conn.execute("INSERT INTO fts_docs(fts_docs) VALUES('optimize')"); conn.execute("INSERT INTO fts_names(fts_names) VALUES('optimize')"); conn.commit()
    ref["optimize_s"] = round(time.perf_counter() - t, 2)
    conn.execute("PRAGMA wal_checkpoint(TRUNCATE)"); conn.execute("ANALYZE"); conn.commit()
    ref["db_mb"] = round(os.path.getsize(dbp) / 1e6, 1); ref["page_size"] = conn.execute("PRAGMA page_size").fetchone()[0]
    ref["loadavg"] = os.getloadavg()
    out = []
    for v in vectors:
        times = []
        for i in range(7):
            t = time.perf_counter()
            if v.get("kind") == "names":
                rows = conn.execute("SELECT fts_names.rowid AS id, rank AS score, f.path AS path FROM fts_names JOIN files f ON f.id = fts_names.rowid WHERE fts_names MATCH ? ORDER BY rank LIMIT ?", (qp.fts_quote(v["text"]), 20)).fetchall()
                total = conn.execute("SELECT COUNT(*) FROM fts_names WHERE fts_names MATCH ?", (qp.fts_quote(v["text"]),)).fetchone()[0]
                top = [r["path"] for r in rows[:10]]; terms = None
            elif v.get("kind") == "expand":
                terms = S.expand_substring(conn, v["text"]); total = len(terms); top = []
            else:
                cq = qp.CompiledQuery(v["match"], v["where"], v["params"], [], [], [])
                r = S._run(conn, cq, 30, 0, "relevance", True, True); total = r["total"]; top = [x["path"] for x in r["results"][:10]]; terms = None
            times.append((time.perf_counter() - t) * 1000)
        out.append({"q": v["q"], "total": total, "top": top, "terms": terms, "firstMs": round(times[0], 2), "medianMs": round(statistics.median(times[1:]), 2)})
    ref["queries"] = out
    json.dump(ref, open(os.path.join(ROOT, "results", f"native-{N}.json"), "w"), indent=1, ensure_ascii=False)
    print({k: v for k, v in ref.items() if k != "queries"})
