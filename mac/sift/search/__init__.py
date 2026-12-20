"""sift.search (owner: P05; docs/SPEC.md §4, §6.6, §8).

`register(state)` is called by sift.app at startup in the fixed order pipeline, formats, media, search,
organize. It registers:
- `services['userdata']` (§6.6 service table): export / import_ / snapshot / retry_pending (+ add_pending,
  schedule), and re-imports the journal's user-data row when the index was rebuilt (§5.4);
- `services['search']` (P05-internal, used by sift.rpc.search/files): core.search_flow on the reader pool with
  supersession keyed on (method, channel) (§8.9).
"""
from __future__ import annotations

from typing import Any


def get_search(state: Any) -> Any:
    """The search service of `state`, created on first use (handlers work even if register() was skipped)."""
    svc = state.services.get("search")
    if svc is None:
        from sift.errors import E_INTERNAL, SiftError
        from sift.search.service import SearchService
        if getattr(state, "readers", None) is None:
            raise SiftError(E_INTERNAL, "the index is not open")
        svc = SearchService(state.readers, settings=getattr(state, "settings", None))
        state.services["search"] = svc
    return svc


def get_userdata(state: Any) -> Any:
    svc = state.services.get("userdata")
    if svc is None:
        from sift.search.userdata import UserData
        svc = UserData(state)
        state.services["userdata"] = svc
    return svc


def register(state: Any) -> None:
    if getattr(state, "readers", None) is None:
        return None
    from sift import log
    get_search(state)
    ud = get_userdata(state)
    try:
        ud.restore_if_needed()
    except Exception as e:  # noqa: BLE001 - a bad journal row must never stop the app from starting
        log.get("search").warning("user data restore failed: %s", log.exc_summary(e))
    return None
