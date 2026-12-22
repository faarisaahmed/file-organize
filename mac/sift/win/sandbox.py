"""The reader sandbox: what it is made of (twin of sift.pipeline.sandbox_exec; docs/WINDOWS-APP.md §3). launcher.py starts it.

AppContainer "Sift.Reader" without any capability: no network, and no file that does not name the container. `prepare()` names it on
the program's folder (read), the helpers (read) and Sift's temp folder (change). From a source checkout the Python folders are changed
only with SIFT_SANDBOX_GRANT=1 (CI): Sift does not edit the permissions of somebody's Python.
"""
from __future__ import annotations

import ctypes
import os
import sys
import threading
from pathlib import Path
from typing import Optional

from sift import paths
from sift.win import acl

NAME = "Sift.Reader"
P = ctypes.c_void_p
_lock = threading.Lock()
_sid: Optional[str] = None
_ready: Optional[bool] = None
why = ""                                         # why there is no sandbox (log, tests)


def _userenv() -> ctypes.WinDLL:
    u = ctypes.WinDLL("userenv")
    u.CreateAppContainerProfile.argtypes = [ctypes.c_wchar_p, ctypes.c_wchar_p, ctypes.c_wchar_p, P, ctypes.c_uint32,
                                            ctypes.POINTER(P)]
    u.CreateAppContainerProfile.restype = ctypes.c_long
    u.DeriveAppContainerSidFromAppContainerName.argtypes = [ctypes.c_wchar_p, ctypes.POINTER(P)]
    u.DeriveAppContainerSidFromAppContainerName.restype = ctypes.c_long
    u.DeleteAppContainerProfile.argtypes = [ctypes.c_wchar_p]
    u.DeleteAppContainerProfile.restype = ctypes.c_long
    return u


def container_sid() -> str:
    """The container's SID as text; the container is registered for this user when it is new (no admin rights needed)."""
    global _sid
    if _sid is None:
        u, sid = _userenv(), P()
        hr = u.CreateAppContainerProfile(NAME, "Sift reader", "Reads files for Sift without network or file access", None, 0,
                                         ctypes.byref(sid))
        if hr & 0xFFFFFFFF == 0x800700B7:                       # it exists
            hr = u.DeriveAppContainerSidFromAppContainerName(NAME, ctypes.byref(sid))
        if hr < 0:
            raise OSError(f"no AppContainer (0x{hr & 0xFFFFFFFF:08x})")
        try:
            _sid = acl.sid_text(sid)
        finally:
            ctypes.WinDLL("advapi32").FreeSid(sid)
    return _sid


def remove() -> None:
    """Uninstall: forget the container."""
    _userenv().DeleteAppContainerProfile(NAME)


def frozen() -> bool:
    return bool(getattr(sys, "frozen", False))


def program_dirs() -> list[str]:
    if frozen():
        return [str(Path(sys.executable).parent)]
    out = [sys.base_prefix, sys.prefix, str(paths.REPO_ROOT)]
    from sift import ffmpeg
    found = ffmpeg.find()
    if found:
        out.append(os.path.dirname(found[0]))
    return list(dict.fromkeys(os.path.abspath(p) for p in out))


def _prepare() -> bool:
    global why
    try:
        sid = container_sid()
        if frozen() or os.environ.get("SIFT_SANDBOX_GRANT") == "1":
            for d in program_dirs():
                acl.grant(d, sid, acl.READ)
        acl.grant(str(paths.models_dir()), sid, acl.READ)
        acl.grant(str(paths.tmp_dir()), sid, acl.MODIFY)
        cache = os.environ.get("SIFT_MODELS_CACHE")
        if cache and os.path.isdir(cache) and os.environ.get("SIFT_SANDBOX_GRANT") == "1":
            acl.grant(cache, sid, acl.READ)
        return True
    except OSError as e:
        why = f"{type(e).__name__} {getattr(e, 'winerror', None) or e}"
        from sift import log
        log.get("win.sandbox").warning("no sandbox: %s", why)
        return False


def available() -> bool:
    """The container exists and may read the program. Tried once per process."""
    global _ready
    if os.environ.get("SIFT_NO_SANDBOX") == "1":
        return False
    with _lock:
        if _ready is None:
            _ready = _prepare()
        return _ready


__all__ = ["available", "container_sid", "remove", "program_dirs", "NAME"]
