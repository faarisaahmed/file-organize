"""Reciprocal rank fusion (docs/V2-PLAN.md §7.3). Twin: engine/core/fuse.js (vectors: fuse.json).

rrf(lists, k): every list is ranked best first (ids; a repeat inside one list counts once, at its first place).
score(id) = sum over the lists that hold it of 1 / (k + rank), rank counted from 1, summed in list order so both
ports produce the same float. Output: [{"id", "score"}] by score descending, then id ascending (deterministic).
"""
from __future__ import annotations

from typing import Iterable


def rrf(lists: Iterable[Iterable[int]], k: float = 60) -> list[dict]:
    k = float(k)
    score: dict[int, float] = {}
    for lst in lists:
        seen: set[int] = set()
        rank = 0
        for raw in lst:
            i = int(raw)
            if i in seen:
                continue
            seen.add(i)
            rank += 1
            score[i] = score.get(i, 0.0) + 1.0 / (k + rank)
    return [{"id": i, "score": s} for i, s in sorted(score.items(), key=lambda kv: (-kv[1], kv[0]))]
