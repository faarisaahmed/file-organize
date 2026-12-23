"""The `os` of the shared engine on Windows (docs/WINDOWS-APP.md §1; given to the modules by sift.win.hook).

Everything not defined here is the real `os`. What differs:

- paths may be in Sift's form ('/C:/...', sift.win.wpath); they reach Windows with the \\\\?\\ prefix, so length and odd names
  do not matter. A name stored composed (NFC) also finds a decomposed file, as on APFS;
- `stat` results (`Stat`): `st_ino` is the file index cut to 63 bits (SQLite integers are signed), a junction or symlink is a
  link, `st_birthtime` is the creation time, and `st_flags` has SF_DATALESS for files that are only online (OneDrive);
- `open` for reading shares read, write and delete, so Sift never blocks another program, and never opens a link;
- `scandir` reads names, sizes, dates and ids in one go and leaves out what Windows hides: hidden system files, hidden folders
  (AppData), and Windows' own folders at the root of a drive;
- `pread`, `nice`, `setpriority` and `pathconf(…case sensitive)` exist.

In a sandboxed reader process `broker` answers for the files the main process handed over (sift.win.child).
"""
from __future__ import annotations

import ctypes
import errno
import os as _os
import stat as _S
import struct
import sys
import unicodedata
from typing import Any, Iterator, Optional

from sift.win import wpath as path  # noqa: F401  (this is `os.path`)

SF_DATALESS = 0x40000000                         # the flag sift.fsutil looks for
O_NOFOLLOW = 0x40000000                          # not a Windows flag: `open` handles it and takes it out
O_CLOEXEC = 0                                    # Python makes handles non-inheritable anyway
O_NONBLOCK = 0                                   # a file on a disk never waits, and there are no pipes among the files
sep = "/"
pathconf_names: dict = {}
PRIO_PROCESS = 0

A_HIDDEN, A_SYSTEM, A_DIR, A_REPARSE = 0x2, 0x4, 0x10, 0x400
A_ONLINE_ONLY = 0x1000 | 0x40000 | 0x400000      # OFFLINE, RECALL_ON_OPEN, RECALL_ON_DATA_ACCESS
A_RECALL_ON_OPEN = 0x40000
NAME_SURROGATE = 0x20000000                      # reparse tags that point somewhere else: symlinks, junctions
INO_MASK = 0x7FFFFFFFFFFFFFFF
EPOCH_100NS = 116444736000000000
ROOT_SKIP = frozenset(("windows", "program files", "program files (x86)", "programdata", "$recycle.bin", "recovery",
                       "system volume information", "windows.old", "$windows.~bt", "$winreagent", "perflogs"))

broker: Any = None                               # sift.win.child sets it in a sandboxed process

_WIN = sys.platform == "win32"
if _WIN:
    import msvcrt
    from ctypes import wintypes as W

    k32 = ctypes.WinDLL("kernel32", use_last_error=True)
    k32.CreateFileW.argtypes = [W.LPCWSTR, W.DWORD, W.DWORD, ctypes.c_void_p, W.DWORD, W.DWORD, W.HANDLE]
    k32.CreateFileW.restype = W.HANDLE
    k32.CloseHandle.argtypes = [W.HANDLE]
    k32.GetFileInformationByHandleEx.argtypes = [W.HANDLE, ctypes.c_int, ctypes.c_void_p, W.DWORD]
    k32.GetFileInformationByHandleEx.restype = W.BOOL
    k32.GetFinalPathNameByHandleW.argtypes = [W.HANDLE, W.LPWSTR, W.DWORD, W.DWORD]
    k32.GetFinalPathNameByHandleW.restype = W.DWORD
    k32.ReadFile.argtypes = [W.HANDLE, ctypes.c_void_p, W.DWORD, ctypes.POINTER(W.DWORD), ctypes.c_void_p]
    k32.ReadFile.restype = W.BOOL
    k32.OpenProcess.argtypes = [W.DWORD, W.BOOL, W.DWORD]
    k32.OpenProcess.restype = W.HANDLE
    k32.SetPriorityClass.argtypes = [W.HANDLE, W.DWORD]
    k32.GetCurrentProcess.restype = W.HANDLE
    INVALID = W.HANDLE(-1).value


def __getattr__(name: str) -> Any:
    return getattr(_os, name)


# ------------------------------------------------------------------------------------------------ stat
class Stat:
    """os.stat_result as the shared code reads it."""

    __slots__ = ("st_mode", "st_ino", "st_dev", "st_nlink", "st_uid", "st_gid", "st_size", "st_atime", "st_mtime",
                 "st_ctime", "st_birthtime", "st_mtime_ns", "st_atime_ns", "st_ctime_ns", "st_flags",
                 "st_file_attributes", "st_reparse_tag")

    def __init__(self, mode: int, ino: int, dev: int, size: int, mtime: float, birth: float, attrs: int, tag: int = 0,
                 nlink: int = 1, atime: float = 0.0, mtime_ns: Optional[int] = None) -> None:
        if attrs & A_REPARSE and tag & NAME_SURROGATE:
            mode = _S.S_IFLNK | _S.S_IMODE(mode)
        self.st_mode, self.st_ino, self.st_dev, self.st_nlink = mode, ino & INO_MASK, dev, nlink
        self.st_uid = self.st_gid = 0
        self.st_size, self.st_atime, self.st_mtime = size, atime, mtime
        self.st_ctime = self.st_birthtime = birth
        self.st_mtime_ns = mtime_ns if mtime_ns is not None else int(mtime * 1e9)
        self.st_atime_ns, self.st_ctime_ns = int(atime * 1e9), int(birth * 1e9)
        self.st_file_attributes, self.st_reparse_tag = attrs, tag
        self.st_flags = SF_DATALESS if attrs & A_ONLINE_ONLY and not attrs & A_DIR else 0

    def pack(self) -> tuple:
        """For the sandboxed reader (Stat.unpack)."""
        return (self.st_mode, self.st_ino, self.st_dev, self.st_size, self.st_mtime, self.st_birthtime,
                self.st_file_attributes, self.st_reparse_tag)

    @staticmethod
    def unpack(t: tuple) -> "Stat":
        return Stat(*t)

    def __repr__(self) -> str:
        return f"Stat(mode={self.st_mode:o}, ino={self.st_ino}, size={self.st_size})"


def _wrap(st: Any) -> Stat:
    return Stat(st.st_mode, st.st_ino, st.st_dev, st.st_size, st.st_mtime, st.st_ctime,
                int(getattr(st, "st_file_attributes", 0)), int(getattr(st, "st_reparse_tag", 0)), st.st_nlink, st.st_atime,
                st.st_mtime_ns)


def _seconds(filetime: int) -> float:
    ns = (filetime - EPOCH_100NS) * 100
    return ns // 1_000_000_000 + (ns % 1_000_000_000) * 1e-9        # as CPython builds st_mtime


# ------------------------------------------------------------------------------------------------ paths
def _n(p: Any) -> Any:
    """What a file call gets: Sift's form -> \\\\?\\ form; everything else (native paths, fds) as it is, unless it is long."""
    if isinstance(p, int):
        return p
    s = _os.fspath(p)
    if not isinstance(s, str):
        return s
    if s.startswith("/"):
        return path.native(s, long=True)
    if len(s) >= 240 and path.isabs(s) and not s.startswith("\\\\?\\"):
        return path.native(path.internal(s), long=True)
    return s


def storable(name: str) -> str:
    """NTFS takes half a surrogate pair in a name, a database does not: such a sign is shown as U+FFFD (`_decomposed` finds the file)."""
    if name.isascii():
        return name
    return name.encode("utf-16-le", "surrogatepass").decode("utf-16-le", "replace")


def _spelling(name: str) -> str:
    return unicodedata.normalize("NFC", storable(name))


def real(p: Any) -> str:
    """The path as its names are spelled on the disk (what the shell needs); the same path when nothing is there."""
    s = _os.fspath(p)
    if s.isascii() or not s.startswith("/") or _os.path.lexists(path.native(s, long=True)):
        return s
    return _decomposed(s) or s


def _new(p: Any) -> Any:
    """A path that is about to exist: its folder as it is spelled on the disk."""
    s = _os.fspath(p)
    if not isinstance(s, str) or s.isascii() or not s.startswith("/"):
        return _n(s)
    folder, name = path.split(s)
    return _n(path.join(real(folder), name))


def _decomposed(p: Any) -> Optional[str]:
    """The real spelling of a path whose names are stored in another Unicode form, or None."""
    if not isinstance(p, str) or p.isascii() or not p.startswith("/"):
        return None
    parts = p.split("/")[1:]
    cur, changed = "/" + parts[0], False
    for i, name in enumerate(parts[1:], 1):
        nxt = cur + "/" + name
        if not name.isascii() and not _os.path.lexists(path.native(nxt, long=True)):
            want = _spelling(name)
            try:
                found = next((x for x in _os.listdir(path.native(cur, long=True)) if _spelling(x) == want), None)
            except OSError:
                return None
            if found is None:
                if i < len(parts) - 1:
                    return None
            else:
                nxt, changed = cur + "/" + found, changed or found != name
        cur = nxt
    return cur if changed else None


def _call(fn: Any, p: Any, *a: Any, **kw: Any) -> Any:
    try:
        return fn(_n(p), *a, **kw)
    except FileNotFoundError:
        q = _decomposed(p)
        if q is None:
            raise
        return fn(_n(q), *a, **kw)


def fspath(p: Any) -> Any:
    return _os.fspath(p)


def fsdecode(p: Any) -> str:
    """Watcher events name native paths."""
    return path.internal(_os.fsdecode(p))


def final_path(p: Any) -> str:
    """The native path behind links, junctions and short names (GetFinalPathNameByHandle)."""
    def go(n: str) -> str:
        h = _handle(n, 0, 0x02000000)
        try:
            size = 1024
            while True:
                buf = ctypes.create_unicode_buffer(size)
                got = k32.GetFinalPathNameByHandleW(h, buf, size, 0)
                if got == 0:
                    raise ctypes.WinError(ctypes.get_last_error())
                if got < size:
                    return buf.value
                size = got + 1
        finally:
            k32.CloseHandle(h)
    return _call(go, p)


# ------------------------------------------------------------------------------------------------ calls
def lstat(p: Any) -> Stat:
    if broker is not None:
        st = broker.lstat(p)
        if st is not None:
            return st
    return _call(lambda n: _wrap(_os.lstat(n)), p)


def stat(p: Any, *, follow_symlinks: bool = True, **_kw: Any) -> Stat:
    if isinstance(p, int):
        return fstat(p)
    if not follow_symlinks:
        return lstat(p)
    if broker is not None:
        st = broker.lstat(p)
        if st is not None:
            return st
    return _call(lambda n: _wrap(_os.stat(n)), p)


def fstat(fd: int) -> Stat:
    return _wrap(_os.fstat(fd))


def _handle(n: str, access: int, flags: int) -> int:
    h = k32.CreateFileW(n, access, 7, None, 3, flags, None)             # share read, write, delete; OPEN_EXISTING
    if h is None or h == INVALID:
        raise ctypes.WinError(ctypes.get_last_error())
    return h


def open(p: Any, flags: int, mode: int = 0o777, **_kw: Any) -> int:      # noqa: A001 - it is os.open
    if flags & (_os.O_WRONLY | _os.O_RDWR | _os.O_CREAT | _os.O_TRUNC | _os.O_APPEND):
        return _call(lambda n: _os.open(n, (flags & ~O_NOFOLLOW) | _os.O_BINARY | _os.O_NOINHERIT, mode), p)
    if broker is not None:
        fd = broker.open(p)
        if fd is not None:
            return fd
    want = None
    if flags & O_NOFOLLOW:
        want = lstat(p)
        if _S.S_ISLNK(want.st_mode):
            raise OSError(errno.ELOOP, "is a link", str(p))

    def go(n: str) -> int:
        h = _handle(n, 0x80000000, 0x80)                                 # GENERIC_READ, FILE_ATTRIBUTE_NORMAL
        try:
            return msvcrt.open_osfhandle(h, _os.O_RDONLY | _os.O_BINARY | _os.O_NOINHERIT)
        except BaseException:
            k32.CloseHandle(h)
            raise
    fd = _call(go, p)
    if want is not None and fstat(fd).st_ino != want.st_ino:             # swapped for a link after the check
        _os.close(fd)
        raise OSError(errno.ELOOP, "changed while it was opened", str(p))
    return fd


class _Overlapped(ctypes.Structure):
    _fields_ = [("Internal", ctypes.c_void_p), ("InternalHigh", ctypes.c_void_p), ("Offset", ctypes.c_uint32),
                ("OffsetHigh", ctypes.c_uint32), ("hEvent", ctypes.c_void_p)]


def pread(fd: int, n: int, offset: int) -> bytes:
    """Read at an offset. (Unlike POSIX the position of the fd moves; the callers use one style per fd.)"""
    if n <= 0:
        return b""
    buf = ctypes.create_string_buffer(n)
    got = W.DWORD(0)
    ov = _Overlapped(None, None, offset & 0xFFFFFFFF, offset >> 32, None)
    if not k32.ReadFile(msvcrt.get_osfhandle(fd), buf, n, ctypes.byref(got), ctypes.byref(ov)):
        err = ctypes.get_last_error()
        if err == 38:                                                    # ERROR_HANDLE_EOF
            return b""
        raise ctypes.WinError(err)
    return buf.raw[:got.value]


def listdir(p: Any = ".") -> list:
    if broker is not None:
        names = broker.listdir(p)
        if names is not None:
            return names
    return [storable(x) for x in _call(_os.listdir, p)]


def access(p: Any, mode: int, **kw: Any) -> bool:
    try:
        return _os.access(_n(real(p)), mode)
    except OSError:
        return False


def _one(name: str) -> Any:
    real = getattr(_os, name)

    def fn(p: Any, *a: Any, **kw: Any) -> Any:
        return _call(real, p, *a, **kw)
    fn.__name__ = name
    return fn


mkdir, rmdir, unlink, remove, utime, chmod, readlink, makedirs = (
    _one(x) for x in ("mkdir", "rmdir", "unlink", "remove", "utime", "chmod", "readlink", "makedirs"))


def rename(src: Any, dst: Any, **_kw: Any) -> None:
    """MoveFileEx without flags: never replaces, never copies to another volume (as renamex_np with RENAME_EXCL)."""
    _call(lambda n: _os.rename(n, _new(dst)), src)


def replace(src: Any, dst: Any, **_kw: Any) -> None:
    _call(lambda n: _os.replace(n, _new(dst)), src)


def symlink(src: Any, dst: Any, target_is_directory: bool = False, **_kw: Any) -> None:
    """Tests only."""
    _os.symlink(_n(src), _n(dst), target_is_directory or _os.path.isdir(_n(src)))


def link(src: Any, dst: Any, **_kw: Any) -> None:
    """Tests only."""
    _os.link(_n(src), _n(dst))


def nice(increment: int) -> int:
    k32.SetPriorityClass(k32.GetCurrentProcess(), 0x4000 if increment < 15 else 0x40)      # BELOW_NORMAL / IDLE
    return increment


def setpriority(which: int, pid: int, value: int) -> None:
    h = k32.OpenProcess(0x0200, False, pid)                              # PROCESS_SET_INFORMATION
    if not h:
        raise ctypes.WinError(ctypes.get_last_error())
    try:
        k32.SetPriorityClass(h, 0x4000 if value < 15 else 0x40)
    finally:
        k32.CloseHandle(h)


def getpriority(which: int, pid: int) -> int:
    h = k32.OpenProcess(0x1000, False, pid)                              # PROCESS_QUERY_LIMITED_INFORMATION
    if not h:
        raise ctypes.WinError(ctypes.get_last_error())
    try:
        return {0x4000: 10, 0x40: 19}.get(k32.GetPriorityClass(h), 0)
    finally:
        k32.CloseHandle(h)


def pathconf(p: Any, name: Any) -> int:
    """Only asked for "is this folder case sensitive" (a per-folder switch on NTFS, normally off)."""
    try:
        h = _handle(_n(real(p)), 0x80, 0x02000000)                             # FILE_READ_ATTRIBUTES, BACKUP_SEMANTICS
    except OSError:
        return 0
    try:
        flags = W.DWORD(0)
        ok = k32.GetFileInformationByHandleEx(h, 23, ctypes.byref(flags), 4)                 # FileCaseSensitiveInfo
        return int(bool(ok) and bool(flags.value & 1))
    finally:
        k32.CloseHandle(h)


# ------------------------------------------------------------------------------------------------ scandir
class Entry:
    """os.DirEntry with everything known from the listing itself (no call per file)."""

    __slots__ = ("name", "_dir", "_st")

    def __init__(self, folder: str, name: str, st: Stat) -> None:
        self.name, self._dir, self._st = storable(name), folder, st

    @property
    def path(self) -> str:
        return path.join(self._dir, self.name)

    def __fspath__(self) -> str:
        return self.path

    def inode(self) -> int:
        return self.stat(follow_symlinks=False).st_ino

    def is_symlink(self) -> bool:
        return _S.S_ISLNK(self._st.st_mode)

    def is_dir(self, *, follow_symlinks: bool = True) -> bool:
        if self.is_symlink():
            return follow_symlinks and path.isdir(self.path)
        return _S.S_ISDIR(self._st.st_mode)

    def is_file(self, *, follow_symlinks: bool = True) -> bool:
        if self.is_symlink():
            return follow_symlinks and path.isfile(self.path)
        return _S.S_ISREG(self._st.st_mode)

    def stat(self, *, follow_symlinks: bool = True) -> Stat:
        if follow_symlinks and self.is_symlink():
            return stat(self.path)
        if self._st.st_ino == 0:                                         # FAT and some network drives list no ids
            self._st = lstat(self.path)
        return self._st


class _Scan:
    def __init__(self, it: Iterator[Entry]) -> None:
        self._it = it

    def __iter__(self) -> "_Scan":
        return self

    def __next__(self) -> Entry:
        return next(self._it)

    def close(self) -> None:
        self._it.close()                                                 # type: ignore[attr-defined]

    def __enter__(self) -> "_Scan":
        return self

    def __exit__(self, *_a: Any) -> None:
        self.close()


def parse_listing(raw: bytes) -> Iterator[tuple]:
    """FILE_ID_BOTH_DIR_INFO records -> (name, attributes, reparse tag, size, mtime, birth, file id)."""
    off = 0
    while True:
        nxt, _idx, birth, _acc, mtime, _chg, size, _alloc, attrs, nlen, ea = struct.unpack_from("<II6qIII", raw, off)
        fid = struct.unpack_from("<Q", raw, off + 96)[0]
        name = raw[off + 104:off + 104 + nlen].decode("utf-16-le", "surrogatepass")
        yield name, attrs, ea if attrs & A_REPARSE else 0, size, _seconds(mtime), _seconds(birth), fid
        if not nxt:
            return
        off += nxt


def _shown(name: str, attrs: int, at_drive_root: bool) -> bool:
    if attrs & A_HIDDEN and attrs & (A_SYSTEM | A_DIR) and name != ".git":        # git hides its folder; the scan has to know it is there
        return False
    return not (at_drive_root and attrs & A_DIR and name.casefold() in ROOT_SKIP)


def _scan_handle(h: int, folder: str) -> Iterator[Entry]:
    root = len(path.internal(folder)) == 3
    buf = ctypes.create_string_buffer(1 << 16)
    cls = 11                                                             # FileIdBothDirectoryRestartInfo, then 10
    try:
        while True:
            if not k32.GetFileInformationByHandleEx(h, cls, buf, len(buf)):
                err = ctypes.get_last_error()
                if err == 18:                                            # ERROR_NO_MORE_FILES
                    return
                raise ctypes.WinError(err)
            cls = 10
            for name, attrs, tag, size, mtime, birth, fid in parse_listing(buf.raw):
                if name in (".", "..") or not _shown(name, attrs, root):
                    continue
                mode = (_S.S_IFDIR | 0o777) if attrs & A_DIR else (_S.S_IFREG | (0o444 if attrs & 1 else 0o666))
                yield Entry(folder, name, Stat(mode, fid, 0, size, mtime, birth, attrs, tag))
    finally:
        k32.CloseHandle(h)


def _scan_plain(folder: str) -> Iterator[Entry]:
    """For drives that do not answer the fast question: the usual listing, one call per file."""
    root = len(path.internal(folder)) == 3
    with _os.scandir(_n(folder)) as it:
        for e in it:
            try:
                st = _wrap(_os.lstat(path.native(path.join(path.internal(folder), e.name), long=True)))
            except OSError:
                continue
            if _shown(e.name, st.st_file_attributes, root):
                yield Entry(folder, e.name, st)


def scandir(p: Any = ".") -> _Scan:
    folder = _os.fspath(p)

    def start(n: str) -> _Scan:
        attrs = _os.stat(n).st_file_attributes
        if attrs & A_RECALL_ON_OPEN:                                     # listing it would ask the cloud
            raise OSError(errno.EIO, "folder is only online", folder)
        if not attrs & A_DIR:
            raise NotADirectoryError(errno.ENOTDIR, "not a folder", folder)
        h = _handle(n, 1, 0x02000000)                                    # FILE_LIST_DIRECTORY, BACKUP_SEMANTICS
        probe = ctypes.create_string_buffer(4096)
        if not k32.GetFileInformationByHandleEx(h, 11, probe, len(probe)) and ctypes.get_last_error() in (1, 50, 87, 124):
            k32.CloseHandle(h)
            return _Scan(_scan_plain(folder))
        return _Scan(_scan_handle(h, folder))
    return _call(start, folder)


def walk(top: Any, topdown: bool = True, onerror: Any = None, followlinks: bool = False) -> Iterator[tuple]:
    dirs, files, below = [], [], []
    try:
        with scandir(top) as it:
            for e in it:
                (dirs if e.is_dir(follow_symlinks=followlinks) else files).append(e.name)
    except OSError as err:
        if onerror is not None:
            onerror(err)
        return
    if topdown:
        yield top, dirs, files
    for d in dirs:
        below.append(path.join(top, d))
    for b in below:
        yield from walk(b, topdown, onerror, followlinks)
    if not topdown:
        yield top, dirs, files
