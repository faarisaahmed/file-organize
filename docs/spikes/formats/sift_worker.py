"""Crash / hang isolation for extraction: run sift_extract.extract() in a child process with a hard timeout.

    w = ExtractWorker(timeout=30)
    r = w.extract("/path/file.pdf")     # normal result dict, or {"error": "timeout" | "worker crashed", ...}
    w.close()

Why a process and not a thread: native parsers (PDFium, libheif, Pillow codecs) cannot be interrupted from Python, and a
segfault in one of them would take the whole app down. The child is long-lived (imports are paid once); it is killed and
respawned only after a timeout or crash. Measured here (machine under load): 37-59 us parent CPU and 0.5-0.7 ms wall
per round trip; start + first call 270-660 ms wall; a segfault was detected and the child respawned in 305-425 ms wall.

The child lowers its own priority (os.nice) so indexing never fights the UI, and is started with the "spawn" method
(required on macOS when the parent uses PyObjC / pywebview: fork + Cocoa is unsafe).
"""
from __future__ import annotations

import multiprocessing as mp
import os
import time
from typing import Any, Optional


def _child_main(conn, nice: int):
    try:
        os.nice(nice)
    except OSError:
        pass
    import importlib
    import sift_detect
    import sift_extract  # noqa: F401  (imports happen once per child)
    while True:
        try:
            msg = conn.recv()
        except (EOFError, KeyboardInterrupt):
            return
        if msg is None:
            return
        kind, payload = msg
        try:
            if kind == "extract":
                det = sift_detect.detect(payload)
                res = sift_extract.extract(payload, det)
                res["detected"] = det.as_dict()
            else:  # ("call", ("module:function", args)) - used by the tests below
                target, args = payload
                mod, fn = target.split(":")
                res = getattr(importlib.import_module(mod), fn)(*args)
            conn.send(("ok", res))
        except BaseException as e:  # noqa: BLE001 - report everything, keep the worker alive
            try:
                conn.send(("err", f"{type(e).__name__}: {e}"))
            except Exception:
                return


class ExtractWorker:
    def __init__(self, timeout: float = 30.0, nice: int = 10):
        self.timeout = timeout
        self.nice = nice
        self._ctx = mp.get_context("spawn")
        self._proc = None
        self._conn = None
        self.respawns = 0
        self._start()

    def _start(self):
        parent, child = self._ctx.Pipe()
        self._proc = self._ctx.Process(target=_child_main, args=(child, self.nice), daemon=True, name="sift-extract")
        self._proc.start()
        child.close()
        self._conn = parent

    def _restart(self):
        self._kill()
        self.respawns += 1
        self._start()

    def _kill(self):
        try:
            if self._proc and self._proc.is_alive():
                self._proc.kill()          # SIGKILL: a stuck native parser ignores SIGTERM
            if self._proc:
                self._proc.join(2)
        finally:
            try:
                self._conn.close()
            except Exception:
                pass

    def _roundtrip(self, msg, timeout: Optional[float]) -> tuple[str, Any]:
        timeout = self.timeout if timeout is None else timeout
        try:
            self._conn.send(msg)
            if not self._conn.poll(timeout):
                self._restart()
                return "timeout", None
            return self._conn.recv()
        except (EOFError, BrokenPipeError, ConnectionResetError, OSError):
            code = self._proc.exitcode if self._proc else None
            self._restart()
            return "crash", code

    def extract(self, path: str, timeout: Optional[float] = None) -> dict:
        status, res = self._roundtrip(("extract", path), timeout)
        if status == "ok":
            return res
        err = {"timeout": f"timeout after {timeout or self.timeout:g}s", "crash": f"worker crashed (exit {res})"}.get(status, str(res))
        return {"text": "", "title": None, "meta": {}, "needs_ocr": False, "needs_transcription": False, "ocr_pages": [],
                "symbols": [], "method": None, "truncated": False, "error": err, "warnings": []}

    def call(self, target: str, *args, timeout: Optional[float] = None):
        return self._roundtrip(("call", (target, args)), timeout)

    def close(self):
        try:
            self._conn.send(None)
            self._proc.join(1)
        except Exception:
            pass
        self._kill()


# ---- helpers for the self-test ------------------------------------------------------------------------------------
def _test_hang():
    while True:
        time.sleep(1)


def _test_crash():
    import ctypes
    ctypes.string_at(0)  # NULL dereference -> SIGSEGV


def _test_echo(x):
    return x


if __name__ == "__main__":
    import resource, sys
    here = os.path.dirname(os.path.abspath(__file__))

    def cpu():
        a = resource.getrusage(resource.RUSAGE_SELF); b = resource.getrusage(resource.RUSAGE_CHILDREN)
        return a.ru_utime + a.ru_stime + b.ru_utime + b.ru_stime

    t = time.perf_counter(); w = ExtractWorker(timeout=5); w.call("sift_worker:_test_echo", 1)
    print(f"worker start + first call: {(time.perf_counter()-t)*1000:.0f} ms wall")
    t = time.perf_counter(); c = time.process_time()
    for i in range(2000):
        w.call("sift_worker:_test_echo", i)
    print(f"IPC round trip: {(time.perf_counter()-t)/2000*1e6:.0f} us wall, {(time.process_time()-c)/2000*1e6:.0f} us parent CPU per call")
    r = w.extract(os.path.join(here, "samples", "memo.docx"))
    print("extract via worker:", r["method"], len(r["text"]), "chars", r["detected"]["kind"])
    t = time.perf_counter(); print("hang  ->", w.call("sift_worker:_test_hang", timeout=1.5), f"{(time.perf_counter()-t)*1000:.0f} ms wall (timeout 1.5 s + kill + respawn)")
    t = time.perf_counter(); print("crash ->", w.call("sift_worker:_test_crash"), f"{(time.perf_counter()-t)*1000:.0f} ms wall (detect + respawn)")
    r = w.extract(os.path.join(here, "samples", "report.pdf"))
    print("after hang+crash the worker still works:", r["method"], len(r["text"]), "chars; respawns =", w.respawns)
    w.close()
