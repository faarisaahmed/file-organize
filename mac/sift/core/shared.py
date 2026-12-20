"""The parsed shared JSON files (site/app/shared/): constants, filetypes, languages, labels. Loaded once."""
from __future__ import annotations

import json
import threading
from pathlib import Path
from typing import Any

_lock = threading.Lock()
_cache: dict[str, Any] | None = None


def shared_dir() -> Path:
    return Path(__file__).resolve().parents[3] / "site" / "app" / "shared"


def load() -> dict[str, Any]:
    global _cache
    with _lock:
        if _cache is None:
            d = shared_dir()
            _cache = {name: json.loads((d / f"{name}.json").read_text("utf-8"))
                      for name in ("constants", "filetypes", "languages", "labels")}
        return _cache


def get(shared: dict[str, Any] | None = None) -> dict[str, Any]:
    return shared if shared is not None else load()


def C(shared: dict[str, Any] | None, dotted: str, default: Any = None) -> Any:
    cur: Any = get(shared)["constants"]
    for p in dotted.split("."):
        if not isinstance(cur, dict) or p not in cur:
            return default
        cur = cur[p]
    return cur
