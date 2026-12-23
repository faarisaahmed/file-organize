"""The Recycle Bin (docs/WINDOWS-APP.md §1): move a file there, learn where it went, and bring it back.

`to_bin` uses IFileOperation with a progress sink. The sink does two things: it stops the operation when Windows would delete the
file for good instead (no bin on that drive, bin switched off, file too big), and it reports the file's place inside
`$Recycle.Bin`, which Sift's undo needs. Undo is `rename` back; the bin's own note about the file (`$I…`) goes with it.
"""
from __future__ import annotations

import ctypes
import errno
import os
from ctypes import wintypes as W
from typing import Any

from sift.win import wos, wpath

HR = ctypes.c_long                                    # not HRESULT: ctypes would raise inside a callback
P = ctypes.c_void_p
ole32 = ctypes.WinDLL("ole32")
shell32 = ctypes.WinDLL("shell32")
S_OK, E_ABORT, E_NOINTERFACE = 0, -2147467260, -2147467262
FLAGS = 0x40 | 0x10 | 0x4 | 0x400 | 0x00080000        # ALLOWUNDO, NOCONFIRMATION, SILENT, NOERRORUI, FOFX_RECYCLEONDELETE
RECYCLES = 0x80                                       # TSF_DELETE_RECYCLE_IF_POSSIBLE


class GUID(ctypes.Structure):
    _fields_ = [("a", ctypes.c_uint32), ("b", ctypes.c_uint16), ("c", ctypes.c_uint16), ("d", ctypes.c_ubyte * 8)]

    def __init__(self, text: str) -> None:
        import uuid
        ctypes.memmove(ctypes.byref(self), uuid.UUID(text).bytes_le, 16)


CLSID_FileOperation = GUID("3AD05575-8857-4850-9277-11B85BDB8E09")
IID_IFileOperation = GUID("947AAB5F-0A5C-4C13-B4D6-4BF7836FC9F8")
IID_ISink = GUID("04B0F1A7-9490-44BC-96E1-4296A31252E2")
IID_IUnknown = GUID("00000000-0000-0000-C000-000000000046")
IID_IShellItem = GUID("43826D1E-E718-42EE-BC55-A1E261C37BFE")
ole32.CoInitializeEx.argtypes = [P, W.DWORD]
ole32.CoCreateInstance.argtypes = [P, P, W.DWORD, P, ctypes.POINTER(P)]
ole32.CoTaskMemFree.argtypes = [P]
shell32.SHCreateItemFromParsingName.argtypes = [W.LPCWSTR, P, P, ctypes.POINTER(P)]


def _method(obj: P, index: int, *types: Any) -> Any:
    vtbl = ctypes.cast(ctypes.cast(obj, ctypes.POINTER(P))[0], ctypes.POINTER(P))
    fn = ctypes.WINFUNCTYPE(HR, P, *types)(vtbl[index])
    return lambda *a: fn(obj, *a)


def _release(obj: P) -> None:
    if obj:
        _method(obj, 2)()


def _item_path(item: int) -> str | None:
    if not item:
        return None
    s = P()
    if _method(P(item), 5, W.DWORD, ctypes.POINTER(P))(0x80058000, ctypes.byref(s)) != S_OK or not s:   # SIGDN_FILESYSPATH
        return None
    try:
        return ctypes.wstring_at(s.value)
    finally:
        ole32.CoTaskMemFree(s)


class _Sink:
    """IFileOperationProgressSink; lives as long as the Python object."""

    def __init__(self) -> None:
        self.result: str | None = None
        self.hr = S_OK
        self.refused = False
        u, d, s = P, W.DWORD, W.LPCWSTR
        sigs = [(self._query, [P, ctypes.POINTER(P)]), (lambda *_: 1, []), (lambda *_: 1, []),
                (self._ok, []), (self._ok, [HR]), (self._ok, [d, u, s]), (self._ok, [d, u, s, HR, u]),
                (self._ok, [d, u, u, s]), (self._ok, [d, u, u, s, HR, u]), (self._ok, [d, u, u, s]),
                (self._ok, [d, u, u, s, HR, u]), (self._pre_delete, [d, u]), (self._post_delete, [d, u, HR, u]),
                (self._ok, [d, u, s]), (self._ok, [d, u, s, s, d, HR, u]), (self._ok, [W.UINT, W.UINT]),
                (self._ok, []), (self._ok, []), (self._ok, [])]
        self._fns = [ctypes.WINFUNCTYPE(HR, P, *types)(fn) for fn, types in sigs]
        self._vtbl = (P * len(self._fns))(*[ctypes.cast(f, P) for f in self._fns])
        self._obj = P(ctypes.addressof(self._vtbl))
        self.ptr = P(ctypes.addressof(self._obj))

    def _ok(self, *_a: Any) -> int:
        return S_OK

    def _query(self, this: int, iid: int, out: Any) -> int:
        if ctypes.string_at(iid, 16) in (bytes(IID_ISink), bytes(IID_IUnknown)):
            out[0] = this
            return S_OK
        out[0] = None
        return E_NOINTERFACE

    def _pre_delete(self, _this: int, flags: int, _item: int) -> int:
        if flags & RECYCLES:
            return S_OK
        self.refused = True                                    # Windows would delete it for good: stop here
        return E_ABORT

    def _post_delete(self, _this: int, _flags: int, _item: int, hr: int, new: int) -> int:
        self.hr = hr
        try:
            self.result = _item_path(new)
        except Exception:  # noqa: BLE001 - a callback must not raise
            pass
        return S_OK


def _check(hr: int, what: str) -> None:
    if hr < 0:
        raise OSError(errno.EIO, f"Recycle Bin: {what} (0x{hr & 0xFFFFFFFF:08x})")


def _same(a: Any, b: Any) -> bool:
    """One file, before and after a move on its drive (a FAT drive gives it a new id)."""
    return a.st_ino == b.st_ino or (a.st_size, a.st_mtime_ns, a.st_birthtime) == (b.st_size, b.st_mtime_ns, b.st_birthtime)


def _checked(path: str, before: Any, place: str, taken: str) -> str:
    """`place`, when that is the file that was meant. Another one goes back to where it was."""
    if _same(before, wos.lstat(place)):
        return place
    rename(place, taken)
    raise OSError(errno.EIO, "Recycle Bin: Windows took another file; it is back in its place")


def to_bin(path: str) -> str:
    """Move one file to the Recycle Bin -> its place there. Raises OSError with the file untouched."""
    from sift.win import native
    path, target = wos.real(path), native.shell_path(path)
    before = wos.lstat(path)
    started = ole32.CoInitializeEx(None, 2) >= 0               # apartment threaded
    op, item = P(), P()
    sink = _Sink()
    try:
        _check(ole32.CoCreateInstance(ctypes.byref(CLSID_FileOperation), None, 1, ctypes.byref(IID_IFileOperation),
                                      ctypes.byref(op)), "not available")
        _check(shell32.SHCreateItemFromParsingName(target, None, ctypes.byref(IID_IShellItem),
                                                   ctypes.byref(item)), "file not found")
        taken = wpath.internal(_item_path(item.value or 0) or target)              # the file the shell means
        if not _same(before, wos.lstat(taken)):
            raise OSError(errno.EIO, "Recycle Bin: Windows means another file by this name")
        _check(_method(op, 5, W.DWORD)(FLAGS), "flags")
        _check(_method(op, 18, P, P)(item, sink.ptr), "queue")
        hr = _method(op, 21)()
        if sink.refused:
            raise OSError(errno.ENOTSUP, "this drive has no Recycle Bin for the file")
        _check(hr, "failed")
        _check(sink.hr, "failed")
    finally:
        _release(item)
        _release(op)
        if started:
            ole32.CoUninitialize()
    if sink.result and wpath.lexists(wpath.internal(sink.result)):
        return _checked(path, before, wpath.internal(sink.result), taken)
    if wpath.lexists(path):
        raise OSError(errno.EIO, "Recycle Bin: the file was not moved")
    for d in dirs(path):                                       # moved, but the shell did not say where
        with wos.scandir(d) as it:
            for e in it:
                if e.stat(follow_symlinks=False).st_ino == before.st_ino:
                    return wpath.join(d, e.name)
    raise OSError(errno.EIO, "Recycle Bin: the file was moved, its place is unknown")


def supported(path: str) -> bool:
    """A drive with a Recycle Bin that is not switched off. (The sink checks each file again.)"""
    import winreg
    from sift.win import native
    try:
        root = native.volume_root(path)
    except OSError:
        return False
    if native.k32.GetDriveTypeW(root) != 3:
        return False
    guid = native.volume_info(path)["uuid"]
    try:
        with winreg.OpenKey(winreg.HKEY_CURRENT_USER, r"Software\Microsoft\Windows\CurrentVersion\Explorer\BitBucket\Volume"
                            "\\{" + str(guid) + "}") as k:
            return winreg.QueryValueEx(k, "NukeOnDelete")[0] != 1
    except OSError:
        return True


def dirs(path: str) -> list[str]:
    """The user's bin folder on the volume of `path`."""
    from sift.win import acl, native
    try:
        root = wpath.internal(native.volume_root(path))
    except OSError:
        return []
    return [d for d in (f"{root}/$Recycle.Bin/{acl.user_sid()}", f"{root}/$RECYCLE.BIN") if wpath.isdir(d)][:1]


def rename(src: str, dst: str) -> None:
    """fsops.rename_excl on Windows: MoveFileEx without "replace". A file that leaves the bin takes its `$I…` note along."""
    try:
        wos.rename(src, dst)
    except OSError as e:
        if getattr(e, "winerror", None) == 17:                 # ERROR_NOT_SAME_DEVICE
            raise OSError(errno.EXDEV, os.strerror(errno.EXDEV), src, None, dst) from None
        raise
    folder, name = wpath.split(src)
    if "/$recycle.bin" in folder.lower() and name.startswith("$R"):
        try:
            wos.unlink(f"{folder}/$I{name[2:]}")
        except OSError:
            pass
