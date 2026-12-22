"""Small read-only helpers over sift.fsutil for the formats code (owner P03).

Every user file is opened with sift.fsutil.open_regular (O_NOFOLLOW, regular file, not an iCloud placeholder).
Helpers here never write, never follow symlinks, and always close what they open (zipfile.ZipFile does not close
a file object it was handed, hence `open_zip`).
"""
from __future__ import annotations

import contextlib
import os
import stat
import zipfile
from typing import Iterator

from sift import fsutil
from sift.errors import E_DATALESS, E_IO, SiftError
from sift.words import say


@contextlib.contextmanager
def open_zip(path: str) -> Iterator[zipfile.ZipFile]:
    fh = fsutil.open_file(path)
    try:
        with zipfile.ZipFile(fh) as zf:
            yield zf
    finally:
        fh.close()


def read_bytes(path: str, limit: int) -> tuple[bytes, bool]:
    """(at most `limit` bytes, truncated)."""
    with fsutil.open_file(path) as fh:
        data = fh.read(limit + 1)
    return (data[:limit], True) if len(data) > limit else (data, False)


def check_bundle(path: str) -> os.stat_result:
    """A directory package (.rtfd, .pages, .app ...) about to be handed to a library or subprocess: must be a real
    directory (not a symlink) and not an iCloud placeholder."""
    try:
        st = os.lstat(path)
    except OSError:
        raise SiftError(E_IO, "couldn't open") from None
    if stat.S_ISLNK(st.st_mode) or not stat.S_ISDIR(st.st_mode):
        raise SiftError(E_IO, "not a directory package")
    if fsutil.is_dataless(st):
        raise SiftError(E_DATALESS, say("file is in iCloud and not downloaded"))
    return st


def check_path(path: str) -> os.stat_result:
    """Right before a path (file or package) goes to a subprocess: regular file or real directory, never a
    symlink, never dataless."""
    try:
        st = os.lstat(path)
    except OSError:
        raise SiftError(E_IO, "couldn't open") from None
    if stat.S_ISDIR(st.st_mode):
        return check_bundle(path)
    return fsutil.lstat_ok(path)


__all__ = ["open_zip", "read_bytes", "check_bundle", "check_path"]
