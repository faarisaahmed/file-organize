"""Did-you-mean / typo correction helpers (docs/SPEC.md §8.3, §6.8). Twin: engine/core/fuzzy.js."""
from __future__ import annotations

from typing import Optional

STEM_TOKENIZER = "porter unicode61 remove_diacritics 2"


def _q(s: str) -> str:
    return '"' + s.replace('"', '""') + '"'


def stem_sql(terms: list[str]) -> list[tuple[str, list]]:
    """Statements that stem `terms` with the fts_docs tokenizer; the LAST returns rows {doc, term}
    (doc = index into `terms`; a term may yield several rows: use the first per doc)."""
    stmts: list[tuple[str, list]] = [
        (f"CREATE VIRTUAL TABLE IF NOT EXISTS temp.sift_stem USING fts5(t, tokenize='{STEM_TOKENIZER}')", []),
        ("CREATE VIRTUAL TABLE IF NOT EXISTS temp.sift_stem_v USING fts5vocab(temp, sift_stem, 'instance')", []),
        ("DELETE FROM temp.sift_stem", []),
    ]
    for i, t in enumerate(terms):
        stmts.append(("INSERT INTO temp.sift_stem(rowid, t) VALUES (?, ?)", [i, t]))
    stmts.append(("SELECT doc, term FROM temp.sift_stem_v ORDER BY doc, offset", []))
    return stmts


def known_sql(term: str) -> tuple[str, list]:
    return "SELECT 1 FROM fts_docs WHERE fts_docs MATCH ? LIMIT 1", [_q(term)]


def doc_count_sql(stem: str) -> tuple[str, list]:
    """The term's own document count for §8.3 step 7. Read from fts5vocab, not `vocab`: `vocab` drops terms in
    fewer than 2 documents, which would make every rare word look unknown (0) and always get a didYouMean."""
    return "SELECT doc AS docs FROM fts_docs_vocab WHERE term = ? LIMIT 1", [stem]


def trigrams(s: str) -> list[str]:
    s = s.lower()
    seen: list[str] = []
    for i in range(len(s) - 2):
        g = s[i:i + 3]
        if g not in seen:
            seen.append(g)
    return seen


def candidates_sql(stem: str, limit: int = 200) -> Optional[tuple[str, list]]:
    grams = trigrams(stem)
    if not grams:
        return None
    return ("SELECT v.term, v.docs FROM vocab_tri t JOIN vocab v ON v.id = t.rowid WHERE vocab_tri MATCH ? "
            "LIMIT ?", [" OR ".join(_q(g) for g in grams), int(limit)])


def damerau(a: str, b: str, cap: int = 3) -> int:
    """Optimal string alignment distance, capped at cap+1."""
    n, m = len(a), len(b)
    if abs(n - m) > cap:
        return cap + 1
    prev2: list[int] = []
    prev = list(range(m + 1))
    for i in range(1, n + 1):
        cur = [i] + [0] * m
        for j in range(1, m + 1):
            cost = 0 if a[i - 1] == b[j - 1] else 1
            cur[j] = min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + cost)
            if i > 1 and j > 1 and a[i - 1] == b[j - 2] and a[i - 2] == b[j - 1]:
                cur[j] = min(cur[j], prev2[j - 2] + 1)
        if min(cur) > cap:
            return cap + 1
        prev2, prev = prev, cur
    return min(prev[m], cap + 1)


def max_distance(stem: str) -> int:
    return 1 if len(stem) <= 5 else 2


def pick(stem: str, rows: list) -> Optional[str]:
    """Closest vocab term to `stem` (≤ 1 edit for ≤ 5 letters, ≤ 2 otherwise), excluding the stem itself;
    ties -> higher docs, then alphabetical. rows: [{term, docs}] or [(term, docs)]."""
    s = (stem or "").lower()
    cap = max_distance(s)
    best: Optional[tuple[int, int, str]] = None
    for r in rows or []:
        term, docs = (r["term"], r["docs"]) if isinstance(r, dict) else (r[0], r[1])
        if not term or term == s:
            continue
        d = damerau(s, term, cap)
        if d > cap:
            continue
        key = (d, -int(docs or 0), term)
        if best is None or key < best:
            best = key
    return best[2] if best else None


def prefix_stems_sql(word: str, min_len: int = 4) -> Optional[tuple[str, list]]:
    """Vocab stems that are proper prefixes of the (lower-cased) word, at least min_len letters (v2: a typo after the
    stem, 'timetabel' -> stem 'timet' of 'timetable', is out of reach of the stem distance). None if there are none."""
    w = (word or "").lower()
    pre = [w[:n] for n in range(max(1, int(min_len)), len(w))]
    if not pre:
        return None
    return f"SELECT term, docs FROM vocab WHERE term IN ({', '.join('?' * len(pre))})", pre


def prefix_order(rows: list) -> list[str]:
    """Prefix-stem candidates to try, longest first, then more documents, then alphabetical."""
    out = []
    for r in rows or []:
        term, docs = (r["term"], r["docs"]) if isinstance(r, dict) else (r[0], r[1])
        if term:
            out.append((-len(term), -int(docs or 0), term))
    return [t for _, _, t in sorted(out)]


def surface_close(word: str, surface: Optional[str]) -> bool:
    """A surface word found through a prefix stem is a correction only within the usual edit distance of the word."""
    w = (word or "").lower()
    if not surface or surface == w:
        return False
    cap = max_distance(w)
    return damerau(w, surface, cap) <= cap


def surface_sql(stem: str) -> tuple[str, list]:
    return ("SELECT snippet(fts_docs, -1, char(2), char(3), '', 1) AS s FROM fts_docs WHERE fts_docs MATCH ? "
            "LIMIT 1", [_q(stem)])


def surface_of(snippet_text: Optional[str]) -> Optional[str]:
    if not snippet_text:
        return None
    i = snippet_text.find("\x02")
    if i < 0:
        return None
    j = snippet_text.find("\x03", i + 1)
    w = snippet_text[i + 1:(j if j >= 0 else len(snippet_text))].lower()
    return w or None
