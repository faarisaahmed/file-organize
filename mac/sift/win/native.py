"""Windows integration (twin of sift.shell.native, same functions): open, show in Explorer, Recycle Bin, folder dialogs, volumes.

Never a shell string: ShellExecute gets one path that came out of the index. A type that can run code is shown in Explorer
instead of opened.
"""
from __future__ import annotations

import ctypes
import errno
import os
import stat
from ctypes import wintypes as W
from typing import Any, Optional

from sift.errors import E_IO, E_NOT_FOUND, E_UNSUPPORTED, SiftError
from sift.organize import winnames
from sift.win import recycle, wos, wpath

# what Windows runs, installs, mounts or imports on a double click (Office's own warnings cover macro documents)
RISKY_EXTS = frozenset((
    "exe com scr pif cpl msi msp msu mst msix msixbundle appx appxbundle appinstaller application appref-ms gadget "
    "bat cmd ps1 ps1xml ps2 psc1 psd1 psm1 vb vbs vbe js jse mjs ws wsf wsh wsc sct hta jar jnlp reg inf ins isp scf lnk "
    "url website library-ms search-ms searchconnector-ms settingcontent-ms diagcab diagcfg diagpkg theme themepack "
    "deskthemepack msc mmc chm hlp dll ocx sys drv xll wll iso img vhd vhdx py pyw pyz pyc rb pl sh bash app command pkg "
    "dmg rdp ica shb shs crt cer der grp job prf ade adp mde").split())
DOCUMENT_KINDS = frozenset(("document", "pdf", "text", "ebook", "email", "spreadsheet", "presentation", "image", "video",
                            "audio"))
PRIVACY_PANES: dict = {}
_window: Any = None

shell32 = ctypes.WinDLL("shell32", use_last_error=True)
k32 = ctypes.WinDLL("kernel32", use_last_error=True)
ole32 = ctypes.WinDLL("ole32")
shell32.ShellExecuteW.argtypes = [W.HWND, W.LPCWSTR, W.LPCWSTR, W.LPCWSTR, W.LPCWSTR, ctypes.c_int]
shell32.ShellExecuteW.restype = ctypes.c_void_p
shell32.ILCreateFromPathW.argtypes = [W.LPCWSTR]
shell32.ILCreateFromPathW.restype = ctypes.c_void_p
shell32.ILFree.argtypes = [ctypes.c_void_p]
shell32.SHOpenFolderAndSelectItems.argtypes = [ctypes.c_void_p, W.UINT, ctypes.c_void_p, W.DWORD]
k32.GetVolumePathNameW.argtypes = [W.LPCWSTR, W.LPWSTR, W.DWORD]
k32.GetVolumeNameForVolumeMountPointW.argtypes = [W.LPCWSTR, W.LPWSTR, W.DWORD]
k32.GetVolumeInformationW.argtypes = [W.LPCWSTR, W.LPWSTR, W.DWORD, ctypes.POINTER(W.DWORD), ctypes.POINTER(W.DWORD),
                                      ctypes.POINTER(W.DWORD), W.LPWSTR, W.DWORD]
k32.GetDriveTypeW.argtypes = [W.LPCWSTR]


def set_window(window: Any) -> None:
    global _window
    _window = window


def is_launch_risky(path: str, kind: Optional[str] = None) -> bool:
    name = wpath.basename(path).rstrip(". ")
    ext = name.rsplit(".", 1)[1].lower() if "." in name else ""
    if ext in RISKY_EXTS:
        return True
    if not ext and kind not in DOCUMENT_KINDS:
        return True                                              # no type: Windows would ask what to run it with
    try:
        return not stat.S_ISREG(wos.lstat(path).st_mode)
    except OSError:
        return True


def shell_path(path: str) -> str:
    """The path for Windows' own programs: as it is spelled on the disk. They leave out a dot or a space at the end of a name
    and would take another file, so such names are refused."""
    s = wos.real(path)
    if winnames.ends_badly(s):
        raise SiftError(E_UNSUPPORTED, "Windows can't open a name that ends in a dot or a space. Rename it first.")
    return wpath.native(s)


def open_default(path: str, kind: Optional[str] = None) -> bool:
    if is_launch_risky(path, kind):
        reveal(path)
        return False
    return (shell32.ShellExecuteW(None, "open", shell_path(path), None, None, 1) or 0) > 32


def reveal(path: str) -> None:
    """Open the folder in Explorer with the file selected."""
    ole32.CoInitializeEx(None, 2)
    try:
        item = shell32.ILCreateFromPathW(shell_path(path))
        if not item:
            raise SiftError(E_NOT_FOUND, "Windows can't find this file.")
        try:
            if shell32.SHOpenFolderAndSelectItems(item, 0, None, 0) < 0:
                raise SiftError(E_IO, "Explorer could not show this file.")
        finally:
            shell32.ILFree(item)
    finally:
        ole32.CoUninitialize()


def quick_look(paths: list[str]) -> None:
    """Windows has none; the capability is off and the page uses its own viewer."""


def quick_look_close() -> None:
    pass


def to_trash(path: str) -> str:
    return recycle.to_bin(path)


def trash_supported(path: str) -> bool:
    return recycle.supported(path)


def pick_folders() -> list[str]:
    return _dialog(True)


def pick_destination() -> Optional[str]:
    r = _dialog(False)
    return r[0] if r else None


def _dialog(multiple: bool) -> list[str]:
    if _window is None:
        return []
    import webview  # type: ignore
    res = _window.create_file_dialog(webview.FileDialog.FOLDER, directory=os.path.expanduser("~"), allow_multiple=multiple)
    return [wpath.internal(str(p)) for p in (res or [])]


def open_privacy_settings(kind: str = "files") -> None:
    """Windows has no switch for this: a folder that is refused belongs to somebody else."""


def probe_access(folder: str) -> dict:
    try:
        if not wpath.isdir(folder):
            return {"ok": False, "state": "missing" if not wpath.lexists(folder) else "not_a_directory"}
        with wos.scandir(folder) as it:
            next(it, None)
        return {"ok": True, "state": "ok"}
    except FileNotFoundError:
        return {"ok": False, "state": "missing"}
    except PermissionError:
        return {"ok": False, "state": "posix_denied"}
    except NotADirectoryError:
        return {"ok": False, "state": "not_a_directory"}
    except OSError as e:
        return {"ok": False, "state": "error", "errno": e.errno or errno.EIO}


def volume_root(path: str) -> str:
    """'C:\\' (or the folder a volume is mounted in) for a path."""
    buf = ctypes.create_unicode_buffer(1024)
    if not k32.GetVolumePathNameW(wpath.native(path), buf, 1024):
        raise ctypes.WinError(ctypes.get_last_error())
    return buf.value


def volume_info(path: str) -> dict:
    """{uuid, name, removable, case_sensitive, local}: uuid = the volume's GUID, or its serial number (network drives)."""
    info: dict = {"uuid": None, "name": None, "removable": False, "case_sensitive": False, "local": True}
    try:
        root = volume_root(path)
        kind = k32.GetDriveTypeW(root)                           # 2 removable, 3 fixed, 4 network, 5 CD
        info["removable"], info["local"] = kind in (2, 5), kind != 4
        guid, name, serial = ctypes.create_unicode_buffer(64), ctypes.create_unicode_buffer(261), W.DWORD()
        if k32.GetVolumeNameForVolumeMountPointW(root, guid, 64):
            info["uuid"] = guid.value.strip("\\?").replace("Volume", "").strip("{}")
        if k32.GetVolumeInformationW(root, name, 261, ctypes.byref(serial), None, None, None, 0):
            info["name"] = name.value or root.rstrip("\\")
            info["uuid"] = info["uuid"] or f"serial-{serial.value:08x}"
    except (OSError, ValueError):
        pass
    info["case_sensitive"] = bool(wos.pathconf(path, 11))
    return info
