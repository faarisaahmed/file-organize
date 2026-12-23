"""Let go of a drive that is about to be ejected: an open folder handle alone makes Windows say that the drive is in use.

CfgMgr32 calls back before the drive goes ("query remove"); the caller closes its handle there.
"""
from __future__ import annotations

import ctypes
from ctypes import wintypes as W
from typing import Any, Callable, Optional

QUERY_REMOVE, REMOVE_PENDING = 2, 4                     # CM_NOTIFY_ACTION_DEVICE…
_CALL = ctypes.WINFUNCTYPE(W.DWORD, ctypes.c_void_p, ctypes.c_void_p, ctypes.c_int, ctypes.c_void_p, W.DWORD)


class _Filter(ctypes.Structure):                        # CM_NOTIFY_FILTER; its union is as large as a device id
    _fields_ = [("size", W.DWORD), ("flags", W.DWORD), ("type", W.DWORD), ("reserved", W.DWORD), ("handle", W.HANDLE), ("_rest", ctypes.c_byte * 392)]


cfg = ctypes.WinDLL("cfgmgr32")
cfg.CM_Register_Notification.argtypes = [ctypes.POINTER(_Filter), ctypes.c_void_p, _CALL, ctypes.POINTER(ctypes.c_void_p)]
cfg.CM_Unregister_Notification.argtypes = [ctypes.c_void_p]


class Bell:
    def __init__(self, h: int, fn: Callable[[], None]) -> None:
        def ring(_n: Any, _c: Any, action: int, _d: Any, _s: int) -> int:
            if action in (QUERY_REMOVE, REMOVE_PENDING):
                try:
                    fn()
                except Exception:  # noqa: BLE001 - a callback must not raise
                    pass
            return 0                                    # never a veto
        self._ring, self._n = _CALL(ring), ctypes.c_void_p()
        f = _Filter(ctypes.sizeof(_Filter), 0, 1, 0, h)                          # …FILTER_TYPE_DEVICEHANDLE
        self.error = cfg.CM_Register_Notification(ctypes.byref(f), None, self._ring, ctypes.byref(self._n))

    def close(self) -> None:
        """Not from inside the callback: it waits for calls that are under way."""
        n, self._n = self._n, ctypes.c_void_p()
        if n:
            cfg.CM_Unregister_Notification(n)


def on_remove(h: int, fn: Callable[[], None]) -> Optional[Bell]:
    """Call `fn` when the drive of this open handle is to be removed. None: this drive does not say (a network drive)."""
    b = Bell(h, fn)
    return None if b.error else b
