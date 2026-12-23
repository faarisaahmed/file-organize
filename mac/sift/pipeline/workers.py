"""Lane worker processes (docs/SPEC.md §7.3). Owner: P02. Lifted from docs/spikes/formats/sift_worker.py.

One long-lived child per lane (io, vision, speech, video, render), started with the multiprocessing **spawn**
context (never fork after pyobjc/Vision/Metal is loaded), niced, and wrapped in `sandbox-exec` with the
no-network profile (`sandbox_exec.py`, `sandbox.sb`). IPC is a `multiprocessing.Pipe` only.

- A task that exceeds its budget (`Stage.timeout`) gets the child SIGKILLed (a stuck native parser ignores
  SIGTERM) and restarted lazily: result E_TIMEOUT. A crash (segfault) is detected the same way: E_CORRUPT, retryable,
  so a poison file fails after 3 attempts without blocking the lane.
- The child is replaced after `max_tasks` (500) tasks, and (speech, render) after an idle period.
- First start of a lane runs a probe inside the sandbox: a loopback connect must fail with EPERM (proves the
  profile is enforced, sends nothing anywhere) and the lane's own work must succeed. If the work only succeeds
  unsandboxed, the lane runs unsandboxed and `sandbox_state()` reports 'off' (privacyReport, §6.1 MacGuard).
"""
from __future__ import annotations

import errno
import importlib
import logging
import multiprocessing as mp
import os
import shutil
import socket
import subprocess
import sys
import threading
import time
import uuid
from multiprocessing import spawn as _mp_spawn
from typing import Any, Callable, Optional

from sift import log
from sift.errors import E_CANCELLED, E_CORRUPT, E_INTERNAL, E_IO, E_TIMEOUT, SiftError
from sift.pipeline import sandbox_exec

_LOG = log.get("pipeline.workers")
_SPAWN_LOCK = threading.Lock()
_DEFAULT_EXE = _mp_spawn.get_executable()
_DECISIONS: dict[str, str] = {}          # lane -> 'on' | 'off' (probe result, once per process)
_DECISIONS_LOCK = threading.Lock()
PROBE_TIMEOUT_S = 60.0
RETRYABLE = (E_IO, E_TIMEOUT, E_CORRUPT)


def sandbox_decisions() -> dict[str, str]:
    with _DECISIONS_LOCK:
        return dict(_DECISIONS)


def reset_decisions() -> None:
    """Tests only."""
    with _DECISIONS_LOCK:
        _DECISIONS.clear()


def resolve(ref: str) -> Any:
    """'package.module:attr' -> object."""
    mod, _, attr = ref.partition(":")
    obj = importlib.import_module(mod)
    for part in attr.split(".") if attr else []:
        obj = getattr(obj, part)
    return obj

# =========================================================================================== child side


class _ChildContext:
    """StageContext inside a worker (§6.7): settings snapshot, model_path, tmp_dir, deadline, cancelled(), log."""

    def __init__(self, conn: Any, info: dict) -> None:
        self._conn = conn
        self._cancelled = False
        self.settings = dict(info.get("settings") or {})
        self.tmp_dir = str(info.get("tmp_dir") or "")
        self.deadline = float(info.get("deadline") or (time.time() + 30.0))
        self._models = dict(info.get("models") or {})
        self.log = logging.getLogger("sift.worker")

    def model_path(self, id: str) -> Optional[str]:
        return self._models.get(id)

    def cancelled(self) -> bool:
        if not self._cancelled:
            try:
                while self._conn.poll(0):
                    msg = self._conn.recv()
                    if isinstance(msg, tuple) and msg and msg[0] == "cancel":
                        self._cancelled = True
            except (EOFError, OSError):
                self._cancelled = True
        return self._cancelled or time.time() > self.deadline + 5.0


def _err(e: BaseException) -> tuple:
    if isinstance(e, SiftError):
        return ("err", e.code, e.message[:200], e.code in RETRYABLE)
    if isinstance(e, MemoryError):
        return ("err", E_CORRUPT, "out of memory", True)
    if isinstance(e, OSError):
        return ("err", E_IO, type(e).__name__, True)
    return ("err", E_CORRUPT, type(e).__name__, False)


def _net_check() -> str:
    """Loopback connect to the discard port: 'blocked' (EPERM, sandbox enforced) or 'open' (refused/connected).
    Never leaves the machine."""
    if sys.platform == "win32":                 # a container's packets are dropped without an error: ask what we are
        from sift.win import probes
        return probes.net_check()
    s = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    s.settimeout(1.0)
    try:
        s.connect(("127.0.0.1", 9))
        return "open"
    except PermissionError:
        return "blocked"
    except ConnectionRefusedError:
        return "open"
    except OSError as e:
        return "blocked" if e.errno == errno.EPERM else (errno.errorcode.get(e.errno or 0) or "error")
    finally:
        s.close()


def _probe_io(tmp: str) -> None:
    from sift import fsutil
    p = os.path.join(tmp, "probe.txt")
    with open(p, "wb") as fh:
        fh.write(b"sift probe")
    if fsutil.read_head(p, 64) != b"sift probe":
        raise RuntimeError("read back failed")
    r = subprocess.run(["/usr/bin/bsdtar", "--version"], capture_output=True, timeout=20, stdin=subprocess.DEVNULL)
    if r.returncode != 0:
        raise RuntimeError("bsdtar failed")


def _probe_vision(tmp: str) -> None:
    from PIL import Image, ImageDraw  # type: ignore
    p = os.path.join(tmp, "probe.png")
    im = Image.new("RGB", (240, 80), "white")
    ImageDraw.Draw(im).text((10, 30), "SIFT 42", fill="black")
    im.save(p)
    import Vision  # type: ignore
    from Foundation import NSURL  # type: ignore
    req = Vision.VNRecognizeTextRequest.alloc().init()
    handler = Vision.VNImageRequestHandler.alloc().initWithURL_options_(NSURL.fileURLWithPath_(p), None)
    ok, err = handler.performRequests_error_([req], None)
    if not ok:
        raise RuntimeError("Vision request failed")


def _probe_speech(tmp: str) -> None:
    import importlib.util
    if importlib.util.find_spec("pywhispercpp") is not None:
        importlib.import_module("pywhispercpp.model")


def _probe_video(tmp: str) -> None:
    from sift import ffmpeg
    if ffmpeg.find() is None:
        return
    import wave
    p = os.path.join(tmp, "probe.wav")
    with wave.open(p, "wb") as w:
        w.setnchannels(1)
        w.setsampwidth(2)
        w.setframerate(8000)
        w.writeframes(b"\x00\x00" * 800)
    if not ffmpeg.probe(p):
        raise RuntimeError("ffprobe failed")


def _probe_render(tmp: str) -> None:
    import PIL.Image  # type: ignore # noqa: F401
    try:
        import QuickLookThumbnailing  # type: ignore # noqa: F401
    except ImportError:
        pass


LANE_PROBES: dict[str, Callable[[str], None]] = {"io": _probe_io, "vision": _probe_vision, "speech": _probe_speech,
                                                 "video": _probe_video, "render": _probe_render}
if sys.platform == "win32":                     # Windows has other tools (docs/WINDOWS-APP.md)
    from sift.win import probes as _win_probes
    LANE_PROBES = _win_probes.lane_probes(LANE_PROBES)


def _probe(lane: str, tmp: str) -> dict:
    out = {"net": _net_check(), "ok": True, "detail": ""}
    os.makedirs(tmp, mode=0o700, exist_ok=True)
    try:
        fn = LANE_PROBES.get(lane)
        if fn is not None:
            fn(tmp)
    except BaseException as e:  # noqa: BLE001
        out["ok"] = False
        out["detail"] = type(e).__name__
    finally:
        shutil.rmtree(tmp, ignore_errors=True)
    return out


def _to_webp(mime: Optional[str], data: bytes) -> bytes:
    if mime == "image/webp":
        return data
    import io
    from PIL import Image  # type: ignore
    with Image.open(io.BytesIO(data)) as im:
        if im.mode not in ("RGB", "RGBA"):
            im = im.convert("RGBA" if "A" in im.getbands() else "RGB")
        buf = io.BytesIO()
        im.save(buf, "WEBP", quality=80, method=4)
        return buf.getvalue()


def _render(ref: str, row: dict, variant: str, out_path: str) -> bool:
    """Render worker job: sift.formats.render.render(path, file_row, variant) -> (mime, bytes) | None; the result
    is written as webp into out_path (atomically). Nothing is decoded in the server process."""
    from sift import fsutil
    from sift.stages.base import FileRow
    path = row.get("abspath") or row.get("path")
    fsutil.lstat_ok(path)                   # never a symlink, never an iCloud placeholder
    fn = resolve(ref)
    res = fn(path, FileRow(**row), variant)
    if not res:
        return False
    mime, data = res
    if not data:
        return False
    data = _to_webp(mime, data)
    tmp = f"{out_path}.{os.getpid()}.tmp"
    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    try:
        os.write(fd, data)
    finally:
        os.close(fd)
    os.replace(tmp, out_path)
    return True


def _child_main(conn: Any, lane: str, nice: int) -> None:
    os.umask(0o077)
    try:
        os.nice(nice)
    except OSError:
        pass
    logging.getLogger("sift").addHandler(logging.NullHandler())
    first = True
    while True:
        try:
            msg = conn.recv()
        except (EOFError, OSError, KeyboardInterrupt):
            return
        if msg is None:
            return
        kind = msg[0]
        if kind == "cancel":
            continue
        try:
            if kind == "probe":
                conn.send(("ok", _probe(msg[1], msg[2])))
                continue
            if first:
                first = False
                try:                         # defence in depth for Python sockets, even where the sandbox is off
                    from sift import net
                    net.install()
                except Exception:  # noqa: BLE001
                    pass
            if kind == "stage":
                _, ref, row, args, info = msg
                from sift.stages.base import FileRow, StageResult
                stage = resolve(ref)
                ctx = _ChildContext(conn, info)
                res = stage.run(FileRow(**row), ctx, args)
                if not isinstance(res, StageResult):
                    raise TypeError("stage did not return a StageResult")
                conn.send(("ok", res))
            elif kind == "render":
                _, ref, row, variant, out_path = msg
                conn.send(("ok", _render(ref, row, variant, out_path)))
            elif kind == "call":
                _, ref, args = msg
                conn.send(("ok", resolve(ref)(*args)))
            else:
                conn.send(("err", E_INTERNAL, f"unknown job {kind}", False))
        except BaseException as e:  # noqa: BLE001 - report everything, keep the worker alive
            try:
                conn.send(_err(e))
            except Exception:  # noqa: BLE001
                return

# =========================================================================================== parent side


class LaneWorker:
    """One child process for one lane. Thread-safe for one caller at a time (the lane's runner thread); `kill()`
    may be called from any thread (orderly stop)."""

    def __init__(self, lane: str, *, sandbox: Optional[bool] = None, nice: int = 10, max_tasks: int = 500,
                 idle_kill_s: Optional[float] = None, tmp_root: Optional[str] = None) -> None:
        self.lane = lane
        self.want_sandbox = sandbox            # None = auto (probe), True = always, False = never
        self.nice = nice
        self.max_tasks = max_tasks
        self.idle_kill_s = idle_kill_s
        self._tmp_root = tmp_root
        self._proc: Any = None
        self._conn: Any = None
        self._lock = threading.RLock()
        self._busy = False
        self._stopping = False
        self.sandboxed: Optional[bool] = None
        self.tasks = 0
        self.respawns = 0
        self.last_used = time.monotonic()

    # ------------------------------------------------------------------ process management
    def _tmp(self) -> str:
        if self._tmp_root:
            root = self._tmp_root
        else:
            from sift import paths
            root = str(paths.tmp_dir())
        return os.path.join(root, f"probe-{self.lane}-{uuid.uuid4().hex[:8]}")

    def _spawn(self, sandboxed: bool) -> None:
        if sys.platform == "win32":             # an AppContainer instead of sandbox-exec
            from sift.win import launcher
            self._proc, self._conn = launcher.start(self.lane, self.nice, sandboxed)
            self.sandboxed, self.tasks = sandboxed, 0
            return
        ctx = mp.get_context("spawn")
        parent, child = ctx.Pipe()
        with _SPAWN_LOCK:
            if sandboxed:
                os.environ.update(sandbox_exec.environment())
                ctx.set_executable(sandbox_exec.wrapper_path())
            else:
                ctx.set_executable(_DEFAULT_EXE)
            try:
                proc = ctx.Process(target=_child_main, args=(child, self.lane, self.nice), daemon=True,
                                   name=f"sift-{self.lane}")
                proc.start()
            finally:
                ctx.set_executable(_DEFAULT_EXE)
        child.close()
        self._proc, self._conn, self.sandboxed = proc, parent, sandboxed
        self.tasks = 0

    def _probe_child(self) -> Optional[dict]:
        try:
            self._conn.send(("probe", self.lane, self._tmp()))
            if not self._conn.poll(PROBE_TIMEOUT_S):
                return None
            st, val, *more = self._conn.recv()
            return val if st == "ok" else {"ok": False, "detail": f"{val} {more[0] if more else ''}".strip()}
        except (EOFError, OSError):
            return None

    def _start(self) -> None:
        want = self.want_sandbox
        if want is False or not sandbox_exec.available():
            self._spawn(False)
            self._decide("off")
            return
        with _DECISIONS_LOCK:
            decided = _DECISIONS.get(self.lane)
        if decided is not None and want is None:
            self._spawn(decided == "on")
            return
        self._spawn(True)
        res = self._probe_child()
        if res is not None and res.get("ok"):
            self._decide("on" if res.get("net") == "blocked" else "off")
            return
        if want is True:
            self._decide("on")
            return
        if res is None and sys.platform == "win32":     # no answer: a slow first start is no reason to go on without it
            self._kill()
            self._spawn(True)
            res = self._probe_child()
            if res is not None and res.get("ok") and res.get("net") == "blocked":
                self._decide("on")
                return
        # the lane's work failed inside the sandbox: does it work without it?
        self._kill()
        self._spawn(False)
        res2 = self._probe_child()
        if res2 is not None and res2.get("ok"):
            _LOG.warning("lane %s runs unsandboxed (its work fails under the sandbox: %s)", self.lane,
                         (res or {}).get("detail") or "no answer")
            self._decide("off")
            return
        self._kill()
        self._spawn(True)
        self._decide("on")

    def _decide(self, v: str) -> None:
        with _DECISIONS_LOCK:
            _DECISIONS[self.lane] = v

    def ensure(self) -> None:
        with self._lock:
            if self._proc is not None and self._proc.is_alive():
                if self.tasks >= self.max_tasks:
                    self._close_child()
                else:
                    return
            if self._proc is not None:
                self._kill()
            self._start()

    def alive(self) -> bool:
        return self._proc is not None and self._proc.is_alive()

    @property
    def pid(self) -> Optional[int]:
        return self._proc.pid if self._proc is not None else None

    def _kill(self) -> None:
        proc, conn = self._proc, self._conn
        self._proc = self._conn = None
        try:
            if proc is not None and proc.is_alive():
                proc.kill()
            if proc is not None:
                proc.join(3)
        except Exception:  # noqa: BLE001
            pass
        try:
            if conn is not None:
                conn.close()
        except Exception:  # noqa: BLE001
            pass

    def _close_child(self) -> None:
        try:
            if self._conn is not None:
                self._conn.send(None)
            if self._proc is not None:
                self._proc.join(2)
        except Exception:  # noqa: BLE001
            pass
        self._kill()

    def kill(self) -> None:
        """Terminate now (orderly stop, timeout). Safe from any thread; a waiting caller sees 'stopped'."""
        self._stopping = True
        self._kill()

    def close(self) -> None:
        with self._lock:
            self._close_child()

    def renice(self, value: int) -> None:
        """Background QoS when throttled (§7.5): raise the child's niceness (it cannot be lowered again)."""
        pid = self.pid
        if pid:
            try:
                os.setpriority(os.PRIO_PROCESS, pid, value)
            except OSError:
                pass

    def maybe_idle_kill(self) -> bool:
        if self.idle_kill_s is None or self._busy or not self.alive():
            return False
        if time.monotonic() - self.last_used >= self.idle_kill_s:
            with self._lock:
                if not self._busy:
                    self._close_child()
                    return True
        return False

    # ------------------------------------------------------------------ jobs
    def _roundtrip(self, msg: tuple, timeout: float, cancelled: Optional[Callable[[], bool]] = None) -> tuple:
        with self._lock:
            self._stopping = False
            self.ensure()
            self._busy = True
            conn = self._conn
            try:
                conn.send(msg)
                deadline = time.monotonic() + max(0.1, timeout)
                sent_cancel = False
                while True:
                    left = deadline - time.monotonic()
                    if left <= 0:
                        self._kill()
                        self.respawns += 1
                        return ("timeout",)
                    if conn.poll(min(0.25, left)):
                        res = conn.recv()
                        self.tasks += 1
                        return res
                    if self._stopping:
                        return ("stopped",)
                    if cancelled is not None and not sent_cancel and cancelled():
                        conn.send(("cancel",))
                        sent_cancel = True
                        deadline = min(deadline, time.monotonic() + 3.0)
            except (EOFError, BrokenPipeError, ConnectionResetError, OSError, AttributeError):
                if self._stopping:
                    return ("stopped",)
                code = self._proc.exitcode if self._proc is not None else None
                self._kill()
                self.respawns += 1
                return ("crash", code)
            finally:
                self._busy = False
                self.last_used = time.monotonic()

    def run_stage(self, ref: str, row: dict, args: Optional[dict], info: dict, timeout: float,
                  cancelled: Optional[Callable[[], bool]] = None) -> Any:
        """-> StageResult. Timeouts, crashes and stops are mapped to StageResult errors."""
        from sift.stages.base import StageResult
        res = self._roundtrip(("stage", ref, row, args, info), timeout, cancelled)
        st = res[0]
        if st == "ok":
            return res[1]
        if st == "err":
            return StageResult(error={"code": res[1], "message": res[2], "retry": bool(res[3])})
        if st == "timeout":
            return StageResult(error={"code": E_TIMEOUT, "message": "took too long", "retry": True})
        if st == "stopped":
            return StageResult(error={"code": E_CANCELLED, "message": "stopped", "retry": True, "stopped": True})
        return StageResult(error={"code": E_CORRUPT, "message": f"worker crashed ({res[1]})", "retry": True})

    def render(self, ref: str, row: dict, variant: str, out_path: str, timeout: float) -> bool:
        res = self._roundtrip(("render", ref, row, variant, out_path), timeout)
        return res[0] == "ok" and bool(res[1])

    def call(self, ref: str, *args: Any, timeout: float = 30.0) -> tuple:
        """Tests: run module:function(*args) in the child -> ('ok', value) | ('err', ...) | ('timeout',) | ..."""
        return self._roundtrip(("call", ref, args), timeout)


def is_stopped(result: Any) -> bool:
    err = getattr(result, "error", None) or {}
    return bool(err.get("stopped"))


__all__ = ["LaneWorker", "resolve", "sandbox_decisions", "reset_decisions", "is_stopped", "LANE_PROBES"]
