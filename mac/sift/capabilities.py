"""Capability flags of the Mac engine (docs/SPEC.md §6.5). Same keys/order as CAPABILITY_FLAGS in contract.js."""
from __future__ import annotations

from typing import Any

CAPABILITY_FLAGS = (
    "fileInput", "directoryPicker", "nativeFolderDialog", "persistentFolderAccess", "watchFolders", "snapshotRoots",
    "organize", "renameFiles", "moveFiles", "systemTrash", "siftTrash", "revealInFileManager", "openWithDefaultApp",
    "quickLook", "ocrImages", "imageLabels", "videoText", "transcribeAudio", "pdfPageRender", "frameExtraction",
    "threads", "webgpu", "offline", "serviceWorker", "jobsSurviveReload", "privacyNetLog", "exportIndex",
    "autoBackupFile", "semanticSearch", "imageSearch",
)

MAC_STATIC = {
    "fileInput": False, "directoryPicker": False, "nativeFolderDialog": True, "persistentFolderAccess": True,
    "watchFolders": True, "snapshotRoots": False, "organize": True, "renameFiles": True, "moveFiles": True,
    "systemTrash": True, "siftTrash": False, "revealInFileManager": True, "openWithDefaultApp": True,
    "quickLook": True, "ocrImages": True, "imageLabels": True, "pdfPageRender": True, "threads": True,
    "webgpu": False, "offline": True, "serviceWorker": False, "jobsSurviveReload": True, "privacyNetLog": True,
    "exportIndex": True, "autoBackupFile": False,
    # v2 (docs/V2-PLAN.md §7.1): meaning search arrives on the Mac with W3-MAC; photo search is browser-only in v2
    "semanticSearch": False, "imageSearch": False,
}


def compute(state: Any = None) -> dict[str, bool]:
    from sift import ffmpeg
    has_ff = ffmpeg.find() is not None
    caps = dict(MAC_STATIC)
    caps["videoText"] = has_ff
    caps["transcribeAudio"] = has_ff
    caps["frameExtraction"] = has_ff
    return {k: bool(caps[k]) for k in CAPABILITY_FLAGS}
