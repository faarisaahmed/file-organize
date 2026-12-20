"""Office documents (owner P03; lifted from docs/spikes/formats/sift_extract.py):

    docx/docm/dotx      zip + regex over word/*.xml (1.3 ms vs 13 ms for python-docx; also headers, footers,
                        footnotes, comments)
    xlsx/xlsm           sheet names + shared/inline strings (numbers are not indexed)
    pptx                slides in order + speaker notes
    odt/ods/odp/odg     content.xml + meta.xml
    xls                 xlrd 2.0.2 text cells
    doc/rtf/rtfd/webarchive/Word 2003 XML   /usr/bin/textutil (whitelist only); RTF falls back to striprtf
    msg                 Outlook OLE property streams (olefile)
    ppt, PostScript     the Spotlight importer (mdimport -t), last resort

External references inside packages (linked images, OLE links) are never followed: only the package's own XML is
read, with a per-member inflate cap (zip-bomb guard). XML is parsed with regex (no entity expansion).
"""
from __future__ import annotations

import html as _html
import re

from sift.errors import E_CORRUPT, E_ENCRYPTED, E_UNSUPPORTED_FORMAT
from sift.extractors._common import (Base, DetectInfo, Extracted, Limits, cap, clean_title, meta_lines, tidy,
                                     xml_text, zread)
from sift.formats import textutil as _tu
from sift.formats.detect import word_encrypted
from sift.formats.safeio import open_zip, read_bytes

_MAX_SHEET_STRINGS = 200_000


def _props(z, names: set) -> dict:
    meta: dict = {}
    if "docProps/core.xml" in names:
        x = zread(z, "docProps/core.xml", 1 << 20)[0].decode("utf-8", "replace")
        for k, v in re.findall(r"<(?:dc|cp|dcterms):(\w+)[^>]*>([^<]+)<", x):
            meta[{"creator": "author", "lastModifiedBy": "last_modified_by"}.get(k, k)] = _html.unescape(v).strip()
    if "docProps/app.xml" in names:
        x = zread(z, "docProps/app.xml", 1 << 20)[0].decode("utf-8", "replace")
        for k in ("Company",):
            m = re.search(rf"<{k}>([^<]+)</{k}>", x)
            if m:
                meta[k.lower()] = _html.unescape(m.group(1)).strip()
    return meta


def _meta_text(meta: dict, extra=()) -> str:
    return meta_lines([meta.get("author"), meta.get("subject"), meta.get("keywords"), meta.get("description"),
                       meta.get("company"), *extra])


class Docx(Base):
    name = "docx"
    exts = frozenset({"docx", "docm", "dotx", "dotm"})
    mimes = frozenset({"application/vnd.openxmlformats-officedocument.wordprocessingml.document"})
    priority = 10

    def extract(self, path: str, info: DetectInfo, limits: Limits) -> Extracted:
        trunc = False
        with open_zip(path) as z:
            names = set(z.namelist())
            meta = _props(z, names)
            order = ["word/document.xml"] + sorted(
                n for n in names if re.fullmatch(r"word/(header\d*|footer\d*|footnotes|endnotes|comments)\.xml", n))
            parts = []
            for n in order:
                if n in names:
                    data, tr = zread(z, n, limits.zip_member_bytes)
                    trunc |= tr
                    parts.append(xml_text(data.decode("utf-8", "replace"),
                                          r"</w:p>|<w:br\s*/>|<w:tab\s*/>|</w:tc>|<w:cr\s*/>"))
        text, t2 = cap(tidy("\n".join(parts)), limits)
        return Extracted(text=text, embedded_title=clean_title(meta.get("title")), meta_text=_meta_text(meta),
                         truncated=trunc or t2, method="zip+xml")


class Xlsx(Base):
    name = "xlsx"
    exts = frozenset({"xlsx", "xlsm", "xltx", "xltm"})
    mimes = frozenset({"application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"})
    priority = 10

    def extract(self, path: str, info: DetectInfo, limits: Limits) -> Extracted:
        out: list[str] = []
        sheets: list[str] = []
        trunc = False
        with open_zip(path) as z:
            names = set(z.namelist())
            meta = _props(z, names)
            if "xl/workbook.xml" in names:
                wb = zread(z, "xl/workbook.xml", 8 << 20)[0].decode("utf-8", "replace")
                sheets = [_html.unescape(s) for s in re.findall(r'<sheet\b[^>]*\bname="([^"]*)"', wb)]
            if "xl/sharedStrings.xml" in names:
                data, tr = zread(z, "xl/sharedStrings.xml", limits.zip_member_bytes)
                trunc |= tr
                for i, m in enumerate(re.finditer(r"<si>(.*?)</si>", data.decode("utf-8", "replace"), re.S)):
                    if i >= _MAX_SHEET_STRINGS:
                        trunc = True
                        break
                    out.append(_html.unescape(re.sub(r"<[^>]+>", "", re.sub(r"<rPh\b.*?</rPh>", "", m.group(1), flags=re.S))))
            budget = limits.max_chars - sum(map(len, out))
            for n in sorted(n for n in names if n.startswith("xl/worksheets/") and n.endswith(".xml")):
                if budget <= 0:
                    trunc = True
                    break
                data, tr = zread(z, n, limits.zip_member_bytes)
                trunc |= tr
                if b"<is>" in data:
                    for m in re.finditer(r"<is>(.*?)</is>", data.decode("utf-8", "replace"), re.S):
                        s = _html.unescape(re.sub(r"<[^>]+>", "", m.group(1)))
                        out.append(s)
                        budget -= len(s)
                        if budget <= 0:
                            break
        text, t2 = cap("\n".join(s.strip() for s in out if s.strip()), limits)
        return Extracted(text=text, embedded_title=clean_title(meta.get("title")),
                         meta_text=_meta_text(meta, sheets), truncated=trunc or t2, method="zip+xml")


class Pptx(Base):
    name = "pptx"
    exts = frozenset({"pptx", "pptm", "potx", "ppsx"})
    mimes = frozenset({"application/vnd.openxmlformats-officedocument.presentationml.presentation"})
    priority = 10

    def extract(self, path: str, info: DetectInfo, limits: Limits) -> Extracted:
        parts: list[str] = []
        trunc = False

        def num(n: str) -> int:
            return int(re.search(r"(\d+)\.xml$", n).group(1))  # type: ignore[union-attr]
        with open_zip(path) as z:
            names = z.namelist()
            meta = _props(z, set(names))
            slides = sorted((n for n in names if re.fullmatch(r"ppt/slides/slide\d+\.xml", n)), key=num)
            notes = {num(n): n for n in names if re.fullmatch(r"ppt/notesSlides/notesSlide\d+\.xml", n)}
            for n in slides:
                data, tr = zread(z, n, limits.zip_member_bytes)
                trunc |= tr
                parts.append(xml_text(data.decode("utf-8", "replace"), r"</a:p>|<a:br\s*/>"))
                if num(n) in notes:
                    nd, tr = zread(z, notes[num(n)], limits.zip_member_bytes)
                    trunc |= tr
                    parts.append(xml_text(nd.decode("utf-8", "replace"), r"</a:p>|<a:br\s*/>"))
        text, t2 = cap(tidy("\n".join(parts)), limits)
        return Extracted(text=text, embedded_title=clean_title(meta.get("title")), meta_text=_meta_text(meta),
                         truncated=trunc or t2, method="zip+xml")


class Odf(Base):
    name = "odf"
    exts = frozenset({"odt", "ods", "odp", "odg", "ott", "ots", "otp", "fodt"})
    mimes = frozenset({"application/vnd.oasis.opendocument.text", "application/vnd.oasis.opendocument.spreadsheet",
                       "application/vnd.oasis.opendocument.presentation", "application/vnd.oasis.opendocument.graphics",
                       "application/vnd.oasis.opendocument.text-template"})
    priority = 10

    def extract(self, path: str, info: DetectInfo, limits: Limits) -> Extracted:
        meta: dict = {}
        with open_zip(path) as z:
            names = set(z.namelist())
            if "content.xml" not in names:
                return Extracted(error=E_CORRUPT, method="zip+xml")
            data, trunc = zread(z, "content.xml", limits.zip_member_bytes)
            text = tidy(xml_text(data.decode("utf-8", "replace"),
                                 r"</text:(p|h)>|<text:line-break\s*/>|<text:tab\s*/>|</table:table-cell>"))
            if "meta.xml" in names:
                x = zread(z, "meta.xml", 1 << 20)[0].decode("utf-8", "replace")
                for k, v in re.findall(r"<(?:dc|meta):([\w\-]+)[^>]*>([^<]+)<", x):
                    meta.setdefault({"creator": "author", "initial-creator": "author"}.get(k, k), _html.unescape(v).strip())
        text, t2 = cap(text, limits)
        return Extracted(text=text, embedded_title=clean_title(meta.get("title")), meta_text=_meta_text(meta),
                         truncated=trunc or t2, method="zip+xml")


class Xls(Base):
    name = "xls"
    exts = frozenset({"xls", "xlt"})
    mimes = frozenset({"application/vnd.ms-excel"})
    priority = 10

    def extract(self, path: str, info: DetectInfo, limits: Limits) -> Extracted:
        import xlrd
        data, read_trunc = read_bytes(path, limits.plain_read_bytes)   # 32 MiB, like every other reader
        try:
            wb = xlrd.open_workbook(file_contents=data, on_demand=True)
        except xlrd.biffh.XLRDError as e:
            if "encrypt" in str(e).lower():
                return Extracted(error=E_ENCRYPTED, method="xlrd")
            if "unsupported format" in str(e).lower():
                return Extracted(error=E_UNSUPPORTED_FORMAT, method="xlrd")
            if read_trunc:
                return Extracted(truncated=True, method="xlrd")
            raise
        except Exception:
            if read_trunc:          # the cut-off copy of a bigger workbook did not parse: nothing read, truncated
                return Extracted(truncated=True, method="xlrd")
            raise
        out: list[str] = []
        budget = limits.max_chars
        trunc = False
        names = wb.sheet_names()
        try:
            for name in names:
                sh = wb.sheet_by_name(name)
                for rx in range(sh.nrows):
                    vals = [str(c.value) for c in sh.row(rx) if c.ctype == xlrd.XL_CELL_TEXT and c.value]
                    if vals:
                        line = "\t".join(vals)
                        out.append(line)
                        budget -= len(line)
                    if budget <= 0:
                        trunc = True
                        break
                wb.unload_sheet(name)
                if budget <= 0:
                    break
        except Exception:
            if not read_trunc:
                raise
            trunc = True                # a sheet beyond the 32 MiB cut: keep the sheets read so far
        finally:
            wb.release_resources()
        text, t2 = cap("\n".join(out), limits)
        return Extracted(text=text, meta_text="\n".join(names), truncated=trunc or t2 or read_trunc, method="xlrd")


_TEXTUTIL_MIMES = {"application/msword": "doc", "application/rtf": "rtf", "text/rtf": "rtf", "text/rtfd": "rtfd",
                   "application/x-webarchive": "webarchive"}


class Textutil(Base):
    """/usr/bin/textutil (30-90 ms per file). Word 2003 XML is detected as application/msword with a .xml name."""
    name = "textutil"
    exts = frozenset({"doc", "dot", "rtf", "rtfd", "webarchive"})
    mimes = frozenset(_TEXTUTIL_MIMES)
    priority = 9

    def extract(self, path: str, info: DetectInfo, limits: Limits) -> Extracted:
        fmt = _TEXTUTIL_MIMES.get(info.mime or "") or {"doc": "doc", "dot": "doc", "rtf": "rtf", "rtfd": "rtfd",
                                                       "webarchive": "webarchive"}.get(info.ext)
        if info.mime == "application/msword" and info.ext in ("xml", "wml"):
            fmt = "wordml"
        if fmt == "doc" and word_encrypted(path):
            return Extracted(error=E_ENCRYPTED, method="olefile fib")
        rc, text, _err = _tu.textutil(path, fmt, limits.call_timeout())
        method = "textutil"
        if rc != 0 or not text.strip():
            if fmt == "rtf":
                from striprtf.striprtf import rtf_to_text
                raw, _ = read_bytes(path, limits.plain_read_bytes)
                text = rtf_to_text(raw.decode("latin-1"), errors="ignore")
                method = "striprtf"
            elif rc != 0:
                return Extracted(error=E_CORRUPT, method="textutil")
        text = text.replace("\r\n", "\n").replace("\r", "\n").replace("\ufffc", " ")
        text, t = cap(tidy(text), limits)
        return Extracted(text=text, truncated=t, method=method)


class Msg(Base):
    """Outlook .msg via raw OLE property streams (olefile only)."""
    name = "msg"
    exts = frozenset({"msg"})
    mimes = frozenset({"application/vnd.ms-outlook"})
    priority = 10

    def extract(self, path: str, info: DetectInfo, limits: Limits) -> Extracted:
        import olefile
        from sift import fsutil
        with fsutil.open_file(path) as fh, olefile.OleFileIO(fh) as ole:
            def s(tag: str) -> str:
                for suffix, enc in (("001F", "utf-16-le"), ("001E", "cp1252")):
                    nm = f"__substg1.0_{tag}{suffix}"
                    if ole.exists(nm):
                        return ole.openstream(nm).read(limits.plain_read_bytes).decode(enc, "replace").strip("\x00")
                return ""
            subj, body, sender, to = s("0037"), s("1000"), s("0C1A"), s("0E04")
        text, t = cap(body, limits)
        return Extracted(text=text, embedded_title=clean_title(subj), meta_text=meta_lines([subj, sender, to]),
                         truncated=t, method="olefile msg")


class Spotlight(Base):
    """Last resort for formats without an own reader (ppt, PostScript, mobi/azw, vendor formats): the system
    Spotlight importer through `mdimport -t` (does not touch the Spotlight index)."""
    name = "spotlight"
    exts = frozenset({"ppt", "pps", "pot", "ps", "eps", "mobi", "azw", "azw3", "djvu", "wpd", "hwp", "pub"})
    mimes = frozenset({"application/vnd.ms-powerpoint", "application/postscript", "application/x-mobipocket-ebook",
                       "image/vnd.djvu"})
    kinds = frozenset({"document", "presentation", "spreadsheet", "ebook", "email", "design"})
    priority = -10

    def extract(self, path: str, info: DetectInfo, limits: Limits) -> Extracted:
        sp = _tu.spotlight_import(path, limits.call_timeout())
        if not sp.get("importer") and not sp.get("text"):
            return Extracted(error=E_UNSUPPORTED_FORMAT, method="mdimport")
        meta = sp.get("meta", {})
        text, t = cap((sp.get("text") or "").replace("\r\n", "\n"), limits)
        authors = meta.get("author")
        return Extracted(text=text, embedded_title=clean_title(meta.get("title") if isinstance(meta.get("title"), str) else ""),
                         meta_text=meta_lines([authors, meta.get("subject"), meta.get("keywords")]),
                         truncated=t, method=f"mdimport ({sp.get('importer')})")


EXTRACTORS = [Docx(), Xlsx(), Pptx(), Odf(), Xls(), Textutil(), Msg(), Spotlight()]
