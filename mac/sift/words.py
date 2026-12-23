"""Messages are written for the Mac; `say()` gives them in Windows' words there and unchanged on a Mac."""
from __future__ import annotations

import sys

_WINDOWS = (
    ("in iCloud, not downloaded", "only online, not on this PC"), ("in iCloud and not downloaded", "only online and not on this PC"),
    ("iCloud Drive or another cloud folder", "OneDrive or another cloud folder"),
    ("a drive without a Trash", "a drive without a Recycle Bin"), ("no Trash on", "no Recycle Bin on"), ("the Trash", "the Recycle Bin"),
    ("to Trash", "to Recycle Bin"),
)


def say(text: str, windows: bool = sys.platform == "win32") -> str:
    if windows:
        if text == "Trash":
            return "Recycle Bin"
        for a, b in _WINDOWS:
            text = text.replace(a, b)
    return text
