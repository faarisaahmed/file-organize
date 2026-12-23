"""Does the program's window answer, and when is its page there to see? Asked with plain window messages and pictures of the screen, not
with UI Automation, which has time limits of its own (tests/e2e/test_win_installed.py)."""
from __future__ import annotations

import ctypes
import sys
import threading
import time
from ctypes import wintypes as W

if sys.platform == "win32":
    u = ctypes.WinDLL("user32", use_last_error=True)
    EACH = ctypes.WINFUNCTYPE(W.BOOL, W.HWND, W.LPARAM)
    u.EnumWindows.argtypes = [EACH, W.LPARAM]
    u.GetWindowThreadProcessId.argtypes = [W.HWND, ctypes.POINTER(W.DWORD)]
    u.IsWindowVisible.argtypes = [W.HWND]
    u.GetWindowRect.argtypes = [W.HWND, ctypes.POINTER(W.RECT)]
    u.SendMessageTimeoutW.argtypes = [W.HWND, W.UINT, W.WPARAM, W.LPARAM, W.UINT, W.UINT, ctypes.c_void_p]
    u.SendMessageTimeoutW.restype = ctypes.c_ssize_t


def window_of(pid: int) -> int:
    found = []

    def each(h: int, _l: int) -> bool:
        p = W.DWORD()
        u.GetWindowThreadProcessId(h, ctypes.byref(p))
        if p.value == pid and u.IsWindowVisible(h):
            found.append(h)
        return True
    u.EnumWindows(EACH(each), 0)
    return found[0] if found else 0


class Pulse(threading.Thread):
    """Asks the window ten times a second for a sign of life: [(seconds since the start, seconds until the answer)]."""

    def __init__(self, pid: int, t0: float) -> None:
        super().__init__(daemon=True)
        self.pid, self.t0, self.beats, self.done = pid, t0, [], False

    def run(self) -> None:
        while not self.done:
            h = window_of(self.pid)
            if h:
                t = time.monotonic()
                ok = u.SendMessageTimeoutW(h, 0, 0, 0, 0, 120000, None)                    # WM_NULL
                if ok or window_of(self.pid) == h:
                    self.beats.append((round(t - self.t0, 1), round(time.monotonic() - t, 2)))
            time.sleep(0.1)

    def slow(self, since: float = 0.0, limit: float = 0.5) -> list:
        return [b for b in self.beats if b[0] >= since and b[1] > limit]


def page_shown(pid: int):
    """The picture of the window when the page has drawn its blue main button, else None."""
    from PIL import ImageGrab
    h, r = window_of(pid), W.RECT()
    if not h or not u.GetWindowRect(h, ctypes.byref(r)):
        return None
    im = ImageGrab.grab((r.left, r.top, r.right, r.bottom), all_screens=True).convert("RGB")
    w, hh = im.size
    part = im.crop((w // 2, hh // 2, w, hh))
    blue = sum(n for n, (r_, g, b) in part.getcolors(1 << 24) or [] if b > 190 and r_ < 60 and 60 < g < 140)
    return im if blue > 1500 else None
