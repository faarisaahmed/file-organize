"""Sift.exe (packaging/win/sift_app.py starts this).

    Sift.exe [the options of python -m sift]
    Sift.exe --sift-reader <pipe handle> <lane> <nice>     a reader process (launcher.py)
    Sift.exe --quit                                        ask the running Sift to quit and wait for it (installer, uninstaller)
    Sift.exe --remove-sandbox                              forget the readers' container (uninstaller)
    Sift.exe --check <file>                                do the readers of this build work in the sandbox? (tools/win_build.py)
"""
from __future__ import annotations

import sys
from typing import Callable


def main(argv: list[str]) -> int:
    if argv[:1] == ["--sift-reader"]:
        from sift.win import child
        return child.main(argv[1:])
    if argv[:1] == ["--quit"]:
        return _quit()
    if argv[:1] == ["--remove-sandbox"]:
        import os
        import threading
        from sift.win import sandbox
        t = threading.Thread(target=sandbox.remove, daemon=True)
        t.start()
        t.join(10)                                      # Windows' own service does it; the uninstaller does not wait longer
        os._exit(1 if t.is_alive() else 0)
    if argv[:1] == ["--check"]:
        return _check(argv[1])
    from sift.app import main as app
    return app(argv)


def _quit(seconds: float = 30.0) -> int:
    import time
    from sift.shell import single_instance
    others = _processes()
    single_instance.ask_to_quit()
    end = time.monotonic() + seconds
    while single_instance.running() or any(others()):       # its files are free only when the process itself has ended
        if time.monotonic() > end:
            return 1
        time.sleep(0.1)
    return 0


def _check(out: str) -> int:
    """Start one reader of each kind in the sandbox and write what it answered, and how fast, as JSON."""
    import json
    import os
    import time
    from sift import paths
    from sift.win import launcher, sandbox
    res: dict = {"sandbox": sandbox.available(), "why": sandbox.why}
    said: set = set()
    for lane in ("io", "vision", "speech", "video", "render"):
        t0, answer = time.monotonic(), None
        proc, conn = launcher.start(lane, 0, True)
        try:
            conn.send(("probe", lane, os.path.join(str(paths.tmp_dir()), f"check-{lane}")))
            if conn.poll(90):
                answer = conn.recv()
        except (EOFError, OSError) as e:
            answer = ("err", type(e).__name__, str(e))
        proc.join(0.2)
        code = proc.exitcode
        proc.kill()
        proc.join(5)
        notes = [f for f in sorted(paths.tmp_dir().glob("reader-*.log")) if f not in said]
        said.update(notes)
        res[lane] = {"answer": answer, "sec": round(time.monotonic() - t0, 1), "exit": code,
                     "notes": [f.read_text("utf-8", "replace") for f in notes]}
    ok = bool(res["sandbox"]) and all((res[x]["answer"] or ("", {}))[0] == "ok" and res[x]["answer"][1].get("ok") and
                                      res[x]["answer"][1].get("net") == "blocked" for x in ("io", "vision", "speech", "video", "render"))
    with open(out, "w", encoding="utf-8") as fh:
        json.dump({"ok": ok, **res}, fh, indent=1, default=str)
    return 0 if ok else 1


def _processes() -> Callable[[], list[int]]:
    """The other processes of this program file: a function that says which of them still run."""
    import ctypes
    import os
    from ctypes import wintypes as W
    k, ps = ctypes.WinDLL("kernel32"), ctypes.WinDLL("psapi")
    k.OpenProcess.restype = W.HANDLE
    k.OpenProcess.argtypes = [W.DWORD, W.BOOL, W.DWORD]
    k.QueryFullProcessImageNameW.argtypes = [W.HANDLE, W.DWORD, W.LPWSTR, ctypes.POINTER(W.DWORD)]
    k.WaitForSingleObject.argtypes = [W.HANDLE, W.DWORD]
    k.CloseHandle.argtypes = [W.HANDLE]
    me, ids, n = os.path.normcase(sys.executable), (W.DWORD * 8192)(), W.DWORD()
    found = []
    if ps.EnumProcesses(ctypes.byref(ids), ctypes.sizeof(ids), ctypes.byref(n)):
        for pid in ids[:n.value // ctypes.sizeof(W.DWORD)]:
            h = k.OpenProcess(0x00100000 | 0x1000, False, pid) if pid not in (0, os.getpid()) else None      # SYNCHRONIZE, QUERY_LIMITED_INFORMATION
            if not h:
                continue
            buf, size = ctypes.create_unicode_buffer(32768), W.DWORD(32768)
            if k.QueryFullProcessImageNameW(h, 0, buf, ctypes.byref(size)) and os.path.normcase(buf.value) == me:
                found.append(h)                              # kept open: the number cannot go to another program
            else:
                k.CloseHandle(h)
    return lambda: [h for h in found if k.WaitForSingleObject(h, 0) == 258]
