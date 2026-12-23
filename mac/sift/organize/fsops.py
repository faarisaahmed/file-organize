"""File-system primitives for organize (docs/SPEC.md §11.6, §11.7). Owner: P06.

This module (with `trash.py`) is the only place in the Mac engine that changes user files. The rules:
- rename / move use `renamex_np(src, dst, RENAME_EXCL)` through ctypes, so an existing destination is never
  overwritten (EEXIST comes back instead; the executor then picks the next free " (n)" name);
- a case-only rename goes through a Sift temp name (`.<name>.sift-<opid>`), each step with RENAME_EXCL;
- nothing here unlinks a user file. `rmdir_if_empty` removes only a directory that Sift itself created for a
  move and that is empty again after an undo (rmdir fails on a non-empty directory, so no data can be lost);
- every read of a user file goes through `sift.fsutil.open_regular` (no symlinks, regular files only, iCloud
  placeholders refused with E_DATALESS before a byte is read).
"""
from __future__ import annotations

import ctypes
import ctypes.util
import errno
import hashlib
import os
import stat
import sys
import threading
import unicodedata
from typing import Callable, Iterable, Optional

from sift import fsutil
from sift.core import naming

RENAME_EXCL = 0x00000004                    # <stdio.h> renamex_np flag: fail with EEXIST if `to` exists
K64 = 64 * 1024
CHUNK = 1 << 20
_PC_CASE_SENSITIVE = 11                     # <unistd.h>; Python 3.10 has no name for it in os.pathconf_names
_ATTR_BIT_MAP_COUNT = 5
_ATTR_VOL_INFO = 0x80000000
_ATTR_VOL_CAPABILITIES = 0x00020000
_VOL_CAPABILITIES_INTERFACES = 1
_VOL_CAP_INT_RENAME_EXCL = 0x00080000

_libc: Optional[ctypes.CDLL] = None
_libc_lock = threading.Lock()


def _lib() -> ctypes.CDLL:
    global _libc
    with _libc_lock:
        if _libc is None:
            lib = ctypes.CDLL(ctypes.util.find_library("System") or "/usr/lib/libSystem.B.dylib", use_errno=True)
            lib.renamex_np.argtypes = [ctypes.c_char_p, ctypes.c_char_p, ctypes.c_uint]
            lib.renamex_np.restype = ctypes.c_int
            lib.getattrlist.argtypes = [ctypes.c_char_p, ctypes.c_void_p, ctypes.c_void_p, ctypes.c_size_t,
                                        ctypes.c_ulong]
            lib.getattrlist.restype = ctypes.c_int
            _libc = lib
        return _libc


# --------------------------------------------------------------------------- renames

def rename_excl(src: str, dst: str) -> None:
    """Atomically rename `src` to `dst`; raises FileExistsError if `dst` exists (never overwrites), other
    OSErrors as returned by the kernel (EXDEV across volumes, ENOTSUP where the volume lacks RENAME_EXCL)."""
    if sys.platform == "win32":
        from sift.win import recycle
        return recycle.rename(src, dst)
    rc = _lib().renamex_np(os.fsencode(src), os.fsencode(dst), RENAME_EXCL)
    if rc != 0:
        e = ctypes.get_errno()
        raise OSError(e, os.strerror(e), src, None, dst) if e != errno.EEXIST else \
            FileExistsError(e, os.strerror(e), dst)


def make_dir(path: str) -> bool:
    """Create one directory with mode 0755 (a user folder, so not Sift's private umask 077). Returns True if
    created, False if a directory already existed there. Raises FileExistsError if a non-directory is in the way."""
    try:
        os.mkdir(path, 0o755)
        try:
            os.chmod(path, 0o755)           # undo the process umask (077): this is a user folder, not Sift data
        except OSError:
            pass
        return True
    except FileExistsError:
        st = os.lstat(path)
        if stat.S_ISDIR(st.st_mode):
            return False
        raise


def rmdir_if_empty(path: str) -> bool:
    """Remove a directory Sift created, only if it is empty (best effort, used after an undo)."""
    try:
        os.rmdir(path)
        return True
    except OSError:
        return False


def folder_problem(path: str, want: dict) -> Optional[str]:
    """Why the folder a newFolder op made (want: its post, {inode}) can't be removed again, or None. Never one with something
    in it, never another folder of that name."""
    st = lstat(path)
    if st is None:
        return "missing"
    if not stat.S_ISDIR(st.st_mode) or want.get("inode") is None or st.st_ino != int(want["inode"]):
        return "changed since"
    try:
        with os.scandir(path) as it:
            return "not empty" if next(it, None) is not None else None
    except OSError:
        return "not readable"


# --------------------------------------------------------------------------- identity

def lstat(path: str) -> Optional[os.stat_result]:
    try:
        return os.lstat(path)
    except OSError:
        return None


def ident(st: os.stat_result, volume_uuid: Optional[str]) -> dict:
    """The journal's pre/post identity: {size, mtime, inode, volumeUuid}."""
    return {"size": int(st.st_size), "mtime": float(st.st_mtime), "inode": int(st.st_ino), "volumeUuid": volume_uuid}


def same_identity(st: Optional[os.stat_result], want: dict, volume_uuid: Optional[str] = None, *,
                  check_mtime: bool = True) -> bool:
    """True if `st` is the file described by `want` (inode and size, plus mtime and volume when known)."""
    if st is None or not want:
        return False
    if want.get("inode") is not None and int(want["inode"]) != int(st.st_ino):
        return False
    if want.get("size") is not None and int(want["size"]) != int(st.st_size):
        return False
    if check_mtime and want.get("mtime") is not None and abs(float(want["mtime"]) - float(st.st_mtime)) > 1e-6:
        return False
    wv = want.get("volumeUuid")
    if wv and volume_uuid and wv != volume_uuid:
        return False
    return True


def quick_hash(path: str, size: Optional[int] = None) -> str:
    """§7.6 quick_hash: hex SHA-256 over size (8 bytes LE) || first 64 KiB || middle 64 KiB (from size//2, only if
    size > 192 KiB) || last 64 KiB (only if size > 64 KiB), first 32 hex chars. Same value as
    sift.pipeline.identity / engine/core/sha256.js (vectors: quickhash.json). Raises SiftError (E_IO/E_DATALESS)."""
    fd = fsutil.open_regular(path)
    try:
        if size is None:
            size = os.fstat(fd).st_size
        h = hashlib.sha256(int(size).to_bytes(8, "little"))
        h.update(_pread(fd, min(K64, size), 0))
        if size > 3 * K64:
            h.update(_pread(fd, K64, size // 2))
        if size > K64:
            h.update(_pread(fd, K64, size - K64))
        return h.hexdigest()[:32]
    finally:
        os.close(fd)


def quick_hash_bytes(data: bytes) -> str:
    size = len(data)
    h = hashlib.sha256(size.to_bytes(8, "little"))
    h.update(data[:K64])
    if size > 3 * K64:
        h.update(data[size // 2:size // 2 + K64])
    if size > K64:
        h.update(data[size - K64:])
    return h.hexdigest()[:32]


def _pread(fd: int, n: int, offset: int) -> bytes:
    out = []
    while n > 0:
        b = os.pread(fd, n, offset)
        if not b:
            break
        out.append(b)
        n -= len(b)
        offset += len(b)
    return b"".join(out)


def sha256_file(path: str, cancelled: Optional[Callable[[], bool]] = None) -> str:
    """Full SHA-256 (dedupe re-hash before trashing a copy, §11.4). Raises SiftError for unreadable files."""
    fd = fsutil.open_regular(path)
    try:
        h = hashlib.sha256()
        while True:
            b = os.read(fd, CHUNK)
            if not b:
                break
            h.update(b)
            if cancelled is not None and cancelled():
                raise InterruptedError("cancelled")
        return h.hexdigest()
    finally:
        os.close(fd)


# --------------------------------------------------------------------------- names and volumes

def key_func(case_sensitive: bool) -> Callable[[str], str]:
    """Conflict key for a volume: APFS/HFS+ are normalization-insensitive, so always NFC; case-insensitive volumes
    also casefold (core.naming.name_key)."""
    if case_sensitive:
        return lambda n: unicodedata.normalize("NFC", n or "")
    return naming.name_key


def resolve_conflict(name: str, taken: set, keyf: Callable[[str], str]) -> str:
    """`name`, or 'stem (2).ext', 'stem (3).ext' … whose conflict key under the volume's `keyf` is not in `taken`.
    core.naming.resolve_conflict always compares casefolded keys, which never matches a case-sensitive volume's
    NFC-only keys of mixed-case names (SPEC-GAP 15 in docs/progress/P06.md); same suffix rule, volume's key."""
    if keyf(name) not in taken:
        return name
    stem, ext = naming.split_name(name)
    n = 2
    while True:
        cand = f"{stem} ({n})" + (f".{ext}" if ext else "")
        if keyf(cand) not in taken:
            return cand
        n += 1


def is_case_sensitive(path: str) -> bool:
    """pathconf(_PC_CASE_SENSITIVE) of the volume holding `path` (or its nearest existing ancestor)."""
    p = existing_ancestor(path)
    try:
        return bool(os.pathconf(p, _PC_CASE_SENSITIVE))
    except (OSError, ValueError):
        return False


def existing_ancestor(path: str) -> str:
    p = os.path.abspath(path)
    while p and p != "/" and not os.path.lexists(p):
        p = os.path.dirname(p)
    return p or "/"


def device_of(path: str) -> Optional[int]:
    """st_dev of the volume holding `path` right now (same-volume test at plan time only; never stored)."""
    try:
        return os.lstat(existing_ancestor(path)).st_dev
    except OSError:
        return None


def list_keys(folder: str, keyf: Callable[[str], str]) -> set:
    """Conflict keys of every entry in `folder` (empty set if it does not exist or can't be listed)."""
    try:
        return {keyf(n) for n in os.listdir(folder)}
    except OSError:
        return set()


def supports_rename_excl(path: str) -> Optional[bool]:
    """Risk R3: does the volume support renamex_np(RENAME_EXCL)? Read-only probe through getattrlist
    (VOL_CAP_INT_RENAME_EXCL). None when the capability can't be read (then the executor relies on the error)."""
    if sys.platform == "win32":
        return True                                  # MoveFileEx never replaces unless it is asked to
    class _AttrList(ctypes.Structure):
        _fields_ = [("bitmapcount", ctypes.c_ushort), ("reserved", ctypes.c_uint16),
                    ("commonattr", ctypes.c_uint32), ("volattr", ctypes.c_uint32), ("dirattr", ctypes.c_uint32),
                    ("fileattr", ctypes.c_uint32), ("forkattr", ctypes.c_uint32)]

    class _Buf(ctypes.Structure):
        _fields_ = [("length", ctypes.c_uint32), ("caps", ctypes.c_uint32 * 4), ("valid", ctypes.c_uint32 * 4)]

    al = _AttrList(_ATTR_BIT_MAP_COUNT, 0, 0, _ATTR_VOL_INFO | _ATTR_VOL_CAPABILITIES, 0, 0, 0)
    buf = _Buf()
    try:
        rc = _lib().getattrlist(os.fsencode(existing_ancestor(path)), ctypes.byref(al), ctypes.byref(buf),
                                ctypes.sizeof(buf), 0)
    except (OSError, AttributeError):
        return None
    if rc != 0:
        return None
    i = _VOL_CAPABILITIES_INTERFACES
    if not buf.valid[i] & _VOL_CAP_INT_RENAME_EXCL:
        return None
    return bool(buf.caps[i] & _VOL_CAP_INT_RENAME_EXCL)


def mount_point(path: str) -> str:
    """The mount point of the volume holding `path` (walk up while st_dev stays the same)."""
    p = os.path.realpath(existing_ancestor(path))
    try:
        dev = os.lstat(p).st_dev
    except OSError:
        return "/"
    while p != "/":
        parent = os.path.dirname(p)
        try:
            if os.lstat(parent).st_dev != dev:
                return p
        except OSError:
            return p
        p = parent
    return "/"


def find_inode(dirs: Iterable[str], inode: int, size: Optional[int] = None,
               names: Iterable[str] = ()) -> Optional[str]:
    """Top-level entry of any of `dirs` with this inode (and size): where Finder's Trash put a file.
    The likely `names` are probed first with lstat, because listing ~/.Trash needs Full Disk Access (TCC) while
    looking up one name in it does not; then each directory is scanned when it can be listed."""
    dirs = list(dirs)
    for d in dirs:
        for n in names:
            st = lstat(os.path.join(d, n))
            if st is not None and st.st_ino == inode and (size is None or st.st_size == size):
                return os.path.join(d, n)
    for d in dirs:
        try:
            with os.scandir(d) as it:
                for e in it:
                    try:
                        st = e.stat(follow_symlinks=False)
                    except OSError:
                        continue
                    if st.st_ino == inode and (size is None or st.st_size == size):
                        return e.path
        except OSError:
            continue
    return None


def temp_name_for(name: str, op_key: str) -> str:
    """Case-only rename intermediate: '.<name>.sift-<opid>' (§11.7), kept within 255 bytes."""
    tail = f".sift-{op_key}"
    stem = name
    while len(("." + stem + tail).encode("utf-8")) > 255 and stem:
        stem = stem[:-1]
    return "." + stem + tail
