"""Parsed site/app/shared/constants.json (docs/SPEC.md §6.10.1)."""
from __future__ import annotations

import json
from typing import Any

from sift import paths

C: dict[str, Any] = json.loads((paths.shared_dir() / "constants.json").read_text("utf-8"))
_MISSING = object()


def get(dotted: str, default: Any = None) -> Any:
    cur: Any = C
    for part in dotted.split("."):
        if not isinstance(cur, dict) or part not in cur:
            return default
        cur = cur[part]
    return cur


def load_shared() -> dict[str, Any]:
    """The `shared` argument of core.search_flow: constants, filetypes, languages, labels (parsed once)."""
    from sift.core import shared as _shared
    return _shared.load()
