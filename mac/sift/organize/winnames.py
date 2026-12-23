"""New names on Windows: what Windows does not take is changed in the preview, with the reason the browser engine gives
(site/app/engine/web/organize/planner.js: windowsNote and avoidTaken)."""
from __future__ import annotations

import os
import re
from typing import Any

from sift.core import naming
from sift.organize import fsops


def _list(a: list[str]) -> str:
    return "".join(a) if len(a) < 2 else f"{', '.join(a[:-1])} or {a[-1]}"


def note(typed: str) -> str:
    """Why Sift changed a name for Windows, in one sentence ('' when it did not have to)."""
    p = naming.windows_problems(typed)
    cant = []
    signs = [c for c in p["chars"] if c >= " "]
    if signs:
        cant.append(f"contain {_list(signs)}")
    if len(signs) < len(p["chars"]):
        cant.append("contain tabs or line breaks")
    if p["ends"]:
        cant.append("start with a space or end with a dot or space")
    if p["tilde"]:
        cant.append("have a ~ where browsers on Windows hide the file")
    out = []
    if cant:
        out.append(f"names can\u2019t {' or '.join(cant)}")
    if p["reserved"]:
        name = re.sub(r"_(?=\.|$)", "", naming.windows_name(typed), count=1)
        out.append(f"\u201c{name}\u201d is a name Windows keeps for itself")
    return f"Changed for Windows: {'; '.join(out)}." if out else ""


def fit(o: Any) -> None:
    """The folder and the name of a planned rename or move as Windows takes them. Folders that are there keep their names,
    and so does a file that stays where it is."""
    folder, want = o.folder or "", o.want or ""
    if not os.path.isdir(folder):
        there = fsops.existing_ancestor(folder)
        rest = folder[len(there):].strip("/").split("/")
        bad = next((p for p in rest if naming.windows_name(p) != p), None)
        if bad is not None:
            o.folder = os.path.join(there, *(naming.windows_name(p) for p in rest))
            o.win_note = note(bad)
    name = naming.windows_name(want)
    if name != want and o.src != os.path.join(folder, want):
        o.want, o.win_note = name, note(want)


R_BIN = "Windows can\u2019t put a name that ends in a dot or a space into the Recycle Bin"


def ends_badly(path: str) -> bool:
    """Windows' own programs would read this path as another one: a name in it ends in a dot or a space."""
    return any(p != p.rstrip(". ") for p in path.split("/") if p not in ("", ".", ".."))
