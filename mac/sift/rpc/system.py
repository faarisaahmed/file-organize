"""engineInfo, status, dismissNotice (docs/SPEC.md §6.2, §9.3; owner P00)."""
from __future__ import annotations

import os
import sys
import unicodedata
from pathlib import Path
from typing import Any

from sift import __version__, capabilities, constants, paths


def _commit() -> str:
    env = os.environ.get("SIFT_COMMIT")
    if env:
        return env[:40]
    try:
        git = paths.REPO_ROOT / ".git"
        head = (git / "HEAD").read_text().strip()
        if head.startswith("ref: "):
            ref = git / head[5:]
            if ref.is_file():
                return ref.read_text().strip()[:12]
            packed = git / "packed-refs"
            if packed.is_file():
                for line in packed.read_text().splitlines():
                    if line.endswith(" " + head[5:]):
                        return line.split()[0][:12]
            return ""
        return head[:12]
    except OSError:
        return ""


def places() -> list[dict]:
    """The user's standard folders [{id, name, path}] for the sidebar, in Finder's order. The paths come from the home folder and
    from a link that stands in it. Nothing here opens or lists one of the folders: they may not be added to Sift, and on the
    Mac that alone would bring up the question whether Sift may read them."""
    windows = sys.platform == "win32"
    names = ("Desktop", "Documents", "Downloads", "Pictures", "Videos" if windows else "Movies", "Music")
    out = []
    try:
        home = os.path.realpath(os.path.expanduser("~"))
        for name in names:
            path = f"{home}/{name}"
            if windows:
                path = os.path.expanduser(f"~/{name}")       # Windows knows where the user or OneDrive moved it
            elif os.path.islink(path):
                path = os.path.normpath(os.path.join(home, os.readlink(path)))
            out.append({"id": name.lower(), "name": name, "path": unicodedata.normalize("NFC", path)})
    except OSError:
        return []
    return out


def empty_queue_status() -> dict:
    return {"paused": False, "pauseReason": None, "pausedUntil": None, "throttled": False, "lanes": {}, "stages": {},
            "coverage": {"files": 0, "text": 0, "ocr": 0, "speech": 0, "video": 0, "labels": 0}, "failed": 0,
            "failedByReason": {}, "blockedByReason": {}, "current": None, "scanning": [], "keptPrivate": 0}


def engine_info(ctx: Any) -> dict:
    state = ctx.state
    caps = getattr(state, "caps", None) or capabilities.compute(state)
    return {"engine": "mac", "platform": "windows" if sys.platform == "win32" else "mac", "version": __version__, "commit": _commit(), "capabilities": caps,
            "places": places(), "limits": {"maxFiles": None, "rankCap": int(constants.get("search.rankCap", 20000))}}


def status(ctx: Any) -> dict:
    svc = ctx.services
    sched, roots, models = svc.get("scheduler"), svc.get("roots"), svc.get("models")
    return {"queue": sched.status() if sched else empty_queue_status(),
            "roots": roots.list() if roots else [],
            "models": models.list() if models else [],
            "notices": list(ctx.state.notices.values()),
            "settings": ctx.settings.all()}


def dismiss_notice(ctx: Any, id: str) -> None:
    ctx.state.notices.pop(str(id), None)
    return None


METHODS = {"engineInfo": engine_info, "status": status, "dismissNotice": dismiss_notice}
