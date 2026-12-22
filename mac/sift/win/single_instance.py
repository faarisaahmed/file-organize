"""One Sift per user and data folder (twin of sift.shell.single_instance): a named mutex says that Sift runs, named events ask
the running one to show its window or to quit (the installer uses that). Windows frees them however the process ends."""
from __future__ import annotations

import ctypes
import hashlib
import threading
from ctypes import wintypes as W
from typing import Any, Callable, Optional

from sift import paths

k32 = ctypes.WinDLL("kernel32", use_last_error=True)
k32.CreateMutexW.argtypes = [ctypes.c_void_p, W.BOOL, W.LPCWSTR]
k32.CreateMutexW.restype = W.HANDLE
k32.CreateEventW.argtypes = [ctypes.c_void_p, W.BOOL, W.BOOL, W.LPCWSTR]
k32.CreateEventW.restype = W.HANDLE
k32.OpenMutexW.argtypes = [W.DWORD, W.BOOL, W.LPCWSTR]
k32.OpenMutexW.restype = W.HANDLE
k32.OpenEventW.argtypes = [W.DWORD, W.BOOL, W.LPCWSTR]
k32.OpenEventW.restype = W.HANDLE
k32.SetEvent.argtypes = [W.HANDLE]
k32.CloseHandle.argtypes = [W.HANDLE]
k32.WaitForMultipleObjects.argtypes = [W.DWORD, ctypes.POINTER(W.HANDLE), W.BOOL, W.DWORD]
k32.WaitForMultipleObjects.restype = W.DWORD
RUNNING = "Local\\SiftAppRunning"                # the installer's AppMutex: "please close Sift"

_mutex: Any = None
_running: Any = None
_events: list = []
_thread: Optional[threading.Thread] = None


def _name(what: str) -> str:
    h = hashlib.sha256(str(paths.data_dir()).lower().encode()).hexdigest()[:16]
    return f"Local\\Sift-{h}-{what}"


def acquire() -> bool:
    global _mutex, _running
    if _mutex is not None:
        return True
    paths.ensure_private_dir(paths.data_dir())
    h = k32.CreateMutexW(None, False, _name("one"))
    if ctypes.get_last_error() == 183:                          # ERROR_ALREADY_EXISTS
        k32.CloseHandle(h)
        return False
    _mutex = h
    _running = k32.CreateMutexW(None, False, RUNNING)
    return True


def release() -> None:
    global _mutex, _running, _events
    events, _events = _events, []
    if events:
        k32.SetEvent(events[2])                                 # ends the listener thread
        if _thread is not None and _thread is not threading.current_thread():
            _thread.join(2)
        for h in events:
            k32.CloseHandle(h)
    for h in (_mutex, _running):
        if h:
            k32.CloseHandle(h)
    _mutex = _running = None


def listen(on_show: Callable[[], None], on_quit: Optional[Callable[[], None]] = None) -> None:
    global _events, _thread
    _events = [k32.CreateEventW(None, False, False, _name(x)) for x in ("show", "quit", "stop")]
    handles = (W.HANDLE * 3)(*_events)

    def loop() -> None:
        while True:
            r = k32.WaitForMultipleObjects(3, handles, False, 0xFFFFFFFF)
            fn = {0: on_show, 1: on_quit}.get(r)
            if r > 1:
                return
            if fn is not None:
                try:
                    fn()
                except Exception:  # noqa: BLE001
                    pass
    _thread = threading.Thread(target=loop, name="sift-single-instance", daemon=True)
    _thread.start()


def _signal(what: str) -> bool:
    h = k32.OpenEventW(2, False, _name(what))                   # EVENT_MODIFY_STATE
    if not h:
        return False
    try:
        ctypes.WinDLL("user32").AllowSetForegroundWindow(W.DWORD(0xFFFFFFFF))     # let the running Sift come to the front
        return bool(k32.SetEvent(h))
    finally:
        k32.CloseHandle(h)


def notify_existing() -> None:
    _signal("show")


def running() -> bool:
    """Is a Sift of this user running (its mutex exists)?"""
    h = k32.OpenMutexW(0x00100000, False, RUNNING)              # SYNCHRONIZE
    if h:
        k32.CloseHandle(h)
    return bool(h)


def ask_to_quit() -> bool:
    return _signal("quit")
