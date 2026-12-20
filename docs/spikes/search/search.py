"""Sift search core (spike): SQLite FTS5 index + ranked search with snippets,
time-coded hits, substring/typo-tolerant fallbacks.  Stdlib only (sqlite3).

    conn = connect("sift.db"); init_db(conn)
    upsert_file(conn, {...}); conn.commit()
    res = search(conn, 'passport lisbon type:audio')
    res["results"][0] -> {path, score, snippet, fields, hits:[{t_start: 125.0, ...}]}

Run `python search.py` for a self-contained demo (in-memory DB, planted files).
See FINDINGS.md for the measurements behind each choice.
"""
from __future__ import annotations

import bisect
import html
import os
import re
import sqlite3
import time
from typing import Iterable, Optional

import query_parser as qp

HERE = os.path.dirname(os.path.abspath(__file__))

# Column order must match schema.sql fts_docs: name,title,tags,path,symbols,content,ocr,transcript
FTS_COLS = qp.FTS_COLUMNS
BM25_WEIGHTS = (10.0, 6.0, 5.0, 2.0, 3.0, 1.0, 0.8, 0.6)
_W = ", ".join(str(w) for w in BM25_WEIGHTS)
HL_OPEN, HL_CLOSE = "\x02", "\x03"          # private markers; converted to <mark> after HTML-escaping
_CTRL = re.compile(r"[\x00\x02\x03]")

# --------------------------------------------------------------------------- connection


def connect(path: str, *, readonly: bool = False) -> sqlite3.Connection:
    """One connection per thread. Writer: exactly one (the indexer). Readers: any number."""
    if readonly and path != ":memory:":
        conn = sqlite3.connect(f"file:{path}?mode=ro", uri=True, timeout=5.0)
    else:
        conn = sqlite3.connect(path, timeout=5.0)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA journal_mode=WAL")        # readers never block the writer and vice versa
    conn.execute("PRAGMA synchronous=NORMAL")      # safe with WAL; fsync only at checkpoints
    conn.execute("PRAGMA foreign_keys=ON")         # needed for ON DELETE CASCADE (per connection!)
    conn.execute("PRAGMA busy_timeout=5000")
    conn.execute("PRAGMA cache_size=-65536")       # 64 MB page cache
    conn.execute("PRAGMA temp_store=MEMORY")
    conn.execute("PRAGMA mmap_size=268435456")     # no-op on Apple's system SQLite (DEFAULT_MMAP_SIZE=0 but allowed)
    return conn


def init_db(conn: sqlite3.Connection) -> None:
    with open(os.path.join(HERE, "schema.sql")) as fh:
        conn.executescript(fh.read())
    # Persist the ranking function so `ORDER BY rank` uses the per-column weights.
    conn.execute("INSERT INTO fts_docs(fts_docs, rank) VALUES('rank', ?)", (f"bm25({_W})",))
    conn.commit()

# --------------------------------------------------------------------------- indexing

_CAMEL = re.compile(r"[A-Z]+(?=[A-Z][a-z])|[A-Z]?[a-z]+|[A-Z]+|\d+")
_IDENT = re.compile(r"[A-Za-z_][A-Za-z0-9_]{2,}")


def split_identifiers(code: str, limit: int = 20000) -> str:
    """'getUserName parse_http_response' -> 'get user name parse http response'.
    unicode61 already splits snake_case on '_', but keeps camelCase as one token
    ('getusername'), so 'user name' would not find it. The result goes into the
    `symbols` column (weight 3), the raw code stays in `content`."""
    out, seen = [], set()
    for ident in _IDENT.findall(code):
        if ident in seen:
            continue
        seen.add(ident)
        parts = _CAMEL.findall(ident)
        if len(parts) > 1:
            out.append(" ".join(p.lower() for p in parts))
        if len(out) >= limit:
            break
    return " ".join(out)


def _clean(s: Optional[str]) -> str:
    return _CTRL.sub(" ", s) if s else ""


def upsert_file(conn: sqlite3.Connection, rec: dict) -> int:
    """Insert or replace one file's index entry. Does NOT commit (batch several per transaction).

    rec keys: path, kind, size, mtime, [ext, lang, hash, duration, title, tags(list[str]), content, ocr,
              segments [(t0, t1, text)]   speech segments -> transcript column,
              frames   [(t, text)]        video frame OCR -> ocr column,
              pages    [text]             paged document  -> content column]
    """
    path = rec["path"]
    folder, _, name = path.rpartition("/")
    ext = rec.get("ext") or (name.rpartition(".")[2].lower() if "." in name else "")
    tags = rec.get("tags") or []

    seg_rows = []                                   # (col, char_start, char_end, t_start, t_end, page)

    def join(parts: Iterable, col: str, sep: str, meta):
        buf, pos = [], 0
        for i, part in enumerate(parts):
            text = _clean(meta(part)[0])
            if i:
                pos += len(sep)
            seg_rows.append((col, pos, pos + len(text)) + meta(part)[1])
            buf.append(text)
            pos += len(text)
        return sep.join(buf)

    content = _clean(rec.get("content"))
    ocr = _clean(rec.get("ocr"))
    if rec.get("pages"):
        content = join(list(enumerate(rec["pages"], 1)), "content", "\n\n", lambda p: (p[1], (None, None, p[0])))
    if rec.get("frames"):
        ocr = join(rec["frames"], "ocr", "\n", lambda f: (f[1], (f[0], f[0], None)))
    transcript = join(rec.get("segments") or [], "transcript", " ", lambda s: (s[2], (s[0], s[1], None)))
    symbols = split_identifiers(content) if rec["kind"] == "code" else ""

    fid = conn.execute(
        """INSERT INTO files(path, folder, name, ext, kind, lang, size, mtime, content_hash, duration,
                             has_text, has_ocr, has_speech, indexed_at)
           VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)
           ON CONFLICT(path) DO UPDATE SET folder=excluded.folder, name=excluded.name, ext=excluded.ext,
               kind=excluded.kind, lang=excluded.lang, size=excluded.size, mtime=excluded.mtime,
               content_hash=excluded.content_hash, duration=excluded.duration, has_text=excluded.has_text,
               has_ocr=excluded.has_ocr, has_speech=excluded.has_speech, indexed_at=excluded.indexed_at
           RETURNING id""",
        (path, folder, name, ext, rec["kind"], rec.get("lang"), rec.get("size", 0), rec["mtime"], rec.get("hash"),
         rec.get("duration"), int(bool(content)), int(bool(ocr)), int(bool(transcript)), time.time()),
    ).fetchone()[0]

    # Tags: normalised rows for exact tag: filters + a text copy for free-text search.
    conn.execute("DELETE FROM file_tags WHERE file_id = ?", (fid,))
    for t in tags:
        conn.execute("INSERT OR IGNORE INTO tags(name) VALUES (?)", (t,))
        conn.execute("INSERT OR IGNORE INTO file_tags(file_id, tag_id) SELECT ?, id FROM tags WHERE name = ?", (fid, t))

    # UPSERT (not REPLACE!) so the doc_text_au trigger removes the old FTS entry first.
    conn.execute(
        """INSERT INTO doc_text(file_id, name, title, tags, path, symbols, content, ocr, transcript)
           VALUES (?,?,?,?,?,?,?,?,?)
           ON CONFLICT(file_id) DO UPDATE SET name=excluded.name, title=excluded.title, tags=excluded.tags,
               path=excluded.path, symbols=excluded.symbols, content=excluded.content, ocr=excluded.ocr,
               transcript=excluded.transcript""",
        (fid, name, _clean(rec.get("title")), " ".join(tags), folder, symbols, content, ocr, transcript),
    )
    conn.execute("DELETE FROM segments WHERE file_id = ?", (fid,))
    if seg_rows:
        conn.executemany("INSERT INTO segments(file_id, col, char_start, char_end, t_start, t_end, page) "
                         "VALUES (?,?,?,?,?,?,?)", [(fid,) + r for r in seg_rows])
    return fid


def delete_file(conn: sqlite3.Connection, path: str) -> bool:
    """Remove a file from the index (never touches the file itself).
    files -> doc_text cascade fires doc_text_ad, which removes the FTS entries."""
    return conn.execute("DELETE FROM files WHERE path = ?", (path,)).rowcount > 0


def set_tags(conn: sqlite3.Connection, file_id: int, tags: list) -> None:
    conn.execute("DELETE FROM file_tags WHERE file_id = ?", (file_id,))
    for t in tags:
        conn.execute("INSERT OR IGNORE INTO tags(name) VALUES (?)", (t,))
        conn.execute("INSERT OR IGNORE INTO file_tags(file_id, tag_id) SELECT ?, id FROM tags WHERE name = ?", (file_id, t))
    conn.execute("UPDATE doc_text SET tags = ? WHERE file_id = ?", (" ".join(tags), file_id))   # re-indexes this doc


def rebuild_vocab(conn: sqlite3.Connection, min_len: int = 3) -> int:
    """Refresh the term dictionary used for typo correction. Call after an indexing batch / on idle."""
    conn.execute("DELETE FROM vocab")
    # ORDER BY doc DESC: vocab.id becomes the frequency rank (see schema.sql section 6)
    conn.execute("INSERT INTO vocab(term, docs) SELECT term, doc FROM fts_docs_vocab "
                 "WHERE length(term) >= ? ORDER BY doc DESC", (min_len,))
    conn.execute("INSERT INTO vocab_tri(vocab_tri) VALUES('rebuild')")
    return conn.execute("SELECT COUNT(*) FROM vocab").fetchone()[0]

# --------------------------------------------------------------------------- fuzzy helpers


def _trigrams(s: str) -> list:
    s = s.lower()
    return [s[i:i + 3] for i in range(len(s) - 2)]


# Endings Porter strips: a vocab STEM may match the typed word minus one of these.
_SUFFIXES = {"", "s", "es", "e", "ed", "d", "ing", "ings", "ly", "er", "ers", "ion", "ions", "ation", "ations",
             "al", "ment", "ments", "ness", "y", "ies", "ive", "ize", "ized", "izing", "able", "ible", "ful",
             "ous", "ity", "ate", "ated", "ating", "ence", "ance", "ant", "ent", "ic", "ical", "ally"}


def stem_distance(term: str, word: str, cap: int = 2) -> int:
    """Optimal-string-alignment (Damerau-Levenshtein) distance between an index term and a typed word,
    allowing the typed word to carry one extra inflection suffix, because index terms are Porter stems
    ('invoic' must be found for the typo 'invocing').  Returns cap+1 when further than cap."""
    n, m = len(term), len(word)
    prev2, prev = None, list(range(m + 1))
    for i in range(1, n + 1):
        cur = [i] + [0] * m
        for j in range(1, m + 1):
            cost = term[i - 1] != word[j - 1]
            cur[j] = min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + cost)
            if i > 1 and j > 1 and term[i - 1] == word[j - 2] and term[i - 2] == word[j - 1]:
                cur[j] = min(cur[j], prev2[j - 2] + 1)
        if min(cur) > cap:
            return cap + 1
        prev2, prev = prev, cur
    best = prev[m]                                            # whole word
    for j in range(max(1, m - 6), m):                         # word[:j] + known suffix
        if prev[j] < best and word[j:] in _SUFFIXES:
            best = prev[j]
    return min(best, cap + 1)


def _pieces(w: str, d: int) -> list:
    """Pigeonhole filter: d edits cannot touch all of d+1 disjoint pieces, so every word within
    distance d contains at least one piece unchanged.  -> [(offset, piece)], each piece >= 3 chars."""
    n = d + 1
    if len(w) < 3 * n:                                       # too short to cut: every trigram
        return [(i, w[i:i + 3]) for i in range(len(w) - 2)]
    size = len(w) // n
    return [(i * size, w[i * size:(i + 1) * size if i < n - 1 else len(w)]) for i in range(n)]


def suggest_terms(conn: sqlite3.Connection, word: str, max_dist: Optional[int] = None, limit: int = 5,
                  cap: int = 1500) -> list:
    """Index terms close to a (possibly misspelt) word: [(term, distance, doc_freq)], closest first.

    >= 3 chars: substring lookups of the word's pieces in vocab_tri (most frequent `cap` terms per
                piece), cheap position/length filter, then stem-aware Damerau distance.
                Measured on 561k terms: ~11-25 ms CPU median, < 100 ms worst case.
    <  3 chars: no trigram exists -> prefix scan of the vocab table."""
    w = word.lower()
    if len(w) < 3:
        rows = conn.execute("SELECT term, docs FROM vocab WHERE term GLOB ? ORDER BY id LIMIT ?",
                            (w.replace("[", "[[]").replace("*", "[*]").replace("?", "[?]") + "*", limit)).fetchall()
        return [(r[0], 0, r[1]) for r in rows]
    if max_dist is None:
        max_dist = 1 if len(w) <= 7 else 2
    seen, out = set(), []
    for pos, piece in _pieces(w, max_dist):
        rows = conn.execute("SELECT v.term, v.docs FROM vocab_tri JOIN vocab v ON v.id = vocab_tri.rowid "
                            "WHERE vocab_tri MATCH ? LIMIT ?", (qp.fts_quote(piece), cap)).fetchall()
        for term, docs in rows:
            # A stem may be shorter than the typed word (suffix stripped), never much longer.
            if term in seen or not (len(w) - 7 <= len(term) <= len(w) + max_dist):
                continue
            if term.find(piece, max(0, pos - max_dist), pos + len(piece) + max_dist) < 0:
                continue                                     # piece present but at the wrong place
            seen.add(term)
            d = stem_distance(term, w, max_dist)
            if d <= max_dist:
                out.append((term, d, docs))
    if not out:
        return []
    best = min(o[1] for o in out)                            # only the closest candidates
    out = [o for o in out if o[1] == best]
    out.sort(key=lambda x: -x[2])
    return out[:limit]


def expand_substring(conn: sqlite3.Connection, part: str, limit: int = 12) -> list:
    """Index terms CONTAINING `part` (>= 3 chars), most frequent first: 'voice' -> invoic, voic, ...
    Gives infix search inside content without a trigram index over the content itself."""
    if len(part) < 3:
        return []
    return [r[0] for r in conn.execute(
        "SELECT v.term FROM vocab_tri JOIN vocab v ON v.id = vocab_tri.rowid WHERE vocab_tri MATCH ? LIMIT ?",
        (qp.fts_quote(part.lower()), limit))]


def name_search(conn: sqlite3.Connection, text: str, limit: int = 20, fuzzy: bool = True) -> list:
    """Substring / typo-tolerant match on name, title, tags, path (trigram index).
    Returns [(file_id, score)], best first."""
    t = text.strip()
    if len(t) < 3:
        # No trigram for 1-2 chars: a LIKE scan of files.name (measured < 1 ms CPU median / 100k rows).
        rows = conn.execute("SELECT id FROM files WHERE name LIKE ? ESCAPE '\\' ORDER BY mtime DESC LIMIT ?",
                            ("%" + qp._like_escape(t) + "%", limit)).fetchall()
        return [(r[0], 0.0) for r in rows]
    # 1) exact substring (a trigram MATCH on a quoted string is a substring test, case-insensitive)
    rows = conn.execute("SELECT rowid, rank FROM fts_names WHERE fts_names MATCH ? ORDER BY rank LIMIT ?",
                        (qp.fts_quote(t), limit)).fetchall()
    if rows or not fuzzy:
        return [(r[0], r[1]) for r in rows]
    # 2) typo-tolerant: rows containing at least one intact piece of the query, verified by trigram overlap
    grams = list(dict.fromkeys(_trigrams(t)))
    pieces = " OR ".join(qp.fts_quote(p) for _, p in _pieces(t.lower(), 1 if len(t) <= 7 else 2))
    cand = conn.execute(
        "SELECT fts_names.rowid, d.name, d.title, d.tags FROM fts_names JOIN doc_text d ON d.file_id = fts_names.rowid "
        "WHERE fts_names MATCH ? LIMIT 2000", (pieces,)).fetchall()
    out = []
    for r in cand:
        hay = set(_trigrams(f"{r[1]} {r[2]} {r[3]}"))
        overlap = sum(g in hay for g in grams) / len(grams)
        if overlap >= 0.5:
            out.append((r[0], -overlap))
    out.sort(key=lambda x: x[1])
    return out[:limit]

# --------------------------------------------------------------------------- search


def to_html(marked: str) -> str:
    """Escape text coming from files, then turn the private markers into <mark>."""
    return html.escape(marked).replace(HL_OPEN, "<mark>").replace(HL_CLOSE, "</mark>")


def locate_hits(conn: sqlite3.Connection, file_id: int, col: str, highlighted: str, max_hits: int = 5) -> list:
    """Map highlight() output for a segmented column back to timestamps / pages.
    `highlighted` is the whole column text with HL_OPEN/HL_CLOSE around every match."""
    if not highlighted or HL_OPEN not in highlighted:
        return []
    segs = conn.execute("SELECT char_start, char_end, t_start, t_end, page FROM segments "
                        "WHERE file_id = ? AND col = ? ORDER BY char_start", (file_id, col)).fetchall()
    if not segs:
        return []
    starts = [s[0] for s in segs]
    parts = [p.replace(HL_CLOSE, "") for p in highlighted.split(HL_OPEN)]
    plain = "".join(parts)
    hits, seen, pos = [], set(), len(parts[0])
    for part in parts[1:]:                                   # each part starts at a match
        i = max(0, bisect.bisect_right(starts, pos) - 1)
        if i not in seen:
            seen.add(i)
            s = segs[i]
            hits.append({"col": col, "t_start": s[2], "t_end": s[3], "page": s[4], "text": plain[s[0]:s[1]]})
            if len(hits) >= max_hits:
                break
        pos += len(part)
    return hits


SORTS = {
    "relevance": None,                   # weighted bm25 (FTS5 rank)
    "newest": "f.mtime DESC",
    "oldest": "f.mtime ASC",
    "largest": "f.size DESC",
    "name": "f.name COLLATE NOCASE ASC",
}
RANK_CAP = 20000      # above this many matches, bm25-ranking every row costs more than it is worth (~8 us/row)
MIN_PREFIX = 3        # prefix terms shorter than this never hit the content index (1-2 letters = 100s of ms)
SHORT_FIELDS = "{name title tags path symbols}: "

# Everything the result list needs, computed by FTS5 itself.  Column numbers follow FTS_COLS.
# The two CASE columns return the WHOLE transcript / frame-text with markers, only for audio/video,
# so that locate_hits() can turn match offsets into timestamps.
_DECO = """highlight(fts_docs, 0, :o, :c) AS h_name, highlight(fts_docs, 1, :o, :c) AS h_title,
       highlight(fts_docs, 2, :o, :c) AS h_tags, highlight(fts_docs, 3, :o, :c) AS h_path,
       snippet(fts_docs, 4, :o, :c, '…', 12) AS s_symbols, snippet(fts_docs, 5, :o, :c, '…', 24) AS s_content,
       snippet(fts_docs, 6, :o, :c, '…', 24) AS s_ocr, snippet(fts_docs, 7, :o, :c, '…', 24) AS s_transcript,
       CASE WHEN f.duration IS NOT NULL THEN highlight(fts_docs, 7, :o, :c) END AS full_transcript,
       CASE WHEN f.duration IS NOT NULL THEN highlight(fts_docs, 6, :o, :c) END AS full_ocr,
       CASE WHEN f.duration IS NULL AND EXISTS (SELECT 1 FROM segments s WHERE s.file_id = f.id AND s.col = 'content')
            THEN highlight(fts_docs, 5, :o, :c) END AS full_content"""


def search(conn: sqlite3.Connection, query: str, *, limit: int = 30, offset: int = 0, sort: str = "relevance",
           snippets: bool = True, fuzzy: bool = True, now=None, home=None, prefix_last: bool = False) -> dict:
    """Run a user query. Returns {results, total, broad, corrected, chips, warnings, ms}.

    prefix_last=True is search-as-you-type (last word is a prefix).
    Fallback ladder when the exact query finds nothing (fuzzy=True):
      1. substring match on name/title/tags/path  (trigram index)      'ylophon' -> xylophonist contract.pdf
      2. per-word repair through the term dictionary                   'pasport' -> passport, 'amortiz' -> amort(ization)
      3. typo-tolerant match on names                                  'xylofonist' -> xylophonist contract.pdf
    """
    t0 = time.perf_counter()
    pq = qp.parse(query, now=now, home=home, prefix_last=prefix_last)
    # 1-2 letter prefixes ("a*", or the half-typed last word) are never sent to the content index.
    short = qp.drop_terms(pq, lambda t: t.prefix and not t.phrase and len(t.text) < MIN_PREFIX)
    if prefix_last:
        _rescue_typing(conn, pq)
    cq = qp.compile_query(pq)
    if short and cq.match is None:
        out = _run_name_prefix(conn, short[-1].text, cq, limit, offset)      # only names, newest first
    else:
        out = _run(conn, pq, cq, limit, offset, sort, snippets)
    out["corrected"] = None

    if fuzzy and cq.match and out["total"] == 0 and offset == 0:
        text = " ".join(t.text for t in pq.terms)
        hits = name_search(conn, text, limit, fuzzy=False)
        if not hits:
            shown = _correct(conn, pq)
            if shown:
                cq2 = qp.compile_query(pq)
                out2 = _run(conn, pq, cq2, limit, offset, sort, snippets)
                if out2["total"]:
                    out, cq = out2, cq2
                    out["corrected"] = shown
        if out["total"] == 0:
            hits = hits or name_search(conn, text, limit, fuzzy=True)
            ids = [i for i, _ in hits]
            if ids:
                rows = conn.execute(
                    f"SELECT f.* FROM files f WHERE f.id IN ({','.join('?' * len(ids))}) AND {cq.where}",
                    ids + cq.params).fetchall()
                order = {fid: k for k, fid in enumerate(ids)}
                rows.sort(key=lambda r: order[r["id"]])
                out["results"] = [dict(_base(r), score=None, snippet=None, fields=["name~"], hits=[]) for r in rows]
                out["total"] = len(rows)
                out["corrected"] = f"names containing something like '{text}'" if rows else None
    out["chips"], out["warnings"] = cq.chips, cq.warnings
    out["ms"] = round((time.perf_counter() - t0) * 1000, 2)
    return out


def _term_hits(conn, t: qp.Term) -> bool:
    return conn.execute("SELECT 1 FROM fts_docs WHERE fts_docs MATCH ? LIMIT 1", (qp._term_match(t),)).fetchone() is not None


def _stem_prefix(conn, word: str) -> Optional[str]:
    """Longest proper prefix of `word` that is an index term. Because the index is Porter-stemmed,
    a half-typed or truncated word can be LONGER than the stored stem ('amortiz' vs stem 'amort'),
    in which case neither "amortiz" nor "amortiz"* can match."""
    w = word.lower()
    for k in range(len(w) - 1, max(3, len(w) - 8), -1):
        if conn.execute("SELECT 1 FROM vocab WHERE term = ?", (w[:k],)).fetchone():
            return w[:k]
    return None


def _rescue_typing(conn, pq: qp.ParsedQuery) -> None:
    """Search-as-you-type: keep results stable while a long word is half typed."""
    for t in pq.terms:
        if t.prefix and not t.phrase and " " not in t.text and len(t.text) >= 5 and not _term_hits(conn, t):
            stem = _stem_prefix(conn, t.text)
            if stem:
                t.expand = [(t.text, True), (stem, False)]


def _correct(conn, pq: qp.ParsedQuery) -> Optional[str]:
    """Repair bare words that match nothing. Mutates the Terms (Term.expand); returns a description."""
    changes = []
    for t in pq.terms:
        if t.phrase or t.near is not None or t.expand or len(t.text) < 3 or " " in t.text:
            continue
        if _term_hits(conn, t):
            continue                                         # this word is fine
        if _term_hits(conn, qp.Term(t.text, prefix=True, columns=t.columns)):
            t.expand = [(t.text, True)]                      # beginning of a longer word: kubern -> kubern*
            changes.append(f"{t.text} -> {t.text}*")
            continue
        stem = _stem_prefix(conn, t.text)
        if stem:                                             # truncated word, longer than its stem
            t.expand = [(stem, False)]
            changes.append(f"{t.text} -> {stem}")
            continue
        cands = suggest_terms(conn, t.text, limit=2)
        if cands:                                            # misspelt word
            # vocab terms are stems; quote them exactly when that works, else as a prefix
            t.expand = [(c[0], not _term_hits(conn, qp.Term(c[0]))) for c in cands]
            changes.append(f"{t.text} -> {', '.join(c[0] for c in cands)}")
    return "; ".join(changes) if changes else None


def _base(r) -> dict:
    return {"id": r["id"], "path": r["path"], "name": r["name"], "kind": r["kind"], "lang": r["lang"],
            "size": r["size"], "mtime": r["mtime"]}


def _named(where: str, params: list, extra: dict) -> tuple:
    """query_parser emits '?' placeholders; the decorated statements use named ones. Rename ?N -> :pN."""
    out = dict(extra)
    parts = where.split("?")
    assert len(parts) == len(params) + 1                     # '?' never appears inside generated SQL text
    sql = parts[0]
    for i, v in enumerate(params):
        out[f"p{i}"] = v
        sql += f":p{i}" + parts[i + 1]
    return sql, out


def _count(conn, match, where, params):
    if where == "1":
        return conn.execute("SELECT COUNT(*) FROM fts_docs WHERE fts_docs MATCH ?", (match,)).fetchone()[0]
    return conn.execute(f"SELECT COUNT(*) FROM fts_docs CROSS JOIN files f ON f.id = fts_docs.rowid "
                        f"WHERE fts_docs MATCH ? AND {where}", [match] + params).fetchone()[0]


def _item(conn, r, decorated: bool) -> dict:
    keys = r.keys()
    item = dict(_base(r), score=r["score"] if "score" in keys else None, snippet=None, fields=[], hits=[])
    if not decorated:
        return item
    cols = {"name": r["h_name"], "title": r["h_title"], "tags": r["h_tags"], "path": r["h_path"],
            "symbols": r["s_symbols"], "content": r["s_content"], "ocr": r["s_ocr"], "transcript": r["s_transcript"]}
    item["fields"] = [c for c in FTS_COLS if cols[c] and HL_OPEN in cols[c]]
    item["name_html"] = to_html(cols["name"] or r["name"])
    for c in ("content", "ocr", "transcript", "symbols", "title", "tags", "path"):
        if c in item["fields"]:
            item["snippet"] = {"field": c, "html": to_html(cols[c])}
            break
    for col in ("transcript", "ocr", "content"):             # time-coded / paged positions
        if r["full_" + col]:
            item["hits"] += locate_hits(conn, r["id"], col, r["full_" + col])
    return item


def _ranked_decorated(conn, match, where, params, limit, offset) -> list:
    """ONE statement: FTS5 sorts all matches by its weighted bm25 `rank` and computes the snippets only for
    the rows that come out (it keeps their position lists).  This is the only cheap way to get snippets
    for PREFIX queries: a separate `MATCH ? AND rowid = ?` per row re-expands the prefix every time
    (measured: 30 rows of "budget fore*" = 240 ms that way, 10 ms this way).
    CROSS JOIN pins fts_docs as the outer loop so ORDER BY rank stays inside FTS5."""
    w, p = _named(where, params, {"o": HL_OPEN, "c": HL_CLOSE, "m": match, "lim": limit, "off": offset})
    return conn.execute(
        f"SELECT f.*, fts_docs.rank AS score, {_DECO} FROM fts_docs CROSS JOIN files f ON f.id = fts_docs.rowid "
        f"WHERE fts_docs MATCH :m AND {w} ORDER BY fts_docs.rank LIMIT :lim OFFSET :off", p).fetchall()


def _decorate_ids(conn, match, ids: list, scores: Optional[dict] = None) -> list:
    """Per-row decoration for ids chosen elsewhere. Cheap (~0.05 ms/row) for queries WITHOUT prefix terms."""
    rows = []
    for fid in ids:
        r = conn.execute(
            f"SELECT f.*, :score AS score, {_DECO} FROM fts_docs CROSS JOIN files f ON f.id = fts_docs.rowid "
            f"WHERE fts_docs MATCH :m AND fts_docs.rowid = :id",
            {"o": HL_OPEN, "c": HL_CLOSE, "m": match, "id": fid, "score": (scores or {}).get(fid)}).fetchone()
        if r is not None:
            rows.append(r)
    return rows


def _best(conn, match, where, params, limit, offset, has_prefix, snippets) -> list:
    """Top rows by relevance for one MATCH expression, as result items."""
    if has_prefix or where == "1" or not snippets:
        if not snippets:
            w, p = _named(where, params, {"m": match, "lim": limit, "off": offset})
            rows = conn.execute(f"SELECT f.*, fts_docs.rank AS score FROM fts_docs CROSS JOIN files f ON f.id = fts_docs.rowid "
                                f"WHERE fts_docs MATCH :m AND {w} ORDER BY fts_docs.rank LIMIT :lim OFFSET :off", p).fetchall()
            return [_item(conn, r, False) for r in rows]
        return [_item(conn, r, True) for r in _ranked_decorated(conn, match, where, params, limit, offset)]
    # Filters and no prefix term: apply the filters FIRST so bm25 is only computed for surviving rows
    # (measured 5 ms vs 24 ms for 'passport type:image'), then decorate the page row by row.
    ids = conn.execute(
        f"SELECT f.id, bm25(fts_docs, {_W}) AS score FROM fts_docs CROSS JOIN files f ON f.id = fts_docs.rowid "
        f"WHERE fts_docs MATCH ? AND {where} ORDER BY score LIMIT ? OFFSET ?", [match] + params + [limit, offset]).fetchall()
    return [_item(conn, r, True) for r in _decorate_ids(conn, match, [r[0] for r in ids], {r[0]: r[1] for r in ids})]


def _run(conn, pq: qp.ParsedQuery, cq: qp.CompiledQuery, limit, offset, sort, snippets) -> dict:
    order = SORTS.get(sort)                               # whitelist, never user text
    if cq.match is None:
        # Filter-only query (or empty): plain SQL, newest first.
        order = order or "f.mtime DESC"
        rows = conn.execute(f"SELECT f.* FROM files f WHERE {cq.where} ORDER BY {order} LIMIT ? OFFSET ?",
                            cq.params + [limit, offset]).fetchall()
        total = conn.execute(f"SELECT COUNT(*) FROM files f WHERE {cq.where}", cq.params).fetchone()[0]
        return {"results": [_item(conn, r, False) for r in rows], "total": total, "broad": False}

    has_prefix = any(t.prefix or (t.expand and any(p for _, p in t.expand)) for t in pq.terms)
    # COUNT(*) is ~100x cheaper than ranking, so it runs first and decides HOW to rank.
    total = _count(conn, cq.match, cq.where, cq.params)
    broad = False
    if total == 0:
        items = []
    elif order is None and total <= RANK_CAP:
        items = _best(conn, cq.match, cq.where, cq.params, limit, offset, has_prefix, snippets)
    else:
        items, skip = [], offset
        if order is None:
            # Broad query (a stop-word, a very common prefix): tier 1 = matches in the short, high-weight
            # fields, bm25-ranked; tier 2 = all other matches, most recently modified first.
            broad = True
            short = SHORT_FIELDS + "(" + cq.match + ")"
            n1 = _count(conn, short, cq.where, cq.params)
            if offset < n1:
                items = _best(conn, short, cq.where, cq.params, limit, offset, has_prefix, snippets)
            skip = max(0, offset - n1)
            rest, order = "(" + cq.match + ") NOT (" + short + ")", "f.mtime DESC"
        else:
            rest = cq.match
        if len(items) < limit:
            ids = [r[0] for r in conn.execute(
                f"SELECT f.id FROM fts_docs CROSS JOIN files f ON f.id = fts_docs.rowid WHERE fts_docs MATCH ? AND {cq.where} "
                f"ORDER BY {order} LIMIT ? OFFSET ?", [rest] + cq.params + [limit - len(items), skip])]
            if snippets and not has_prefix:
                items += [_item(conn, r, True) for r in _decorate_ids(conn, cq.match, ids)]
            elif ids:
                # prefix query sorted by something other than relevance: per-row snippets would re-expand the
                # prefix for every row, so these rows come back undecorated (UI shows the plain first line).
                rows = {r["id"]: r for r in conn.execute(
                    f"SELECT f.* FROM files f WHERE f.id IN ({','.join('?' * len(ids))})", ids)}
                items += [_item(conn, rows[i], False) for i in ids]
    return {"results": items, "total": total, "broad": broad}


def _run_name_prefix(conn, text: str, cq: qp.CompiledQuery, limit, offset) -> dict:
    """1-2 typed letters: files whose NAME has a word starting with them, newest first (~0.1-5 ms scan)."""
    e = qp._like_escape(text)
    pats = [e + "%"] + [f"%{sep}{e}%" for sep in (" ", "\\_", "-", ".", "(")]
    cond = "(" + " OR ".join("f.name LIKE ? ESCAPE '\\'" for _ in pats) + ")"
    rows = conn.execute(f"SELECT f.* FROM files f WHERE {cond} AND {cq.where} ORDER BY f.mtime DESC LIMIT ? OFFSET ?",
                        pats + cq.params + [limit, offset]).fetchall()
    # the count is capped: an exact one costs a full scan with 6 LIKEs per row (~40 ms / 100k files)
    total = conn.execute(f"SELECT COUNT(*) FROM (SELECT 1 FROM files f WHERE {cond} AND {cq.where} LIMIT 1000)",
                         pats + cq.params).fetchone()[0]
    return {"results": [dict(_item(conn, r, False), fields=["name"]) for r in rows], "total": total, "broad": True}


# --------------------------------------------------------------------------- demo


def _fmt_t(sec: Optional[float]) -> str:
    return "" if sec is None else f"{int(sec // 60)}:{int(sec % 60):02d}"


def demo(n_noise: int = 3000) -> None:
    import gen_corpus
    conn = connect(":memory:")
    init_db(conn)
    t = time.perf_counter()
    n = 0
    for rec in gen_corpus.generate(n_noise):
        upsert_file(conn, rec)
        n += 1
    conn.commit()
    t_index = time.perf_counter() - t
    t = time.perf_counter()
    nv = rebuild_vocab(conn)
    conn.commit()
    n = conn.execute("SELECT COUNT(*) FROM files").fetchone()[0]
    print(f"indexed {n} files in {t_index:.2f}s (incl. generating them); vocab {nv} terms rebuilt in "
          f"{time.perf_counter() - t:.2f}s; sqlite {sqlite3.sqlite_version}\n")
    queries = [
        "budget forecast zanzibar",                 # words in a document body, file is called notes.txt
        '"wifi" password',                          # text seen in a photo (IMG_4821.heic)
        "renew passport",                           # spoken in a voice memo -> timestamp
        "said:passport NEAR lisbon",                # field + proximity
        "kubernetes migration type:video",          # text on a video frame -> timestamp
        "compound interest lang:python",            # snake_case symbol in code
        "loan amortization",                        # camelCase class LoanAmortizationSchedule via symbols column
        "xylophonist",                              # filename hit must outrank content hit
        "resume zoe",                               # diacritics folded
        "acme receipt in:Taxes before:2026-06",     # OCR in scanned PDF + folder + date
        "boarding pass is:duplicate",
        "pasport lisbn",                            # typos -> corrected through vocab trigrams
        "amortiz",                                  # substring of a symbol -> prefix/fuzzy
        "ylophon",                                  # substring inside a file name -> trigram names index
        'type:image has:text -tag:work "total"',
        "xylofonist contrct",                       # typo in a file name -> fuzzy trigram names
        'tangerine" OR (',                          # stray quote / operator / paren are tolerated
        "walrus'); DROP TABLE files; --",           # hostile input is just text
    ]
    for q in queries:
        res = search(conn, q, limit=3)
        extra = f"  [corrected: {res['corrected']}]" if res["corrected"] else ""
        print(f"Q: {q}\n   {res['total']} hit(s) in {res['ms']} ms  chips={res['chips']}{extra}")
        for r in res["results"]:
            score = "" if r["score"] is None else f"{r['score']:8.2f}"
            print(f"   {score}  {r['path']}  fields={r['fields']}")
            if r["snippet"]:
                print(f"            {r['snippet']['field']}: {r['snippet']['html'][:150]!r}")
            for h in r["hits"]:
                where = f"at {_fmt_t(h['t_start'])}" if h["t_start"] is not None else f"page {h['page']}"
                print(f"            -> {h['col']} {where}: {h['text'][:80]!r}")
        print()
    assert conn.execute("SELECT COUNT(*) FROM files").fetchone()[0] == n   # the DROP TABLE query did nothing
    # as-you-type: every keystroke of a long word keeps finding the file
    typed = "loan amortization"
    states = [(typed[:k], search(conn, typed[:k], limit=1, prefix_last=True, snippets=False, fuzzy=False)["total"])
              for k in range(8, len(typed) + 1)]
    print("as-you-type:", ", ".join(f"{q[5:]!r}:{n}" for q, n in states))


if __name__ == "__main__":
    demo()
