"""Crash-isolated Vision worker: one long-lived child process, JSON lines over pipes.

Why a child process when a plain thread also works (see FINDINGS.md):
  * a corrupt file that crashes ImageIO/Vision cannot take the app (and its
    window) down with it;
  * a hung decode can be killed after a timeout - a thread cannot;
  * the child ends with os._exit(), which sidesteps the interpreter-shutdown
    crash described in FINDINGS.md entirely.
Cost measured in the spike: ~1-3 s to start (imports + first model load),
~50-70 MB footprint, no measurable per-call overhead next to the 100-400 ms OCR.

Parent side:
    w = VisionWorker()
    result = w.call("analyze_image", "/path/to/photo.heic")     # dict, or raises
    w.close()

The child only ever READS the files it is given. Nothing touches the network.
Never start workers with os.fork()/multiprocessing "fork": the child aborts
(SIGABRT, "multi-threaded process forked") as soon as it touches Vision.
"""
from __future__ import annotations

import json
import os
import select
import subprocess
import sys
import time

ALLOWED = ("analyze_image", "ocr_image", "classify_image", "detect_barcodes", "image_metadata")


class VisionWorkerError(RuntimeError):
    """The file could not be processed (bad image, crash, or timeout)."""


class VisionWorker:
    def __init__(self, timeout_s: float = 120.0):
        self.timeout_s = timeout_s
        self.restarts = 0
        self._proc: subprocess.Popen | None = None

    # -- lifecycle ----------------------------------------------------------
    def _start(self) -> None:
        self._proc = subprocess.Popen(
            [sys.executable, "-u", os.path.abspath(__file__), "--child"],
            stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
            cwd=os.path.dirname(os.path.abspath(__file__)),
        )

    def _kill(self) -> None:
        if self._proc is not None:
            try:
                self._proc.kill()
                self._proc.wait(timeout=5)
            except Exception:  # noqa: BLE001
                pass
            self._proc = None

    def close(self) -> None:
        if self._proc is not None and self._proc.poll() is None:
            try:
                self._proc.stdin.close()          # EOF -> child exits via os._exit(0)
                self._proc.wait(timeout=5)
            except Exception:  # noqa: BLE001
                self._kill()
        self._proc = None

    # -- one request ----------------------------------------------------------
    def call(self, func: str, path: str, **kwargs) -> dict | list:
        if func not in ALLOWED:
            raise ValueError(func)
        if self._proc is None or self._proc.poll() is not None:
            if self._proc is not None:
                self.restarts += 1
            self._start()
        proc = self._proc
        try:
            proc.stdin.write((json.dumps({"func": func, "path": path, "kwargs": kwargs}) + "\n").encode())
            proc.stdin.flush()
        except (BrokenPipeError, OSError):
            self._kill(); self.restarts += 1
            raise VisionWorkerError(f"worker died before reading the request for {path}") from None

        ready, _, _ = select.select([proc.stdout], [], [], self.timeout_s)
        if not ready:
            self._kill(); self.restarts += 1
            raise VisionWorkerError(f"timed out after {self.timeout_s}s on {path}")
        line = proc.stdout.readline()
        if not line:                                # EOF: the child crashed on this file
            code = proc.wait()
            self._proc = None; self.restarts += 1
            raise VisionWorkerError(f"worker crashed (exit {code}) on {path}")
        msg = json.loads(line)
        if "error" in msg:
            raise VisionWorkerError(msg["error"])
        return msg["result"]


def _child_main() -> None:
    import vision_ocr as V  # heavy import happens once, in the child only
    out = sys.stdout.buffer
    for raw in sys.stdin.buffer:
        try:
            req = json.loads(raw)
            if req["func"] not in ALLOWED:
                raise ValueError("unknown function")
            reply = {"result": getattr(V, req["func"])(req["path"], **req.get("kwargs", {}))}
        except Exception as e:  # noqa: BLE001  (VisionError and friends: report, keep serving)
            reply = {"error": f"{type(e).__name__}: {e}"}
        out.write((json.dumps(reply, ensure_ascii=False) + "\n").encode())
        out.flush()
    out.flush()
    os._exit(0)  # skip interpreter teardown on purpose (FINDINGS: exit-time SIGTRAP)


if __name__ == "__main__":
    if "--child" in sys.argv:
        _child_main()
    else:
        # self-test:  .venv/bin/python ocr_worker.py
        here = os.path.dirname(os.path.abspath(__file__))
        inp = os.path.join(here, "inputs")
        w = VisionWorker(timeout_s=60)
        t = time.perf_counter()
        r = w.call("analyze_image", os.path.join(inp, "photo_with_codes.jpg"))
        print(f"first call (incl. worker start) {time.perf_counter() - t:.2f}s:",
              r["text"].replace("\n", " | "), [b["payload"] for b in r["barcodes"]])
        t = time.perf_counter()
        for _ in range(10):
            w.call("ocr_image", os.path.join(inp, "doc_clean.png"))
        print(f"10 warm ocr_image calls through the pipe: {(time.perf_counter() - t) / 10 * 1000:.0f} ms each")
        for bad in ("not_an_image.jpg", "missing.png"):
            try:
                w.call("ocr_image", os.path.join(inp, bad))
            except VisionWorkerError as e:
                print("bad file ->", str(e)[:70], "| worker still alive:", w._proc.poll() is None)
        w._proc.kill(); w._proc.wait()                      # simulate a crash
        r = w.call("classify_image", "/Library/User Pictures/Animals/Owl.heic")
        print("after simulated crash -> restarted:", w.restarts, r[:3])
        w.timeout_s = 0.001                                 # simulate a hang
        try:
            w.call("ocr_image", os.path.join(inp, "doc_12mp.jpg"))
        except VisionWorkerError as e:
            print("timeout ->", e)
        w.timeout_s = 60
        print("after timeout ->", len(w.call("ocr_image", os.path.join(inp, "doc_clean.png"))["lines"]), "lines; restarts:", w.restarts)
        w.close()
        print("closed cleanly")
