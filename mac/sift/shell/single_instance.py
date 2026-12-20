"""Single instance (docs/SPEC.md §9.8): flock on data_dir()/sift.lock; a second launch sends "show" to the first
over a Unix socket in data_dir() (0600) and exits 0. The lock is released by the kernel however we die."""
from __future__ import annotations

import fcntl
import hashlib
import os
import socket
import tempfile
import threading
from typing import Callable, Optional

from sift import paths

_fd: Optional[int] = None
_server: Optional[socket.socket] = None
_thread: Optional[threading.Thread] = None


def _lock_path():
    return paths.data_dir() / "sift.lock"


SUN_PATH_MAX = 103          # macOS sockaddr_un.sun_path is 104 bytes including the terminating NUL


def _sock_path() -> str:
    """data_dir()/sift.sock; when that is longer than sun_path allows (deep custom --data-dir), a per-user
    private temp dir (macOS: /var/folders/…/T, mode 0700) holds sift-<hash of data dir>.sock instead."""
    p = str(paths.data_dir() / "sift.sock")
    if len(os.fsencode(p)) <= SUN_PATH_MAX:
        return p
    h = hashlib.sha256(os.fsencode(str(paths.data_dir()))).hexdigest()[:16]
    return os.path.join(tempfile.gettempdir(), f"sift-{h}.sock")


def acquire() -> bool:
    """True if we are the only instance (keeps the lock for the life of the process)."""
    global _fd
    if _fd is not None:
        return True
    paths.ensure_private_dir(paths.data_dir())
    fd = os.open(_lock_path(), os.O_RDWR | os.O_CREAT | getattr(os, "O_CLOEXEC", 0), 0o600)
    try:
        fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except BlockingIOError:
        os.close(fd)
        return False
    os.ftruncate(fd, 0)
    os.write(fd, str(os.getpid()).encode())
    _fd = fd
    return True


def release() -> None:
    global _fd, _server
    if _server is not None:
        try:
            _server.close()
        except OSError:
            pass
        try:
            os.unlink(_sock_path())
        except OSError:
            pass
        _server = None
    if _fd is not None:
        try:
            os.ftruncate(_fd, 0)
            fcntl.flock(_fd, fcntl.LOCK_UN)
        finally:
            os.close(_fd)
            _fd = None


def listen(on_show: Callable[[], None]) -> None:
    """Start accepting "show" messages from later launches (call after acquire())."""
    global _server, _thread
    path = _sock_path()
    try:
        os.unlink(path)
    except OSError:
        pass
    old = os.umask(0o177)
    try:
        s = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        s.bind(path)
    finally:
        os.umask(old)
    os.chmod(path, 0o600)
    s.listen(4)
    _server = s

    def loop() -> None:
        while True:
            try:
                c, _ = s.accept()
            except OSError:
                return
            try:
                c.settimeout(1.0)
                msg = c.recv(16)
                if msg.strip() == b"show":
                    try:
                        on_show()
                    except Exception:
                        pass
            except OSError:
                pass
            finally:
                c.close()

    _thread = threading.Thread(target=loop, name="sift-single-instance", daemon=True)
    _thread.start()


def notify_existing() -> None:
    """Ask the running instance to show its window (best effort)."""
    try:
        s = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        s.settimeout(2.0)
        s.connect(_sock_path())
        s.sendall(b"show\n")
        s.close()
    except OSError:
        pass
