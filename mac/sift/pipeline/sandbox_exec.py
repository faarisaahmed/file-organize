#!/bin/sh
"exec" "/usr/bin/sandbox-exec" "-f" "${SIFT_SANDBOX_PROFILE:?}" "${SIFT_SANDBOX_PYTHON:?}" "$@"
"""Sandbox wrapper for worker processes (docs/SPEC.md §7.3, R15). Owner: P02.

This file is BOTH a /bin/sh script and a Python module:
- as a script (it is executable), the line above execs
      /usr/bin/sandbox-exec -f $SIFT_SANDBOX_PROFILE $SIFT_SANDBOX_PYTHON <args...>
  `multiprocessing.set_executable(<this file>)` therefore starts every spawn child inside the no-network profile
  `pipeline/sandbox.sb` with the venv's python (Python reads that line as a harmless string expression);
- as a module, it tells `sift.pipeline.workers` where the wrapper and the profile are and whether sandboxing is
  possible on this machine.

IPC between the main process and children is pipes only (multiprocessing.Pipe / inherited fds): the profile
denies AF_INET/AF_UNIX connects, Managers and Listeners.
"""

import os
import stat
import sys
from pathlib import Path

SANDBOX_EXEC = "/usr/bin/sandbox-exec"
HERE = Path(__file__).resolve().parent
PROFILE = HERE / "sandbox.sb"
WRAPPER = HERE / "sandbox_exec.py"


def available() -> bool:
    """sandbox-exec exists (deprecated by Apple but present on macOS 13) and SIFT_NO_SANDBOX is not set."""
    if os.environ.get("SIFT_NO_SANDBOX") == "1":
        return False
    return os.path.isfile(SANDBOX_EXEC) and os.access(SANDBOX_EXEC, os.X_OK) and PROFILE.is_file()


def wrapper_path() -> str:
    """The executable wrapper. If the checkout lost the executable bit, an identical private copy in the cache's
    tmp dir is used instead (the profile path comes from the environment either way)."""
    if os.access(WRAPPER, os.X_OK):
        return str(WRAPPER)
    from sift import paths
    dst = paths.tmp_dir() / "sandbox_exec.sh"
    data = WRAPPER.read_bytes()
    if not dst.is_file() or dst.read_bytes() != data:
        tmp = dst.with_suffix(".tmp")
        with open(tmp, "wb") as fh:
            fh.write(data)
        os.chmod(tmp, stat.S_IRWXU)
        os.replace(tmp, dst)
    return str(dst)


def environment(python: str | None = None) -> dict:
    """Variables the wrapper reads; set in os.environ before a sandboxed child is spawned (children inherit)."""
    return {"SIFT_SANDBOX_PROFILE": str(PROFILE), "SIFT_SANDBOX_PYTHON": python or sys.executable}


def command(argv: list[str]) -> list[str]:
    """argv for running a one-off command under the same profile (tests)."""
    return [SANDBOX_EXEC, "-f", str(PROFILE), *argv]


__all__ = ["available", "wrapper_path", "environment", "command", "PROFILE", "WRAPPER", "SANDBOX_EXEC"]
