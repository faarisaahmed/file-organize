"""Logging (docs/SPEC.md §9.9): ~/Library/Logs/Sift/sift.log, rotated 5 x 2 MB, 0600.

INFO never contains queries, extracted text, full paths or exception messages. Use `redact(path)` for
paths (basename only unless DEBUG) and `exc_summary(e)` for exceptions. SIFT_DEV=1 logs to stderr at DEBUG.
"""
from __future__ import annotations

import logging
import logging.handlers
import os
import sys

from sift import paths

LOGGER_NAME = "sift"
_configured = False


def setup(level: str = "info") -> logging.Logger:
    global _configured
    root = logging.getLogger(LOGGER_NAME)
    dev = os.environ.get("SIFT_DEV") == "1"
    lvl = logging.DEBUG if dev else getattr(logging, str(level).upper(), logging.INFO)
    root.setLevel(lvl)
    if _configured:
        return root
    for h in list(root.handlers):
        root.removeHandler(h)
    fmt = logging.Formatter("%(asctime)s %(levelname)s %(name)s: %(message)s")
    if dev:
        h: logging.Handler = logging.StreamHandler(sys.stderr)
    else:
        f = paths.ensure_private_file(paths.log_dir() / "sift.log")
        # §5.5 "rotated 5 × 2 MB": sift.log plus 4 rotated files
        h = logging.handlers.RotatingFileHandler(f, maxBytes=2 * 1024 * 1024, backupCount=4, encoding="utf-8")
    h.setFormatter(fmt)
    root.addHandler(h)
    root.propagate = False
    _configured = True
    return root


def close() -> None:
    """Before "Delete all Sift data" removes the log: Windows does not delete a file that is open. Nothing is logged after it."""
    root = logging.getLogger(LOGGER_NAME)
    for h in list(root.handlers):
        root.removeHandler(h)
        h.close()
    root.addHandler(logging.NullHandler())


def get(name: str = "") -> logging.Logger:
    return logging.getLogger(LOGGER_NAME + ("." + name if name else ""))


def is_debug() -> bool:
    return logging.getLogger(LOGGER_NAME).isEnabledFor(logging.DEBUG)


def redact(path: str | os.PathLike | None) -> str:
    """Basename only unless DEBUG."""
    if path is None:
        return "-"
    p = os.fspath(path)
    return p if is_debug() else os.path.basename(p.rstrip("/")) or "/"


def exc_summary(e: BaseException, code: str | None = None, file_id: int | None = None) -> str:
    """'TypeName E_CODE #id' at INFO; the message is appended only at DEBUG."""
    parts = [type(e).__name__]
    c = code or getattr(e, "code", None)
    if c:
        parts.append(str(c))
    if file_id is not None:
        parts.append(f"#{file_id}")
    if is_debug():
        parts.append(repr(str(e))[:500])
    return " ".join(parts)
