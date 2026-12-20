"""Stage discovery (docs/SPEC.md §6.7): every module in this package except `base` exports `STAGE`."""
from __future__ import annotations

import importlib
import pkgutil

from sift.stages.base import Stage

_SKIP = {"base"}


def discover() -> dict[str, Stage]:
    out: dict[str, Stage] = {}
    for m in sorted(pkgutil.iter_modules(__path__), key=lambda m: m.name):
        if m.name in _SKIP or m.name.startswith("_"):
            continue
        mod = importlib.import_module(f"{__name__}.{m.name}")
        st = getattr(mod, "STAGE", None)
        if st is None:
            continue
        if not isinstance(st, Stage):
            raise TypeError(f"sift.stages.{m.name}.STAGE is not a Stage")
        if st.name != m.name:
            raise ValueError(f"stage name {st.name!r} must equal its module name {m.name!r}")
        if st.name in out:
            raise ValueError(f"duplicate stage {st.name}")
        out[st.name] = st
    return out
