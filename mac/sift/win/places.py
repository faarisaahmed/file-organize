"""Where Sift keeps its own things on Windows: everything below %LOCALAPPDATA%\\Sift (never roaming, never OneDrive)."""
from __future__ import annotations

import os
from pathlib import Path


def base() -> Path:
    v = os.environ.get("LOCALAPPDATA")
    return (Path(v) if v else Path.home() / "AppData" / "Local") / "Sift"


def folder(kind: str) -> Path:
    """'data' | 'cache' | 'logs'"""
    return base() if kind == "data" else base() / kind


def timezone() -> str | None:
    """The IANA name of the PC's time zone ('Europe/Lisbon'); Windows has its own names for them."""
    try:
        import tzlocal
        return tzlocal.get_localzone_name()
    except Exception:  # noqa: BLE001 - an unknown zone: the shared code uses the local offset
        return None


def language() -> str | None:
    """The user's language as a BCP 47 tag."""
    import ctypes
    buf = ctypes.create_unicode_buffer(85)
    return buf.value if ctypes.WinDLL("kernel32").GetUserDefaultLocaleName(buf, 85) else None
