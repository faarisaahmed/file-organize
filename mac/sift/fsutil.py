"""Safe opening of user files (docs/SPEC.md §6.6, §7.6, §7.7).

Every read of a user file goes through `open_regular` (O_NOFOLLOW: symlinks are never followed; the target
must be a regular file; iCloud "dataless" placeholders are refused with E_DATALESS so reading never triggers a
download), or checks `is_dataless(os.lstat(p))` right before handing the path to a library or subprocess.
"""
from __future__ import annotations

import errno
import os
import stat

from sift.errors import E_DATALESS, E_IO, SiftError
from sift.words import say

SF_DATALESS = 0x40000000          # <sys/stat.h>: file is a dataless placeholder (iCloud "Optimise storage")


def is_dataless(st: os.stat_result) -> bool:
    return bool(getattr(st, "st_flags", 0) & SF_DATALESS)


def check_regular(st: os.stat_result) -> None:
    if not stat.S_ISREG(st.st_mode):
        raise SiftError(E_IO, "not a regular file")
    if is_dataless(st):
        raise SiftError(E_DATALESS, say("file is in iCloud and not downloaded"))


def open_regular(path: str | os.PathLike) -> int:
    """Return a read-only fd for a regular, local (not dataless) file; never follows a symlink."""
    flags = os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_CLOEXEC", 0) | getattr(os, "O_NONBLOCK", 0)
    try:
        # O_NONBLOCK: opening a FIFO must not hang; it is cleared again for regular files below
        lst = os.lstat(path)
        if stat.S_ISLNK(lst.st_mode):
            raise SiftError(E_IO, "symlinks are never followed")
        if is_dataless(lst):
            raise SiftError(E_DATALESS, say("file is in iCloud and not downloaded"))
        fd = os.open(path, flags)
    except SiftError:
        raise
    except OSError as e:
        if e.errno == errno.ELOOP:
            raise SiftError(E_IO, "symlinks are never followed") from None
        raise SiftError(E_IO, f"couldn't open ({errno.errorcode.get(e.errno or 0, 'error')})") from None
    try:
        st = os.fstat(fd)
        check_regular(st)
        if hasattr(os, "set_blocking"):
            os.set_blocking(fd, True)
        return fd
    except BaseException:
        os.close(fd)
        raise


def open_file(path: str | os.PathLike, mode: str = "rb"):
    """open_regular wrapped in a binary file object."""
    if mode != "rb":
        raise ValueError("user files are only ever opened read-only")
    return os.fdopen(open_regular(path), "rb")


def read_head(path: str | os.PathLike, n: int) -> bytes:
    fd = open_regular(path)
    try:
        chunks, left = [], n
        while left > 0:
            b = os.read(fd, min(left, 1 << 20))
            if not b:
                break
            chunks.append(b)
            left -= len(b)
        return b"".join(chunks)
    finally:
        os.close(fd)


def lstat_ok(path: str | os.PathLike) -> os.stat_result:
    """lstat that raises SiftError for symlinks / non-regular / dataless (use right before a subprocess)."""
    try:
        st = os.lstat(path)
    except OSError:
        raise SiftError(E_IO, "couldn't open") from None
    if stat.S_ISLNK(st.st_mode):
        raise SiftError(E_IO, "symlinks are never followed")
    check_regular(st)
    return st
