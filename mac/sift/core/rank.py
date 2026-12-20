"""Rescoring of the top rows (docs/SPEC.md §8.5). Twin: engine/core/rank.js (vectors: rank.json)."""
from __future__ import annotations

import unicodedata
from typing import Any, Optional

from sift.core import shared as _shared

DAY = 86400.0


def fold(s: str) -> str:
    s = unicodedata.normalize("NFKD", s or "")
    return "".join(ch for ch in s if not unicodedata.combining(ch)).casefold()


def name_stem(name: str) -> str:
    i = (name or "").rfind(".")
    return name[:i] if i > 0 else (name or "")


def _cq_terms(cq: Any) -> tuple[list[str], str]:
    if cq is None:
        return [], ""
    if isinstance(cq, dict):
        return list(cq.get("plainTerms") or cq.get("terms") or []), str(cq.get("q") or "")
    return list(getattr(cq, "plain_terms", None) or []), str(getattr(cq, "q", "") or "")


def score_row(row: dict, terms: list[str], q: str, now: float, shared: Optional[dict] = None) -> float:
    C = lambda k, d: _shared.C(shared, "search." + k, d)  # noqa: E731
    s = -float(row.get("s") if row.get("s") is not None else row.get("bm25", 0.0))
    age_days = max(0.0, (now - float(row.get("best_date") or 0.0)) / DAY)
    rec = C("recency", {"boost": 0.3, "halfLifeDays": 60})
    s *= 1.0 + float(rec["boost"]) * 0.5 ** (age_days / float(rec["halfLifeDays"]))
    if row.get("favorite"):
        s *= float(C("favorite", 1.3))
    op = C("openedRecently", {"factor": 1.15, "days": 30})
    lo = row.get("last_opened")
    if lo is not None and now - float(lo) <= float(op["days"]) * DAY:
        s *= float(op["factor"])
    stem = fold(name_stem(str(row.get("name") or "")))
    if stem and (any(fold(t) == stem for t in terms) or (q and fold(q.strip()) == stem)):
        s *= float(C("exactName", 1.5))
    if (row.get("status") or "ok") != "ok":
        s *= float(C("unavailable", 0.7))
    return s


def rescore(rows: list[dict], cq: Any, now: float, shared: Optional[dict] = None) -> list[dict]:
    """rows: [{id, s (bm25, lower better), best_date, favorite, last_opened, name, status}] ->
    new list sorted by score DESC, best_date DESC, id DESC; each row gets 'score' (rounded to 6 dp)."""
    terms, q = _cq_terms(cq)
    out = []
    for r in rows:
        r2 = dict(r)
        r2["score"] = round(score_row(r, terms, q, now, shared), 6)
        out.append(r2)
    out.sort(key=lambda r: (-r["score"], -float(r.get("best_date") or 0.0), -int(r["id"])))
    return out
