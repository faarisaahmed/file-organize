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


KNOWN = {"Desktop": "B4BFCC3A-DB2C-424C-B029-7FE99A87C641", "Documents": "FDD39AD0-238F-46AF-ADB4-6C85480369C7",
         "Downloads": "374DE290-123F-4565-9164-39C4925E467B", "Pictures": "33E28130-4E1E-4676-835A-98395C3BC3BB",
         "Videos": "18989B1D-99B5-455B-841C-AB7C74E4DDFC", "Music": "4BD8D571-6D19-48D3-BE97-422220080E43"}



def _known(guid: str) -> str | None:
    import ctypes
    import uuid
    shell, ole, out = ctypes.WinDLL("shell32"), ctypes.WinDLL("ole32"), ctypes.c_void_p()
    shell.SHGetKnownFolderPath.argtypes = [ctypes.c_void_p, ctypes.c_uint32, ctypes.c_void_p, ctypes.c_void_p]
    ole.CoTaskMemFree.argtypes = [ctypes.c_void_p]
    if shell.SHGetKnownFolderPath((ctypes.c_byte * 16).from_buffer_copy(uuid.UUID(guid).bytes_le), 0, None, ctypes.byref(out)) != 0:
        return None
    try:
        return ctypes.wstring_at(out)
    finally:
        ole.CoTaskMemFree(out)


def known_folder(name: str) -> str | None:
    """Where the user's Documents, Pictures … are now (OneDrive's backup moves them). None: the usual place."""
    profile = _known("5E6C858F-0E22-4760-9AFE-EA3317B67173")
    if (profile or "").lower() != os.environ.get("USERPROFILE", "").lower():
        return None                                              # tests with a home of their own
    path = _known(KNOWN[name])
    return path if path and os.path.isdir(path) else None
