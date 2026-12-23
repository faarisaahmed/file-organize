"""Does the program's window answer? Asked with plain window messages, not with UI Automation, which has time limits of its own.

    python tests/win/pulse.py <Sift.exe> <folder for pictures>      starts it twice and prints what a person would have waited for
"""
from __future__ import annotations

import ctypes
import subprocess
import sys
import threading
import time
from ctypes import wintypes as W
from pathlib import Path

HERE = Path(__file__).resolve().parent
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


def probe(pid: int, action: str = "probe") -> str:
    r = subprocess.run(["pwsh", "-NoProfile", "-File", str(HERE / "gui.ps1"), action, str(pid), "", "90"], capture_output=True, text=True, timeout=400)
    return r.stdout[-1500:] + r.stderr[-300:]


def main() -> int:
    exe, out = sys.argv[1], Path(sys.argv[2])
    out.mkdir(parents=True, exist_ok=True)
    sys.path.insert(0, str(HERE.parent / "e2e"))
    from test_win_installed import SYSTEM_ONLY, Online
    for turn in ("bare environment, front, asked at once", "front, asked at once", "bare environment, asked at once", "bare environment, front, sampled, asked at once"):
        online = Online() if "sampled" in turn else None
        if online:
            online.start()
            time.sleep(6)
        t0 = time.monotonic()
        p = subprocess.Popen([exe], env=SYSTEM_ONLY if "bare" in turn else None)
        pulse = Pulse(p.pid, t0)
        pulse.start()
        early: list = []
        asker = None
        seen_window = shown = None
        while time.monotonic() - t0 < 200 and shown is None:
            if seen_window is None and window_of(p.pid):
                seen_window = round(time.monotonic() - t0, 1)
                if "asked" in turn:
                    asker = threading.Thread(target=lambda: early.append((round(time.monotonic() - t0, 1), probe(p.pid, "window") if "front" in turn else "",
                                                                          round(time.monotonic() - t0, 1), probe(p.pid), round(time.monotonic() - t0, 1))))
                    asker.start()
            im = page_shown(p.pid)
            if im:
                shown = round(time.monotonic() - t0, 1)
                im.save(out / f"pulse-{turn.replace(' ', '-').replace(',', '')}.png")
            time.sleep(0.2)
        if asker:
            asker.join()
            print("early questions:", *early[0])
        time.sleep(3)
        at = time.monotonic()
        text = probe(p.pid)
        print(f"[{turn}] window after {seen_window} s, page after {shown} s, slow answers {pulse.slow()} of {len(pulse.beats)}; asked later: "
              f"{time.monotonic() - at:.1f} s", flush=True)
        print(text)
        pulse.done = True
        if online:
            online.done = True
        subprocess.run([exe, "--quit"], timeout=60)
        p.wait(30)
    return 0


if __name__ == "__main__":
    sys.exit(main())
