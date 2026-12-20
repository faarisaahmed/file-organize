"""End-to-end demo: walk a folder -> detect -> extract (in the isolated worker) -> SQLite FTS5 -> search.
Shows how the registry output maps onto index columns. NOT the app's real schema - just proof the pieces fit.

    .venv/bin/python demo_index.py samples samples_code -- zebracorn "invoice" "lang:python" "kind:pdf lighthouse"
"""
import json, os, sqlite3, sys, time
import sift_symbols
from sift_worker import ExtractWorker

SKIP_DIRS = {".git", "node_modules", ".venv", "__pycache__", ".DS_Store"}


def walk(root):
    """Yield files; treat macOS bundles (.app, .pages dir, .rtfd ...) as ONE item and do not descend into them."""
    import sift_detect
    for dirpath, dirnames, filenames in os.walk(root):
        keep = []
        for d in dirnames:
            if d in SKIP_DIRS:
                continue
            if os.path.splitext(d)[1].lower() in sift_detect.BUNDLE_KIND:
                yield os.path.join(dirpath, d)
            else:
                keep.append(d)
        dirnames[:] = keep
        for f in filenames:
            if f not in SKIP_DIRS:
                yield os.path.join(dirpath, f)


def build(db, roots):
    con = sqlite3.connect(db)
    con.executescript("""
        create table files(id integer primary key, path text unique, kind text, mime text, language text, size int, mtime real,
                           title text, meta text, needs_ocr int, needs_transcription int, method text, error text);
        -- one FTS row per file; column weights are applied at query time with bm25()
        create virtual table fts using fts5(name, title, body, symbols, meta, tokenize = "unicode61 remove_diacritics 2");
    """)
    w = ExtractWorker(timeout=30)
    n = 0; t0 = time.perf_counter()
    for root in roots:
        for path in walk(root):
            r = w.extract(path)
            d = r.get("detected") or {}
            name = os.path.basename(path)
            cur = con.execute("insert into files(path,kind,mime,language,size,mtime,title,meta,needs_ocr,needs_transcription,method,error) values (?,?,?,?,?,?,?,?,?,?,?,?)",
                              (path, d.get("kind"), d.get("mime"), d.get("language"), d.get("size"), d.get("mtime"), r["title"],
                               json.dumps(r["meta"], default=str), int(r["needs_ocr"]), int(r["needs_transcription"]), r["method"], r["error"]))
            import sift_media
            con.execute("insert into fts(rowid,name,title,body,symbols,meta) values (?,?,?,?,?,?)",
                        (cur.lastrowid, name + " " + " ".join(sift_symbols.split_identifier(os.path.splitext(name)[0])), r["title"] or "",
                         r["text"], sift_symbols.symbol_search_text(r["symbols"]), sift_media.meta_text(r["meta"])))
            n += 1
    con.commit(); w.close()
    return con, n, time.perf_counter() - t0


def search(con, q, limit=6):
    filters, terms = [], []
    for tok in q.split():
        if tok.startswith("kind:"): filters.append(("kind = ?", tok[5:]))
        elif tok.startswith("lang:"): filters.append(("lower(language) = ?", tok[5:].lower()))
        else: terms.append('"' + tok.replace('"', '""') + '"*')     # prefix match, quoted so punctuation is safe
    where = " and ".join(f[0] for f in filters) or "1"
    args = [f[1] for f in filters]
    if terms:
        sql = f"""select f.path, f.kind, f.language, snippet(fts, 2, '[', ']', ' … ', 8), bm25(fts, 8.0, 6.0, 1.0, 5.0, 2.0) as score
                  from fts join files f on f.id = fts.rowid where fts match ? and {where} order by score limit ?"""
        return con.execute(sql, [" ".join(terms), *args, limit]).fetchall()
    return con.execute(f"select path, kind, language, '', 0 from files f where {where} limit ?", [*args, limit]).fetchall()


if __name__ == "__main__":
    args = sys.argv[1:]
    roots, queries = (args[:args.index("--")], args[args.index("--") + 1:]) if "--" in args else (args, [])
    db = os.path.join(os.path.dirname(os.path.abspath(__file__)), "out", "demo.sqlite")
    os.makedirs(os.path.dirname(db), exist_ok=True)
    if os.path.exists(db): os.remove(db)
    con, n, dt = build(db, roots)
    kinds = con.execute("select kind, count(*) from files group by 1 order by 2 desc").fetchall()
    print(f"indexed {n} files in {dt:.1f} s wall ({n/dt:.0f} files/s, single worker) -> {os.path.getsize(db)//1024} KB db")
    print("kinds:", dict(kinds))
    print("needs_ocr:", con.execute("select count(*) from files where needs_ocr").fetchone()[0],
          " needs_transcription:", con.execute("select count(*) from files where needs_transcription").fetchone()[0],
          " errors:", con.execute("select count(*) from files where error is not null").fetchone()[0])
    for q in queries:
        rows = search(con, q)
        print(f"\nsearch {q!r}: {len(rows)} shown")
        for path, kind, lang, snip, score in rows:
            print(f"   {os.path.basename(path):28} {kind:12} {str(lang or ''):12} {snip[:70]!r}")
