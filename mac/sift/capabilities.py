"""Capability flags of the Mac engine (docs/SPEC.md §6.5). Same keys/order as CAPABILITY_FLAGS in contract.js."""
from __future__ import annotations

import sys
from typing import Any

CAPABILITY_FLAGS = (
    "fileInput", "directoryPicker", "nativeFolderDialog", "persistentFolderAccess", "watchFolders", "snapshotRoots",
    "organize", "renameFiles", "moveFiles", "systemTrash", "siftTrash", "revealInFileManager", "openWithDefaultApp",
    "openWith", "openWithList", "quickLook", "ocrImages", "imageLabels", "videoText", "transcribeAudio", "pdfPageRender", "frameExtraction",
    "threads", "webgpu", "offline", "serviceWorker", "jobsSurviveReload", "privacyNetLog", "exportIndex",
    "autoBackupFile", "semanticSearch", "imageSearch",
)

MAC_STATIC = {
    "fileInput": False, "directoryPicker": False, "nativeFolderDialog": True, "persistentFolderAccess": True,
    "watchFolders": True, "snapshotRoots": False, "organize": True, "renameFiles": True, "moveFiles": True,
    "systemTrash": True, "siftTrash": False, "revealInFileManager": True, "openWithDefaultApp": True,
    "openWith": True, "openWithList": True,         # another app; the list is macOS', Windows has its own dialog
    "quickLook": True, "ocrImages": True, "imageLabels": True, "pdfPageRender": True, "threads": True,
    "webgpu": False, "offline": True, "serviceWorker": False, "jobsSurviveReload": True, "privacyNetLog": True,
    "exportIndex": True, "autoBackupFile": False,
    # v2 (docs/V2-PLAN.md §7.1, §8): semanticSearch is on while the meaning helper is installed (refresh); photo search
    # by description is browser-only in v2 (the Mac has the labels of Apple Vision)
    "semanticSearch": False, "imageSearch": False,
}


def _meaning_ready(models: Any) -> bool:
    try:
        return any(m.get("feature") == "meaning" and m.get("state") == "ready" for m in models.list())
    except Exception:  # noqa: BLE001 - no model service (yet)
        return False


def refresh(state: Any, models: Any) -> None:
    """The model service's hook: update state.caps in place and tell the open pages (event `capabilities`)."""
    caps = getattr(state, "caps", None)
    on = _meaning_ready(models)
    if not isinstance(caps, dict) or not caps or caps.get("semanticSearch") is on:
        return
    caps["semanticSearch"] = on
    bus = getattr(state, "bus", None)
    if bus is not None:
        bus.publish("capabilities", {"capabilities": dict(caps)})


def compute(state: Any = None) -> dict[str, bool]:
    from sift import ffmpeg
    has_ff = ffmpeg.find() is not None
    caps = dict(MAC_STATIC)
    if sys.platform == "win32":
        from sift.win import capabilities as win
        caps.update(win.STATIC)
    caps["videoText"] = has_ff
    caps["transcribeAudio"] = has_ff
    caps["frameExtraction"] = has_ff
    caps["semanticSearch"] = _meaning_ready((getattr(state, "services", None) or {}).get("models"))
    return {k: bool(caps[k]) for k in CAPABILITY_FLAGS}
