"""SQL plans for search (docs/SPEC.md §8.2, §8.8, §6.8). Twin: engine/core/plan.js (vectors: plan.json).

Every function returns (sql, params) (plan_page: plus tier). `cq` is a CompiledQuery or its to_json() dict.
SQL text is fixed; ids and user values are bound parameters.
SPEC-GAP (additions to the §6.8 list, used by search_flow in both ports): plan_files(ids), plan_names_hl(cq, ids),
plan_tags(ids), plan_pending(), plan_vocab(); plan_facets takes `now` (date buckets are local-time boundaries).
v2 (docs/V2-PLAN.md §7.3): filter_ids(cq, ids, match), plan_doc_text(ids, col), plan_count_after(cq, since),
plan_term_known(expr); plan_names_hl also returns the title/tags/path highlights (hl_title, hl_tags, hl_path).
"""
from __future__ import annotations

from typing import Any, Optional

from sift.core import dates as _dates
from sift.core import shared as _shared

FTS_COLUMNS = ("name", "title", "tags", "labels", "path", "symbols", "meta", "content", "ocr", "transcript")
SHORT_COLS = ("name", "title", "tags", "labels", "path")
FULL_COLS = ("content", "ocr", "transcript")
FILE_COLS = ("id", "root_id", "name", "smart_title", "junk_name", "kind", "ext", "lang", "folder", "rel_path", "size",
             "best_date", "mtime", "duration", "width", "height", "favorite", "status", "error", "cats",
             "sensitivity", "last_opened")
DEEP_STAGES = "('ocr', 'speech', 'video', 'labels')"
ORDER_NEWEST = "f.best_date DESC, f.id DESC"
# sort values that do not rank by the words (docs/V2-PLAN.md W3-QUERY): 'name' is the file name, as Finder sorts it
ORDERS = {"newest": ORDER_NEWEST, "largest": "f.size DESC, f.id DESC", "name": "f.name COLLATE NOCASE, f.id"}
SORTS = ("relevance", *ORDERS)          # every value search() takes (contract.js SORT_VALUES)


def waiting_sql(t: str = "") -> str:
    """A task that will still run: queued, running, or blocked on something that can change (a model download, a
    re-drop). A row blocked 'unavailable:<stage>' waits for nothing (this engine cannot run the stage)."""
    p = t + "." if t else ""
    return f"{p}state IN (0, 1, 5) AND ({p}state <> 5 OR coalesce({p}error, '') NOT LIKE 'unavailable:%')"


def _get(cq: Any, key: str) -> Any:
    if isinstance(cq, dict):
        return cq.get({"names_match": "namesMatch", "names_prefix": "namesPrefix", "sort_hint": "sortHint"}.get(key, key))
    return getattr(cq, key)


def _qs(n: int) -> str:
    return ", ".join("?" * n)


def _like_escape(s: str) -> str:
    return s.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_")


def _weights(shared: Optional[dict]) -> str:
    w = _shared.C(shared, "search.bm25Weights", [10, 6, 5, 2, 2, 3, 1.5, 1, 0.8, 0.6])
    return ", ".join(repr(float(x)) if not float(x).is_integer() else str(int(x)) for x in w)


# Every join of a MATCH with files is a CROSS JOIN: SQLite then runs the MATCH once and looks each file up. Left to choose,
# it starts from an index on files when there is a filter ("invoice type:pdf") and runs the MATCH again for every file.
def plan_count(cq: Any) -> tuple[str, list]:
    m, w, p = _get(cq, "match"), _get(cq, "where"), list(_get(cq, "params"))
    if m:
        return (f"SELECT count(*) AS n FROM fts_docs CROSS JOIN files f ON f.id = fts_docs.rowid "
                f"WHERE fts_docs MATCH ? AND {w}", [m] + p)
    return f"SELECT count(*) AS n FROM files f WHERE {w}", p


def tier_for(total: int, shared: Optional[dict] = None) -> str:
    """§6.1/§8.2: 'ranked' when total <= search.rankCap, else 'recent' (for text and filter-only queries alike)."""
    return "ranked" if int(total) <= int(_shared.C(shared, "search.rankCap", 20000)) else "recent"


def plan_page(cq: Any, total: int, opts: Optional[dict] = None, shared: Optional[dict] = None) -> tuple[str, list, str]:
    """opts: {limit, offset, sort: 'relevance'|'newest'|'largest'|'name'}. Ranked rows (sort relevance, tier 'ranked')
    carry s (bm25) and the rescore inputs; every other sort is a plain ORDER BY whose rows must keep their order."""
    o = opts or {}
    limit, offset = int(o.get("limit", 50)), int(o.get("offset", 0))
    sort = o.get("sort") or "relevance"
    m, w, p = _get(cq, "match"), _get(cq, "where"), list(_get(cq, "params"))
    tier = tier_for(total, shared)
    order = ORDERS.get(sort, ORDER_NEWEST)
    if not m:
        # filter-only / empty: nothing to rank, so relevance is newest first; the tier only labels whether total is
        # within rankCap
        return (f"SELECT f.id FROM files f WHERE {w} ORDER BY {order} LIMIT ? OFFSET ?",
                p + [limit, offset], tier)
    if tier == "ranked" and sort not in ORDERS:
        top = max(int(_shared.C(shared, "search.rescoreTopN", 200)), offset + limit)
        return (f"SELECT f.id, bm25(fts_docs, {_weights(shared)}) AS s, f.best_date, f.favorite, f.last_opened, "
                f"f.name, f.status FROM fts_docs CROSS JOIN files f ON f.id = fts_docs.rowid "
                f"WHERE fts_docs MATCH ? AND {w} ORDER BY s, f.id DESC LIMIT ?", [m] + p + [top], tier)
    return (f"SELECT f.id FROM fts_docs CROSS JOIN files f ON f.id = fts_docs.rowid WHERE fts_docs MATCH ? AND {w} "
            f"ORDER BY {order} LIMIT ? OFFSET ?", [m] + p + [limit, offset], tier)


def plan_names(cq: Any, opts: Optional[dict] = None) -> Optional[tuple[str, list]]:
    """Names tier / names merge: trigram MATCH over fts_names for namesMatch, and a LIKE on ' ' || doc_text.name
    for the short (< 3 chars) prefix. opts: {limit, offset, sort, count:bool}. None when there is nothing to match."""
    o = opts or {}
    nm, npre = _get(cq, "names_match"), _get(cq, "names_prefix")
    w, p = _get(cq, "where"), list(_get(cq, "params"))
    if not nm and not npre:
        return None
    frm, conds, params = "files f", [], []
    if nm:
        frm = "fts_names CROSS JOIN files f ON f.id = fts_names.rowid"
        conds.append("fts_names MATCH ?")
        params.append(nm)
    if npre:
        conds.append("f.id IN (SELECT d.file_id FROM doc_text d WHERE (' ' || d.name) LIKE ? ESCAPE '\\')")
        params.append("% " + _like_escape(npre) + "%")
    where = " AND ".join(conds + [w])
    if o.get("count"):
        return f"SELECT count(*) AS n FROM {frm} WHERE {where}", params + p
    return (f"SELECT f.id FROM {frm} WHERE {where} ORDER BY {ORDERS.get(o.get('sort'), ORDER_NEWEST)} LIMIT ? OFFSET ?",
            params + p + [int(o.get("limit", 50)), int(o.get("offset", 0))])


def plan_seg_cols(ids: list[int]) -> tuple[str, list]:
    return f"SELECT DISTINCT file_id, col FROM segments WHERE file_id IN ({_qs(len(ids))})", list(ids)


def _file_select() -> str:
    cols = ", ".join(f"f.{c}" for c in FILE_COLS)
    return (f"{cols}, EXISTS (SELECT 1 FROM tasks t WHERE t.file_id = f.id AND {waiting_sql('t')} "
            f"AND t.stage IN {DEEP_STAGES}) AS pending_deep")


def plan_files(ids: list[int]) -> tuple[str, list]:
    return f"SELECT {_file_select()} FROM files f WHERE f.id IN ({_qs(len(ids))})", list(ids)


def plan_decorate(cq: Any, ids: list[int], seg_cols: dict, shared: Optional[dict] = None) -> tuple[str, list]:
    """files columns + per FTS column highlight (short) / snippet (long) + full highlight for content/ocr/
    transcript of the ids whose seg_cols contain that column ('symbol' counts for content)."""
    m = _get(cq, "match")
    if not m:
        return plan_files(ids)
    tok = int(_shared.C(shared, "search.snippetTokens", 24))
    sym_tok = int(_shared.C(shared, "search.symbolSnippetTokens", 12))
    parts = [_file_select()]
    params: list = []
    for i, c in enumerate(FTS_COLUMNS):
        if c in SHORT_COLS:
            parts.append(f"highlight(fts_docs, {i}, char(2), char(3)) AS hl_{c}")
        else:
            n = sym_tok if c == "symbols" else tok
            parts.append(f"snippet(fts_docs, {i}, char(2), char(3), '\u2026', {n}) AS hl_{c}")
    for c in FULL_COLS:
        want = sorted(int(i) for i, cols in (seg_cols or {}).items()
                      if c in cols or (c == "content" and "symbol" in cols))
        if want:
            i = FTS_COLUMNS.index(c)
            parts.append(f"CASE WHEN f.id IN ({_qs(len(want))}) THEN highlight(fts_docs, {i}, char(2), char(3)) "
                         f"END AS full_{c}")
            params.extend(want)
    sql = (f"SELECT {', '.join(parts)} FROM fts_docs CROSS JOIN files f ON f.id = fts_docs.rowid "
           f"WHERE fts_docs MATCH ? AND +fts_docs.rowid IN ({_qs(len(ids))})")
    return sql, params + [m] + list(ids)


# `+rowid` (here, in plan_decorate and filter_ids) keeps SQLite from running the MATCH once per id: one MATCH, then a filter.
def plan_names_hl(cq: Any, ids: list[int]) -> Optional[tuple[str, list]]:
    """Trigram highlights of fts_names (name, title, tags, path) for the names merge / names tier reasons."""
    nm = _get(cq, "names_match")
    if not nm or not ids:
        return None
    return (f"SELECT rowid AS id, highlight(fts_names, 0, char(2), char(3)) AS hl, "
            f"highlight(fts_names, 1, char(2), char(3)) AS hl_title, highlight(fts_names, 2, char(2), char(3)) AS hl_tags, "
            f"highlight(fts_names, 3, char(2), char(3)) AS hl_path FROM fts_names "
            f"WHERE fts_names MATCH ? AND +rowid IN ({_qs(len(ids))})", [nm] + list(ids))


def plan_segments(ids: list[int], cols: list[str]) -> tuple[str, list]:
    return (f"SELECT file_id, col, char_start, char_end, t_start, t_end, page, line, box, symbol FROM segments "
            f"WHERE file_id IN ({_qs(len(ids))}) AND col IN ({_qs(len(cols))}) ORDER BY file_id, col, char_start",
            list(ids) + list(cols))


def plan_tags(ids: list[int]) -> tuple[str, list]:
    return (f"SELECT ft.file_id, t.name FROM file_tags ft JOIN tags t ON t.id = ft.tag_id "
            f"WHERE ft.file_id IN ({_qs(len(ids))}) ORDER BY ft.file_id, t.name COLLATE NOCASE", list(ids))


def plan_pending() -> tuple[str, list]:
    return (f"SELECT stage, count(*) AS n FROM tasks WHERE {waiting_sql()} AND stage IN "
            "('text', 'ocr', 'speech', 'video') GROUP BY stage", [])


def filter_ids(cq: Any, ids: list[int], match: bool = False) -> Optional[tuple[str, list]]:
    """The ids that pass the compiled filters (`where`: chips, negated filters, the default status rule), in id order.
    match=True: also the free-text MATCH (is the id a lexical hit?). None when `ids` is empty."""
    if not ids:
        return None
    m, w, p = _get(cq, "match"), _get(cq, "where"), list(_get(cq, "params"))
    if match and m:
        return (f"SELECT f.id FROM fts_docs CROSS JOIN files f ON f.id = fts_docs.rowid WHERE fts_docs MATCH ? "
                f"AND +fts_docs.rowid IN ({_qs(len(ids))}) AND {w} ORDER BY f.id", [m] + list(ids) + p)
    return f"SELECT f.id FROM files f WHERE f.id IN ({_qs(len(ids))}) AND {w} ORDER BY f.id", list(ids) + p


def plan_doc_text(ids: list[int], col: str) -> Optional[tuple[str, list]]:
    """One doc_text column of the ids (meaning reasons); None for an unknown column or no ids."""
    if not ids or col not in FTS_COLUMNS:
        return None
    return f"SELECT file_id, {col} AS t FROM doc_text WHERE file_id IN ({_qs(len(ids))})", list(ids)


def plan_count_after(cq: Any, since: float) -> tuple[str, list]:
    """How many files of the query were first seen after `since` (Home saved-search newCount)."""
    base, bp = id_set(cq)
    return f"SELECT count(*) AS n FROM files f WHERE f.id IN ({base}) AND f.first_seen > ?", bp + [float(since)]


def plan_term_known(expr: str) -> tuple[str, list]:
    """Does any file hold this FTS expression (one term of the query: zero-result `missing` words)?"""
    return "SELECT 1 AS k FROM fts_docs WHERE fts_docs MATCH ? LIMIT 1", [expr]


def id_set(cq: Any) -> tuple[str, list]:
    m, w, p = _get(cq, "match"), _get(cq, "where"), list(_get(cq, "params"))
    if m:
        return (f"SELECT f.id FROM fts_docs CROSS JOIN files f ON f.id = fts_docs.rowid WHERE fts_docs MATCH ? AND {w}",
                [m] + p)
    return f"SELECT f.id FROM files f WHERE {w}", p


def plan_facets(cq: Any, now: float, shared: Optional[dict] = None, kinds_only: bool = False) -> list[tuple[str, str, list]]:
    base, bp = id_set(cq)
    top = int(_shared.C(shared, "search.facets.top", 5))
    out: list[tuple[str, str, list]] = [
        ("kinds", f"SELECT f.kind AS value, count(*) AS n FROM files f WHERE f.id IN ({base}) GROUP BY f.kind", bp)]
    if kinds_only:
        return out
    b = _dates.bucket_starts(now)
    out.append(("dates",
                f"SELECT CASE WHEN f.best_date >= ? THEN 'today' WHEN f.best_date >= ? THEN 'week' "
                f"WHEN f.best_date >= ? THEN 'month' WHEN f.best_date >= ? THEN 'year' ELSE 'older' END AS value, "
                f"count(*) AS n FROM files f WHERE f.id IN ({base}) GROUP BY value",
                [b["today"], b["week"], b["month"], b["year"]] + bp))
    out.append(("folders", f"SELECT f.folder AS value, count(*) AS n FROM files f WHERE f.id IN ({base}) "
                           f"GROUP BY f.folder ORDER BY n DESC, value LIMIT {top}", bp))
    out.append(("langs", f"SELECT f.lang AS value, count(*) AS n FROM files f WHERE f.id IN ({base}) "
                         f"AND f.lang IS NOT NULL GROUP BY f.lang ORDER BY n DESC, value LIMIT {top}", bp))
    out.append(("tags", f"SELECT t.name AS value, count(*) AS n FROM file_tags ft JOIN tags t ON t.id = ft.tag_id "
                        f"WHERE ft.file_id IN ({base}) GROUP BY t.id ORDER BY n DESC, t.name COLLATE NOCASE "
                        f"LIMIT {top}", bp))
    bits = ", ".join(f"coalesce(sum((f.cats & {1 << k}) <> 0), 0) AS c{1 << k}" for k in range(7))
    out.append(("cats", f"SELECT {bits} FROM files f WHERE f.id IN ({base})", bp))
    return out


def plan_vocab(min_len: int = 3, min_docs: int = 2) -> list[tuple[str, list]]:
    """The maintenance statements that rebuild vocab/vocab_tri (§7.8); used by both harnesses on corpus.json."""
    return [("DELETE FROM vocab", []),
            ("INSERT INTO vocab(term, docs) SELECT term, doc FROM fts_docs_vocab WHERE length(term) >= ? AND doc >= ? "
             "AND term NOT GLOB '*[0-9]*' ORDER BY doc DESC, term", [min_len, min_docs]),
            ("INSERT INTO vocab_tri(vocab_tri) VALUES ('rebuild')", [])]
