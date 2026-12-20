"""Text from modern iWork documents (.pages / .numbers / .key, 2013+ "IWA" format) without Apple frameworks.

Container: a zip (or a directory package holding Index.zip / Index/) with Index/*.iwa files.
Each .iwa = Snappy-framed chunks (0x00 + 3-byte LE length, *no* stream id / CRC) of a protobuf stream:
    varint len, ArchiveInfo{1: id, 2: repeated MessageInfo{1: type, 3: length}}, then the payloads.
We only decode the message types that carry user-visible text:
    2001 / 2005  TSWP.StorageArchive      field 3 = repeated string text   (body text, text boxes, slide text, notes)
    6005         TST.TableDataList        field 3 = ListEntry{3: string}   (Numbers / table cell strings)
    6001         TST.TableModelArchive    field 8 = table name
    2  (Numbers) TN.SheetArchive          field 1 = sheet name
Needs `cramjam` for raw Snappy (pure wheel, no system lib); falls back to a slow pure-python decoder.
Also returns the embedded preview image name (preview.jpg) usable as a thumbnail.
"""
from __future__ import annotations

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


def extract_iwork(path: str, max_member_bytes: int = 64 << 20, max_chars: int = 2_000_000) -> dict:
    """-> {"text": str, "preview": bytes|None, "format": "iwa"|"iwork09"|"unknown"}"""
    is_numbers = path.lower().rstrip("/").endswith(".numbers")
    zf = None
    if os.path.isdir(path):  # package (directory) flavour
        idx = os.path.join(path, "Index.zip")
        if os.path.exists(idx):
            zf = zipfile.ZipFile(idx)
        prev = None
        for cand in ("preview.jpg", "QuickLook/Thumbnail.jpg", "QuickLook/Preview.jpg"):
            p = os.path.join(path, cand)
            if os.path.exists(p):
                prev = open(p, "rb").read(); break
        if zf is None:
            return {"text": "", "preview": prev, "format": "unknown"}
    else:
        zf = zipfile.ZipFile(path)
        prev = None
    with zf:
        names = zf.namelist()
        if prev is None:
            for cand in ("preview.jpg", "QuickLook/Thumbnail.jpg", "QuickLook/Preview.jpg", "preview-web.jpg"):
                if cand in names:
                    prev = zf.read(cand); break
        iwas = [n for n in names if n.endswith(".iwa")]
        if not iwas:
            # iWork '09: index.xml / index.apxl (possibly .gz) -> strip tags. Untested here (no sample available).
            import gzip, re, html
            for n in names:
                if n.lower() in ("index.xml", "index.apxl", "index.xml.gz", "index.apxl.gz"):
                    raw = zf.read(n)
                    if n.endswith(".gz"):
                        raw = gzip.decompress(raw)
                    return {"text": html.unescape(re.sub(rb"<[^>]+>", b" ", raw).decode("utf-8", "replace"))[:max_chars], "preview": prev, "format": "iwork09"}
            return {"text": "", "preview": prev, "format": "unknown"}
        # Document body first, then everything else (tables, slides, notes) in name order
        iwas.sort(key=lambda n: (0 if n.endswith("Document.iwa") else 1, n))
        out: list[str] = []
        total = 0
        for n in iwas:
            zi = zf.getinfo(n)
            if zi.file_size > max_member_bytes:
                continue
            _iwa_strings(_iwa_decompress(zf.read(n)), out, is_numbers)
            total = sum(len(s) for s in out)
            if total > max_chars:
                break
    seen, parts = set(), []
    for s in out:  # template/master text repeats a lot -> de-duplicate
        s = s.translate(_CLEAN).strip()
        if s and s not in seen:
            seen.add(s); parts.append(s)
    return {"text": "\n".join(parts)[:max_chars], "preview": prev, "format": "iwa"}


if __name__ == "__main__":
    import sys, time
    for p in sys.argv[1:]:
        t = time.perf_counter(); r = extract_iwork(p); ms = (time.perf_counter() - t) * 1000
        print(f"{p}: {ms:.1f} ms, {len(r['text'])} chars, preview={len(r['preview']) if r['preview'] else None} bytes, format={r['format']}")
        print("   ", repr(r["text"][:300]))
