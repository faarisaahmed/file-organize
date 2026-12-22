"""What a lane must be able to do inside the sandbox before it is trusted with files (sift.pipeline.workers.LANE_PROBES)."""
from __future__ import annotations

import os
from typing import Callable


def net_check() -> str:
    """'blocked': this process is an AppContainer without capabilities, which Windows gives no network at all (tests/win checks that with
    real connections, this machine's own included)."""
    import ctypes
    from ctypes import wintypes as W
    k, a = ctypes.WinDLL("kernel32", use_last_error=True), ctypes.WinDLL("advapi32", use_last_error=True)
    k.GetCurrentProcess.restype = W.HANDLE
    a.OpenProcessToken.argtypes = [W.HANDLE, W.DWORD, ctypes.POINTER(W.HANDLE)]
    a.GetTokenInformation.argtypes = [W.HANDLE, ctypes.c_int, ctypes.c_void_p, W.DWORD, ctypes.POINTER(W.DWORD)]
    tok, n, inside = W.HANDLE(), W.DWORD(), W.DWORD()
    if not a.OpenProcessToken(k.GetCurrentProcess(), 8, ctypes.byref(tok)):
        return "error"
    try:
        if not a.GetTokenInformation(tok, 29, ctypes.byref(inside), 4, ctypes.byref(n)):           # TokenIsAppContainer
            return "error"
        if not inside.value:
            return "open"
        a.GetTokenInformation(tok, 30, None, 0, ctypes.byref(n))                                   # TokenCapabilities
        buf = ctypes.create_string_buffer(max(n.value, 8))
        if not a.GetTokenInformation(tok, 30, buf, len(buf), ctypes.byref(n)):
            return "error"
        return "blocked" if int.from_bytes(buf.raw[:4], "little") == 0 else "open"
    finally:
        k.CloseHandle(tok)


def _io(tmp: str) -> None:
    from sift import fsutil
    p = os.path.join(tmp, "probe.txt")
    with open(p, "wb") as fh:
        fh.write(b"sift probe")
    if fsutil.read_head(p, 64) != b"sift probe":
        raise RuntimeError("read back failed")


def _vision(tmp: str) -> None:
    from PIL import Image, ImageDraw
    from sift.win import vision
    p = os.path.join(tmp, "probe.png")
    im = Image.new("RGB", (240, 80), "white")
    ImageDraw.Draw(im).text((10, 30), "SIFT 42", fill="black")
    im.save(p)
    vision.ocr(vision.load_image(p))


def _render(tmp: str) -> None:
    import PIL.Image  # noqa: F401
    import pypdfium2  # noqa: F401


def lane_probes(shared: dict[str, Callable[[str], None]]) -> dict[str, Callable[[str], None]]:
    return {**shared, "io": _io, "vision": _vision, "render": _render}
