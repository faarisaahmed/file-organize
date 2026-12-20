"""Single-instance guard: flock on a file in the data dir + SIGUSR1 "come to front".

Why flock and not "is the port in use": the port is random per launch. Why not
write the URL/token to a file for the second instance to open: the token must
never touch disk. Instead the second launch just pokes the first one, which
raises its own window (or, in browser mode, mints a fresh one-time nonce and
re-opens the browser itself).

The lock is released by the kernel when the process dies, however it dies, so
there are no stale locks to clean up.
"""
from __future__ import annotations

import fcntl
import os
import signal
from pathlib import Path


class AlreadyRunning(Exception):
    def __init__(self, pid: int | None):
        self.pid = pid


class SingleInstance:
    def __init__(self, data_dir: Path):
        self.path = data_dir / "instance.lock"
        self._fd: int | None = None

    def acquire(self) -> None:
        fd = os.open(self.path, os.O_RDWR | os.O_CREAT, 0o600)
        try:
            fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            try:
                pid = int(os.read(fd, 32).decode().strip() or 0) or None
            except ValueError:
                pid = None
            os.close(fd)
            raise AlreadyRunning(pid)
        os.ftruncate(fd, 0)
        os.write(fd, str(os.getpid()).encode())
        self._fd = fd                      # keep open for the life of the process

    def release(self) -> None:
        if self._fd is not None:
            try:
                os.ftruncate(self._fd, 0)
                fcntl.flock(self._fd, fcntl.LOCK_UN)
            finally:
                os.close(self._fd)
                self._fd = None

    @staticmethod
    def poke(pid: int | None) -> bool:
        """Ask the running instance to show itself."""
        if not pid:
            return False
        try:
            os.kill(pid, signal.SIGUSR1)
            return True
        except (ProcessLookupError, PermissionError):
            return False
