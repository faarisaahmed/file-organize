"""Query latency on the benchmark DB built by bench_build.py.
usage: python bench_query.py [db_path]      (prints a table + writes <db>.query.json)

Every figure is the median / p95 over ~20 different queries of that shape, each
run 3x on a warm connection; the minimum CPU time (time.process_time) of the 3
runs is recorded.  CPU time, not wall time, because the spike machine was shared
with other heavy jobs (load average 15-35 on 8 cores): these queries are
single-threaded and CPU-bound, so CPU-ms == wall-ms on an idle machine.
'ids' = stage-1 only (top-30 rowids by weighted bm25, every match ranked);
'count' = COUNT(*) of all matches; 'full' = search() incl. count, rank-cap logic,
snippets + time-codes for 30 rows.
"""
import json
import os
import random
import statistics as st
import sys
import time

import query_parser as qp
import search as S

DB = sys.argv[1] if len(sys.argv) > 1 else os.path.join(S.HERE, "bench.db")
rng = random.Random(42)
conn = S.connect(DB, readonly=True)
W = S._W
out = {}


def best_ms(fn, reps=3):
    best = 1e9
    for _ in range(reps):
        t = time.process_time()
        fn()
        best = min(best, (time.process_time() - t) * 1000)
    return best


def summarize(label, times, extra=""):
    times = sorted(times)
    med, p95, mx = st.median(times), times[min(len(times) - 1, int(len(times) * 0.95))], times[-1]
    out[label] = {"median_ms": round(med, 2), "p95_ms": round(p95, 2), "max_ms": round(mx, 2), "n": len(times)}
    print(f"{label:58s} median {med:8.2f} cpu-ms   p95 {p95:8.2f}   max {mx:8.2f}  {extra}")


def ids(match, where="1", params=()):
    if where == "1":
        return conn.execute("SELECT rowid, rank FROM fts_docs WHERE fts_docs MATCH ? ORDER BY rank LIMIT 30", (match,)).fetchall()
    return conn.execute(f"SELECT f.id, bm25(fts_docs, {W}) s FROM fts_docs JOIN files f ON f.id = fts_docs.rowid "
                        f"WHERE fts_docs MATCH ? AND {where} ORDER BY s LIMIT 30", (match, *params)).fetchall()


def count(match, where="1", params=()):
    if where == "1":
        return conn.execute("SELECT COUNT(*) FROM fts_docs WHERE fts_docs MATCH ?", (match,)).fetchone()[0]
    return conn.execute(f"SELECT COUNT(*) FROM fts_docs JOIN files f ON f.id = fts_docs.rowid "
                        f"WHERE fts_docs MATCH ? AND {where}", (match, *params)).fetchone()[0]


def bench_user(label, queries, **kw):
    """End-to-end through the parser, as the app would run it."""
    t_ids, t_cnt, t_full, hits = [], [], [], []
    for q in queries:
        cq = qp.build(q)
        if cq.match:
            t_ids.append(best_ms(lambda: ids(cq.match, cq.where, cq.params)))
            t_cnt.append(best_ms(lambda: count(cq.match, cq.where, cq.params)))
        t_full.append(best_ms(lambda: S.search(conn, q, limit=30, fuzzy=False, **kw)))
        hits.append(S.search(conn, q, limit=1, snippets=False, fuzzy=False)["total"])
    h = f"hits median {int(st.median(hits))} max {max(hits)}"
    if t_ids:
        summarize(label + " | ids", t_ids, h)
        summarize(label + " | count", t_cnt)
    summarize(label + " | full", t_full, "" if t_ids else h)


# ---------------------------------------------------------------- pick terms by document frequency
n_docs = conn.execute("SELECT COUNT(*) FROM files").fetchone()[0]
vocab = conn.execute("SELECT term, doc FROM fts_docs_vocab WHERE term GLOB '[a-z]*' AND length(term) BETWEEN 4 AND 12").fetchall()
by_df = lambda lo, hi, k: [t for t, d in rng.sample([v for v in vocab if lo <= v[1] <= hi], k)]
rare, mid, common = by_df(5, 30, 20), by_df(300, 3000, 20), by_df(10000, 60000, 20)
print(f"load average {os.getloadavg()[0]:.1f}; sqlite {S.sqlite3.sqlite_version}")
print(f"{n_docs} files; vocab terms sampled: rare df 5-30, mid df 300-3000, common df 10k-60k "
      f"(e.g. {rare[0]}, {mid[0]}, {common[0]})\n")

# phrases / NEAR pairs that really occur
docs = conn.execute("SELECT content FROM doc_text WHERE length(content) > 2000 ORDER BY file_id LIMIT 400").fetchall()
phrases2, phrases3, near_pairs = [], [], []
for (c,) in rng.sample(docs, 60):
    w = [x.strip(".") for x in c.split() if x.strip(".").isalpha()]
    i = rng.randrange(0, max(1, len(w) - 12))
    phrases2.append(f'"{w[i]} {w[i + 1]}"')
    phrases3.append(f'"{w[i]} {w[i + 1]} {w[i + 2]}"')
    near_pairs.append(f'"{w[i]} {w[i + 6]}"~10')

print("--- text queries (no filters)")
bench_user("term rare (df 5-30)", rare)
bench_user("term mid (df 300-3k)", mid)
bench_user("term common (df 10k-60k)", common)
bench_user("term stop-word", ["the", "and", "of", "you", "that"])
bench_user("2 terms AND mid+mid", [f"{a} {b}" for a, b in zip(mid, mid[1:])])
bench_user("2 terms AND common+common", [f"{a} {b}" for a, b in zip(common, common[1:])])
bench_user("3 terms AND common", [f"{a} {b} {c}" for a, b, c in zip(common, common[1:], common[2:])])
bench_user("phrase 2 words", phrases2[:20])
bench_user("phrase 3 words", phrases3[:20])
bench_user("NEAR/10 2 words", near_pairs[:20])
bench_user("prefix 2 chars -> names only (MIN_PREFIX=3)", [t[:2] + "*" for t in mid])
bench_user("prefix 3 chars", [t[:3] + "*" for t in mid])
bench_user("prefix 4 chars", [t[:4] + "*" for t in mid])
bench_user("prefix 5 chars", [t[:5] + "*" for t in mid])
bench_user("OR mid|mid|mid", [f"{a} OR {b} OR {c}" for a, b, c in zip(mid, mid[1:], mid[2:])])
bench_user("AND NOT common -common", [f"{a} -{b}" for a, b in zip(common, common[1:])])
bench_user("column filter name:", [f"name:{t}" for t in mid])
bench_user("column filter said: (transcript)", [f"said:{t}" for t in common])

print("\n--- text + structured filters")
bench_user("common + type:image", [f"{t} type:image" for t in common])
bench_user("common + lang:python", [f"{t} lang:python" for t in common])
bench_user("common + ext:pdf", [f"{t} ext:pdf" for t in common])
bench_user("common + tag:receipts", [f"{t} tag:receipts" for t in common])
bench_user("common + in:Taxes", [f"{t} in:Taxes" for t in common])
bench_user("common + after:2026 before:2026-07", [f"{t} after:2026 before:2026-07" for t in common])
bench_user("common + size:>100kb", [f"{t} size:>100kb" for t in common])
bench_user("common + has:speech", [f"{t} has:speech" for t in common])
bench_user("common + is:duplicate", [f"{t} is:duplicate" for t in common[:5]])
bench_user("mid + type:image -tag:work has:text", [f"{t} type:image -tag:work has:text" for t in mid])
bench_user("common sort newest", common, sort="newest")

print("\n--- filter-only queries (no MATCH)")
bench_user("type:image", ["type:image"])
bench_user("type:video last 30 days", ["type:video last 30 days"])
bench_user("tag:receipts tag:taxes", ["tag:receipts tag:taxes"])
bench_user("in:Taxes ext:pdf size:>1mb", ["in:Taxes ext:pdf size:>1mb"])
bench_user("is:duplicate", ["is:duplicate"])
summarize("   is:duplicate as correlated EXISTS (alternative)", [best_ms(lambda: conn.execute(
    "SELECT f.id FROM files f WHERE f.content_hash IS NOT NULL AND EXISTS (SELECT 1 FROM files g WHERE g.content_hash = f.content_hash "
    "AND g.id <> f.id) ORDER BY f.mtime DESC LIMIT 30").fetchall())])
bench_user("is:untagged type:code lang:go", ["is:untagged type:code lang:go"])
bench_user("-common (exclusion only)", [f"-{t}" for t in common[:5]])
bench_user("(empty query: newest files)", [""])

print("\n--- broad queries: rank everything vs the RANK_CAP tiers in search()")
for q in ["the", "of", "pro*", "con*", "inte*", "to be or not to be", "the type:image", "pro* type:image"]:
    cq = qp.build(q)
    n = count(cq.match, cq.where, cq.params)
    a = best_ms(lambda: ids(cq.match, cq.where, cq.params))
    b = best_ms(lambda: S.search(conn, q, limit=30, fuzzy=False, snippets=False))
    c = best_ms(lambda: S.search(conn, q, limit=30, fuzzy=False))
    print(f"  {q!r:22s} {n:6d} hits | rank all: {a:7.1f} cpu-ms | search() tiers, ids only: {b:6.1f} | search() full: {c:6.1f}")
    out[f"broad {q}"] = {"hits": n, "rank_all_ms": round(a, 1), "tiered_ids_ms": round(b, 1), "tiered_full_ms": round(c, 1)}

print("\n--- ranking variants on common terms (top-30 ids)")
t1 = [best_ms(lambda: conn.execute("SELECT rowid FROM fts_docs WHERE fts_docs MATCH ? ORDER BY rank LIMIT 30", (qp.fts_quote(t),)).fetchall()) for t in common]
t2 = [best_ms(lambda: conn.execute(f"SELECT rowid FROM fts_docs WHERE fts_docs MATCH ? ORDER BY bm25(fts_docs, {W}) LIMIT 30", (qp.fts_quote(t),)).fetchall()) for t in common]
t3 = [best_ms(lambda: conn.execute("SELECT rowid FROM fts_docs WHERE fts_docs MATCH ? LIMIT 30", (qp.fts_quote(t),)).fetchall()) for t in common]
t4 = [best_ms(lambda: conn.execute(f"SELECT rowid, snippet(fts_docs, 5, '[', ']', '…', 24) FROM fts_docs WHERE fts_docs MATCH ? ORDER BY rank LIMIT 30", (qp.fts_quote(t),)).fetchall()) for t in common]
summarize("ORDER BY rank (configured weighted bm25)", t1)
summarize("ORDER BY bm25(fts_docs, w...) expression", t2)
summarize("no ORDER BY (first 30 by rowid)", t3)
summarize("ORDER BY rank + snippet() in the same statement", t4)

print("\n--- decoration cost (snippets, matched fields, time-codes) for one page of 30")
ts_a, ts_b = [], []
for t in common[:10]:
    m = qp.fts_quote(t)
    rows = [r[0] for r in ids(m)]
    ts_a.append(best_ms(lambda: [S._item(conn, r, True) for r in S._decorate_ids(conn, m, rows)]))
    ts_b.append(best_ms(lambda: [S._item(conn, r, True) for r in S._ranked_decorated(conn, m, "1", [], 30, 0)]) - best_ms(lambda: ids(m)))
summarize("per-row decoration of 30 rows (non-prefix query)", ts_a)
summarize("extra cost of decorating inside the ranked statement", ts_b)
# longest transcripts: highlight() + offset->timestamp mapping
long_av = conn.execute("SELECT d.file_id, length(d.transcript) n, (SELECT COUNT(*) FROM segments s WHERE s.file_id = d.file_id) segs "
                       "FROM doc_text d ORDER BY n DESC LIMIT 10").fetchall()
ts_ = []
for fid, n, segs in long_av:
    full = None
    def loc():
        global full
        full = conn.execute("SELECT highlight(fts_docs, 7, ?, ?) FROM fts_docs WHERE fts_docs MATCH ? AND rowid = ?",
                            (S.HL_OPEN, S.HL_CLOSE, '"the"', fid)).fetchone()[0]
        return S.locate_hits(conn, fid, "transcript", full, max_hits=5)
    ts_.append(best_ms(loc))
summarize("highlight()+locate_hits on 10 longest transcripts", ts_, f"({long_av[0][1]} chars, {long_av[0][2]} segments max)")

print("\n--- fuzzy / substring")
typos = []
for t in mid + rare:
    if len(t) >= 6:
        i = rng.randrange(1, len(t) - 2)
        typos.append(rng.choice([t[:i] + t[i + 1:], t[:i] + t[i + 1] + t[i] + t[i + 2:], t[:i] + "x" + t[i + 1:]]))
ts_, ok = [], 0
for typo, orig in zip(typos, [t for t in mid + rare if len(t) >= 6]):
    res = []
    ts_.append(best_ms(lambda: res.append(S.suggest_terms(conn, typo, limit=3)), reps=1))
    ok += any(c[0] == orig for c in res[0])
summarize("suggest_terms (vocab trigram + edit distance)", ts_, f"recovered original stem {ok}/{len(typos)}")
names = [r[0] for r in conn.execute("SELECT name FROM files WHERE length(name) > 12 ORDER BY id LIMIT 4000").fetchall()]
subs = [n[3:9] for n in rng.sample(names, 20)]
summarize("name substring (trigram MATCH, 6 chars)", [best_ms(lambda: S.name_search(conn, s, fuzzy=False)) for s in subs])
summarize("name substring 3 chars", [best_ms(lambda: S.name_search(conn, s[:3], fuzzy=False)) for s in subs])
tyn = [n[:4] + "x" + n[5:11] for n in rng.sample(names, 20)]
summarize("name typo (trigram OR + overlap verify)", [best_ms(lambda: S.name_search(conn, s)) for s in tyn])
summarize("2-char name fallback (LIKE scan files.name)", [best_ms(lambda: S.name_search(conn, s[:2])) for s in subs])
summarize("2-char prefix on CONTENT if it were allowed (rank all)", [best_ms(lambda: ids(qp.fts_quote(s[:2]) + "*"), reps=1) for s in mid[:8]])
summarize("LIKE '%substr%' scan over ALL doc_text.content", [best_ms(lambda: conn.execute(
    "SELECT COUNT(*) FROM doc_text WHERE content LIKE ?", ("%" + s + "%",)).fetchone(), reps=1) for s in mid[:3]])
subparts = [t[1:5] for t in mid if len(t) >= 6]
summarize("expand_substring (terms containing 4 chars)", [best_ms(lambda: S.expand_substring(conn, s)) for s in subparts])
ts_ = [best_ms(lambda: S.search(conn, q, limit=30), reps=1) for q in typos[:20]]
summarize("search() of a misspelt word incl. correction", ts_)

print("\n--- facets / counts")
summarize("facet: GROUP BY kind for a common term", [best_ms(lambda: conn.execute(
    "SELECT f.kind, COUNT(*) FROM fts_docs JOIN files f ON f.id = fts_docs.rowid WHERE fts_docs MATCH ? GROUP BY f.kind",
    (qp.fts_quote(t),)).fetchall()) for t in common])
for k in (1, 2, 3, 4, 6):
    summarize(f"as-you-type search(prefix_last), {k} letter(s) typed", [best_ms(lambda: S.search(conn, t[:k], limit=10, prefix_last=True, fuzzy=False)) for t in mid if len(t) >= k])
summarize("as-you-type 2 words: 'common mid[:4]'", [best_ms(lambda: S.search(conn, f"{a} {b[:4]}", limit=10, prefix_last=True, fuzzy=False)) for a, b in zip(common, mid)])

with open(DB + ".query.json", "w") as fh:
    json.dump(out, fh, indent=1)
