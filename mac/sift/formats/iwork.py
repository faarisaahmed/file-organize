"""Text from modern iWork documents (.pages / .numbers / .key, 2013+ "IWA" format) without Apple frameworks
(owner P03; lifted from docs/spikes/formats/sift_iwork.py: 4-9 ms per document, 2072 vs 2191 chars from Apple's
own importer on the same file).

Container: a zip (or a directory package holding Index.zip / Index/) with Index/*.iwa files.
Each .iwa = Snappy-framed chunks (0x00 + 3-byte LE length, no stream id / CRC) of a protobuf stream:
    varint len, ArchiveInfo{1: id, 2: repeated MessageInfo{1: type, 3: length}}, then the payloads.
Only message types that carry user-visible text are decoded:
    2001 / 2005  TSWP.StorageArchive      field 3 = repeated string text   (body text, text boxes, slide text, notes)
    6005         TST.TableDataList        field 3 = ListEntry{3: string}   (table cell strings)
    6001         TST.TableModelArchive    field 8 = table name
    2  (Numbers) TN.SheetArchive          field 1 = sheet name
Needs `cramjam` for raw Snappy (pinned); a slow pure-python decoder is kept as a fallback.
Files are opened through sift.fsutil (no symlinks, no iCloud placeholders); nothing is written.
"""
from __future__ import annotations

import contextlib
import io
import os
import zipfile

try:
    import cramjam

    def _unsnappy(b: bytes) -> bytes:
        return bytes(cramjam.snappy.decompress_raw(b))
except Exception:  # pragma: no cover - pure python fallback
    def _unsnappy(b: bytes) -> bytes:
        i = 0
        # preamble: uncompressed length varint
        shift = n = 0
        while True:
            c = b[i]; i += 1
            n |= (c & 0x7F) << shift; shift += 7
            if not c & 0x80:
                break
        out = bytearray()
        L = len(b)
        while i < L:
            tag = b[i]; i += 1
            t = tag & 3
            if t == 0:
                ln = tag >> 2
                if ln >= 60:
                    k = ln - 59
                    ln = int.from_bytes(b[i:i + k], "little"); i += k
                ln += 1
                out += b[i:i + ln]; i += ln
                continue
            if t == 1:
                ln = ((tag >> 2) & 7) + 4
                off = ((tag >> 5) << 8) | b[i]; i += 1
            elif t == 2:
                ln = (tag >> 2) + 1
                off = int.from_bytes(b[i:i + 2], "little"); i += 2
            else:
                ln = (tag >> 2) + 1
                off = int.from_bytes(b[i:i + 4], "little"); i += 4
            start = len(out) - off
            for k in range(ln):  # may overlap
                out.append(out[start + k])
        return bytes(out)


def _iwa_decompress(raw: bytes) -> bytes:
    out, i, L = [], 0, len(raw)
    while i + 4 <= L:
        if raw[i] != 0:
            break
        ln = int.from_bytes(raw[i + 1:i + 4], "little")
        out.append(_unsnappy(raw[i + 4:i + 4 + ln]))
        i += 4 + ln
    return b"".join(out)


def _varint(b: bytes, i: int):
    n = shift = 0
    while True:
        c = b[i]; i += 1
        n |= (c & 0x7F) << shift
        if not c & 0x80:
            return n, i
        shift += 7


def _fields(b: bytes):
    """Yield (field_no, wire_type, value) for one protobuf message; value is int or bytes."""
    i, L = 0, len(b)
    while i < L:
        key, i = _varint(b, i)
        fno, wt = key >> 3, key & 7
        if wt == 0:
            v, i = _varint(b, i)
        elif wt == 2:
            ln, i = _varint(b, i)
            v = b[i:i + ln]; i += ln
        elif wt == 1:
            v = b[i:i + 8]; i += 8
        elif wt == 5:
            v = b[i:i + 4]; i += 4
        else:
            return
        yield fno, wt, v


TEXT_TYPES = {2001, 2005}


def _iwa_strings(data: bytes, out: list, is_numbers_doc: bool):
    i, L = 0, len(data)
    while i < L:
        try:
            ln, i = _varint(data, i)
            info = data[i:i + ln]; i += ln
            msgs = []
            for fno, wt, v in _fields(info):
                if fno == 2 and wt == 2:
                    mtype = mlen = 0
                    for f2, w2, v2 in _fields(v):
                        if f2 == 1 and w2 == 0: mtype = v2
                        elif f2 == 3 and w2 == 0: mlen = v2
                    msgs.append((mtype, mlen))
            for mtype, mlen in msgs:
                payload = data[i:i + mlen]; i += mlen
                if mtype in TEXT_TYPES:
                    for fno, wt, v in _fields(payload):
                        if fno == 3 and wt == 2:
                            out.append(v.decode("utf-8", "replace"))
                elif mtype == 6005:  # table strings
                    for fno, wt, v in _fields(payload):
                        if fno == 3 and wt == 2:
                            for f2, w2, v2 in _fields(v):
                                if f2 == 3 and w2 == 2:
                                    out.append(v2.decode("utf-8", "replace"))
                elif mtype == 6001:
                    for fno, wt, v in _fields(payload):
                        if fno == 8 and wt == 2:
                            out.append(v.decode("utf-8", "replace"))
                elif mtype == 2 and is_numbers_doc:
                    for fno, wt, v in _fields(payload):
                        if fno == 1 and wt == 2:
                            out.append(v.decode("utf-8", "replace"))
        except (IndexError, ValueError):
            break


# U+FFFC object replacement / U+0004.. control separators used inside iWork storages
_CLEAN = str.maketrans({"\ufffc": " ", "\u2028": "\n", "\u2029": "\n", "\x04": "\n", "\x05": "\n", "\x0b": "\n", "\x0c": "\n"})


PREVIEW_NAMES = ("preview.jpg", "QuickLook/Thumbnail.jpg", "QuickLook/Preview.jpg", "preview-web.jpg")


def _open_zip(path: str):
    from sift.formats.safeio import open_zip
    return open_zip(path)


def _package_member(path: str, rel: str, limit: int) -> bytes | None:
    """A file inside a directory package, read through fsutil (never follows symlinks)."""
    from sift import fsutil
    from sift.errors import SiftError
    p = os.path.join(path, rel)
    try:
        with fsutil.open_file(p) as fh:
            data = fh.read(limit + 1)
    except (SiftError, OSError):
        return None
    return data if len(data) <= limit else None


def preview(path: str, limit: int = 20 << 20) -> bytes | None:
    """The preview image an iWork document carries (used as its thumbnail), or None."""
    if os.path.isdir(path) and not os.path.islink(path):
        for cand in PREVIEW_NAMES:
            data = _package_member(path, cand, limit)
            if data:
                return data
        return None
    with _open_zip(path) as zf:
        names = set(zf.namelist())
        for cand in PREVIEW_NAMES:
            if cand in names and zf.getinfo(cand).file_size <= limit:
                return zf.read(cand)
    return None


def extract_iwork(path: str, max_member_bytes: int = 64 << 20, max_chars: int = 2_000_000) -> dict:
    """-> {"text": str, "format": "iwa"|"iwork09"|"unknown", "truncated": bool}"""
    import gzip
    import html
    import re
    is_numbers = path.lower().rstrip("/").endswith(".numbers")
    if os.path.isdir(path) and not os.path.islink(path):
        data = _package_member(path, "Index.zip", 1 << 30)
        if data is None:
            return {"text": "", "format": "unknown", "truncated": False}
        zf = contextlib.nullcontext(zipfile.ZipFile(io.BytesIO(data)))
    else:
        zf = _open_zip(path)
    truncated = False
    with zf as zf:
        names = zf.namelist()
        iwas = [n for n in names if n.endswith(".iwa")]
        if not iwas:
            # iWork '09: index.xml / index.apxl (possibly .gz) -> strip tags
            for n in names:
                if n.lower() in ("index.xml", "index.apxl", "index.xml.gz", "index.apxl.gz"):
                    if zf.getinfo(n).file_size > max_member_bytes:
                        return {"text": "", "format": "iwork09", "truncated": True}
                    raw = zf.read(n)
                    if n.endswith(".gz"):
                        with gzip.GzipFile(fileobj=io.BytesIO(raw)) as g:
                            raw = g.read(max_member_bytes + 1)
                    text = html.unescape(re.sub(rb"<[^>]+>", b" ", raw).decode("utf-8", "replace"))
                    text = re.sub(r"[ \t]+", " ", text).strip()
                    return {"text": text[:max_chars], "format": "iwork09", "truncated": len(text) > max_chars}
            return {"text": "", "format": "unknown", "truncated": False}
        # Document body first, then everything else (tables, slides, notes) in name order
        iwas.sort(key=lambda n: (0 if n.endswith("Document.iwa") else 1, n))
        out: list[str] = []
        total = 0
        for n in iwas:
            zi = zf.getinfo(n)
            if zi.file_size > max_member_bytes:
                truncated = True
                continue
            _iwa_strings(_iwa_decompress(zf.read(n)), out, is_numbers)
            total = sum(len(s) for s in out)
            if total > max_chars:
                truncated = True
                break
    seen, parts = set(), []
    for s in out:  # template/master text repeats a lot -> de-duplicate
        s = s.translate(_CLEAN).strip()
        if s and s not in seen:
            seen.add(s)
            parts.append(s)
    text = "\n".join(parts)
    return {"text": text[:max_chars], "format": "iwa", "truncated": truncated or len(text) > max_chars}


__all__ = ["extract_iwork", "preview", "PREVIEW_NAMES"]
