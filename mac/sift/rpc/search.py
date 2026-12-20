"""search, facets, home, matches (docs/SPEC.md §6.2, §8, §9.3). Owner: P05.

Thin wrappers over `services['search']` (sift.search.service), which runs core.search_flow on the reader pool with
supersession keyed on (method, channel): superseded calls answer E_SUPERSEDED (§8.9).
"""
from __future__ import annotations

from typing import Any

from sift.search import get_search


def search(ctx: Any, q: str, opts: dict | None = None) -> dict:
    return get_search(ctx.state).search(q, opts)


def facets(ctx: Any, q: str, opts: dict | None = None) -> dict:
    return get_search(ctx.state).facets(q, opts)


def home(ctx: Any) -> dict:
    return get_search(ctx.state).home_()


def matches(ctx: Any, id: int, q: str, opts: dict | None = None) -> list:
    return get_search(ctx.state).matches(id, q, opts)


METHODS = {"search": search, "facets": facets, "home": home, "matches": matches}
