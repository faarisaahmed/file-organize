"""sift.pipeline (owner: P02 after wave 0; docs/SPEC.md §4, §6.6).

`register(state)` is called by sift.app at startup in the fixed order pipeline, formats, media, search,
organize. It registers this package's services into `state.services` (§6.6 service table).
"""
from __future__ import annotations

from typing import Any


def register(state: Any) -> None:
    """Wave 0: nothing to register yet."""
    return None
