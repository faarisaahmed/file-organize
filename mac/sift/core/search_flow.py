"""Search orchestration shared by both engines (docs/SPEC.md §8.2–§8.8, §6.8). Twin: engine/core/search_flow.js
(vectors: search.json, facets.json, home.json, matches.json, gettext.json, fuse.json over tests/vectors/corpus.json).

v2 (docs/V2-PLAN.md §7.3): candidate lists from meaning/photo search fused by RRF (`extra`), zero-result fallback
(per-word correction, then the `closest` tier and `missing` words), names-merge reasons from every fts_names
column, Home kinds/langs/added and saved-search counts.

The database is reached only through a synchronous adapter `db`:
    db.all(sql, params) -> list[dict]
    db.check()          -> raises SiftError('E_SUPERSEDED') when a newer call on the channel exists
`shared` = {"constants", "filetypes", "languages", "labels"} (sift.core.shared.load()).
"""
from __future__ import annotations

import dataclasses
import math
import re
import time
from typing import Any, Optional

from sift.core import categories as _cats
from sift.core import dates as _dates
from sift.core import fuse as _fuse
from sift.core import fuzzy as _fuzzy
from sift.core import lang as _lang
from sift.core import plan as _plan
from sift.core import query_parser as _qp
from sift.core import rank as _rank
from sift.core import segments as _segments
from sift.core import shared as _shared
from sift.core import snippet as _snippet
from sift.core.folders import quoted_in
from sift.errors import E_BAD_REQUEST, E_NOT_FOUND, SiftError

OPEN, CLOSE = "\x02", "\x03"
THUMB_KINDS = ("image", "video", "pdf", "presentation", "design")
TEXT_COLS = ("content", "ocr", "transcript")
STOPWORDS = frozenset("""
about above after again against also among another anything because been before being below between both
cannot could does doing done down during each either else even ever every from further have having here hers
herself himself into itself just least less like made make many more most much must myself never next none
only other ours ourselves over same shall should since some such than that their theirs them themselves then
there these they thing this those though through thus under until upon very want well were what whatever when
where whether which while whom whose will with within without would your yours yourself yourselves okay yeah
""".split())
# Words that say nothing about a file: the closest matches of "dog on a beach" are not the files holding "a".
CLOSEST_SKIP = STOPWORDS | frozenset("""
a an and any are as at be but by can did do for had has he her him his how i if in is it its me my no nor not of
off on or our out own per she so the to too up us was we who why yes yet you
""".split())
SHELVES = (("favorite", "Starred", "is:favorite"), ("screenshot", "Screenshots", "is:screenshot"),
           ("photo", "Photos", "is:photo"), ("scan", "Scans & documents", "is:scan"),
           ("receipt", "Receipts", "is:receipt"), ("recording", "Recordings", "is:recording"),
           ("screen-recording", "Screen recordings", "is:screen-recording"), ("music", "Music", "is:music"),
           ("code", "Code", "type:code"))
DATE_FACETS = (("today", "Today", "date:today"), ("week", "This week", "date:this-week"),
               ("month", "This month", "date:this-month"), ("year", "This year", "date:this-year"))
EXAMPLE_LABELS = {"screenshot_text": "Text in a screenshot", "photo_text": "Text in a photo",
                  "speech": "Said in a recording", "code": "Code", "video_text": "On screen in a video"}
_ALPHA = re.compile(r"^[^\W\d_]+$", re.U)
EXTRA_KINDS = ("meaning", "looks")
NAME_COLS = ("tags", "title", "path")          # fts_names columns after `name`, for names-merge reasons
LONG_TEXT = 100000              # characters: a longer text is highlighted only up to its first match, which is looked
FIRST_CHARS = (6000, 64000)     # for in its first 6,000 characters, then its first 64,000, then all of it
FIRST_SPARE = 1500              # a match this close to where such a part ends may go on after it: look further


def _C(shared: dict, key: str, default: Any = None) -> Any:
    return _shared.C(shared, key, default)


def _all(db: Any, stmt: Optional[tuple]) -> list[dict]:
    if stmt is None:
        return []
    return db.all(stmt[0], stmt[1])


def _group_of(kind: str, shared: dict) -> str:
    for g, info in shared["filetypes"]["groups"].items():
        if kind in info["kinds"]:
            return g
    return "other"


def _clamp(opts: dict, shared: dict) -> tuple[int, int]:
    max_rows = int(_C(shared, "search.maxRows", 1000))
    limit = max(1, min(200, int(opts.get("limit") or _C(shared, "search.pageSize", 50))))
    offset = max(0, int(opts.get("offset") or 0))
    if offset + limit > max_rows:
        limit = max(0, max_rows - offset)
    return limit, offset

# --------------------------------------------------------------------------- names in reasons


def mark_name(name: str, marked: Optional[str]) -> Optional[str]:
    """Re-mark the plain file name with the tokens marked in a doc_text.name highlight (which also contains the
    split pieces): each marked token is marked at its first case-insensitive occurrence in `name`. Falls back to
    the first len(name) characters of the highlight when no token occurs in the name."""
    if not marked or OPEN not in marked:
        return None
    toks = [t for _, t in _segments.marker_offsets(marked) if t]
    low = name.casefold()
    spans: list[tuple[int, int]] = []
    for t in toks:
        i = low.find(t.casefold())
        if i >= 0 and len(t.casefold()) == len(t):
            spans.append((i, i + len(t)))
    if not spans:
        return None
    spans.sort()
    merged: list[list[int]] = []
    for a, b in spans:
        if merged and a <= merged[-1][1]:
            merged[-1][1] = max(merged[-1][1], b)
        else:
            merged.append([a, b])
    out, pos = [], 0
    for a, b in merged:
        out.append(name[pos:a] + OPEN + name[a:b] + CLOSE)
        pos = b
    out.append(name[pos:])
    return "".join(out)


def _names_reason(name: str, nh: dict, tags: list, folder: str, shared: dict) -> Optional[dict]:
    """Reason of a names-merge / names-tier hit from its fts_names (trigram) highlights: the file name, else the first
    of tags, title, path in reasonPriority order. Marked ranges grow to whole tokens ('harb' -> 'Harbour')."""
    m = mark_name(name, nh.get("hl"))
    if m is not None:
        return {"kind": "filename", "snippetHtml": _snippet.escape_marked(_snippet.extend_marks(m)), "col": "name"}
    max_cp = int(_C(shared, "search.snippetMaxChars", 240))
    prio = [c for c in _C(shared, "search.reasonPriority", list(_plan.FTS_COLUMNS)) if c in NAME_COLS]
    for col in prio:
        v = nh.get("hl_" + col)
        if not v or OPEN not in v:
            continue
        marked = _snippet.extend_marks(v)
        html = _snippet.trim_snippet(_snippet.escape_marked(marked), max_cp)
        if col == "tags":
            tok = _snippet._first_marked_token(marked) or ""
            tag = next((t for t in tags if tok and tok.casefold() in t.casefold()), None)
            return {"kind": "tag", "snippetHtml": html, "col": "tags", "tag": tag or tok}
        if col == "title":
            return {"kind": "title", "snippetHtml": html, "col": "title"}
        return {"kind": "folder", "snippetHtml": html, "col": "path", "folder": folder or ""}
    return None

# --------------------------------------------------------------------------- hits


def _hit(row: dict, shared: dict, reason: Optional[dict] = None, more: int = 0, score: float = 0.0) -> dict:
    kind = row["kind"]
    return {
        "id": int(row["id"]), "rootId": int(row["root_id"]), "name": row["name"], "smartTitle": row.get("smart_title"),
        "junkName": bool(row.get("junk_name")), "kind": kind, "group": _group_of(kind, shared), "ext": row.get("ext") or "",
        "lang": row.get("lang"), "folder": row.get("folder") or "", "relPath": row.get("rel_path") or "",
        "size": int(row.get("size") or 0), "date": float(row.get("best_date") or 0.0),
        "mtime": float(row.get("mtime") or 0.0), "duration": row.get("duration"), "width": row.get("width"),
        "height": row.get("height"), "favorite": bool(row.get("favorite")), "status": row.get("status") or "ok",
        "error": row.get("error"), "pendingDeep": bool(row.get("pending_deep")),
        "hasThumb": kind in THUMB_KINDS and not row.get("sensitivity"),
        "reason": reason, "moreReasons": int(more), "score": round(float(score), 6),
    }


def _near_first(marked: str, max_cp: int) -> tuple[str, int]:
    """The part of a whole highlighted text that the reason needs: the first mark and the window around it (all that
    snippet.make_reason looks at), and how many characters of the text come before that part. The text may be a book, and
    make_reason goes through what it gets character by character."""
    i = marked.find(OPEN)
    a = max(0, i - max_cp // 3 - 1)                  # one more than the window: it still sees that the text goes on
    return marked[a:max(i + max_cp + 41, marked.find(CLOSE, i) + 1)], a


def _mark_exprs(pq: Any) -> Optional[dict[str, str]]:
    """{text column: FTS expression of every word or phrase that is marked in it}, or None when that is not simply all of
    them (NEAR, brackets inside brackets): what highlight() marks then depends on the rest of the text."""
    top = pq.tree.children if isinstance(pq.tree, _qp.And) else [pq.tree]
    terms: list = []
    for n in top:
        inner = n.child if isinstance(n, _qp.Not) else n
        kids = inner.children if isinstance(inner, _qp.Or) else [inner]
        if all(isinstance(k, _qp.Term) and k.near is None for k in kids):
            if inner is n:                              # a file with a negated word is not in the result
                terms.extend(kids)
        elif not isinstance(inner, _qp.Filter):
            return None
    out = {}
    for c in TEXT_COLS:
        own = [_term_expr(dataclasses.replace(t, columns=None)) for t in terms if not t.columns or c in t.columns]
        if own and all(own):
            out[c] = " OR ".join(own)
    return out


def _first_marks(db: Any, cq: Any, ids: list[int], col: str, expr: Optional[str], max_cp: int) -> dict[int, str]:
    """{id: highlighted text, whole or its start} of long texts: enough for the reason, which shows the first match."""
    out: dict[int, str] = {}
    rest = list(ids)
    for chars in FIRST_CHARS if expr else ():
        if not rest:
            break
        db.check()
        rows: list[dict] = []
        for sql, params in _plan.plan_first_marks(rest, col, expr, chars):
            rows = db.all(sql, params)
        out.update((int(r["id"]), r["hl"]) for r in rows if r["hl"].find(OPEN) + max_cp + 41 + FIRST_SPARE <= chars)
        rest = [i for i in rest if i not in out]
    if rest:
        db.check()
        out.update((int(r["id"]), r["hl"]) for r in _all(db, _plan.plan_highlight(cq, rest, col)))
    return out


def _decorate(db: Any, cq: Any, ids: list[int], scores: dict, shared: dict, names_hl: bool, pq: Any = None) -> list[dict]:
    if not ids:
        return []
    db.check()
    seg_cols: dict[int, set] = {}
    if cq.match:
        for r in _all(db, _plan.plan_seg_cols(ids)):
            seg_cols.setdefault(int(r["file_id"]), set()).add(r["col"])
        db.check()
    exprs = _mark_exprs(pq) if pq is not None and cq.match else None
    rows = {int(r["id"]): r for r in _all(db, _plan.plan_decorate(cq, ids, seg_cols, shared, LONG_TEXT if exprs else 0))}
    missing = [i for i in ids if i not in rows]
    plain: dict[int, dict] = {}
    if missing:
        db.check()
        plain = {int(r["id"]): r for r in _all(db, _plan.plan_files(missing))}
    db.check()
    tags: dict[int, list[str]] = {}
    for r in _all(db, _plan.plan_tags(ids)):
        tags.setdefault(int(r["file_id"]), []).append(r["name"])
    # what the reasons are made of: the marked columns, and the place of the first mark of a text with segments
    max_cp = int(_C(shared, "search.snippetMaxChars", 240))
    srows: dict[int, dict] = {}
    texts: dict[str, dict[int, str]] = {}            # column -> {id: highlighted text}, for texts with segments
    at: list[tuple[int, str, int]] = []
    sym_ids: list[int] = []
    for i, r in rows.items():
        hl: dict[str, str] = {}
        full: set = set()
        for c in _plan.FTS_COLUMNS:
            v = r.get("full_" + c) if c in TEXT_COLS else None
            if v is not None and OPEN in v:
                hl[c] = v
                full.add(c)
                continue
            v = r.get("hl_" + c)
            if v and OPEN in v:
                hl[c] = v
        if "name" in hl:
            m = mark_name(r["name"], hl["name"])
            if m is not None:
                hl["name"] = m
            else:
                del hl["name"]
        srows[i] = srow = {"id": i, "kind": r["kind"], "ext": r.get("ext"), "cats": r.get("cats"), "folder": r.get("folder"),
                           "rel_path": r.get("rel_path"), "tags": tags.get(i, []), "hl": hl, "full": full, "segments": {}}
        col = next(iter(_snippet.marked_cols(srow, shared)), None)       # the column make_reason will take
        if col in full:
            texts.setdefault(col, {})[i] = hl[col]
        elif col == "symbols":
            sym_ids.append(i)
    cut: dict[int, tuple[int, int]] = {}             # id -> (characters before the kept part, lines before it)
    for col, own in texts.items():
        long = [i for i, v in own.items() if v == OPEN]
        if long:
            own.update(_first_marks(db, cq, long, col, exprs.get(col), max_cp))
        for i, v in own.items():
            srows[i]["hl"][col], a = _near_first(v, max_cp)
            code = col == "content" and rows[i]["kind"] == "code"        # located by its line, not by a segment
            cut[i] = (a, v.count("\n", 0, a) if code else 0)
            if not code:
                at.append((i, col, v.find(OPEN)))
    if at:
        db.check()
        for s in _all(db, _plan.plan_segments_at(at)):
            i = int(s["file_id"])
            srows[i]["segments"][s["col"]] = [dict(s, char_start=int(s["char_start"]) - cut[i][0])]
    if sym_ids:
        db.check()
        for s in _all(db, _plan.plan_segments(sorted(sym_ids), ["symbol"])):
            srows[int(s["file_id"])]["segments"].setdefault("symbol", []).append(s)
    nhl: dict[int, dict] = {}
    want_names = [i for i in ids if i not in rows] if not names_hl else list(ids)
    if cq.names_match and want_names:
        db.check()
        nhl = {int(r["id"]): r for r in _all(db, _plan.plan_names_hl(cq, want_names))}
    out = []
    for i in ids:
        if i in rows:
            r = rows[i]
            reason = _snippet.make_reason(srows[i], cq, shared)
            if reason is not None and i in cut and "line" in reason:
                reason["line"] += cut[i][1]
            more = _snippet.more_reasons(srows[i], shared)
            if reason is None and i in nhl:
                reason = _names_reason(r["name"], nhl[i], tags.get(i, []), r.get("folder") or "", shared)
            out.append(_hit(r, shared, reason, more, scores.get(i, 0.0)))
        elif i in plain:
            r = plain[i]
            reason = (_names_reason(r["name"], nhl[i], tags.get(i, []), r.get("folder") or "", shared)
                      if i in nhl else None)
            out.append(_hit(r, shared, reason, 0, scores.get(i, 0.0)))
    return out


def _pending(db: Any) -> dict:
    out = {"text": 0, "ocr": 0, "speech": 0, "video": 0}
    for r in _all(db, _plan.plan_pending()):
        if r["stage"] in out:
            out[r["stage"]] = int(r["n"])
    return out

# --------------------------------------------------------------------------- core execution


def _execute(db: Any, cq: Any, opts: dict, now: float, shared: dict, full: bool = False) -> dict:
    """One strict run. full=True (fusion / closest): a ranked relevance result returns its whole rescored list (the
    top max(rescoreTopN, offset + limit), names-merge files appended whatever the offset) instead of one page, with
    "full": True; run_search pages it."""
    limit, offset = _clamp(opts, shared)
    typing = opts.get("mode") == "typing"
    sort = opts.get("sort") or "relevance"
    if (typing and cq.names_prefix) or (not cq.match and (cq.names_match or cq.names_prefix)):
        # the page and the total come from one pass over the names; without a row nothing says the total
        rows = _all(db, _plan.plan_names(cq, {"limit": limit, "offset": offset, "sort": sort, "total": True})) if limit else []
        total = int(rows[0]["n"]) if rows else 0
        if not rows and (offset or not limit):
            db.check()
            total = int(_all(db, _plan.plan_names(cq, {"count": True}))[0]["n"])
        return {"tier": "names", "total": total, "ids": [int(r["id"]) for r in rows], "scores": {}, "names_hl": True, "full": False}
    total = int(_all(db, _plan.plan_count(cq))[0]["n"])
    db.check()
    if limit == 0:
        return {"tier": _plan.tier_for(total, shared), "total": total, "ids": [], "scores": {},
                "names_hl": False, "full": False}
    sql, params, tier = _plan.plan_page(cq, total, {"limit": limit, "offset": offset, "sort": sort}, shared)
    rows = db.all(sql, params) if total else []
    scores: dict[int, float] = {}
    is_full = False
    if cq.match and tier == "ranked" and sort not in _plan.ORDERS:
        ranked = _rank.rescore(rows, cq, now, shared)
        page = ranked if full else ranked[offset:offset + limit]
        is_full = full
        ids = [int(r["id"]) for r in page]
        scores = {int(r["id"]): r["score"] for r in page}
        if cq.names_match and (offset == 0 or full):
            db.check()
            nm = _C(shared, "search.namesMerge", {"limit": 20, "scoreFactor": 0.9})
            got = _all(db, _plan.plan_names(cq, {"limit": int(nm["limit"]), "offset": 0}))
            have = set(ids)
            low = min(scores.values()) if scores else 1.0
            extra = [int(r["id"]) for r in got if int(r["id"]) not in have]
            for i in extra:
                ids.append(i)
                scores[i] = round(low * float(nm["scoreFactor"]), 6)
            total += len(extra)
    else:
        ids = [int(r["id"]) for r in rows]
    return {"tier": tier, "total": total, "ids": ids, "scores": scores, "names_hl": False, "full": is_full}


def _fuzzy_terms(cq: Any, shared: dict) -> list[str]:
    min_letters = int(_C(shared, "search.fuzzy.minLetters", 4))
    out = []
    for t in getattr(cq, "fuzzy_terms", None) or []:   # positive plain terms: not phrase, not prefix (§8.3 step 1)
        if len(t) >= min_letters and _ALPHA.match(t) and " " not in t:
            out.append(t)
    return out


def _stems(db: Any, terms: list[str]) -> list[Optional[str]]:
    rows: list[dict] = []
    for sql, params in _fuzzy.stem_sql(terms):
        rows = db.all(sql, params)
    out: list[Optional[str]] = [None] * len(terms)
    for r in rows:
        d = int(r["doc"])
        if 0 <= d < len(terms) and out[d] is None:
            out[d] = r["term"]
    return out


def _replace_word(q: str, word: str, repl: str) -> str:
    rx = re.compile(r"(?<![\w])" + re.escape(word) + r"(?![\w])", re.I | re.U)
    return rx.sub(lambda _m: repl, q, count=1)


def _surface(db: Any, stem: str) -> Optional[str]:
    rows = _all(db, _fuzzy.surface_sql(stem))
    return _fuzzy.surface_of(rows[0]["s"]) if rows else None


def _prefix_correction(db: Any, word: str, tries: int = 3) -> Optional[str]:
    """v2: the surface word of a vocab stem that is a prefix of `word`, when it is within the edit distance of `word`
    ('timetabel' -> 'timetable' through the stem 'timet'). Longest stems first, at most `tries` surfaces read."""
    stmt = _fuzzy.prefix_stems_sql(word)
    if stmt is None:
        return None
    db.check()
    for term in _fuzzy.prefix_order(_all(db, stmt))[:tries]:
        db.check()
        surf = _surface(db, term)
        if _fuzzy.surface_close(word, surf):
            return surf
    return None


def _correct(db: Any, q: str, cq: Any, total: int, shared: dict) -> tuple[Optional[str], Optional[str]]:
    """-> (corrected query or None, didYouMean or None). With no result, each unknown word is corrected on its own
    (v2: a word with no close vocab term stays as typed instead of cancelling the whole correction)."""
    F = _C(shared, "search.fuzzy", {})
    terms = _fuzzy_terms(cq, shared)
    if not terms:
        return None, None
    max_c = int(F.get("maxCandidates", 200))
    if total < int(F.get("minResultsBeforeCorrect", 1)):
        unknown = []
        for t in terms:
            db.check()
            if not _all(db, _fuzzy.known_sql(t)):
                unknown.append(t)
        if not unknown:
            return None, None
        db.check()
        stems = _stems(db, unknown)
        new_q = q
        for t, st in zip(unknown, stems):
            word = None
            if st:
                c = _fuzzy.candidates_sql(st, max_c)
                db.check()
                picked = _fuzzy.pick(st, _all(db, c)) if c else None
                if picked:
                    db.check()
                    word = _surface(db, picked)
            if not word:
                word = _prefix_correction(db, t)
            if word:
                new_q = _replace_word(new_q, t, word)
        return (new_q if new_q != q else None), None
    if 0 < total < int(F.get("didYouMeanBelow", 3)):
        db.check()
        stems = _stems(db, terms)
        new_q, changed = q, False
        ratio = float(F.get("didYouMeanRatio", 10))
        for t, st in zip(terms, stems):
            if not st:
                continue
            own_rows = _all(db, _fuzzy.doc_count_sql(st))
            own = int(own_rows[0]["docs"]) if own_rows else 0
            c = _fuzzy.candidates_sql(st, max_c)
            db.check()
            rows = _all(db, c) if c else []
            picked = _fuzzy.pick(st, rows)
            if not picked:
                continue
            docs = next((int(r["docs"]) for r in rows if r["term"] == picked), 0)
            if docs >= ratio * own and docs > 0:
                word = _surface(db, picked)
                if word and word.casefold() != t.casefold():
                    new_q = _replace_word(new_q, t, word)
                    changed = True
        return None, (new_q if changed else None)
    return None, None

# --------------------------------------------------------------------------- zero results: closest + missing


def _top_terms(pq: Any) -> list:
    """The positive top-level free-text terms of a parsed query (plain words, phrases, prefixes, field-scoped)."""
    tree = pq.tree
    if tree is None:
        return []
    top = tree.children if isinstance(tree, _qp.And) else [tree]
    return [c for c in top if isinstance(c, _qp.Term)]


def _telling_terms(terms: list) -> list:
    """The terms closest matches go by: plain function words ("a", "on", "with") are left out, unless nothing else is
    there. Quoted, prefix and field-scoped words always count."""
    out = [t for t in terms if t.phrase or t.prefix or t.columns is not None or t.text.casefold() not in CLOSEST_SKIP]
    return out or terms


def _term_expr(t: Any) -> Optional[str]:
    return _qp.compile_query(_qp.ParsedQuery(t, [], [], [t], has_missing=True, q="")).match


def _missing(db: Any, terms: list) -> list[str]:
    """Texts of the telling terms no file holds (any column, any status), once each (case-insensitive), in query order."""
    terms = _telling_terms(terms)
    out: list[str] = []
    seen: set[str] = set()
    for t in terms:
        k = t.text.casefold()
        if k in seen:
            continue
        seen.add(k)
        expr = _term_expr(t)
        if not expr:
            continue
        db.check()
        if not _all(db, _plan.plan_term_known(expr)):
            out.append(t.text)
    return out


def _closest(db: Any, pq: Any, opts: dict, now: float, sh: dict) -> tuple[list[str], Optional[Any], Optional[dict]]:
    """-> (missing words, closest compiled query or None, its full execution or None). The closest query is the
    same query with its telling top-level words OR-ed (filters, negations and scopes kept), best first, at most
    search.closestMax files."""
    terms = _top_terms(pq)
    if not terms:
        return [], None, None
    missing = _missing(db, terms)
    telling = _telling_terms(terms)
    if len(terms) < 2 or len(missing) >= len({t.text.casefold() for t in telling}):
        return missing, None, None
    tree = pq.tree
    top = tree.children if isinstance(tree, _qp.And) else [tree]
    rest = [c for c in top if not any(c is t for t in terms)]
    # closest matches look at what files are called and hold, not at the folders they sit in (a folder word would
    # match every file inside it and flood the list): unscoped words skip the path column
    cols = tuple(c for c in _plan.FTS_COLUMNS if c != "path")
    ors = [dataclasses.replace(t, columns=cols) if t.columns is None else t for t in telling]
    kids = [_qp.Or(ors) if len(ors) > 1 else ors[0]] + rest
    new_tree = _qp.And(kids) if len(kids) > 1 else kids[0]
    pq2 = _qp.ParsedQuery(new_tree, list(pq.warnings), pq.chips, list(pq.terms), short=list(pq.short),
                          has_missing=pq.has_missing, q=pq.q)
    cq2 = _qp.compile_query(pq2)
    cap = int(_C(sh, "search.closestMax", 50))
    db.check()
    ex = _execute(db, cq2, {**opts, "sort": "relevance", "offset": 0, "limit": cap}, now, sh, full=True)
    if ex["total"] <= 0 or not ex["ids"]:
        return missing, None, None
    ids = ex["ids"][:cap]
    skipped = {t.text.casefold() for t in terms if not any(t is x for x in telling)}
    return missing, cq2, {"tier": "closest", "pq": pq2, "skipped": skipped, "total": len(ids), "ids": ids,
                          "scores": {i: ex["scores"].get(i, 0.0) for i in ids}, "names_hl": False, "full": True}

# --------------------------------------------------------------------------- fusion with meaning / photo search


def _extra_lists(extra: Any) -> list[tuple[str, list[dict]]]:
    """Normalise `extra` = {lists: [{kind, items: [{id, score, col?, charStart?, charEnd?}]}]}: known kinds only,
    integer ids, items best first (score desc, then id), one item per id (its best)."""
    out: list[tuple[str, list[dict]]] = []
    if not isinstance(extra, dict):
        return out
    for lst in extra.get("lists") or []:
        if not isinstance(lst, dict) or lst.get("kind") not in EXTRA_KINDS:
            continue
        items = []
        for it in lst.get("items") or []:
            if not isinstance(it, dict):
                continue
            i, sc = it.get("id"), it.get("score")
            if not isinstance(i, int) or isinstance(i, bool):
                continue
            sc = float(sc) if isinstance(sc, (int, float)) and not isinstance(sc, bool) and math.isfinite(sc) else 0.0
            items.append(dict(it, id=i, score=sc))
        items.sort(key=lambda x: (-x["score"], x["id"]))
        seen: set[int] = set()
        uniq = []
        for it in items:
            if it["id"] not in seen:
                seen.add(it["id"])
                uniq.append(it)
        if uniq:
            out.append((lst["kind"], uniq))
    return out


def _int_or_none(v: Any) -> Optional[int]:
    return v if isinstance(v, int) and not isinstance(v, bool) else None


def _meaning_reason(item: dict, text: Optional[str], name: str, max_cp: int) -> dict:
    col = item.get("col") if isinstance(item.get("col"), str) and item.get("col") else "content"
    cs, ce = _int_or_none(item.get("charStart")), _int_or_none(item.get("charEnd"))
    text = text or ""
    piece = text[cs:ce] if cs is not None and ce is not None and 0 <= cs < ce <= len(text) else text
    piece = re.sub(r"\s+", " ", _snippet.strip_markers(piece)).strip() or name
    r = {"kind": "meaning", "snippetHtml": _snippet.trim_snippet(_snippet.escape_marked(piece), max_cp), "col": col}
    if cs is not None:
        r["charStart"] = cs
    return r


def _looks_reason(cq: Any, q: str, max_cp: int) -> dict:
    text = " ".join(cq.terms) or q
    return {"kind": "looks", "snippetHtml": _snippet.trim_snippet(_snippet.escape_marked(_snippet.strip_markers(text)),
                                                                   max_cp), "col": "image"}


def _fuse_lists(db: Any, cq: Any, ex: dict, lists: list, sh: dict) -> Optional[dict]:
    """RRF of the lexical window with the extra lists. -> {ids (whole fused order), scores, extra_only (set),
    in_lists ({id: [items, one per list holding it]}), added (extra-only count)} or None when nothing survives."""
    k = _C(sh, "search.rrfK", 60)
    window_n = int(_C(sh, "search.fuseWindow", 200))
    top_n = int(_C(sh, "search.extraTop", 50))
    all_ids = sorted({it["id"] for _, items in lists for it in items})
    db.check()
    allowed = {int(r["id"]) for r in _all(db, _plan.filter_ids(cq, all_ids))}
    kept = [(kind, [it for it in items if it["id"] in allowed][:top_n]) for kind, items in lists]
    kept = [(kind, items) for kind, items in kept if items]
    if not kept:
        return None
    lex = list(ex["ids"])
    window = lex[:window_n]
    fused = _fuse.rrf([window] + [[it["id"] for it in items] for _, items in kept], k)
    order = [f["id"] for f in fused]
    if ex["tier"] == "ranked" and window:            # the strongest keyword match stays first
        order.remove(window[0])
        order.insert(0, window[0])
    scores = {f["id"]: round(f["score"], 6) for f in fused}
    in_order = set(order)
    lex_set = set(lex)
    tail = [i for i in lex[window_n:] if i not in in_order]
    for n, i in enumerate(lex, 1):
        if i not in scores:
            scores[i] = round(1.0 / (float(k) + n), 6)
    extra_only = [i for i in order if i not in lex_set]
    if extra_only and ex["tier"] == "ranked" and cq.match:
        db.check()
        late = {int(r["id"]) for r in _all(db, _plan.filter_ids(cq, extra_only, True))}
        extra_only = [i for i in extra_only if i not in late]
    in_lists: dict[int, list] = {}
    for kind, items in kept:
        for it in items:
            in_lists.setdefault(it["id"], []).append((kind, it))
    return {"ids": order + tail, "scores": scores, "extra_only": set(extra_only), "in_lists": in_lists,
            "added": len(extra_only), "closest": ex["tier"] == "closest"}


def _looks_instead(h: dict, lists: list, fz: dict) -> bool:
    """A closest match holds only some of the words: for a photo that also looks like the whole query, that says more
    than a stray word in its text or one of its labels. A word in its name, title or tags stays the reason."""
    return (fz["closest"] and any(kind == "looks" for kind, _ in lists)
            and (not h["reason"] or h["reason"]["kind"] == "label" or h["reason"].get("col") in TEXT_COLS))


def _apply_extra_reasons(db: Any, hits: list[dict], fz: dict, cq: Any, q: str, sh: dict) -> None:
    max_cp = int(_C(sh, "search.snippetMaxChars", 240))
    need: dict[str, list[int]] = {}
    for h in hits:
        if h["id"] in fz["extra_only"]:
            kind, it = fz["in_lists"][h["id"]][0]
            if kind == "meaning":
                col = it.get("col") if isinstance(it.get("col"), str) and it.get("col") else "content"
                need.setdefault(col, []).append(h["id"])
    texts: dict[tuple[str, int], str] = {}
    for col in sorted(need):
        stmt = _plan.plan_doc_text(sorted(need[col]), col)
        if stmt is None:
            continue
        db.check()
        for r in _all(db, stmt):
            texts[(col, int(r["file_id"]))] = r["t"] or ""
    for h in hits:
        lists = fz["in_lists"].get(h["id"])
        if not lists:
            continue
        if h["id"] in fz["extra_only"]:
            kind, it = lists[0]
            if kind == "meaning":
                col = it.get("col") if isinstance(it.get("col"), str) and it.get("col") else "content"
                h["reason"] = _meaning_reason(it, texts.get((col, h["id"])), h["name"], max_cp)
            else:
                h["reason"] = _looks_reason(cq, q, max_cp)
            h["moreReasons"] = len(lists) - 1
        elif _looks_instead(h, lists, fz):
            h["moreReasons"] = int(h["moreReasons"]) + len(lists) - (0 if h["reason"] else 1)
            h["reason"] = _looks_reason(cq, q, max_cp)
        else:
            h["moreReasons"] = int(h["moreReasons"]) + len(lists)


def run_search(db: Any, q: str, opts: Optional[dict], now: float, shared: Optional[dict] = None,
               extra: Optional[dict] = None) -> dict:
    """opts: {mode, sort: relevance|newest|largest|name, offset, limit, noCorrect, home, noClosest}. extra (v2): candidate lists of the meaning /
    photo providers, fused for sort relevance when the tier is ranked or the strict total is 0."""
    sh = _shared.get(shared)
    opts = dict(opts or {})
    t0 = time.perf_counter()
    typing = opts.get("mode") == "typing"
    home = opts.get("home")
    sort = opts.get("sort") or "relevance"
    q = q or ""

    def parse_(text: str):
        return _qp.parse(text, now=now, home=home, prefix_last=typing, shared=sh)

    lists = _extra_lists(extra) if sort == "relevance" else []
    want_full = bool(lists)
    pq = parse_(q)
    cq = _qp.compile_query(pq)
    ex = _execute(db, cq, opts, now, sh, full=want_full)
    corrected = did = None
    if cq.match and ex["tier"] != "names" and not opts.get("noCorrect"):
        db.check()
        corrected, did = _correct(db, q, cq, ex["total"], sh)
        if corrected:
            pq2 = parse_(corrected)
            cq2 = _qp.compile_query(pq2)
            db.check()
            ex2 = _execute(db, cq2, opts, now, sh, full=want_full)
            if ex2["total"] > 0:
                pq, cq, ex = pq2, cq2, ex2
            else:
                corrected = None
    missing: list[str] = []
    if ex["total"] == 0 and cq.match and ex["tier"] != "names":
        # still nothing: the words of the query as typed, OR-ed (closest), and the words no file holds (missing)
        if opts.get("noClosest"):
            missing = _missing(db, _top_terms(pq))
        else:
            missing, ccq, cex = _closest(db, pq, opts, now, sh)
            if cex is not None:
                pq, cq, ex = cex["pq"], ccq, cex
    limit, offset = _clamp(opts, sh)
    fz = _fuse_lists(db, cq, ex, lists, sh) if lists and ex.get("full") else None
    if fz is not None:
        page = fz["ids"][offset:offset + limit]
        hits = _decorate(db, cq, page, fz["scores"], sh, False, pq)
        _apply_extra_reasons(db, hits, fz, cq, q, sh)
        total = ex["total"] + fz["added"]
    else:
        ids = ex["ids"][offset:offset + limit] if ex.get("full") else ex["ids"]
        hits = _decorate(db, cq, ids, ex["scores"], sh, ex["names_hl"], pq)
        total = ex["total"]
    db.check()
    pending = _pending(db)
    return {"q": q, "total": total, "tier": ex["tier"], "hits": hits, "offset": offset, "limit": limit,
            "chips": [dict(c) for c in cq.chips], "scope": cq.scope, "warnings": list(cq.warnings),
            "terms": [t for t in cq.terms if t.casefold() not in ex.get("skipped", ())],
            "corrected": corrected, "didYouMean": did, "pending": pending,
            "missing": missing, "tookMs": round((time.perf_counter() - t0) * 1000.0, 1)}

# --------------------------------------------------------------------------- facets


def _strip_span(q: str, span: list) -> str:
    out = q[:span[0]] + " " + q[span[1]:]
    return re.sub(r"\s+", " ", out).strip()


def _count(db: Any, cq: Any) -> int:
    return int(_all(db, _plan.plan_count(cq))[0]["n"])


def _folder_raw(folder: str) -> tuple[str, str]:
    parts = [p for p in folder.split("/") if p]
    if not parts:
        return "/", 'in:"/"'
    last = parts[-1]
    tail = "/".join(parts[-2:]) if len(parts) >= 2 else last
    return last, quoted_in(tail)


def run_facets(db: Any, q: str, now: float, shared: Optional[dict] = None, opts: Optional[dict] = None) -> dict:
    sh = _shared.get(shared)
    opts = opts or {}
    cq = _qp.build(q or "", now=now, home=opts.get("home"), shared=sh)
    total = _count(db, cq)
    kinds_only = total > int(_C(sh, "search.rankCap", 20000))
    res: dict[str, Any] = {"total": total, "kinds": [], "dates": [], "folders": [], "langs": [], "tags": [],
                           "cats": [], "withoutChip": []}
    groups = sh["filetypes"]["groups"]
    order = list(groups)
    for name, sql, params in _plan.plan_facets(cq, now, sh, kinds_only=kinds_only):
        db.check()
        got: dict[str, list[dict]] = {}
        for r in db.all(sql, params):
            got.setdefault(r["facet"] if name == "all" else name, []).append(r)
        agg: dict[str, int] = {}
        for r in got.get("kinds", []):
            g = _group_of(r["value"], sh)
            agg[g] = agg.get(g, 0) + int(r["n"])
        res["kinds"] = [{"value": g, "label": groups[g]["label"], "count": n, "raw": "type:" + g}
                        for g, n in sorted(agg.items(), key=lambda kv: (-kv[1], order.index(kv[0])))]
        dates = {r["value"]: int(r["n"]) for r in got.get("dates", [])}
        for key, label, raw in DATE_FACETS:
            if dates.get(key):
                res["dates"].append({"value": key, "label": label, "count": dates[key], "raw": raw})
        if dates.get("older"):
            year = _dates.ymd(_dates.bucket_starts(now)["year"])[:4]
            res["dates"].append({"value": "older", "label": "Older", "count": dates["older"], "raw": "before:" + year})
        for r in got.get("folders", []):
            label, raw = _folder_raw(r["value"])
            res["folders"].append({"value": r["value"], "label": label, "count": int(r["n"]), "raw": raw})
        res["langs"] = [{"value": r["value"], "label": _lang.display_name(r["value"], sh) or r["value"],
                         "count": int(r["n"]), "raw": "lang:" + r["value"]} for r in got.get("langs", [])]
        res["tags"] = [{"value": r["value"], "label": r["value"], "count": int(r["n"]),
                        "raw": 'tag:"' + r["value"] + '"'} for r in got.get("tags", [])]
        for cat in _cats.CAT_ORDER:
            n = sum(int(r["n"]) for r in got.get("cats", []) if int(r["value"]) & _cats.BITS[cat])
            if n:
                res["cats"].append({"value": cat, "label": _qp.CATEGORY_LABELS[cat], "count": n, "raw": "is:" + cat})
    for chip in cq.chips:
        db.check()
        q2 = _strip_span(q, chip["span"])
        cq2 = _qp.build(q2, now=now, home=opts.get("home"), shared=sh)
        res["withoutChip"].append({"raw": chip["raw"], "count": _count(db, cq2)})
    return res

# --------------------------------------------------------------------------- home


def _example_words(text: str) -> Optional[str]:
    for line in (text or "")[:2000].split("\n"):      # two words of one line: across lines they make no phrase
        words = line.split()
        for a, b in zip(words, words[1:]):
            if (_ALPHA.match(a) and _ALPHA.match(b) and len(a) >= 4 and len(b) >= 4
                    and a.casefold() not in STOPWORDS and b.casefold() not in STOPWORDS):
                return f"{a} {b}"
    return None


def _example_symbol(symbols: str) -> Optional[str]:
    for w in (symbols or "").split():
        if sum(1 for ch in w if ch.isalpha()) >= 6 and re.fullmatch(r"[A-Za-z_][A-Za-z0-9_]*", w):
            return w
    return None


def _examples(db: Any, now: float, sh: dict) -> list[dict]:
    max_n = int(_C(sh, "home.examplesMax", 4))
    scan = int(_C(sh, "home.examplesScanFiles", 20))
    specs = (("image_ocr", "ocr", "f.kind = 'image'"), ("speech", "transcript", "1 = 1"),
             ("code", "symbols", "f.kind = 'code'"), ("video_text", "ocr", "f.kind = 'video'"))
    out: list[dict] = []
    for kind, col, cond in specs:
        if len(out) >= max_n:
            break
        db.check()
        rows = db.all(f"SELECT f.id, f.cats, d.{col} AS txt FROM files f JOIN doc_text d ON d.file_id = f.id "
                      f"WHERE {cond} AND d.{col} <> '' AND f.status = 'ok' ORDER BY f.best_date DESC, f.id DESC "
                      f"LIMIT ?", [scan])
        for r in rows:
            if kind == "code":
                sym = _example_symbol(r["txt"])
                query = sym
            else:
                pair = _example_words(r["txt"])
                query = f'"{pair}"' if pair else None
            if not query:
                continue
            res = run_search(db, query, {"limit": 5, "noCorrect": True, "noClosest": True}, now, sh)
            if any(h["id"] == int(r["id"]) for h in res["hits"][:5]):
                k = kind
                if kind == "image_ocr":
                    k = "screenshot_text" if int(r["cats"] or 0) & 1 else "photo_text"
                out.append({"kind": k, "label": EXAMPLE_LABELS[k], "query": query})
                break
    return out[:max_n]


def _is_num(v: Any) -> bool:
    return isinstance(v, (int, float)) and not isinstance(v, bool) and math.isfinite(v)


def _saved(db: Any, now: float, sh: dict, settings: dict, home: Optional[str] = None) -> list[dict]:
    """Pinned saved searches; the first home.savedCountMax carry count (files the query finds) and newCount (of those,
    files first seen after settings['saved.seenAt'][id], else after the saved search was made); the rest 0."""
    seen = settings.get("saved.seenAt")
    seen = seen if isinstance(seen, dict) else {}
    cap = int(_C(sh, "home.savedCountMax", 12))
    out = []
    for n, s in enumerate(db.all("SELECT id, name, query, created_at FROM saved_searches WHERE pinned = 1 "
                                 "ORDER BY created_at, id", [])):
        item = {"id": int(s["id"]), "name": s["name"], "query": s["query"], "count": 0, "newCount": 0}
        if n < cap:
            cq = _qp.build(s["query"] or "", now=now, home=home, shared=sh)
            db.check()
            item["count"] = int(_all(db, _plan.plan_count(cq))[0]["n"])
            since = seen.get(str(item["id"]))
            if not _is_num(since):
                since = float(s["created_at"]) if _is_num(s["created_at"]) else 0.0
            if item["count"]:
                db.check()
                item["newCount"] = int(_all(db, _plan.plan_count_after(cq, since))[0]["n"])
        out.append(item)
    return out


def _home_v2(db: Any, sh: dict, live: str) -> tuple[list, list, list]:
    """Home kinds (live files per filetypes group, group order, no zero counts), langs (top home.langsMax) and added
    (top home.addedMax live files by first_seen, newest first)."""
    groups = sh["filetypes"]["groups"]
    db.check()
    agg: dict[str, int] = {}
    for r in db.all(f"SELECT f.kind AS kind, count(*) AS n FROM files f WHERE {live} GROUP BY f.kind", []):
        g = _group_of(r["kind"], sh)
        agg[g] = agg.get(g, 0) + int(r["n"])
    kinds = [{"value": g, "label": groups[g]["label"], "count": agg[g], "raw": "type:" + g} for g in groups if agg.get(g)]
    db.check()
    langs = [{"value": x["lang"], "label": _lang.display_name(x["lang"], sh) or x["lang"], "count": int(x["n"]),
              "raw": "lang:" + x["lang"]} for x in db.all(
        f"SELECT f.lang AS lang, count(*) AS n FROM files f WHERE {live} AND f.lang IS NOT NULL GROUP BY f.lang "
        f"ORDER BY n DESC, f.lang LIMIT ?", [int(_C(sh, "home.langsMax", 12))])]
    db.check()
    ids = [int(r["id"]) for r in db.all(f"SELECT f.id FROM files f WHERE {live} ORDER BY f.first_seen DESC, f.id DESC "
                                        f"LIMIT ?", [int(_C(sh, "home.addedMax", 12))])]
    added = []
    if ids:
        db.check()
        rows = {int(r["id"]): r for r in _all(db, _plan.plan_files(ids))}
        added = [_hit(rows[i], sh) for i in ids if i in rows]
    return kinds, langs, added


def run_home(db: Any, now: float, shared: Optional[dict] = None, settings: Optional[dict] = None,
             home: Optional[str] = None) -> dict:
    """`home`: the home folder for `in:~/…` in saved searches (their counts must match what search() finds)."""
    sh = _shared.get(shared)
    settings = settings or {}
    n_recent = int(_C(sh, "home.recentCount", 8))
    ids = [int(r["id"]) for r in db.all("SELECT f.id FROM files f WHERE f.status IN ('ok', 'offline') "
                                        "ORDER BY f.best_date DESC, f.id DESC LIMIT ?", [n_recent])]
    recent = []
    if ids:
        db.check()
        rows = {int(r["id"]): r for r in _all(db, _plan.plan_files(ids))}
        recent = [_hit(rows[i], sh) for i in ids if i in rows]
    db.check()
    live = "f.status IN ('ok', 'offline')"
    bits = ", ".join(f"coalesce(sum((f.cats & {_cats.BITS[c]}) <> 0), 0) AS \"{c}\"" for c in _cats.CAT_ORDER)
    code_kinds = sh["filetypes"]["groups"]["code"]["kinds"]
    r = db.all(f"SELECT coalesce(sum(f.favorite = 1), 0) AS favorite, {bits}, "
               f"coalesce(sum(f.kind IN ({', '.join('?' * len(code_kinds))})), 0) AS code, "
               f"coalesce(sum(f.junk_name = 1), 0) AS unnamed FROM files f WHERE {live}", list(code_kinds))[0]
    shelves = []
    for sid, label, query in SHELVES:
        n = int(r.get(sid) or 0)
        if not n:
            continue
        item: dict[str, Any] = {"id": sid, "label": label, "query": query, "count": n}
        if sid == "code":
            db.check()
            langs = db.all(f"SELECT f.lang AS lang, count(*) AS n FROM files f WHERE {live} AND f.lang IS NOT NULL "
                           f"AND f.kind IN ({', '.join('?' * len(code_kinds))}) GROUP BY f.lang "
                           f"ORDER BY n DESC, f.lang LIMIT 3", list(code_kinds))
            item["sub"] = [{"label": _lang.display_name(x["lang"], sh) or x["lang"], "query": "lang:" + x["lang"],
                            "count": int(x["n"])} for x in langs]
        shelves.append(item)
    db.check()
    tags = [{"name": t["name"], "count": int(t["n"]), "query": 'tag:"' + t["name"] + '"'} for t in db.all(
        "SELECT t.name AS name, count(*) AS n FROM tags t JOIN file_tags ft ON ft.tag_id = t.id "
        "JOIN files f ON f.id = ft.file_id WHERE f.status IN ('ok', 'offline') GROUP BY t.id "
        "ORDER BY n DESC, t.name COLLATE NOCASE LIMIT ?", [int(_C(sh, "home.tagsShown", 5))])]
    db.check()
    saved = _saved(db, now, sh, settings, home)
    db.check()
    dsql, dparams = _qp.IS_SQL["duplicate"], []
    d = db.all(f"SELECT count(*) AS n, count(DISTINCT f.content_hash) AS g, coalesce(sum(f.size), 0) AS b, "
               f"coalesce((SELECT sum(mx) FROM (SELECT max(size) AS mx FROM files f WHERE {dsql} AND f.status = 'ok' "
               f"GROUP BY content_hash)), 0) AS keep FROM files f WHERE {dsql} AND f.status = 'ok'", dparams)[0]
    dup_files = int(d["n"]) - int(d["g"])
    dup_bytes = int(d["b"]) - int(d["keep"])
    examples = [] if settings.get("home.examplesDismissed") else _examples(db, now, sh)
    kinds, langs, added = _home_v2(db, sh, live)
    return {"recent": recent, "examples": examples, "shelves": shelves, "tags": tags, "saved": saved,
            "duplicates": {"files": max(0, dup_files), "bytes": max(0, dup_bytes), "query": "is:duplicate"},
            "unnamed": {"files": int(r.get("unnamed") or 0), "query": "is:unnamed"},
            "kinds": kinds, "langs": langs, "added": added}

# --------------------------------------------------------------------------- matches / getText


def _window_at(marked: str, raw_index: int, max_cp: int) -> str:
    start = max(0, raw_index - max_cp // 3)
    end = min(len(marked), start + max_cp + 40)
    piece = marked[start:end]
    before = marked[:start]
    if before.rfind(OPEN) > before.rfind(CLOSE):
        piece = OPEN + piece
    return ("\u2026" if start > 0 else "") + piece


def run_matches(db: Any, id: int, q: str, limit: int = 5, now: float = 0.0, shared: Optional[dict] = None,
                home: Optional[str] = None) -> list[dict]:
    sh = _shared.get(shared)
    cq = _qp.build(q or "", now=now, home=home, shared=sh)
    if not cq.match:
        return []
    cols = _plan.FTS_COLUMNS
    sel = ", ".join(f"highlight(fts_docs, {i}, char(2), char(3)) AS h_{c}" for i, c in enumerate(cols))
    rows = db.all(f"SELECT f.kind, f.cats, f.folder, f.name, {sel} FROM fts_docs JOIN files f ON f.id = fts_docs.rowid "
                  f"WHERE fts_docs MATCH ? AND fts_docs.rowid = ?", [cq.match, int(id)])
    if not rows:
        return []
    r = rows[0]
    db.check()
    segs: dict[str, list] = {}
    for s in db.all("SELECT file_id, col, char_start, char_end, t_start, t_end, page, line, box, symbol FROM segments "
                    "WHERE file_id = ? ORDER BY col, char_start", [int(id)]):
        segs.setdefault(s["col"], []).append(s)
    db.check()
    tags = [t["name"] for t in db.all("SELECT t.name FROM file_tags ft JOIN tags t ON t.id = ft.tag_id "
                                      "WHERE ft.file_id = ? ORDER BY t.name COLLATE NOCASE", [int(id)])]
    max_cp = int(_C(sh, "search.snippetMaxChars", 240))
    out: list[dict] = []
    for col in _C(sh, "search.reasonPriority", list(cols)):
        marked = r.get("h_" + col) or ""
        if OPEN not in marked:
            continue
        seg_list = segs.get("symbol" if col == "symbols" else col) or []
        locs = _segments.locate(marked, col, seg_list, r["kind"])
        raw_idx = [i for i, ch in enumerate(marked) if ch == OPEN]
        prev: Optional[tuple] = None             # (place, charStart) of the last match emitted for this column
        for k, loc in enumerate(locs):
            # one match per place: the words of a multi-word query in the same OCR line, transcript segment, code
            # line or page (and within half a snippet of each other) are one hit, already marked in its snippet
            place = tuple(tuple(v) if isinstance(v, list) else v for v in
                          (loc.get("t"), loc.get("page"), loc.get("line"), loc.get("box"), loc.get("symbol")))
            if prev is not None and prev[0] == place and int(loc["charStart"]) - prev[1] < max_cp // 2:
                continue
            if len(out) >= limit:
                return out
            prev = (place, int(loc["charStart"]))
            text = _window_at(marked, raw_idx[k], max_cp) if col in TEXT_COLS else marked
            row = {"kind": r["kind"], "cats": r["cats"], "folder": r["folder"], "tags": tags}
            m: dict[str, Any] = {"kind": _snippet._reason_kind(col, row, loc),
                                 "snippetHtml": _snippet.trim_snippet(_snippet.escape_marked(text), max_cp),
                                 "col": col}
            for key in ("t", "page", "line", "box", "symbol"):
                if loc.get(key) is not None:
                    m[key] = loc[key]
            if col == "tags":
                tok = _segments.marker_offsets(marked)[k][1]
                m["tag"] = next((t for t in tags if tok.casefold() in t.casefold()), tok)
            elif col == "labels":
                m["label"] = _segments.marker_offsets(marked)[k][1]
            elif col == "path":
                m["folder"] = r["folder"]
            m["charStart"] = int(loc["charStart"])
            out.append(m)
            if col not in TEXT_COLS and col != "symbols":
                break
    return out


def run_get_text(db: Any, id: int, col: str = "content", offset: int = 0, limit: int = 200000,
                 q: Optional[str] = None, now: float = 0.0, shared: Optional[dict] = None,
                 home: Optional[str] = None) -> dict:
    sh = _shared.get(shared)
    if col not in TEXT_COLS:
        raise SiftError(E_BAD_REQUEST, "col must be content, ocr or transcript", {"col": col})
    offset = max(0, int(offset or 0))
    limit = max(0, min(200000, int(limit if limit is not None else 200000)))
    if not db.all("SELECT id FROM files WHERE id = ?", [int(id)]):
        raise SiftError(E_NOT_FOUND, "no such file", {"id": id})
    db.check()
    rows = db.all(f"SELECT {col} AS t FROM doc_text WHERE file_id = ?", [int(id)])
    full = rows[0]["t"] if rows else ""
    full = full or ""
    total = len(full)
    text = full[offset:offset + limit]
    end = offset + len(text)
    marks: list[list[int]] = []
    if q:
        cq = _qp.build(q, now=now, home=home, shared=sh)
        if cq.match:
            db.check()
            i = _plan.FTS_COLUMNS.index(col)
            h = db.all(f"SELECT highlight(fts_docs, {i}, char(2), char(3)) AS h FROM fts_docs "
                       f"WHERE fts_docs MATCH ? AND rowid = ?", [cq.match, int(id)])
            if h:
                _, all_marks = _snippet.marks_of(h[0]["h"] or "")
                for a, b in all_marks:
                    if b <= offset or a >= end:
                        continue
                    marks.append([max(a, offset) - offset, min(b, end) - offset])
    db.check()
    segs = []
    for s in db.all("SELECT char_start, char_end, t_start, t_end, page, line, box FROM segments "
                    "WHERE file_id = ? AND col = ? AND char_end > ? AND char_start < ? ORDER BY char_start",
                    [int(id), col, offset, end]):
        seg: dict[str, Any] = {"charStart": max(int(s["char_start"]), offset) - offset,
                               "charEnd": min(int(s["char_end"]), end) - offset}
        if s["t_start"] is not None:
            seg["t"] = float(s["t_start"])
        if s["t_end"] is not None:
            seg["tEnd"] = float(s["t_end"])
        if s["page"] is not None:
            seg["page"] = int(s["page"])
        if s["line"] is not None:
            seg["line"] = int(s["line"])
        b = _segments._box(s["box"])
        if b is not None:
            seg["box"] = b
        segs.append(seg)
    return {"text": text, "marks": marks, "segments": segs, "offset": offset, "truncated": end < total,
            "total": total}
