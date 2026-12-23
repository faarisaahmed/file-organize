"""The reader process (started by launcher.py): the shared worker loop with the files the main process handed over.

    python -m sift.win.child <pipe handle> <lane> <nice>        (installed: Sift.exe --sift-reader …)
"""
from __future__ import annotations

import ctypes
import faulthandler
import os
import sys
from ctypes import wintypes as W
from pathlib import Path
from typing import Any, Optional

from sift.win import wos, wpath

k32 = ctypes.WinDLL("kernel32", use_last_error=True)
k32.GetCurrentProcess.restype = W.HANDLE
k32.DuplicateHandle.argtypes = [W.HANDLE, W.HANDLE, W.HANDLE, ctypes.POINTER(W.HANDLE), W.DWORD, W.BOOL, W.DWORD]
k32.SetFilePointerEx.argtypes = [W.HANDLE, ctypes.c_int64, ctypes.c_void_p, W.DWORD]
k32.CloseHandle.argtypes = [W.HANDLE]


class Broker:
    """The files of the current job, by path (sift.win.wos asks here first)."""

    def __init__(self) -> None:
        self._files: dict[str, dict] = {}
        self._turn = 0

    def take(self, files: list[dict]) -> None:
        old, self._files = self._files, {f["path"]: f for f in files}
        for f in old.values():
            for h in f["handles"]:
                k32.CloseHandle(h)

    def _get(self, p: Any) -> Optional[dict]:
        if not self._files:
            return None
        return self._files.get(wpath.internal(os.fspath(p)))

    def lstat(self, p: Any) -> Optional[wos.Stat]:
        f = self._get(p)
        return wos.Stat.unpack(f["stat"]) if f else None

    def open(self, p: Any) -> Optional[int]:
        import msvcrt
        f = self._get(p)
        if f is None or not f["handles"]:
            return None
        self._turn += 1
        h = W.HANDLE()
        me = k32.GetCurrentProcess()
        if not k32.DuplicateHandle(me, f["handles"][self._turn % len(f["handles"])], me, ctypes.byref(h), 0, False, 2):
            raise ctypes.WinError(ctypes.get_last_error())
        k32.SetFilePointerEx(h, 0, None, 0)
        return msvcrt.open_osfhandle(h.value, os.O_RDONLY | os.O_BINARY | os.O_NOINHERIT)

    def listdir(self, p: Any) -> Optional[list]:
        folder = wpath.internal(os.fspath(p))
        names = [wpath.basename(x) for x in self._files if wpath.dirname(x) == folder]
        return names or None


class _Conn:
    def __init__(self, conn: Any, broker: Broker) -> None:
        self._c, self._b = conn, broker
        self.close = conn.close

    def send(self, msg: Any) -> None:
        faulthandler.cancel_dump_traceback_later()
        if msg and msg[0] == "err":
            note_error()
        if msg and msg[0] in ("ok", "err"):
            self._b.take([])                                        # done with the file: an idle reader keeps no folder and no drive busy
        self._c.send(msg)

    def _drain(self) -> Any:
        msg = self._c.recv()
        while isinstance(msg, tuple) and msg and msg[0] == "files":
            self._b.take(msg[1])
            msg = self._c.recv()
        return msg

    def recv(self) -> Any:
        return self._drain()

    def poll(self, timeout: float = 0.0) -> bool:
        return self._c.poll(timeout)


_notes: Any = None                                                  # the reader's log file (launcher._say_why puts it into Sift's log)


def note_error() -> None:
    """Where the error of the moment came from: its type and the lines of code, never its message (that may quote a file)."""
    import traceback
    e = sys.exc_info()[1]
    if e is None or _notes is None:
        return
    at = " < ".join(f"{os.path.basename(f.filename)}:{f.lineno}" for f in reversed(traceback.extract_tb(e.__traceback__)[-5:]))
    _notes.write(f"{type(e).__name__} at {at}\n")
    _notes.flush()


def _with_notes(fn: Any) -> Any:
    def from_exception(e: BaseException, *a: Any) -> Any:
        from sift.errors import SiftError
        if not isinstance(e, SiftError):
            note_error()
        return fn(e, *a)
    return from_exception


def main(argv: list[str]) -> int:
    try:
        return _main(argv)
    except BaseException:                                           # no file of the user has been read by then
        import traceback
        with open(os.path.join(os.environ["SIFT_READER_TMP"], f"reader-{argv[1]}-{os.getpid()}.log"), "w", encoding="utf-8") as fh:
            fh.write(traceback.format_exc())
        os._exit(3)                                                 # no message box of the frozen program: nobody could close it


def _main(argv: list[str]) -> int:
    from multiprocessing.connection import PipeConnection           # type: ignore[attr-defined]
    from sift import paths
    handle, lane, nice = int(argv[0]), argv[1], int(argv[2])
    tmp = Path(os.environ["SIFT_READER_TMP"])                       # Windows points TEMP somewhere else in a container
    os.environ["TEMP"] = os.environ["TMP"] = str(tmp)
    paths.tmp_dir = lambda: tmp                                     # the one folder a sandboxed reader may write
    broker = Broker()
    if os.environ.get("SIFT_READER") == "sandbox":
        paths.ensure_private_dir = lambda p: Path(p)                # type: ignore[assignment]
        wos.broker = broker
    global _notes
    _notes = open(tmp / f"reader-{lane}-{os.getpid()}.log", "w", encoding="utf-8")
    faulthandler.dump_traceback_later(50, file=_notes)              # still busy with its first answer: with what?
    from sift.media import stagekit
    stagekit.from_exception = _with_notes(stagekit.from_exception)
    from sift.pipeline import workers
    workers._child_main(_Conn(PipeConnection(handle), broker), lane, nice)
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
