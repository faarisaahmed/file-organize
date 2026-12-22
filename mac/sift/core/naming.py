"""File-name helpers for rename suggestions and organize (docs/SPEC.md §11.5, §11.6). Twin: engine/core/naming.js
(vectors: naming.json).

`windows`: the engine says whether the names are for Windows (this module never looks at the platform). Windows and the
browsers on it refuse < > : " / \\ | ? * and control characters, a trailing dot or space, and device names (CON, NUL,
COM1 ...) with any extension. Without the flag nothing here changes: a Mac keeps the names it allows."""
from __future__ import annotations

import re
import unicodedata
from typing import Any, Optional

from sift.core import smarttitle as _st

MAX_STEM_CP = 120
MAX_BYTES = 255
_CTRL = re.compile(r"[\x00-\x1f\x7f]")
_WIN_CHARS = re.compile(r'[<>:"/\\|?*\x00-\x1f]')
_WIN_FILES = frozenset({"desktop.ini", "thumbs.db"})
_WIN_DEVICE = re.compile(r"(?:con|prn|aux|nul|conin\$|conout\$|clock\$|(?:com|lpt)[1-9\u00b9\u00b2\u00b3])", re.I | re.A)


def name_key(name: str) -> str:
    return unicodedata.normalize("NFC", name or "").casefold()


def split_name(name: str) -> tuple[str, str]:
    """('report.final', 'pdf') for 'report.final.pdf'; ('.bashrc', '') for dotfiles."""
    i = (name or "").rfind(".")
    if i <= 0:
        return name or "", ""
    return name[:i], name[i + 1:]


def windows_problems(name: str) -> dict:
    """What Windows (or a browser on it) refuses in this file or folder name: {'chars': the forbidden characters in order of
    appearance, 'ends': it starts with a space or ends with a dot or space, 'reserved': a name Windows keeps for itself,
    'tilde': it looks like a short 8.3 name or a temporary file, which browsers on Windows neither list nor make}."""
    name = name or ""
    bare = _WIN_CHARS.sub("", name)
    kept = _win_ends(bare)
    return {"chars": "".join(dict.fromkeys(_WIN_CHARS.findall(name))), "ends": kept != bare,
            "reserved": _win_reserved(kept), "tilde": _win_tilde(kept)}


def _win_ends(s: str) -> str:
    return s.lstrip(" ").rstrip(". ")


def _win_reserved(s: str) -> bool:
    return bool(_WIN_DEVICE.fullmatch(s.split(".", 1)[0].rstrip(" "))) or s.lower() in _WIN_FILES


def _win_tilde(s: str) -> bool:
    # measured (tests/windows/facts.spec.mjs): hidden at 12 characters, shown at 14
    return "~" in s and (s[0] == "~" or s[-1] == "~" or utf16_len(s) <= 13)


def windows_name(name: str) -> str:
    """The nearest name Windows accepts, for one file or folder: forbidden characters, spaces at the start and dots and
    spaces at the end are left out, a reserved name gets a '_' ('con.txt' -> 'con_.txt'), '~' becomes
    '-' where browsers on Windows hide it ('a~1.txt'). A name that is fine is returned
    as it is; '_' when nothing is left of a name that had something."""
    kept = _win_ends(_WIN_CHARS.sub("", name or ""))
    if _win_reserved(kept):
        first = kept.split(".", 1)[0]
        kept = f"{first.rstrip(' ')}_{kept[len(first):]}"
    if _win_tilde(kept):
        kept = kept.replace("~", "-")
    return kept or ("_" if name else "")


def windows_path(rel: str) -> str:
    """windows_name for every part of a '/'-separated path."""
    return "/".join(windows_name(p) for p in (rel or "").split("/"))


def utf16_len(s: str) -> int:
    """Length as Windows counts it (UTF-16 units)."""
    return len(s.encode("utf-16-le", "surrogatepass")) // 2


def shorten_name(name: str, max_units: int) -> str:
    """The name cut at the end of its stem to at most max_units UTF-16 units; the extension stays. '' when fewer than 8
    characters of a longer stem would be left."""
    if utf16_len(name) <= max_units:
        return name
    stem, ext = split_name(name)
    suffix = ("." + ext) if ext else ""
    while stem and utf16_len(stem + suffix) > max_units:
        stem = stem[:-1]
    stem = stem.rstrip(". ")
    return stem + suffix if len(stem) >= 8 else ""


def _clean(s: str, windows: bool = False) -> str:
    s = unicodedata.normalize("NFC", s or "")
    if windows:
        s = _WIN_CHARS.sub("", s)
    s = s.replace("\u00b7", " ")
    s = s.replace("/", "").replace(":", "").replace("\x00", "")
    s = _CTRL.sub("", s)
    s = re.sub(r"\s+", " ", s).strip()
    s = s.lstrip(".").strip()
    return s


def sanitize(name: str, windows: bool = False) -> str:
    """Strip / : NUL, control characters and leading dots; '·' -> space; collapse spaces; stem ≤ 120 code
    points; whole name ≤ 255 UTF-8 bytes; extension kept as given; with `windows` a name Windows accepts. '' when nothing
    usable is left."""
    if windows and split_name(name or "")[1] and not _clean(split_name(name)[0], True):
        return ""  # '???.txt': an extension alone is no name
    stem, ext = split_name(_clean(name, windows))
    stem = _clean(stem, windows)
    ext = _clean(ext, windows).replace(" ", "")
    if not stem:
        return ""
    stem = stem[:MAX_STEM_CP].rstrip()
    suffix = ("." + ext) if ext else ""
    while stem and len((stem + suffix).encode("utf-8")) > MAX_BYTES:
        stem = stem[:-1].rstrip()
    if not stem:
        return ""
    if not windows:
        return stem + suffix
    return windows_name(stem + suffix) if _win_ends(stem + suffix) else ""  # '...' is nothing usable, not '_'


def suggest_name(file: dict, smart_title: Optional[str], tz: Optional[str] = None,
                 windows: bool = False) -> Optional[str]:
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
    out = sanitize(f"{day} {title}" + (f".{ext}" if ext else ""), windows)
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


def expand_template(tpl: str, file: dict, tz: Optional[str] = None, windows: bool = False) -> str:
    """'{yyyy}/{mm}' -> '2024/03' from best_date in tz. Placeholders: yyyy mm dd kind ext. Each path component is
    sanitized; empty components are dropped."""
    if not tpl:
        return ""
    d = _st.local_dt(float(file.get("best_date") or 0), tz)
    vals = {"yyyy": f"{d.year:04d}", "mm": f"{d.month:02d}", "dd": f"{d.day:02d}",
            "kind": str(file.get("kind") or "other"), "ext": str(file.get("ext") or "none")}
    out = re.sub(r"\{(yyyy|mm|dd|kind|ext)\}", lambda m: vals[m.group(1)], tpl)
    parts = [_clean(p, windows) for p in out.split("/")]
    return "/".join(windows_name(p) if windows else p for p in parts if p)
