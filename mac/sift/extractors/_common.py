"""Shared helpers for P03's extractor modules (not an extractor module itself: the registry skips names that start
with '_'). Lifted from docs/spikes/formats/sift_extract.py.

Picking: `Base.accepts` is mime-first. An extractor that lists the detected mime always accepts; an extension
match only counts when the detected mime is not claimed by another extractor (so an .xlsx renamed .docx goes to the
xlsx reader); a kind match is the last resort (those extractors have the lowest priorities).
"""
from __future__ import annotations

import html as _html
import re
from typing import Optional

from sift.extractors.base import DetectInfo, Extracted, Extractor, Limits
from sift.formats.detect import decode_text
from sift.formats.safeio import read_bytes

_TAG = re.compile(r"<[^>]+>")
_WS = re.compile(r"[ \t\r\f\v\u00a0]+")
_NL = re.compile(r"\n\s*\n+")
_JUNK_TITLE = re.compile(r"^(untitled|microsoft (word|powerpoint|excel) - |document\d*$|presentation\d*$|"
                         r"slide \d+$|title$|.*\.(docx?|pdf|pptx?|xlsx?|indd|qxd|rtf|odt|pages)$)", re.I)
_claimed: Optional[frozenset] = None


def claimed_mimes() -> frozenset:
    """Every mime some registered extractor lists explicitly."""
    global _claimed
    if _claimed is None:
        from sift.extractors import discover
        s: set[str] = set()
        for ex in discover():
            s |= set(ex.mimes)
        _claimed = frozenset(s)
    return _claimed


class Base(Extractor):
    def accepts(self, info: DetectInfo) -> bool:
        mime = info.mime or ""
        if mime and mime in self.mimes:
            return True
        if info.ext and info.ext in self.exts:
            return not mime or mime not in claimed_mimes()
        return bool(self.kinds) and info.kind in self.kinds


class TextBase(Base):
    """Readers of decoded text: they only accept files the sniffer found to be text (DetectInfo.encoding set), so
    binary data formats of a textual kind (parquet, npy ...) never reach a text decoder."""
    def accepts(self, info: DetectInfo) -> bool:
        return info.encoding is not None and super().accepts(info)


def tidy(s: str) -> str:
    return _NL.sub("\n", _WS.sub(" ", s)).strip()


def first_line(text: str, max_len: int = 200) -> str:
    for ln in text.splitlines():
        ln = ln.strip()
        if len(ln) >= 3:
            return ln[:max_len]
    return ""


def clean_title(t: Optional[str]) -> str:
    """A metadata title worth showing, or '' (junk such as 'Untitled' or 'Microsoft Word - x.doc' is dropped)."""
    if not t:
        return ""
    t = re.sub(r"\s+", " ", str(t).replace("\x00", "")).strip()
    if not t or len(t) < 2 or _JUNK_TITLE.match(t):
        return ""
    try:
        from sift.core.smarttitle import is_junk
        if is_junk(t):               # 'scan0007', 'IMG_4821', 'document (3)': a junk name is not a title
            return ""
    except Exception:
        pass
    return t[:300]


def xml_text(xml: str, breaks: str) -> str:
    return _html.unescape(_TAG.sub("", re.sub(breaks, "\n", xml)))


def strip_markers(s: str) -> str:
    """\\x02/\\x03 are the FTS highlight markers (§6.8); NUL breaks SQLite text. None of them may be stored."""
    return s.replace("\x00", "").replace("\x02", "").replace("\x03", "") if s else s


def cap(text: str, limits: Limits) -> tuple[str, bool]:
    if len(text) > limits.max_chars:
        return text[:limits.max_chars], True
    return text, False


def zread(z, name: str, limit: int) -> tuple[bytes, bool]:
    """Read one zip member, refusing to inflate more than `limit` bytes (zip-bomb guard)."""
    zi = z.getinfo(name)
    with z.open(zi) as f:
        data = f.read(limit + 1)
    return (data[:limit], True) if len(data) > limit else (data, False)


def read_text(path: str, info: DetectInfo, limits: Limits) -> tuple[str, str, bool]:
    """(text, encoding, truncated) of a text file: at most plain_read_bytes, at most max_chars code points."""
    data, trunc = read_bytes(path, limits.plain_read_bytes)
    text, enc = decode_text(data, info.encoding)
    if text[:1] == "\ufeff":
        text = text[1:]
    text, t2 = cap(text, limits)
    return text, enc, trunc or t2


def meta_lines(pairs) -> str:
    """'Author: x' style lines are NOT used: the meta column holds plain values (author names, subjects, sheet
    names, member names) so they are matched as words."""
    out: list[str] = []
    for v in pairs:
        if v is None or v == "":
            continue
        if isinstance(v, (list, tuple)):
            out.extend(str(x) for x in v if x not in (None, ""))
        else:
            out.append(str(v))
    return "\n".join(s.strip() for s in out if str(s).strip())


__all__ = ["Base", "TextBase", "Extracted", "Limits", "DetectInfo", "tidy", "first_line", "clean_title", "xml_text", "cap",
           "zread", "read_text", "meta_lines", "strip_markers", "claimed_mimes"]
