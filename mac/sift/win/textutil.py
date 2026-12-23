"""Twin of sift.formats.textutil: what macOS tools read there is read by Python here (docs/WINDOWS-APP.md §1).

    textutil(path, fmt, timeout)      .doc, .webarchive, Word 2003 XML; RTF answers "no", and the caller reads it with striprtf
    spotlight_import(path, timeout)   .ppt and .mobi/.azw; other rare formats have no reader on Windows (found by name)
    bsdtar_list(path, n, timeout)     tar* with Python, the rest with Windows' own tar.exe (it is bsdtar), the file on its stdin
    hdiutil_info(path, timeout)       a disk image's own trailer
"""
from __future__ import annotations

import html
import os
import plistlib
import re
import struct
import subprocess
import tarfile
import threading
from typing import Any, Optional

from sift.errors import E_TIMEOUT, SiftError
from sift.win import msdoc

TEXTUTIL_FORMATS = ("doc", "rtf", "rtfd", "webarchive", "wordml")
READ_MAX = 256 << 20
TAR = os.path.join(os.environ.get("SystemRoot", r"C:\Windows"), "System32", "tar.exe")
_TAGS = re.compile(r"(?s)<(script|style|head)\b.*?</\1\s*>|<!--.*?-->|<[^>]+>")
_BREAKS = re.compile(r"(?i)<(?:br|/p|/div|/h[1-6]|/li|/tr|/w:p|mbp:pagebreak)\b[^>]*>")


def available(tool: str) -> bool:
    return os.path.isfile(tool)


def _strip(markup: str) -> str:
    return html.unescape(_TAGS.sub("", _BREAKS.sub("\n", markup)))


def _bytes(path: str) -> bytes:
    from sift import fsutil
    with fsutil.open_file(path) as fh:
        return fh.read(READ_MAX)


def _ole(path: str, reader: Any) -> str:
    import olefile
    from sift import fsutil
    with fsutil.open_file(path) as fh, olefile.OleFileIO(fh) as ole:
        return reader(ole)


def textutil(path: str, fmt: Optional[str], timeout: float) -> tuple[int, str, str]:
    if fmt is not None and fmt not in TEXTUTIL_FORMATS:
        raise ValueError(f"textutil is never used for {fmt!r}")
    try:
        if fmt == "doc":
            return 0, _ole(path, msdoc.doc_text), ""
        if fmt == "webarchive":
            main = plistlib.loads(_bytes(path)).get("WebMainResource") or {}
            data, enc = main.get("WebResourceData") or b"", main.get("WebResourceTextEncodingName") or "utf-8"
            return 0, _strip(data.decode(str(enc), "replace")), ""
        if fmt == "wordml":
            from sift.formats.detect import decode_text
            t = decode_text(_bytes(path))[0]
            body = t[t.find("<w:body"):] if "<w:body" in t else t
            return 0, _strip(body), ""
    except SiftError:
        raise
    except Exception as e:  # noqa: BLE001 - a damaged file; the caller reports it
        return 1, "", type(e).__name__
    return 1, "", "no reader"


def spotlight_import(path: str, timeout: float) -> dict[str, Any]:
    """{"importer", "text", "meta"} as on the Mac; importer None: nothing here reads this format."""
    text, name = "", None
    try:
        from sift import fsutil
        head = fsutil.read_head(path, 68)
        if head[:8] == b"\xd0\xcf\x11\xe0\xa1\xb1\x1a\xe1":
            import olefile
            with fsutil.open_file(path) as fh, olefile.OleFileIO(fh) as ole:
                if ole.exists("PowerPoint Document"):
                    text, name = msdoc.ppt_text(ole), "sift ppt"
                elif ole.exists("WordDocument"):
                    text, name = msdoc.doc_text(ole), "sift doc"
        elif head[60:68] in (b"BOOKMOBI", b"TEXtREAd"):
            text, name = _strip(msdoc.mobi_text(_bytes(path))), "sift mobi"
    except SiftError:
        raise
    except Exception:  # noqa: BLE001
        return {"importer": None, "text": "", "meta": {}}
    return {"importer": name, "text": text, "meta": {}}


def bsdtar_list(path: str, max_members: int, timeout: float) -> tuple[list[str], bool, str, Optional[int]]:
    from sift import fsutil
    names: list[str] = []
    try:
        with fsutil.open_file(path) as fh, tarfile.open(fileobj=fh, mode="r:*", errorlevel=0) as t:
            for m in t:
                names.append(m.name + ("/" if m.isdir() else ""))
                if len(names) >= max_members:
                    return names, True, "", 0
        return names, False, "", 0
    except (tarfile.TarError, EOFError, OSError, ValueError, struct.error) as e:
        if names:
            return names, False, str(e), 1
        if isinstance(e, SiftError):
            raise
    if not available(TAR):
        return [], False, "Unrecognized archive format", 1
    return _tar_exe(path, max_members, timeout)


def _tar_exe(path: str, max_members: int, timeout: float) -> tuple[list[str], bool, str, Optional[int]]:
    from sift import fsutil, paths
    names: list[str] = []
    truncated, late = False, threading.Event()
    fd = fsutil.open_regular(path)
    try:
        with open(os.path.join(str(paths.tmp_dir()), f"tar-{os.getpid()}-{threading.get_ident()}.log"), "w+b") as err:
            p = subprocess.Popen([TAR, "-tf", "-"], stdin=fd, stdout=subprocess.PIPE, stderr=err, shell=False,
                                 creationflags=0x08000000)
            timer = threading.Timer(timeout, lambda: (late.set(), p.kill()))
            timer.start()
            try:
                assert p.stdout is not None
                for raw in p.stdout:
                    names.append(raw.decode("utf-8", "replace").rstrip("\r\n"))
                    if len(names) >= max_members:
                        truncated = True
                        p.kill()
                        break
                p.wait()
            finally:
                timer.cancel()
                p.stdout.close()                    # type: ignore[union-attr]
            err.seek(0)
            text = err.read(8192).decode("utf-8", "replace")
        os.unlink(err.name)
    finally:
        os.close(fd)
    if late.is_set() and not truncated:
        raise SiftError(E_TIMEOUT, "tar took too long")
    return names, truncated, text, p.returncode


def dmg_header_encrypted(path: str) -> bool:
    from sift import fsutil
    with fsutil.open_file(path) as fh:
        head = fh.read(8)
        try:
            fh.seek(-8, os.SEEK_END)
            tail = fh.read(8)
        except OSError:
            tail = b""
    return head == b"encrcdsa" or tail == b"cdsaencr"


def hdiutil_isencrypted(path: str, timeout: float, busy_wait: Optional[float] = None) -> Optional[bool]:
    return dmg_header_encrypted(path)


def hdiutil_info(path: str, timeout: float) -> dict[str, Any]:
    """Size of an Apple disk image from its trailer ('koly'); its contents are not listed."""
    from sift import fsutil
    if dmg_header_encrypted(path):
        return {"encrypted": True}
    with fsutil.open_file(path) as fh:
        try:
            fh.seek(-512, os.SEEK_END)
            t = fh.read(512)
        except OSError:
            return {}
    if t[:4] != b"koly":
        return {}
    return {"format": "UDIF", "format_description": "Apple disk image", "encrypted": False,
            "total_bytes": struct.unpack_from(">Q", t, 492)[0] * 512}


__all__ = ["textutil", "spotlight_import", "bsdtar_list", "hdiutil_info", "hdiutil_isencrypted", "dmg_header_encrypted",
           "available", "TEXTUTIL_FORMATS"]
