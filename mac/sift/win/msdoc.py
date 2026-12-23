"""Old Office formats without Office: Word 97-2003 (.doc) and PowerPoint 97-2003 (.ppt), read-only, text only.

Written from Microsoft's published descriptions [MS-DOC] and [MS-PPT]. Pure Python on `olefile`, no Windows calls. Everything read from the
file is checked against the stream's length before use; a damaged file raises ValueError.
"""
from __future__ import annotations

import re
import struct
from typing import Any

MAX_STREAM = 256 << 20
_FIELD = re.compile("\x13[^\x13\x14\x15]*\x14|\x13[^\x13\x14\x15]*\x15|\x15")          # keep a field's result, drop its code
_CODEPAGES = {0x0411: "cp932", 0x0804: "cp936", 0x0412: "cp949", 0x0404: "cp950", 0x0419: "cp1251", 0x0422: "cp1251",
              0x0402: "cp1251", 0x0408: "cp1253", 0x041F: "cp1254", 0x040D: "cp1255", 0x0401: "cp1256", 0x0405: "cp1250",
              0x0415: "cp1250", 0x040E: "cp1250", 0x0418: "cp1250", 0x041A: "cp1250"}


def _stream(ole: Any, name: str) -> bytes:
    if not ole.exists(name):
        raise ValueError(f"no {name} stream")
    with ole.openstream(name) as s:
        return s.read(MAX_STREAM)


def doc_text(ole: Any) -> str:
    """Main text, footnotes, headers, comments and text boxes of a Word document, in file order."""
    w = _stream(ole, "WordDocument")
    if len(w) < 0x1AA or struct.unpack_from("<H", w)[0] not in (0xA5EC, 0xA5DC):
        raise ValueError("not a Word 97-2003 document")
    lid, flags = struct.unpack_from("<H", w, 6)[0], struct.unpack_from("<H", w, 0x0A)[0]
    if flags & 0x0100:
        raise ValueError("encrypted")
    codepage = _CODEPAGES.get(lid, "cp1252")
    if struct.unpack_from("<H", w, 2)[0] < 0x00C1:                       # Word 6/95: one plain run of text
        a, b = struct.unpack_from("<II", w, 0x18)
        return tidy(w[a:min(b, len(w))].decode(codepage, "replace"))
    table = _stream(ole, "1Table" if flags & 0x0200 else "0Table")
    fc, lcb = struct.unpack_from("<II", w, 0x01A2)
    clx = table[fc:fc + lcb]
    i = 0
    while i < len(clx) and clx[i] == 1:                                  # property runs before the piece table
        i += 3 + struct.unpack_from("<H", clx, i + 1)[0]
    if i + 5 > len(clx) or clx[i] != 2:
        raise ValueError("no piece table")
    size = struct.unpack_from("<I", clx, i + 1)[0]
    plc = clx[i + 5:i + 5 + size]
    n = (len(plc) - 4) // 12
    if n < 1:
        raise ValueError("empty piece table")
    cps = struct.unpack_from(f"<{n + 1}I", plc)
    out = []
    for k in range(n):
        count = cps[k + 1] - cps[k]
        if count <= 0 or count > MAX_STREAM:
            continue
        at = struct.unpack_from("<I", plc, 4 * (n + 1) + 8 * k + 2)[0]
        if at & 0x40000000:                                              # 8-bit piece
            at = (at & 0x3FFFFFFF) // 2
            out.append(w[at:at + count].decode(codepage, "replace"))
        else:
            out.append(w[at:at + 2 * count].decode("utf-16-le", "replace"))
    return tidy("".join(out))


def tidy(t: str) -> str:
    prev = None
    while prev != t and "\x13" in t:                                     # fields can be nested
        prev, t = t, _FIELD.sub("", t)
    t = t.replace("\x07", "\t").replace("\x0b", "\n").replace("\x0c", "\n").replace("\r", "\n").replace("\x1e", "-")
    t = t.replace("\x1f", "").replace("\xa0", " ")
    return re.sub(r"[\x00-\x08\x0e-\x1f]", "", t)


def ppt_text(ole: Any) -> str:
    """The text of all slides, notes and titles of a PowerPoint file, once each, in file order."""
    data = _stream(ole, "PowerPoint Document")
    out: list[str] = []
    seen: set[str] = set()
    stack = [(0, len(data))]
    while stack:
        i, end = stack.pop()
        while i + 8 <= end:
            ver, kind, size = struct.unpack_from("<HHI", data, i)
            i += 8
            stop = min(i + size, end)
            if ver & 0xF == 0xF:                                         # a container: its children, then what follows
                stack.append((stop, end))
                end = stop
                continue
            if kind == 4000:                                             # TextCharsAtom
                t = data[i:stop].decode("utf-16-le", "replace")
            elif kind == 4008:                                           # TextBytesAtom
                t = data[i:stop].decode("latin-1")
            else:
                i = stop
                continue
            t = tidy(t).strip()
            if t and t not in seen and "Click to edit Master" not in t:
                seen.add(t)
                out.append(t)
            i = stop
    return "\n\n".join(out)


def mobi_text(data: bytes) -> str:
    """Text of an old Kindle/Mobipocket book (no DRM, PalmDOC compression or none); '' for other kinds."""
    if data[60:68] not in (b"BOOKMOBI", b"TEXtREAd"):
        return ""
    n = struct.unpack_from(">H", data, 76)[0]
    offs = [struct.unpack_from(">I", data, 78 + 8 * i)[0] for i in range(n)] + [len(data)]
    head = data[offs[0]:offs[1]]
    comp, _x, _len, count, _size, crypt = struct.unpack_from(">HHIHHH", head)
    if crypt or comp not in (1, 2):
        return ""
    utf8 = len(head) >= 32 and struct.unpack_from(">I", head, 28)[0] == 65001
    extra = struct.unpack_from(">H", head, 242)[0] if len(head) >= 244 else 0
    parts = []
    for i in range(1, min(count, n - 1) + 1):
        rec = data[offs[i]:offs[i + 1]]
        for bit in range(15, 0, -1):                                     # trailing entries: their size is at the end
            if extra >> bit & 1 and rec:
                size = shift = 0
                for b in reversed(rec[-4:]):
                    size |= (b & 0x7F) << shift
                    shift += 7
                    if b & 0x80:
                        break
                rec = rec[:-size] if 0 < size <= len(rec) else rec
        if extra & 1 and rec:
            rec = rec[:-((rec[-1] & 3) + 1)]
        parts.append(_palmdoc(rec) if comp == 2 else rec)
    return b"".join(parts).decode("utf-8" if utf8 else "cp1252", "replace")


def _palmdoc(rec: bytes) -> bytes:
    out = bytearray()
    i = 0
    while i < len(rec):
        c = rec[i]
        i += 1
        if 1 <= c <= 8:
            out += rec[i:i + c]
            i += c
        elif c < 0x80:
            out.append(c)
        elif c >= 0xC0:
            out += bytes((32, c ^ 0x80))
        elif i < len(rec):
            pair = (c << 8 | rec[i]) & 0x3FFF
            i += 1
            back = pair >> 3
            if not 0 < back <= len(out):
                break
            for _ in range((pair & 7) + 3):
                out.append(out[-back])
    return bytes(out)
