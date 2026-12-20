"""File name (+ optional head bytes) -> {ext, kind, mime, group, lang} (docs/SPEC.md §6.10.3, §7.1 scan).

Pure and cheap: used by the scan (kind by extension), by the UI and as the fallback when the meta stage has not
run yet. Deep detection (zip/OLE container sub-types, encodings) belongs to the formats packages (P03/P08).
The JavaScript twin is site/app/engine/core/filetypes.js (vectors: tests/vectors/filetypes.json).
"""
from __future__ import annotations

from typing import Any, Optional

from sift.core import lang as _lang
from sift.core import shared as _shared

# minimal magic table for files whose extension says nothing: (prefix bytes, kind, mime, ext)
MAGIC: list[tuple[bytes, str, str, str]] = [
    (b"%PDF-", "pdf", "application/pdf", "pdf"),
    (b"\x89PNG\r\n\x1a\n", "image", "image/png", "png"),
    (b"\xff\xd8\xff", "image", "image/jpeg", "jpg"),
    (b"GIF87a", "image", "image/gif", "gif"),
    (b"GIF89a", "image", "image/gif", "gif"),
    (b"PK\x03\x04", "archive", "application/zip", "zip"),
    (b"\x1f\x8b", "archive", "application/gzip", "gz"),
    (b"ID3", "audio", "audio/mpeg", "mp3"),
    (b"fLaC", "audio", "audio/flac", "flac"),
    (b"OggS", "audio", "application/ogg", "ogg"),
    (b"\x1a\x45\xdf\xa3", "video", "video/x-matroska", "mkv"),
    (b"SQLite format 3\x00", "data", "application/vnd.sqlite3", "sqlite"),
]
TEXTUAL_KINDS = ("code", "data", "text")


def split_ext(name: str, shared: dict | None = None) -> str:
    """Lower-case extension without the dot; compound extensions ('tar.gz', 'd.ts') first; '' for dotfiles
    ('.bashrc') and names without a dot."""
    ft = _shared.get(shared)["filetypes"]
    base = (name or "").replace("\\", "/").rsplit("/", 1)[-1].lower()
    for c in ft["compound_exts"]:
        if base.endswith(c) and len(base) > len(c):
            return c[1:]
    i = base.rfind(".")
    return base[i + 1:] if i > 0 else ""


def group_of(kind: str, shared: dict | None = None) -> str:
    for g, info in _shared.get(shared)["filetypes"]["groups"].items():
        if kind in info["kinds"]:
            return g
    return "other"


def kinds_of_group(group: str, shared: dict | None = None) -> list[str]:
    g = _shared.get(shared)["filetypes"]["groups"].get(group)
    return list(g["kinds"]) if g else []


def _decode_head(head: bytes | None) -> Optional[str]:
    if head is None:
        return None
    if b"\x00" in head[:8000]:
        return None
    return head.decode("utf-8", "replace")


def classify(name: str, head: bytes | None = None, shared: dict | None = None) -> dict[str, Any]:
    """-> {ext, kind, mime, group, lang}. `head` = the first bytes of the file (optional)."""
    sh = _shared.get(shared)
    ft = sh["filetypes"]
    ext = split_ext(name, sh)
    dotted = "." + ext if ext else ""
    kind = ft["ext_kind"].get(dotted) if ext else None
    mime = ft["ext_mime"].get(dotted) if ext else None
    if ext and "." in ext:                     # compound ext unknown as a whole: use its last part ('tar.gz' -> gz)
        last = "." + ext.rsplit(".", 1)[1]
        kind = kind or ft["ext_kind"].get(last)
        mime = mime or ft["ext_mime"].get(last)
    lang_id = None
    if head is not None and kind is None:
        for sig, k, m, _e in MAGIC:
            if head.startswith(sig):
                kind, mime = k, mime or m
                break
    text = _decode_head(head)
    if kind is None or kind in TEXTUAL_KINDS:
        det = _lang.detector(sh if shared is not None else None).detect(name, text)
        if det is not None and det["kind"] in TEXTUAL_KINDS:
            if kind is None:
                kind = det["kind"]
            lang_id = _lang.lang_id(det["language"], sh if shared is not None else None)
    if kind is None:
        kind = "other"
    return {"ext": ext, "kind": kind, "mime": mime, "group": group_of(kind, sh), "lang": lang_id}
