"""Starts reader processes for sift.pipeline.workers on Windows and hands them files (docs/WINDOWS-APP.md §3).

`start(lane, nice, sandboxed) -> (process, connection)`. The process is created directly inside its AppContainer and its job object:
there is no moment without them. It inherits exactly one handle, its end of the pipe. The connection is a `multiprocessing` one with
two additions:

- before a job is sent, the file it names is opened here, read-only, and the open handles are duplicated into the reader;
- answers are unpickled with a short list of allowed types, so a hijacked reader cannot run code in the main process.
"""
from __future__ import annotations

import ctypes
import io
import os
import pickle
import stat
import subprocess
import sys
import uuid
from ctypes import wintypes as W
from typing import Any, Optional

from sift import paths
from sift.win import sandbox, wos, wpath

P, SZ = ctypes.c_void_p, ctypes.c_size_t
k32 = ctypes.WinDLL("kernel32", use_last_error=True)
adv = ctypes.WinDLL("advapi32", use_last_error=True)
HANDLES_PER_FILE = 4                             # independent read positions (a zip reader and its members, for example)
SIDECARS = (".srt", ".vtt")
MEMORY = {"io": 3 << 30, "render": 3 << 30}      # bytes per lane, children included; others get the default
DEFAULT_MEMORY = 6 << 30


class _Startup(ctypes.Structure):
    _fields_ = [("cb", W.DWORD), ("lpReserved", W.LPWSTR), ("lpDesktop", W.LPWSTR), ("lpTitle", W.LPWSTR), ("dwX", W.DWORD),
                ("dwY", W.DWORD), ("dwXSize", W.DWORD), ("dwYSize", W.DWORD), ("dwXCountChars", W.DWORD),
                ("dwYCountChars", W.DWORD), ("dwFillAttribute", W.DWORD), ("dwFlags", W.DWORD), ("wShowWindow", W.WORD),
                ("cbReserved2", W.WORD), ("lpReserved2", P), ("hStdInput", W.HANDLE), ("hStdOutput", W.HANDLE),
                ("hStdError", W.HANDLE), ("lpAttributeList", P)]


class _ProcInfo(ctypes.Structure):
    _fields_ = [("hProcess", W.HANDLE), ("hThread", W.HANDLE), ("dwProcessId", W.DWORD), ("dwThreadId", W.DWORD)]


class _Caps(ctypes.Structure):
    _fields_ = [("AppContainerSid", P), ("Capabilities", P), ("CapabilityCount", W.DWORD), ("Reserved", W.DWORD)]


class _BasicLimits(ctypes.Structure):
    _fields_ = [("PerProcessUserTimeLimit", ctypes.c_int64), ("PerJobUserTimeLimit", ctypes.c_int64), ("LimitFlags", W.DWORD),
                ("MinimumWorkingSetSize", SZ), ("MaximumWorkingSetSize", SZ), ("ActiveProcessLimit", W.DWORD), ("Affinity", SZ),
                ("PriorityClass", W.DWORD), ("SchedulingClass", W.DWORD)]


class _Limits(ctypes.Structure):
    _fields_ = [("Basic", _BasicLimits), ("Io", ctypes.c_uint64 * 6), ("ProcessMemoryLimit", SZ), ("JobMemoryLimit", SZ),
                ("PeakProcessMemoryUsed", SZ), ("PeakJobMemoryUsed", SZ)]


k32.CreateJobObjectW.argtypes = [P, W.LPCWSTR]
k32.CreateJobObjectW.restype = W.HANDLE
k32.SetInformationJobObject.argtypes = [W.HANDLE, ctypes.c_int, P, W.DWORD]
k32.TerminateJobObject.argtypes = [W.HANDLE, W.UINT]
k32.InitializeProcThreadAttributeList.argtypes = [P, W.DWORD, W.DWORD, ctypes.POINTER(SZ)]
k32.UpdateProcThreadAttribute.argtypes = [P, W.DWORD, SZ, P, SZ, P, P]
k32.DeleteProcThreadAttributeList.argtypes = [P]
k32.CreateProcessW.argtypes = [W.LPCWSTR, W.LPWSTR, P, P, W.BOOL, W.DWORD, P, W.LPCWSTR, P, P]
k32.CloseHandle.argtypes = [W.HANDLE]
k32.WaitForSingleObject.argtypes = [W.HANDLE, W.DWORD]
k32.WaitForSingleObject.restype = W.DWORD
k32.GetExitCodeProcess.argtypes = [W.HANDLE, ctypes.POINTER(W.DWORD)]
k32.GetCurrentProcess.restype = W.HANDLE
k32.DuplicateHandle.argtypes = [W.HANDLE, W.HANDLE, W.HANDLE, ctypes.POINTER(W.HANDLE), W.DWORD, W.BOOL, W.DWORD]
adv.ConvertStringSidToSidW.argtypes = [W.LPCWSTR, ctypes.POINTER(P)]
k32.LocalFree.argtypes = [P]


def _check(ok: Any) -> Any:
    if not ok:
        raise ctypes.WinError(ctypes.get_last_error())
    return ok


class Process:
    """What LaneWorker uses of multiprocessing.Process."""

    def __init__(self, handle: int, pid: int, job: int) -> None:
        self._h, self.pid, self._job = handle, pid, job

    def is_alive(self) -> bool:
        return self._h is not None and k32.WaitForSingleObject(self._h, 0) == 258

    @property
    def exitcode(self) -> Optional[int]:
        code = W.DWORD()
        if self._h is None or self.is_alive() or not k32.GetExitCodeProcess(self._h, ctypes.byref(code)):
            return None
        return code.value

    def join(self, timeout: Optional[float] = None) -> None:
        if self._h is not None:
            k32.WaitForSingleObject(self._h, 0xFFFFFFFF if timeout is None else int(timeout * 1000))

    def kill(self) -> None:
        """The reader and everything it started (ffmpeg)."""
        k32.TerminateJobObject(self._job, 137)

    def __del__(self) -> None:
        for h in (self._h, self._job):
            if h:
                k32.CloseHandle(h)                 # closing the job ends whatever is still in it
        self._h = self._job = None                 # type: ignore[assignment]


def _job(lane: str) -> int:
    job = _check(k32.CreateJobObjectW(None, None))
    lim = _Limits()
    # KILL_ON_JOB_CLOSE, DIE_ON_UNHANDLED_EXCEPTION, ACTIVE_PROCESS, JOB_MEMORY
    lim.Basic.LimitFlags = 0x2000 | 0x400 | 0x8 | 0x200
    lim.Basic.ActiveProcessLimit = 8
    lim.JobMemoryLimit = MEMORY.get(lane, DEFAULT_MEMORY)
    _check(k32.SetInformationJobObject(job, 9, ctypes.byref(lim), ctypes.sizeof(lim)))
    ui = W.DWORD(0xFF)                             # no foreign windows, clipboard, desktop, display settings, log-off
    _check(k32.SetInformationJobObject(job, 4, ctypes.byref(ui), 4))
    return job


def _command(handle: int, lane: str, nice: int) -> tuple[str, list[str]]:
    tail = [str(handle), lane, str(nice)]
    if sandbox.frozen():
        return sys.executable, [sys.executable, "--sift-reader", *tail]
    exe = getattr(sys, "_base_executable", None) or sys.executable
    return exe, [exe, "-m", "sift.win.child", *tail]


def _environment(sandboxed: bool) -> str:
    env = {k: v for k, v in os.environ.items() if not k.upper().startswith(("GITHUB_", "ACTIONS_", "RUNNER_"))}
    if not sandbox.frozen():
        if sys.prefix != sys.base_prefix:
            env["__PYVENV_LAUNCHER__"] = sys.executable
        env["PYTHONPATH"] = os.pathsep.join(filter(None, (str(paths.REPO_ROOT / "mac"), os.environ.get("PYTHONPATH"))))
    tmp = str(paths.tmp_dir())
    env.update(SIFT_READER_TMP=tmp, SIFT_READER="sandbox" if sandboxed else "plain")
    return "".join(f"{k}={v}\0" for k, v in sorted(env.items(), key=lambda kv: kv[0].upper())) + "\0"


def start(lane: str, nice: int, sandboxed: bool) -> tuple[Process, "Connection"]:
    import multiprocessing as mp
    parent, child = mp.Pipe()
    os.set_handle_inheritable(child.fileno(), True)
    exe, argv = _command(child.fileno(), lane, nice)
    job = _job(lane)
    keep: list = []                                # buffers the attribute list points at

    attrs: list[tuple[int, Any, int]] = []
    handles = (W.HANDLE * 1)(child.fileno())
    jobs = (W.HANDLE * 1)(job)
    attrs.append((0x00020002, handles, ctypes.sizeof(handles)))                      # HANDLE_LIST
    attrs.append((0x0002000D, jobs, ctypes.sizeof(jobs)))                            # JOB_LIST
    sid = P()
    if sandboxed:
        _check(adv.ConvertStringSidToSidW(sandbox.container_sid(), ctypes.byref(sid)))
        caps = _Caps(sid, None, 0, 0)
        attrs.append((0x00020009, caps, ctypes.sizeof(caps)))                        # SECURITY_CAPABILITIES
    size = SZ()
    k32.InitializeProcThreadAttributeList(None, len(attrs), 0, ctypes.byref(size))
    blob = ctypes.create_string_buffer(size.value)
    _check(k32.InitializeProcThreadAttributeList(blob, len(attrs), 0, ctypes.byref(size)))
    try:
        for which, value, n in attrs:
            keep.append(value)
            _check(k32.UpdateProcThreadAttribute(blob, 0, which, ctypes.byref(value), n, None, None))
        si = _Startup()
        si.cb = ctypes.sizeof(si)
        si.lpAttributeList = ctypes.cast(blob, P)
        pi = _ProcInfo()
        env = ctypes.create_unicode_buffer(_environment(sandboxed))
        line = ctypes.create_unicode_buffer(subprocess.list2cmdline(argv))
        # EXTENDED_STARTUPINFO_PRESENT, UNICODE_ENVIRONMENT, CREATE_NO_WINDOW
        _check(k32.CreateProcessW(exe, line, None, None, True, 0x00080000 | 0x400 | 0x08000000, env, str(paths.tmp_dir()),
                                  ctypes.byref(si), ctypes.byref(pi)))
    except BaseException:
        k32.CloseHandle(job)
        parent.close()
        raise
    finally:
        k32.DeleteProcThreadAttributeList(blob)
        if sid:
            k32.LocalFree(sid)
        child.close()
    k32.CloseHandle(pi.hThread)
    return Process(pi.hProcess, pi.dwProcessId, job), Connection(parent, pi.hProcess, sandboxed)


# ------------------------------------------------------------------------------------------------ the pipe
_TYPES = {("sift.stages.base", "StageResult"), ("sift.stages.embed", "EmbedResult"), ("builtins", "set"), ("builtins", "frozenset"), ("builtins", "bytearray"),
          ("builtins", "complex"), ("collections", "OrderedDict")}


class _Reader(pickle.Unpickler):
    def find_class(self, module: str, name: str) -> Any:
        if (module, name) in _TYPES:
            return super().find_class(module, name)
        raise pickle.UnpicklingError(f"{module}.{name} is not an answer")


class Connection:
    def __init__(self, conn: Any, process: int, sandboxed: bool) -> None:
        self._c, self._proc, self._sandboxed = conn, process, sandboxed
        self._render: Optional[tuple[str, str]] = None           # (temp file, where it belongs)

    def poll(self, timeout: float = 0.0) -> bool:
        try:
            return self._c.poll(timeout)
        except OSError:
            self._say_why()
            raise

    def _say_why(self) -> None:
        """What readers that have ended wrote about errors (child.note_error)."""
        from sift import log
        for f in paths.tmp_dir().glob("reader-*.log"):
            try:
                note = f.read_text("utf-8", "replace")[-1500:]
                f.unlink()                                      # refused while its reader still runs
                if note:
                    log.get("win.reader").warning("a reader reports: %s", note)
            except OSError:
                pass

    def close(self) -> None:
        self._c.close()
        self._say_why()

    def send(self, msg: Any) -> None:
        if self._sandboxed and isinstance(msg, tuple) and msg and msg[0] in ("stage", "render"):
            row = msg[2]
            self._c.send(("files", self._offer(row.get("abspath") or row.get("path") or "", str(row.get("kind")))))
            if msg[0] == "render":
                tmp = str(paths.tmp_dir() / f"render-{uuid.uuid4().hex}.webp")
                self._render = (tmp, msg[4])
                msg = (*msg[:4], tmp)
        self._c.send(msg)

    def recv(self) -> Any:
        try:
            res = _Reader(io.BytesIO(self._c.recv_bytes())).load()
        except (pickle.UnpicklingError, AttributeError, ImportError, IndexError, ValueError) as e:
            raise OSError("bad answer from a reader") from e     # handled like a crash: the reader is replaced
        if self._render is not None and isinstance(res, tuple):
            (tmp, out), self._render = self._render, None
            res = self._keep_render(res, tmp, out)
        return res

    @staticmethod
    def _keep_render(res: tuple, tmp: str, out: str) -> tuple:
        try:
            if res[0] == "ok" and res[1]:
                with open(tmp, "rb") as fh:
                    head = fh.read(12)
                if head[:4] != b"RIFF" or head[8:12] != b"WEBP":
                    return ("ok", False)
                os.replace(tmp, out)
            return res
        except OSError:
            return ("ok", False)
        finally:
            try:
                os.unlink(tmp)
            except OSError:
                pass

    # -------------------------------------------------------------------------------------------- files
    def _offer(self, path: str, kind: str) -> list[dict]:
        out = []
        for p in [path, *(self._sidecars(path) if kind in ("video", "audio") else [])]:
            f = self._open(p)
            if f is not None:
                out.append(f)
        return out

    @staticmethod
    def _sidecars(path: str) -> list[str]:
        folder, name = wpath.split(path)
        stem = name.rsplit(".", 1)[0].lower() + "."
        try:
            return [f"{folder}/{n}" for n in wos.listdir(folder)
                    if n.lower().startswith(stem) and n.lower().endswith(SIDECARS)][:8]
        except OSError:
            return []

    def _open(self, path: str) -> Optional[dict]:
        """One regular, local file: {path, stat, handles in the reader}. None: the reader finds no such file."""
        import msvcrt
        fds: list[int] = []
        try:
            st = wos.lstat(path)
            if not stat.S_ISREG(st.st_mode) or st.st_flags:
                return {"path": path, "stat": st.pack(), "handles": []}
            remote = []
            for _ in range(HANDLES_PER_FILE):
                fd = wos.open(path, wos.O_RDONLY | wos.O_NOFOLLOW)
                fds.append(fd)
                h = W.HANDLE()
                _check(k32.DuplicateHandle(k32.GetCurrentProcess(), msvcrt.get_osfhandle(fd), self._proc, ctypes.byref(h),
                                           0, False, 2))                  # DUPLICATE_SAME_ACCESS: read only
                remote.append(h.value)
            return {"path": path, "stat": st.pack(), "handles": remote}
        except OSError:
            return None
        finally:
            for fd in fds:
                os.close(fd)
