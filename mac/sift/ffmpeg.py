"""The ONLY module allowed to start ffmpeg/ffprobe (docs/SPEC.md §6.6, §12; CI-enforced by lint_mutations.py).

Every call: argument lists (no shell), stdin closed, `-protocol_whitelist file,pipe` before the input (so HLS
playlists, ffconcat files and mov external references inside user files cannot open URLs), never
`-enable_drefs`, input path absolute and checked with sift.fsutil right before the call, stderr to a file in
tmp_dir() that is deleted after the call.

SPEC-GAP: §6.6 asks for `-safe 1` on both tools. ffprobe accepts it; ffmpeg 7/8 rejects it for any input
that is not a concat list ("Option safe not found"), and 1 is the concat demuxer's default anyway, so
ffmpeg calls pass it only when the caller says the input is a concat list (`concat=True`).
"""
from __future__ import annotations

import json
import os
import shutil
import subprocess
import sys
import tempfile
from typing import Any

from sift import fsutil, paths
from sift.errors import E_CORRUPT, E_TIMEOUT, SiftError

FORBIDDEN = ("-enable_drefs", "-use_absolute_path")
SAFE_INPUT = ["-protocol_whitelist", "file,pipe"]
_EXE, _FLAGS = "", 0
if sys.platform == "win32":                     # the file is handed over open, on stdin (docs/WINDOWS-APP.md §3)
    SAFE_INPUT = ["-protocol_whitelist", "fd"]
    _EXE, _FLAGS = ".exe", 0x08000000           # CREATE_NO_WINDOW
_cache: dict[str, Any] = {}


def find(refresh: bool = False) -> tuple[str, str] | None:
    """(ffmpeg, ffprobe) from $SIFT_FFMPEG (dir or ffmpeg path), PATH, /opt/homebrew/bin, /usr/local/bin."""
    if not refresh and "found" in _cache:
        return _cache["found"]
    cands: list[str] = []
    env = os.environ.get("SIFT_FFMPEG")
    if env:
        cands.append(env if os.path.isdir(env) else os.path.dirname(env))
    if getattr(sys, "frozen", False):           # the Windows installer brings its own
        cands.append(os.path.join(os.path.dirname(sys.executable), "ffmpeg"))
    w = shutil.which("ffmpeg")
    if w:
        cands.append(os.path.dirname(w))
    cands += ["/opt/homebrew/bin", "/usr/local/bin"]
    found = None
    for d in cands:
        f, p = os.path.join(d, "ffmpeg" + _EXE), os.path.join(d, "ffprobe" + _EXE)
        if os.path.isfile(f) and os.access(f, os.X_OK) and os.path.isfile(p) and os.access(p, os.X_OK):
            found = (f, p)
            break
    _cache["found"] = found
    return found


def _check_args(args: list[str]) -> None:
    for a in args:
        if not isinstance(a, str):
            raise TypeError("ffmpeg arguments must be strings")
        if a in FORBIDDEN:
            raise ValueError(f"{a} is not allowed")
        if "://" in a:
            raise ValueError("URLs are not allowed in ffmpeg arguments")


def _check_input(input_path: str) -> str:
    p = os.fspath(input_path)
    if not os.path.isabs(p):
        raise ValueError("input path must be absolute")
    fsutil.lstat_ok(p)          # regular file, not a symlink, not dataless
    return p


def _run(cmd: list[str], timeout: float, stdout: Any, source: str | None = None) -> subprocess.CompletedProcess:
    """`source`: the user file (Windows only: opened here and given to the tool as its stdin, read as `fd:`)."""
    if source is not None and sys.platform == "win32":
        cmd = ["fd:" if a == source else a for a in cmd]
        src = fsutil.open_regular(source)
        try:
            return _start(cmd, timeout, stdout, src)
        finally:
            os.close(src)
    return _start(cmd, timeout, stdout, subprocess.DEVNULL)


def _start(cmd: list[str], timeout: float, stdout: Any, stdin: Any) -> subprocess.CompletedProcess:
    fd, errpath = tempfile.mkstemp(prefix="ff-", suffix=".log", dir=str(paths.tmp_dir()))
    try:
        with os.fdopen(fd, "wb") as errf:
            try:
                cp = subprocess.run(cmd, stdin=stdin, stdout=stdout, stderr=errf, timeout=timeout,
                                    close_fds=True, shell=False, creationflags=_FLAGS)
            except subprocess.TimeoutExpired:
                raise SiftError(E_TIMEOUT, "ffmpeg took too long") from None
        with open(errpath, "rb") as fh:
            fh.seek(0, os.SEEK_END)
            size = fh.tell()
            fh.seek(max(0, size - 4096))
            cp.stderr = fh.read()
        return cp
    finally:
        try:
            os.unlink(errpath)
        except OSError:
            pass


def run(args: list[str], *, input_path: str, timeout: float, stdout: Any = subprocess.PIPE,
        pre_input: list[str] | None = None, concat: bool = False) -> subprocess.CompletedProcess:
    """ffmpeg <pre_input> -protocol_whitelist file,pipe [-safe 1] -i <input_path> <args>.

    `args` are output options/outputs (e.g. ['-f', 'wav', '-ac', '1', 'pipe:1']). Raises SiftError
    E_TIMEOUT on timeout; the caller checks returncode."""
    found = find()
    if found is None:
        raise FileNotFoundError("ffmpeg not found")
    pre = list(pre_input or [])
    _check_args(pre)
    _check_args(list(args))
    inp = _check_input(input_path)
    cmd = [found[0], "-nostdin", "-hide_banner", "-loglevel", "error", *pre, *SAFE_INPUT,
           *(["-safe", "1"] if concat else []), "-i", inp, *args]
    return _run(cmd, timeout, stdout, inp)


def probe(path: str, timeout: float = 30.0) -> dict:
    """ffprobe JSON (-show_format -show_streams)."""
    found = find()
    if found is None:
        raise FileNotFoundError("ffprobe not found")
    inp = _check_input(path)
    cmd = [found[1], "-v", "error", *SAFE_INPUT, "-safe", "1", "-print_format", "json", "-show_format",
           "-show_streams", inp]
    cp = _run(cmd, timeout, subprocess.PIPE, inp)
    if cp.returncode != 0:
        raise SiftError(E_CORRUPT, "ffprobe could not read the file")
    try:
        return json.loads(cp.stdout or b"{}")
    except ValueError:
        raise SiftError(E_CORRUPT, "ffprobe output unreadable") from None


def command_preview(args: list[str], *, input_path: str, pre_input: list[str] | None = None,
                    concat: bool = False) -> list[str]:
    """The argv `run` would execute (tests and debugging)."""
    found = find() or ("ffmpeg", "ffprobe")
    return [found[0], "-nostdin", "-hide_banner", "-loglevel", "error", *(pre_input or []), *SAFE_INPUT,
            *(["-safe", "1"] if concat else []), "-i", os.fspath(input_path), *args]
