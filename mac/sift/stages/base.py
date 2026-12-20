"""Stage plug-in interface (docs/SPEC.md §6.7). P00 owns this file; stages live in sibling modules
(hash: P02; meta, text: P03; ocr, labels, video, speech: P04), each exporting a module-level `STAGE`."""
from __future__ import annotations

from dataclasses import asdict, dataclass, field, fields
from typing import Any, Callable, Protocol

# every column of `files`, in schema order (site/app/shared/schema.sql)
FILE_COLUMNS = (
    "id", "root_id", "rel_path", "path", "folder", "name", "name_key", "ext", "kind", "mime", "lang", "size",
    "mtime", "ctime", "taken_at", "best_date", "inode", "quick_hash", "content_hash", "duration", "width",
    "height", "pages", "gps", "embedded_title", "camera", "audio_tags", "audio_track", "subtitles", "has_text",
    "has_ocr", "has_speech", "cats", "smart_title", "junk_name", "favorite", "last_opened", "sensitivity",
    "status", "error", "missing_since", "first_seen", "indexed_at",
)

# files columns a StageResult may set (§6.7)
FILES_WHITELIST = frozenset({
    "kind", "mime", "lang", "ctime", "taken_at", "duration", "width", "height", "pages", "gps", "embedded_title",
    "camera", "audio_tags", "audio_track", "subtitles", "content_hash", "quick_hash",
})
# doc_text columns a StageResult may set (never title, labels, tags: derived by repo.set_flags)
DOC_WHITELIST = frozenset({"name", "path", "symbols", "meta", "content", "ocr", "transcript"})
LANES = ("io", "vision", "speech", "video")


@dataclass
class FileRow:
    id: int
    root_id: int
    rel_path: str
    path: str
    folder: str
    name: str
    name_key: str
    ext: str
    kind: str
    mime: str | None = None
    lang: str | None = None
    size: int = 0
    mtime: float = 0.0
    ctime: float | None = None
    taken_at: float | None = None
    best_date: float = 0.0
    inode: int | None = None
    quick_hash: str | None = None
    content_hash: str | None = None
    duration: float | None = None
    width: int | None = None
    height: int | None = None
    pages: int | None = None
    gps: int = 0
    embedded_title: str | None = None
    camera: str | None = None
    audio_tags: int = 0
    audio_track: int | None = None
    subtitles: int = 0
    has_text: int = 0
    has_ocr: int = 0
    has_speech: int = 0
    cats: int = 0
    smart_title: str | None = None
    junk_name: int = 0
    favorite: int = 0
    last_opened: float | None = None
    sensitivity: int = 0
    status: str = "ok"
    error: str | None = None
    missing_since: float | None = None
    first_seen: float = 0.0
    indexed_at: float | None = None
    abspath: str = ""          # == path on Mac
    root_kind: str = "path"    # roots.kind

    @classmethod
    def from_row(cls, row: dict[str, Any], root_kind: str = "path") -> "FileRow":
        names = {f.name for f in fields(cls)}
        kw = {k: row[k] for k in row if k in names}
        kw.setdefault("abspath", row.get("path", ""))
        kw["root_kind"] = row.get("root_kind", root_kind) or root_kind
        return cls(**kw)

    def to_dict(self) -> dict[str, Any]:
        return asdict(self)


@dataclass
class StageResult:
    doc: dict[str, str] | None = None
    files: dict[str, object] | None = None
    segments: dict[str, list[dict]] | None = None
    labels: list[dict] | None = None
    enqueue: dict[str, int] | None = None
    enqueue_args: dict[str, dict] | None = None
    skip: str | None = None
    error: dict | None = None
    producer: str | None = None

    def validate(self) -> "StageResult":
        if self.doc:
            bad = set(self.doc) - DOC_WHITELIST
            if bad:
                raise ValueError(f"StageResult.doc may not set {sorted(bad)}")
        if self.files:
            bad = set(self.files) - FILES_WHITELIST
            if bad:
                raise ValueError(f"StageResult.files may not set {sorted(bad)}")
        return self

    def to_dict(self) -> dict[str, Any]:
        return asdict(self)


class StageContext(Protocol):
    """Provided by P02 for each task."""
    settings: dict
    tmp_dir: str
    deadline: float
    log: Any

    def model_path(self, id: str) -> str | None: ...
    def cancelled(self) -> bool: ...


class Stage:
    name: str = ""
    lane: str = "io"
    version: int = 1
    priority: int = 1
    requires: tuple[str, ...] = ()
    needs_model: str | None = None
    needs_ffmpeg: bool = False
    isolated: bool = True

    def applies(self, f: FileRow) -> bool:
        return False

    def priority_for(self, f: FileRow) -> int:
        return self.priority

    def cost(self, f: FileRow) -> float:
        return 1.0

    def timeout(self, f: FileRow) -> float:
        return 30.0

    def run(self, f: FileRow, ctx: StageContext, args: dict | None) -> StageResult:
        raise NotImplementedError


# Unknown duration (streamed WebM/Opus from MediaRecorder and web recorders carries none): estimate it from the
# file size at a low voice bitrate (12 kbit/s, below typical Opus voice notes), so the estimate errs long, capped
# at the Mac speech limit (3 h). A flat base budget would kill an hour-long recording after 2 minutes.
UNKNOWN_DURATION_BYTES_PER_SEC = 1500.0
UNKNOWN_DURATION_MAX_SEC = 10800.0


def media_timeout(duration: float | None, per_sec: float, size: int | None = None) -> float:
    """§7.5: timeouts.mediaBaseSec + duration x mediaPerSec. When the duration is unknown (None or 0) and the file
    size is known, the duration is estimated from the size (UNKNOWN_DURATION_BYTES_PER_SEC, capped at
    limits.speechMaxSecMac)."""
    from sift import constants
    base = float(constants.get("timeouts.mediaBaseSec", 120))
    secs = max(0.0, float(duration or 0.0))
    if secs <= 0.0 and size:
        cap = float(constants.get("limits.speechMaxSecMac", UNKNOWN_DURATION_MAX_SEC) or UNKNOWN_DURATION_MAX_SEC)
        secs = min(cap, max(0.0, float(size)) / UNKNOWN_DURATION_BYTES_PER_SEC)
    return base + secs * per_sec


DEADLINE_MARGIN = 0.10      # share of a stage budget a run keeps free (result mapping, IPC back to the scheduler)


def run_deadline(budget: float, ctx: Any = None, margin: float = DEADLINE_MARGIN) -> float:
    """time.monotonic() by which a stage run must finish its own work: the stage budget, capped by what is left of
    ctx.deadline (a time.time() value set by the scheduler) when there is one, minus `margin` of the budget. Stages
    pass the time left before it to each subprocess they start, so a slow file ends with the stage's own E_TIMEOUT
    or partial result instead of the worker being killed at the budget."""
    import time
    budget = max(0.0, float(budget))
    left = budget
    try:
        left = min(budget, float(ctx.deadline) - time.time())
    except (TypeError, ValueError, AttributeError):
        pass
    return time.monotonic() + left - budget * margin


__all__ = ["FILE_COLUMNS", "FILES_WHITELIST", "DOC_WHITELIST", "LANES", "FileRow", "StageResult", "StageContext",
           "Stage", "media_timeout", "run_deadline", "DEADLINE_MARGIN", "field", "Callable"]
