"""Extractor plug-in interface (docs/SPEC.md §6.7). P00 owns this file; extractors are P03's sibling modules,
each exporting `EXTRACTORS: list[Extractor]`."""
from __future__ import annotations

import time
from dataclasses import asdict, dataclass, field
from typing import Any


@dataclass
class DetectInfo:
    kind: str
    mime: str | None
    ext: str
    lang: str | None
    encoding: str | None
    size: int


@dataclass
class Limits:
    max_chars: int
    plain_read_bytes: int
    pdf_pages: int
    archive_members: int
    mbox_messages: int
    zip_member_bytes: int
    timeout_s: float
    deadline: float | None = None    # time.monotonic() by which this run must be finished (None: timeout_s per call)

    @classmethod
    def from_constants(cls, deadline: float | None = None) -> "Limits":
        from sift import constants as c
        return cls(max_chars=c.get("limits.maxChars"), plain_read_bytes=c.get("limits.plainReadBytes"),
                   pdf_pages=c.get("limits.pdfPagesMac"), archive_members=c.get("limits.archiveMembers"),
                   mbox_messages=c.get("limits.mboxMessages"), zip_member_bytes=c.get("limits.zipMemberBytes"),
                   timeout_s=float(c.get("timeouts.textSec")), deadline=deadline)

    def remaining(self) -> float:
        """Seconds a subprocess started now may take: what is left of the run's deadline, never more than timeout_s
        (<= 0 once the deadline has passed). Every system tool an extractor starts gets this as its time limit, so
        the extractor reports its own E_TIMEOUT before the stage budget kills the worker."""
        if self.deadline is None:
            return float(self.timeout_s)
        return min(float(self.timeout_s), self.deadline - time.monotonic())

    def call_timeout(self, floor: float = 0.25) -> float:
        """remaining() for the next subprocess; raises SiftError(E_TIMEOUT) when less than `floor` seconds are left."""
        left = self.remaining()
        if left < floor:
            from sift.errors import E_TIMEOUT, SiftError
            raise SiftError(E_TIMEOUT, "took too long")
        return left


@dataclass
class Extracted:
    text: str = ""
    embedded_title: str = ""
    meta_text: str = ""
    symbols: str = ""
    symbol_defs: list[tuple[str, int, int, int]] | None = None   # (name, line, char_start, char_end) into text
    pages: list[tuple[int, int, int]] | None = None              # (page, char_start, char_end) into text
    cues: list[tuple[float, float, str]] | None = None           # subtitles -> transcript column with t segments
    needs_ocr: bool = False
    ocr_pages: list[int] | None = None
    fields: dict = field(default_factory=dict)   # files whitelist columns
    truncated: bool = False
    method: str = ""
    error: str | None = None                     # E_* code

    def to_dict(self) -> dict[str, Any]:
        return asdict(self)


class Extractor:
    name: str = ""
    exts: frozenset[str] = frozenset()
    kinds: frozenset[str] = frozenset()
    mimes: frozenset[str] = frozenset()
    priority: int = 0

    def accepts(self, info: DetectInfo) -> bool:
        return info.ext in self.exts or info.kind in self.kinds or (info.mime or "") in self.mimes

    def extract(self, path: str, info: DetectInfo, limits: Limits) -> Extracted:
        raise NotImplementedError
