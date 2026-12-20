"""File-name helpers for rename suggestions and organize (docs/SPEC.md §11.5, §11.6). Twin: engine/core/naming.js
(vectors: naming.json)."""
from __future__ import annotations

import re
import unicodedata
from typing import Any, Optional

from sift.core import smarttitle as _st

MAX_STEM_CP = 120
MAX_BYTES = 255
_CTRL = re.compile(r"[\x00-\x1f\x7f]")


def name_key(name: str) -> str:
    return unicodedata.normalize("NFC", name or "").casefold()


def split_name(name: str) -> tuple[str, str]:
    """('report.final', 'pdf') for 'report.final.pdf'; ('.bashrc', '') for dotfiles."""
    i = (name or "").rfind(".")
    if i <= 0:
        return name or "", ""
    return name[:i], name[i + 1:]


def _clean(s: str) -> str:
    s = unicodedata.normalize("NFC", s or "")
    s = s.replace("\u00b7", " ")
    s = s.replace("/", "").replace(":", "").replace("\x00", "")
    s = _CTRL.sub("", s)
    s = re.sub(r"\s+", " ", s).strip()
    s = s.lstrip(".").strip()
    return s


def sanitize(name: str) -> str:
    """Strip / : NUL, control characters and leading dots; '·' -> space; collapse spaces; stem ≤ 120 code
    points; whole name ≤ 255 UTF-8 bytes; extension kept as given. '' when nothing usable is left."""
    stem, ext = split_name(_clean(name))
    stem = _clean(stem)
    ext = _clean(ext).replace(" ", "")
    if not stem:
        return ""
    stem = stem[:MAX_STEM_CP].rstrip()
    suffix = ("." + ext) if ext else ""
    while stem and len((stem + suffix).encode("utf-8")) > MAX_BYTES:
        stem = stem[:-1].rstrip()
    return stem + suffix if stem else ""


def suggest_name(file: dict, smart_title: Optional[str], tz: Optional[str] = None) -> Optional[str]:
    """'{YYYY-MM-DD} {title}.{ext}' for junk names only; for a media-metadata title (§11.5 rule 7) the date is
    not repeated: '2024-03-03 Photo 14.02 iPhone 13.jpg'."""
    name = str(file.get("name") or "")
    if not smart_title or not _st.is_junk(name):
        return None
    day = _st.fmt_ymd(float(file.get("best_date") or 0), tz)
    title = smart_title
    if smart_title == _st.media_title(file, tz):
        title = _st.media_title(file, tz, for_name=True) or smart_title
    ext = str(file.get("ext") or "") or split_name(name)[1].lower()
    out = sanitize(f"{day} {title}" + (f".{ext}" if ext else ""))
    return out or None


def resolve_conflict(name: str, taken_keys: set) -> str:
    """name, or 'stem (2).ext', 'stem (3).ext' … whose name_key is not in taken_keys."""
    if name_key(name) not in taken_keys:
        return name
    stem, ext = split_name(name)
    n = 2
    while True:
        cand = f"{stem} ({n})" + (f".{ext}" if ext else "")
        if name_key(cand) not in taken_keys:
            return cand
        n += 1


def expand_template(tpl: str, file: dict, tz: Optional[str] = None) -> str:
    """'{yyyy}/{mm}' -> '2024/03' from best_date in tz. Placeholders: yyyy mm dd kind ext. Each path component is
    sanitized; empty components are dropped."""
    if not tpl:
        return ""
    d = _st.local_dt(float(file.get("best_date") or 0), tz)
    vals = {"yyyy": f"{d.year:04d}", "mm": f"{d.month:02d}", "dd": f"{d.day:02d}",
            "kind": str(file.get("kind") or "other"), "ext": str(file.get("ext") or "none")}
    out = re.sub(r"\{(yyyy|mm|dd|kind|ext)\}", lambda m: vals[m.group(1)], tpl)
    parts = [_clean(p) for p in out.split("/")]
    return "/".join(p for p in parts if p)
