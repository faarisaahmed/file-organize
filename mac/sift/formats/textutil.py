"""macOS system tools used by the extractors (owner P03; measured in docs/spikes/formats/FINDINGS.md §5):

    textutil(path, fmt, timeout)          /usr/bin/textutil   .doc .rtf .rtfd .webarchive Word-2003 XML ONLY
    spotlight_import(path, timeout)       /usr/bin/mdimport -t -d3 (+ plutil): the Spotlight importer, run on
                                          demand WITHOUT touching the Spotlight index (last-resort fallback)
    bsdtar_list(path, max_members, timeout)  /usr/bin/bsdtar -tf: member names of tar*/7z/rar/iso/cpio/xar/cab
    hdiutil_info(path, timeout)           /usr/bin/hdiutil imageinfo -plist: disk images are never mounted

Rules: argument lists only (no shell), stdin closed, a hard timeout on every call, the input path checked with
sift.fsutil (no symlinks, no iCloud placeholders) right before the call, nothing written next to user files.
None of these tools opens a network connection for local files. ffmpeg/ffprobe are NOT here: only sift.ffmpeg may
start them (CI-enforced).

textutil must stay whitelisted: with exit code 0 it returns the raw bytes for .pdf/.xls and "" for
.pptx/.xlsx/.epub (spike-measured).
"""
from __future__ import annotations

import os
import plistlib
import re
import subprocess
import threading
from typing import Any, Optional

from sift.errors import E_TIMEOUT, SiftError
from sift.formats.safeio import check_path

TEXTUTIL = "/usr/bin/textutil"
MDIMPORT = "/usr/bin/mdimport"
PLUTIL = "/usr/bin/plutil"
BSDTAR = "/usr/bin/bsdtar"
HDIUTIL = "/usr/bin/hdiutil"

TEXTUTIL_FORMATS = ("doc", "rtf", "rtfd", "webarchive", "wordml")
_ENV = {"PATH": "/usr/bin:/bin:/usr/sbin:/sbin", "LANG": "en_US.UTF-8", "LC_ALL": "en_US.UTF-8"}


def _run(cmd: list[str], timeout: float, input: bytes | None = None) -> subprocess.CompletedProcess:
    try:
        return subprocess.run(cmd, input=input, stdin=None if input is not None else subprocess.DEVNULL,
                              capture_output=True, timeout=timeout, close_fds=True, shell=False, env=_ENV)
    except subprocess.TimeoutExpired:
        raise SiftError(E_TIMEOUT, f"{os.path.basename(cmd[0])} took too long") from None


def available(tool: str) -> bool:
    return os.path.isfile(tool) and os.access(tool, os.X_OK)


def textutil(path: str, fmt: Optional[str], timeout: float) -> tuple[int, str, str]:
    """(returncode, text, stderr) of `textutil -convert txt -stdout`. `fmt` must be one of TEXTUTIL_FORMATS."""
    if fmt is not None and fmt not in TEXTUTIL_FORMATS:
        raise ValueError(f"textutil is never used for {fmt!r}")
    check_path(path)
    cmd = [TEXTUTIL, "-convert", "txt", "-encoding", "UTF-8", "-stdout", "-noload"]
    if fmt:
        cmd += ["-format", fmt]
    cmd.append(os.path.abspath(path))
    p = _run(cmd, timeout)
    return p.returncode, p.stdout.decode("utf-8", "replace"), p.stderr.decode("utf-8", "replace")[:400]


_SP_KEYS = {"kMDItemTitle": "title", "kMDItemAuthors": "author", "kMDItemDescription": "description",
            "kMDItemKeywords": "keywords", "kMDItemNumberOfPages": "pages", "kMDItemCreator": "creator",
            "kMDItemComment": "comment", "kMDItemDurationSeconds": "duration_s", "kMDItemPixelWidth": "width",
            "kMDItemPixelHeight": "height", "kMDItemAcquisitionMake": "camera_make",
            "kMDItemAcquisitionModel": "camera_model", "kMDItemContentType": "uti", "kMDItemAlbum": "album",
            "kMDItemMusicalGenre": "genre", "kMDItemFonts": "fonts", "kMDItemEmailAddresses": "emails",
            "kMDItemContentCreationDate": "created", "kMDItemSubject": "subject"}


def spotlight_import(path: str, timeout: float) -> dict[str, Any]:
    """`mdimport -t -d3 FILE`: the system Spotlight importer on demand (does not modify the Spotlight index).
    -> {"importer": "Office.mdimporter"|None, "text": str, "meta": {...}}. ~30 ms CPU warm, up to 2.5 s cold."""
    if not available(MDIMPORT):
        return {"importer": None, "text": "", "meta": {}}
    check_path(path)
    p = _run([MDIMPORT, "-t", "-d3", os.path.abspath(path)], timeout)
    out = (p.stdout + p.stderr).decode("utf-8", "replace")
    m = re.search(r"with plugIn (\S+?)\.?\n", out)
    importer = os.path.basename(m.group(1)) if m else None
    i = out.find("\n{")
    if i < 0:
        return {"importer": importer, "text": "", "meta": {}}
    body = out[i + 1: out.rfind("}") + 1]
    c = _run([PLUTIL, "-convert", "xml1", "-o", "-", "-"], timeout, input=body.encode("utf-8"))
    if c.returncode != 0:
        return {"importer": importer, "text": "", "meta": {}}
    try:
        d = plistlib.loads(c.stdout)
    except Exception:
        return {"importer": importer, "text": "", "meta": {}}
    meta: dict[str, Any] = {}
    for k, name in _SP_KEYS.items():
        v = d.get(k)
        if v in (None, "", "<null>", [], [""]):
            continue
        meta[name] = v if isinstance(v, (str, int, float, list)) else str(v)
    text = d.get("kMDItemTextContent") or ""
    return {"importer": importer, "text": text if isinstance(text, str) else "", "meta": meta}


def bsdtar_list(path: str, max_members: int, timeout: float) -> tuple[list[str], bool, str, Optional[int]]:
    """(names, truncated, stderr, returncode) of `bsdtar -tf`; streamed and killed at the member cap or timeout.
    Lists without extracting anything."""
    check_path(path)
    names: list[str] = []
    truncated = False
    p = subprocess.Popen([BSDTAR, "-tf", os.path.abspath(path)], stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                         stderr=subprocess.PIPE, close_fds=True, shell=False, env=_ENV)
    timed_out = threading.Event()

    def _kill() -> None:
        timed_out.set()
        p.kill()

    timer = threading.Timer(timeout, _kill)
    timer.start()
    err = ""
    try:
        assert p.stdout is not None and p.stderr is not None
        for raw in p.stdout:
            names.append(raw.decode("utf-8", "replace").rstrip("\n"))
            if len(names) >= max_members:
                truncated = True
                p.kill()
                break
        err = p.stderr.read(8192).decode("utf-8", "replace")
        p.wait()
    finally:
        timer.cancel()
        for s in (p.stdout, p.stderr):
            if s is not None:
                s.close()
    if timed_out.is_set() and not truncated:
        raise SiftError(E_TIMEOUT, "bsdtar took too long")
    return names, truncated, err, p.returncode


def hdiutil_info(path: str, timeout: float) -> dict[str, Any]:
    """Format / size / encryption of a disk image; never mounts it."""
    check_path(path)
    p = _run([HDIUTIL, "imageinfo", "-plist", os.path.abspath(path)], timeout)
    if p.returncode != 0:
        return {}
    try:
        info = plistlib.loads(p.stdout)
    except Exception:
        return {}
    return {"format": info.get("Format"), "format_description": info.get("Format Description"),
            "encrypted": bool((info.get("Properties") or {}).get("Encrypted")),
            "total_bytes": (info.get("Size Information") or {}).get("Total Bytes")}


__all__ = ["textutil", "spotlight_import", "bsdtar_list", "hdiutil_info", "available", "TEXTUTIL_FORMATS"]
