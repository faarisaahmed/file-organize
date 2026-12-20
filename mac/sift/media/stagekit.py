"""Helpers shared by P04's stages (ocr, labels, video, speech; docs/SPEC.md §6.7, §7). Owner: P04.

Kept free of heavy imports: stage modules are imported by `sift.stages.discover()` in the main process, while
`run()` executes in the lane worker processes.
"""
from __future__ import annotations

import time
from typing import Any, Callable, Optional

from sift import constants
from sift.errors import E_CANCELLED, E_CORRUPT, E_DATALESS, E_IO, E_TIMEOUT, SiftError
from sift.stages.base import FileRow, StageResult

IMAGE_EXCLUDED_EXTS = frozenset({"svg", "svgz"})      # rasterised only for previews (§12 G8), never read by Vision
RETRYABLE = frozenset({E_IO, E_TIMEOUT})


def ext_of(f: FileRow) -> str:
    return str(f.ext or "").lower().lstrip(".")


def eligible(f: FileRow) -> bool:
    """Not names-only, present, a regular indexed row."""
    return int(f.sensitivity or 0) == 0 and (f.status or "ok") == "ok"


def is_vision_image(f: FileRow) -> bool:
    return f.kind == "image" and ext_of(f) not in IMAGE_EXCLUDED_EXTS


def forced(args: Optional[dict]) -> bool:
    """`prioritize(ids, {include:[stage]})` enqueues with args {'forced': True}: duration limits are ignored."""
    return bool(isinstance(args, dict) and args.get("forced"))


def const(dotted: str, default: Any) -> Any:
    v = constants.get(dotted, default)
    return default if v is None else v


def cancel_fn(ctx: Any) -> Callable[[], bool]:
    """ctx.cancelled() as a plain callable (the media modules raise E_CANCELLED when it turns true)."""
    def fn() -> bool:
        try:
            return bool(ctx.cancelled())
        except Exception:  # noqa: BLE001
            return False
    return fn


def time_left(ctx: Any, floor: float = 30.0) -> float:
    try:
        return max(floor, float(ctx.deadline) - time.time())
    except (TypeError, ValueError, AttributeError):
        return 3600.0


def error(code: str, message: str, retry: bool, producer: Optional[str] = None) -> StageResult:
    return StageResult(error={"code": code, "message": message[:200], "retry": bool(retry)}, producer=producer)


def from_exception(e: BaseException, ctx: Any, producer: str) -> StageResult:
    """SiftError -> stage error (E_DATALESS: never retried, the writer marks it skipped). A cancel that happened
    because the budget ran out is E_TIMEOUT (retryable), not a user cancel."""
    if isinstance(e, SiftError):
        if e.code == E_CANCELLED:
            try:
                late = time.time() >= float(ctx.deadline)
            except (TypeError, ValueError, AttributeError):
                late = False
            if late:
                return error(E_TIMEOUT, "took too long", True, producer)
            return error(E_CANCELLED, "stopped", True, producer)
        return error(e.code, e.message, e.code in RETRYABLE, producer)
    if isinstance(e, MemoryError):
        return error(E_CORRUPT, "out of memory", True, producer)
    if isinstance(e, OSError):
        return error(E_IO, "couldn't open", True, producer)
    return error(E_CORRUPT, type(e).__name__, False, producer)


def lines_to_doc(groups: list[tuple[Optional[int], list[dict]]]) -> tuple[str, list[dict]]:
    """[(page or None, [{text, box}])] -> (doc text, segments rows {char_start, char_end, box[, page]}): one line per
    OCR line joined by '\\n' (a blank line between pages); offsets in code points (§6.9)."""
    parts: list[str] = []
    rows: list[dict] = []
    pos = 0
    for page, lines in groups:
        clean = [(" ".join(str(ln.get("text") or "").split()), ln) for ln in lines or []]
        clean = [(t, ln) for t, ln in clean if t]
        for j, (text, ln) in enumerate(clean):
            if parts:
                sep = "\n\n" if (j == 0 and page is not None) else "\n"
                parts.append(sep)
                pos += len(sep)
            row = {"char_start": pos, "char_end": pos + len(text), "box": [round(float(x), 6) for x in ln["box"]]}
            if page is not None:
                row["page"] = int(page)
            rows.append(row)
            parts.append(text)
            pos += len(text)
    return "".join(parts), rows


__all__ = ["eligible", "is_vision_image", "ext_of", "forced", "const", "cancel_fn", "time_left", "error",
           "from_exception", "lines_to_doc", "E_DATALESS"]
