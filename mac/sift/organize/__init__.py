"""sift.organize: Mac organize (owner: P06; docs/SPEC.md §4, §6.6, §11).

Modules: planner (request → Plan, plan hash), executor (journaled apply), fsops (renamex_np EXCL, identity,
hashes), trash (NSFileManager Trash backend), journal (journal database helpers, ULIDs), recovery (startup
resolution of interrupted batches), service (the `organizer` service).

`register(state)` is called by sift.app at startup in the fixed order pipeline, formats, media, search,
organize. It registers `state.services['organizer']`; sift.app then calls `pending_recovery()` and raises the
returned `organize_interrupted` notices.
"""
from __future__ import annotations

from typing import Any


def register(state: Any) -> None:
    if getattr(state, "journal", None) is None:
        return
    from sift.organize.service import Organizer
    state.services["organizer"] = Organizer(state)
