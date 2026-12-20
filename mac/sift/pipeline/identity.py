"""File and folder identity (docs/SPEC.md §7.6). Owner: P02.

- `quick_hash` = hex SHA-256 over `size (8 bytes little-endian) || first 64 KiB || middle 64 KiB (from size//2,
  only if size > 192 KiB) || last 64 KiB (only if size > 64 KiB)`, truncated to 32 hex chars. Identical to
  `engine/core/sha256.js quickHash()` (vectors: tests/vectors/quickhash.json). Used to pair a vanished row with a
  newly appeared path (only among rows already known to be gone), for import matching and organize `pre`.
- `content_hash` = hex SHA-256 of the whole file (the `hash` stage; duplicates), cancellable per MiB.
- Folders are identified by `(volume_uuid, inode)`: never `st_dev`, which changes between mounts.

Every read goes through `sift.fsutil.open_regular` (no symlinks, regular files only, iCloud placeholders refused
with E_DATALESS before any byte is read).
"""
from __future__ import annotations

import hashlib
import os
import stat
import time
import unicodedata
from typing import Callable, Optional

from sift import fsutil
from sift.errors import E_CANCELLED, E_IO, E_TIMEOUT, SiftError

K64 = 64 * 1024
CHUNK = 1 << 20


def quick_hash_bytes(data: bytes) -> str:
    """Reference form over an in-memory buffer (tests, vectors)."""
    size = len(data)
    h = hashlib.sha256(size.to_bytes(8, "little"))
    h.update(data[:K64])
    if size > 3 * K64:
        m = size // 2
        h.update(data[m:m + K64])
    if size > K64:
        h.update(data[size - K64:])
    return h.hexdigest()[:32]


def _pread_all(fd: int, n: int, offset: int) -> bytes:
    out = []
    while n > 0:
        b = os.pread(fd, n, offset)
        if not b:
            break
        out.append(b)
        n -= len(b)
        offset += len(b)
    return b"".join(out)


def quick_hash_fd(fd: int, size: int) -> str:
    """quick_hash of an open file of `size` bytes (the size the caller saw; reads at most 192 KiB)."""
    h = hashlib.sha256(int(size).to_bytes(8, "little"))
    h.update(_pread_all(fd, min(K64, size), 0))
    if size > 3 * K64:
        h.update(_pread_all(fd, K64, size // 2))
    if size > K64:
        h.update(_pread_all(fd, K64, size - K64))
    return h.hexdigest()[:32]


def quick_hash(path: str, size: Optional[int] = None) -> str:
    """quick_hash of a user file. Raises SiftError (E_DATALESS / E_IO) like sift.fsutil.open_regular."""
    fd = fsutil.open_regular(path)
    try:
        if size is None:
            size = os.fstat(fd).st_size
        return quick_hash_fd(fd, int(size))
    finally:
        os.close(fd)


def content_hash(path: str, *, expect_size: Optional[int] = None, expect_mtime: Optional[float] = None,
                 deadline: Optional[float] = None, cancelled: Optional[Callable[[], bool]] = None,
                 with_quick: bool = False) -> tuple[str, Optional[str]]:
    """Whole-file SHA-256 (677 MB/s on M1, shell spike). Checked per MiB against `deadline` (E_TIMEOUT) and
    `cancelled` (E_CANCELLED). If the file on disk no longer has `expect_size`/`expect_mtime` the hash would
    describe other content than the row: raises E_IO (retryable; the next reconcile resets the row anyway).
    Returns (content_hash, quick_hash or None)."""
    fd = fsutil.open_regular(path)
    try:
        st = os.fstat(fd)
        if expect_size is not None and st.st_size != int(expect_size):
            raise SiftError(E_IO, "file changed since it was listed")
        if expect_mtime is not None and abs(st.st_mtime - float(expect_mtime)) > 1e-6:
            raise SiftError(E_IO, "file changed since it was listed")
        qh = quick_hash_fd(fd, st.st_size) if with_quick else None
        h = hashlib.sha256()
        off = 0
        while True:
            if cancelled is not None and cancelled():
                raise SiftError(E_CANCELLED, "cancelled")
            if deadline is not None and time.time() > deadline:
                raise SiftError(E_TIMEOUT, "took too long")
            b = os.pread(fd, CHUNK, off)
            if not b:
                break
            h.update(b)
            off += len(b)
        if off != st.st_size:
            raise SiftError(E_IO, "file changed while it was read")
        return h.hexdigest(), qh
    finally:
        os.close(fd)


def nfc(s: str) -> str:
    return unicodedata.normalize("NFC", s)


def volume_info(path: str) -> dict:
    """{uuid, name, removable, case_sensitive, local} of the volume holding `path` (sift.shell.native)."""
    try:
        from sift.shell import native
        return native.volume_info(path)
    except Exception:  # noqa: BLE001 - pyobjc missing (CI on Linux) or the volume vanished
        return {"uuid": None, "name": None, "removable": False, "case_sensitive": False, "local": True}


def volume_uuid(path: str) -> Optional[str]:
    return volume_info(path).get("uuid")


def dir_identity(path: str, uuid_of: Callable[[str], Optional[str]] = volume_uuid) -> Optional[tuple]:
    """(volume_uuid or 'dev:<st_dev>' when unknown, inode) of a directory, never following a final symlink
    (a symlink or any other non-directory gives None)."""
    try:
        st = os.lstat(path)
    except OSError:
        return None
    if not stat.S_ISDIR(st.st_mode):
        return None
    u = uuid_of(path)
    return (u if u else f"dev:{st.st_dev}", st.st_ino)


def ancestors(path: str) -> list[str]:
    """'/a/b/c' -> ['/a/b', '/a', '/'] (parents only)."""
    out = []
    p = path.rstrip("/") or "/"
    while p != "/":
        p = os.path.dirname(p) or "/"
        out.append(p)
    return out
