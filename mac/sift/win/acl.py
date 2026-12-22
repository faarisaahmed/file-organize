"""Folder permissions: Sift's data for the user only; the few folders a sandboxed reader may use (docs/WINDOWS-APP.md §3).

`private(folder)`  replaces the permissions by "this user and SYSTEM", nothing inherited from above.
`grant(folder, sid, access)`  adds one entry (inherited by everything below) unless it is there already.
Only ever called for Sift's own folders.
"""
from __future__ import annotations

import ctypes
import threading
from ctypes import wintypes as W

adv = ctypes.WinDLL("advapi32", use_last_error=True)
k32 = ctypes.WinDLL("kernel32", use_last_error=True)
READ, MODIFY = "0x1200a9", "0x1301bf"            # FILE_GENERIC_READ|EXECUTE; the same plus write and delete
_P = ctypes.c_void_p
adv.ConvertStringSecurityDescriptorToSecurityDescriptorW.argtypes = [W.LPCWSTR, W.DWORD, ctypes.POINTER(_P), _P]
adv.ConvertSecurityDescriptorToStringSecurityDescriptorW.argtypes = [_P, W.DWORD, W.DWORD, ctypes.POINTER(W.LPWSTR), _P]
adv.GetSecurityDescriptorDacl.argtypes = [_P, ctypes.POINTER(W.BOOL), ctypes.POINTER(_P), ctypes.POINTER(W.BOOL)]
adv.SetNamedSecurityInfoW.argtypes = [W.LPWSTR, ctypes.c_int, W.DWORD, _P, _P, _P, _P]
adv.SetNamedSecurityInfoW.restype = W.DWORD
adv.GetNamedSecurityInfoW.argtypes = [W.LPCWSTR, ctypes.c_int, W.DWORD, _P, _P, _P, _P, ctypes.POINTER(_P)]
adv.GetNamedSecurityInfoW.restype = W.DWORD
adv.OpenProcessToken.argtypes = [W.HANDLE, W.DWORD, ctypes.POINTER(W.HANDLE)]
adv.GetTokenInformation.argtypes = [W.HANDLE, ctypes.c_int, _P, W.DWORD, ctypes.POINTER(W.DWORD)]
adv.ConvertSidToStringSidW.argtypes = [_P, ctypes.POINTER(W.LPWSTR)]
k32.GetCurrentProcess.restype = W.HANDLE
k32.LocalFree.argtypes = [_P]
k32.CloseHandle.argtypes = [W.HANDLE]
_FILE, _DACL, _PROTECTED = 1, 0x4, 0x80000000
_lock = threading.Lock()
_done: set = set()


def _check(ok: int) -> None:
    if not ok:
        raise ctypes.WinError(ctypes.get_last_error())


def sid_text(sid: _P) -> str:
    s = W.LPWSTR()
    _check(adv.ConvertSidToStringSidW(sid, ctypes.byref(s)))
    try:
        return str(s.value)
    finally:
        k32.LocalFree(ctypes.cast(s, _P))


def user_sid() -> str:
    tok = W.HANDLE()
    _check(adv.OpenProcessToken(k32.GetCurrentProcess(), 8, ctypes.byref(tok)))
    try:
        need = W.DWORD()
        adv.GetTokenInformation(tok, 1, None, 0, ctypes.byref(need))
        buf = ctypes.create_string_buffer(need.value)
        _check(adv.GetTokenInformation(tok, 1, buf, need, ctypes.byref(need)))
        return sid_text(ctypes.cast(buf, ctypes.POINTER(_P))[0])
    finally:
        k32.CloseHandle(tok)


def describe(folder: str) -> str:
    """The folder's access list as SDDL ("D:P(A;OICI;FA;;;S-1-5-…)…")."""
    sd = _P()
    err = adv.GetNamedSecurityInfoW(folder, _FILE, _DACL, None, None, None, None, ctypes.byref(sd))
    if err:
        raise ctypes.WinError(err)
    try:
        s = W.LPWSTR()
        _check(adv.ConvertSecurityDescriptorToStringSecurityDescriptorW(sd, 1, _DACL, ctypes.byref(s), None))
        try:
            return str(s.value)
        finally:
            k32.LocalFree(ctypes.cast(s, _P))
    finally:
        k32.LocalFree(sd)


def _apply(folder: str, sddl: str, protected: bool) -> None:
    sd, dacl, present, default = _P(), _P(), W.BOOL(), W.BOOL()
    _check(adv.ConvertStringSecurityDescriptorToSecurityDescriptorW(sddl, 1, ctypes.byref(sd), None))
    try:
        _check(adv.GetSecurityDescriptorDacl(sd, ctypes.byref(present), ctypes.byref(dacl), ctypes.byref(default)))
        info = _DACL | (_PROTECTED if protected else 0)
        err = adv.SetNamedSecurityInfoW(folder, _FILE, info, None, None, dacl, None)
        if err:
            raise ctypes.WinError(err)
    finally:
        k32.LocalFree(sd)


def private(folder: str) -> None:
    """Best effort, once per folder and process (a FAT stick has no permissions)."""
    with _lock:
        if folder in _done:
            return
        _done.add(folder)
    try:
        if describe(folder).startswith("D:P"):
            return
        _apply(folder, f"D:P(A;OICI;FA;;;{user_sid()})(A;OICI;FA;;;SY)", True)
    except OSError:
        pass


def grant(folder: str, sid: str, access: str) -> None:
    """Add "allow `access` to `sid`" to a folder and everything in it. Raises OSError when that is not possible."""
    now = describe(folder)
    if any(sid in ace and "ID" not in ace.split(";")[1] for ace in now.split("(")[1:]):
        return
    head, _, aces = now.partition("(")
    own = "".join("(" + a for a in aces.split("(") if a and "ID" not in a.split(";")[1])
    protected = "P" in head[2:]
    _apply(folder, f"D:{'P' if protected else ''}{own}(A;OICI;{access};;;{sid})", protected)
