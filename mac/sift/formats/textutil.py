"""macOS system tools used by the extractors (owner P03; measured in docs/spikes/formats/FINDINGS.md §5):

    textutil(path, fmt, timeout)          /usr/bin/textutil   .doc .rtf .rtfd .webarchive Word-2003 XML ONLY
    spotlight_import(path, timeout)       /usr/bin/mdimport -t -d3 (+ plutil): the Spotlight importer, run on
                                          demand WITHOUT touching the Spotlight index (last-resort fallback)
    bsdtar_list(path, max_members, timeout)  /usr/bin/bsdtar -tf: member names of tar*/7z/rar/iso/cpio/xar/cab
    hdiutil_info(path, timeout)           /usr/bin/hdiutil isencrypted -plist, then (only when not encrypted)
                                          imageinfo -plist: disk images are never mounted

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
import time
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
    end = time.monotonic() + timeout             # one budget for mdimport + plutil together
    p = _run([MDIMPORT, "-t", "-d3", os.path.abspath(path)], timeout)
    out = (p.stdout + p.stderr).decode("utf-8", "replace")
    m = re.search(r"with plugIn (\S+?)\.?\n", out)
    importer = os.path.basename(m.group(1)) if m else None
    i = out.find("\n{")
    if i < 0:
        return {"importer": importer, "text": "", "meta": {}}
    body = out[i + 1: out.rfind("}") + 1]
    left = end - time.monotonic()
    if left <= 0.05:
        raise SiftError(E_TIMEOUT, "mdimport took too long")
    c = _run([PLUTIL, "-convert", "xml1", "-o", "-", "-"], left, input=body.encode("utf-8"))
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
    Lists without extracting anything. stderr is drained on its own thread while names stream in, so a damaged
    archive that writes more warnings than the pipe holds (64 KB) cannot stall bsdtar until the kill timer; only
    its first 8 KB are kept."""
    check_path(path)
    names: list[str] = []
    truncated = False
    p = subprocess.Popen([BSDTAR, "-tf", os.path.abspath(path)], stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                         stderr=subprocess.PIPE, close_fds=True, shell=False, env=_ENV)
    timed_out = threading.Event()
    err_parts: list[bytes] = []

    def _kill() -> None:
        timed_out.set()
        p.kill()

    def _drain() -> None:
        kept = 0
        try:
            assert p.stderr is not None
            while True:
                chunk = p.stderr.read1(65536) if hasattr(p.stderr, "read1") else p.stderr.read(65536)
                if not chunk:
                    break
                if kept < 8192:
                    err_parts.append(chunk[:8192 - kept])
                    kept += len(err_parts[-1])
        except (OSError, ValueError):
            pass

    timer = threading.Timer(timeout, _kill)
    timer.start()
    drain = threading.Thread(target=_drain, name="sift-bsdtar-stderr", daemon=True)
    drain.start()
    try:
        assert p.stdout is not None
        for raw in p.stdout:
            names.append(raw.decode("utf-8", "replace").rstrip("\n"))
            if len(names) >= max_members:
                truncated = True
                p.kill()
                break
        p.wait()
        drain.join(5.0)
    finally:
        timer.cancel()
        if p.poll() is None:
            p.kill()
            p.wait()
        drain.join(1.0)
        for s in (p.stdout, p.stderr):
            if s is not None:
                try:
                    s.close()
                except OSError:
                    pass
    err = b"".join(err_parts).decode("utf-8", "replace")
    if timed_out.is_set() and not truncated:
        raise SiftError(E_TIMEOUT, "bsdtar took too long")
    return names, truncated, err, p.returncode


# encrypted disk images: v2 ("encrcdsa") carries its marker at offset 0, v1 ("cdsaencr") in the last 8 bytes
_DMG_ENC_HEAD = b"encrcdsa"
_DMG_ENC_TAIL = b"cdsaencr"


def dmg_header_encrypted(path: str) -> bool:
    """True when the file carries the FileVault/AES disk-image encryption marker (no subprocess, 16 bytes read)."""
    from sift import fsutil
    with fsutil.open_file(path) as fh:
        head = fh.read(8)
        try:
            fh.seek(-8, os.SEEK_END)
            tail = fh.read(8)
        except OSError:
            tail = b""
    return head == _DMG_ENC_HEAD or tail == _DMG_ENC_TAIL


# hdiutil takes a file lock on the image: while another process holds it (diskimages-helper just after `hdiutil create`
# or a detach, Spotlight, a backup) every verb fails at once with strerror(EAGAIN) / strerror(EBUSY)
_HDIUTIL_BUSY = (b"Resource temporarily unavailable", b"Resource busy")
_HDIUTIL_BUSY_WAIT = 5.0      # seconds a scan waits for a busy image (a writable image that is mounted stays busy)


def _hdiutil(verb: str, path: str, timeout: float, busy_wait: Optional[float] = None) -> subprocess.CompletedProcess:
    """`hdiutil <verb> -plist <path>`, tried again while the image is busy: for `busy_wait` seconds (default: the whole
    `timeout`), then the failed answer. Every try and pause together stay within `timeout`."""
    start = time.monotonic()
    end = start + timeout
    busy_end = end if busy_wait is None else min(end, start + busy_wait)
    pause = 0.1
    left = timeout
    while True:
        p = _run([HDIUTIL, verb, "-plist", os.path.abspath(path)], left)
        if p.returncode == 0 or not any(m in (p.stderr or b"") for m in _HDIUTIL_BUSY):
            return p
        if time.monotonic() + pause >= busy_end:
            return p
        time.sleep(pause)
        pause = min(1.0, pause * 2)
        left = max(0.05, end - time.monotonic())


def hdiutil_isencrypted(path: str, timeout: float, busy_wait: Optional[float] = None) -> Optional[bool]:
    """`hdiutil isencrypted -plist`: answers in ~0.05 s and never asks for a passphrase. A busy image is tried again
    (see _hdiutil). None when hdiutil could not tell (unreadable image, still busy)."""
    check_path(path)
    p = _hdiutil("isencrypted", path, timeout, busy_wait)
    if p.returncode != 0:
        return None
    try:
        info = plistlib.loads(p.stdout)
    except Exception:
        return None
    v = info.get("encrypted") if isinstance(info, dict) else None
    return bool(v) if isinstance(v, bool) else None


def hdiutil_info(path: str, timeout: float) -> dict[str, Any]:
    """Format / size / encryption of a disk image; never mounts it. `imageinfo` waits for a passphrase on an
    encrypted image (and macOS may show a password prompt), so it only runs after the encryption marker and
    `hdiutil isencrypted` both said "not encrypted": an encrypted image returns {"encrypted": True}; an image
    isencrypted cannot open (damaged, or held by another process for more than _HDIUTIL_BUSY_WAIT) returns {}
    like a failed imageinfo (findable by name, no format line). `timeout` covers both hdiutil calls."""
    check_path(path)
    if dmg_header_encrypted(path):
        return {"encrypted": True}
    end = time.monotonic() + timeout
    enc = hdiutil_isencrypted(path, timeout, _HDIUTIL_BUSY_WAIT)
    if enc:
        return {"encrypted": True}
    if enc is None:
        return {}
    left = end - time.monotonic()
    if left <= 0.05:
        raise SiftError(E_TIMEOUT, "hdiutil took too long")
    p = _hdiutil("imageinfo", path, left, _HDIUTIL_BUSY_WAIT)
    if p.returncode != 0:
        return {}
    try:
        info = plistlib.loads(p.stdout)
    except Exception:
        return {}
    return {"format": info.get("Format"), "format_description": info.get("Format Description"),
            "encrypted": bool((info.get("Properties") or {}).get("Encrypted")),
            "total_bytes": (info.get("Size Information") or {}).get("Total Bytes")}


__all__ = ["textutil", "spotlight_import", "bsdtar_list", "hdiutil_info", "hdiutil_isencrypted", "dmg_header_encrypted",
           "available", "TEXTUTIL_FORMATS"]
