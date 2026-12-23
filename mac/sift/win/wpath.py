"""Paths as the shared engine sees them on Windows: `os.path` for sift.win.wos.

Sift's own form is a POSIX path with the drive as first component, like the path of a file URL:

    C:\\Users\\me\\a.txt        <->  /C:/Users/me/a.txt
    D:\\                       <->  /D:
    \\\\server\\share\\a.txt     <->  /UNC/server/share/a.txt

The index, the journal and every comparison use this form, so '/' splitting, prefixes and the loops up to '/' in the shared
code are right on Windows too. `native()` is used at the edge: `wos` for file calls, the shell, ffmpeg, the screen.
Functions also take native paths (Sift's own data folder is one) and then answer in native form, except `realpath` and
`expanduser`, which always answer in Sift's form. Pure string code: no Windows calls outside the functions that ask the disk.
"""
from __future__ import annotations

import ntpath
import posixpath
import re
from typing import Any

sep = "/"
altsep = None
pardir = ".."
curdir = "."
_DRIVE = re.compile(r"^/([A-Za-z]):(?=/|$)")
_NATIVE = re.compile(r"^(?:[A-Za-z]:|\\\\|//[^/])")
LONG = "\\\\?\\"


def is_native(p: Any) -> bool:
    p = p if isinstance(p, str) else str(p)
    return bool(_NATIVE.match(p)) or ("\\" in p and not p.startswith("/"))


def internal(p: Any) -> str:
    """Native -> Sift's form (already in Sift's form: unchanged)."""
    s = p if isinstance(p, str) else str(p)
    if s.startswith("\\\\?\\UNC\\"):
        s = "\\\\" + s[8:]
    elif s.startswith((LONG, "\\\\.\\")):
        s = s[4:]
    if not is_native(s):
        return s
    s = s.replace("\\", "/")
    if _DRIVE.match(s):                                    # pathlib's way of writing Sift's form
        return s
    if s.startswith("//"):
        return ("/UNC/" + s.lstrip("/")).rstrip("/")
    s = "/" + s[0].upper() + s[1:]
    return s.rstrip("/")


def native(p: Any, long: bool = False) -> str:
    """Sift's form -> native; `long`: with the \\\\?\\ prefix (no length limit, names such as 'a.' or 'con.txt' allowed)."""
    s = p if isinstance(p, str) else str(p)
    m = _DRIVE.match(s)
    if "\\" in s and s.startswith("/"):                     # no name has one: 'docs/..\\..\\x' would lead out of a folder unseen
        raise FileNotFoundError(2, "not a Windows path", s)
    if m:
        s = posixpath.normpath(s)
        rest = s[3:].replace("/", "\\")
        out = m.group(1).upper() + ":" + (rest or "\\")
        return LONG + out if long else out
    if s.startswith("/UNC/"):
        out = posixpath.normpath(s)[5:].replace("/", "\\")
        return LONG + "UNC\\" + out if long else "\\\\" + out
    if s.startswith("/"):
        raise FileNotFoundError(2, "not a Windows path", s)
    return s


def _mod(p: str) -> Any:
    return ntpath if is_native(p) else posixpath


def join(a: str, *p: str) -> str:
    return _mod(a).join(a, *p)


def dirname(p: str) -> str:
    return _mod(p).dirname(p)


def basename(p: str) -> str:
    return _mod(p).basename(p)


def split(p: str) -> tuple:
    return _mod(p).split(p)


def splitext(p: str) -> tuple:
    return _mod(p).splitext(p)


def normpath(p: str) -> str:
    return _mod(p).normpath(p)


def normcase(p: str) -> str:
    return p.lower() if not is_native(p) else ntpath.normcase(p)


def isabs(p: str) -> bool:
    return bool(_DRIVE.match(p)) or p.startswith("/UNC/") or (ntpath.isabs(p) and bool(re.match(r"^(?:[A-Za-z]:[\\/]|\\\\|//)", p)))


def abspath(p: Any) -> str:
    p = p if isinstance(p, str) else str(p)
    if p.startswith("/") and not is_native(p):
        return posixpath.normpath(p)
    return ntpath.abspath(p)


def relpath(p: str, start: str = ".") -> str:
    return posixpath.relpath(internal(abspath(p)), internal(abspath(start)))


def commonpath(ps: Any) -> str:
    return posixpath.commonpath([internal(x) for x in ps])


def realpath(p: str, **_kw: Any) -> str:
    """The real place of a path (links and junctions resolved, short 8.3 names spelled out), in Sift's form."""
    from sift.win import wos
    try:
        return internal(wos.final_path(p))
    except OSError:
        try:
            return internal(ntpath.realpath(native(p)))
        except OSError:
            return internal(abspath(p))


def expanduser(p: str) -> str:
    if p == "~" or p.startswith(("~/", "~\\")):
        first, _, rest = p[2:].replace("\\", "/").partition("/")
        if first in ("Desktop", "Documents", "Downloads", "Pictures", "Videos", "Music"):
            from sift.win import places
            known = places.known_folder(first)               # OneDrive or the user may have moved it
            if known:
                return internal(known) + (f"/{rest}" if rest else "")
        return internal(ntpath.expanduser(p))
    return p


def _lstat(p: Any) -> Any:
    from sift.win import wos
    try:
        return wos.lstat(p)
    except (OSError, ValueError):
        return None


def _stat(p: Any) -> Any:
    from sift.win import wos
    try:
        return wos.stat(p)
    except (OSError, ValueError):
        return None


def exists(p: Any) -> bool:
    return _stat(p) is not None


def lexists(p: Any) -> bool:
    return _lstat(p) is not None


def isdir(p: Any) -> bool:
    import stat as S
    st = _stat(p)
    return st is not None and S.S_ISDIR(st.st_mode)


def isfile(p: Any) -> bool:
    import stat as S
    st = _stat(p)
    return st is not None and S.S_ISREG(st.st_mode)


def islink(p: Any) -> bool:
    import stat as S
    st = _lstat(p)
    return st is not None and S.S_ISLNK(st.st_mode)


def getsize(p: Any) -> int:
    from sift.win import wos
    return wos.stat(p).st_size


def getmtime(p: Any) -> float:
    from sift.win import wos
    return wos.stat(p).st_mtime


def samefile(a: Any, b: Any) -> bool:
    from sift.win import wos
    x, y = wos.stat(a), wos.stat(b)
    return (x.st_dev, x.st_ino) == (y.st_dev, y.st_ino)


def __getattr__(name: str) -> Any:
    return getattr(ntpath, name)
