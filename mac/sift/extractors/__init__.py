"""Extractor registry (docs/SPEC.md §6.7). P00 owns this file; P03 adds modules exporting EXTRACTORS."""
from __future__ import annotations

import importlib
import pkgutil

from sift.errors import E_CORRUPT, E_INTERNAL, E_UNSUPPORTED_FORMAT, SiftError
from sift.extractors.base import DetectInfo, Extracted, Extractor, Limits

_SKIP = {"base"}
_registry: list[Extractor] | None = None


def discover(refresh: bool = False) -> list[Extractor]:
    global _registry
    if _registry is not None and not refresh:
        return _registry
    found: list[Extractor] = []
    names: set[str] = set()
    for m in sorted(pkgutil.iter_modules(__path__), key=lambda m: m.name):
        if m.name in _SKIP or m.name.startswith("_"):
            continue
        mod = importlib.import_module(f"{__name__}.{m.name}")
        for ex in getattr(mod, "EXTRACTORS", []) or []:
            if not isinstance(ex, Extractor):
                raise TypeError(f"{mod.__name__}.EXTRACTORS contains a non-Extractor")
            if ex.name in names:
                raise ValueError(f"duplicate extractor name {ex.name}")
            names.add(ex.name)
            found.append(ex)
    _registry = found
    return found


def pick(info: DetectInfo) -> Extractor | None:
    best: Extractor | None = None
    for ex in discover():
        try:
            ok = ex.accepts(info)
        except Exception:
            ok = False
        if ok and (best is None or ex.priority > best.priority):
            best = ex
    return best


def extract(path: str, info: DetectInfo, limits: Limits) -> Extracted:
    """Never raises: an exception inside an extractor becomes Extracted(error='E_CORRUPT', method=name) (its own
    SiftError keeps its code); a broken registry (an extractor module that fails to import, a duplicate name)
    becomes Extracted(error='E_INTERNAL', method='') - the file is not at fault."""
    try:
        ex = pick(info)
    except SiftError as e:
        return Extracted(error=e.code, method="")
    except Exception:
        return Extracted(error=E_INTERNAL, method="")
    if ex is None:
        return Extracted(error=E_UNSUPPORTED_FORMAT, method="")
    try:
        out = ex.extract(path, info, limits)
        if not isinstance(out, Extracted):
            return Extracted(error=E_CORRUPT, method=ex.name)
        if not out.method:
            out.method = ex.name
        return out
    except SiftError as e:
        return Extracted(error=e.code, method=ex.name)
    except Exception:
        return Extracted(error=E_CORRUPT, method=ex.name)


__all__ = ["DetectInfo", "Extracted", "Extractor", "Limits", "discover", "pick", "extract"]
