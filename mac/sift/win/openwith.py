"""Open a file with another app on Windows (twin of sift.shell.openwith): Windows' own "Open with" dialog.

The dialog lists the apps, starts the one that is picked and never changes the default app (Windows 10 and newer ignore every
flag for that; older ones hide the box). It takes one file at a time. A list inside Sift would need the shell's COM handler
objects by hand, so there is none, and no app is remembered.
"""
from __future__ import annotations

import ctypes
from ctypes import wintypes as W
from typing import Any, Optional

from sift.errors import E_IO, E_UNSUPPORTED, SiftError
from sift.win import native

LIST = False
OAIF_EXEC, OAIF_HIDE_REGISTRATION = 0x4, 0x20
CANCELLED = 0x800704C7                                  # HRESULT_FROM_WIN32(ERROR_CANCELLED)


class OPENASINFO(ctypes.Structure):
    _fields_ = [("pcszFile", W.LPCWSTR), ("pcszClass", W.LPCWSTR), ("oaifInFlags", ctypes.c_int)]


def _show(hwnd: Optional[int], info: OPENASINFO) -> int:
    fn = native.shell32.SHOpenWithDialog
    fn.argtypes, fn.restype = [W.HWND, ctypes.POINTER(OPENASINFO)], ctypes.c_long
    return fn(hwnd, ctypes.byref(info)) & 0xFFFFFFFF


def _hwnd() -> Optional[int]:
    try:
        return int(native._window.native.Handle.ToInt64())
    except Exception:  # noqa: BLE001 - no window (Sift runs in the browser): the dialog stands alone
        return None


def dialog(path: str) -> bool:
    """False when the user closed it without picking an app."""
    info = OPENASINFO(native.shell_path(path), None, OAIF_EXEC | OAIF_HIDE_REGISTRATION)
    native.ole32.CoInitializeEx(None, 2)
    try:
        hr = _show(_hwnd(), info)
    finally:
        native.ole32.CoUninitialize()
    if hr == CANCELLED:
        return False
    if hr & 0x80000000:
        raise SiftError(E_IO, "This file did not open.")
    return True


def has_dialogs() -> bool:
    return True


# The rest of the Mac module: there is no list of apps here (LIST is False), so nothing asks for these.
def _none(*_a: Any) -> Any:
    raise SiftError(E_UNSUPPORTED, "Windows shows its own list of apps.")


def describe(app: str) -> Any:
    return _none(app)


def default_app(path: str) -> Any:
    return _none(path)


def apps_for(path: str) -> Any:
    return _none(path)


def find(bundle: str, path: str) -> Any:
    return _none(bundle, path)


def icon(app: str) -> Any:
    return _none(app)


def open_files(paths: list, app: str) -> Any:
    return _none(paths, app)


def pick_app(message: str) -> Any:
    return _none(message)


def confirm(title: str, text: str) -> Any:
    return _none(title, text)
