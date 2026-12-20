"""Extractor registry for Sift:  extract(path) -> {text, title, meta, needs_ocr, needs_transcription, ...}

    det = sift_detect.detect(path)
    out = extract(path, det)          # never raises; out["error"] is set instead
    out["text"]                 searchable body text (capped at Limits.max_text_chars)
    out["title"]                human title if the file carries one (PDF/Office/HTML/EPUB/email/media tag), else None
    out["meta"]                 JSON-serialisable dict (author, pages, exif, duration, members ...)
    out["needs_ocr"]            True -> hand to the OCR stage (images, video frames, PDF pages without a text layer)
    out["ocr_pages"]            for PDFs: 0-based page numbers lacking text (rasterise with rasterize_pdf_page)
    out["needs_transcription"]  True -> hand to speech-to-text (audio, video with an audio stream and no subtitles)
    out["symbols"]              code: function/class names (index in a separate FTS column)
    out["method"]               which extractor produced the text (shown in FINDINGS coverage table)
    out["truncated"]            a size/time limit cut the result short

Rules that keep indexing safe (all measured in experiments/, see FINDINGS.md):
  * files are opened READ-ONLY; sqlite is opened with mode=ro&immutable=1; archives are listed, never unpacked to disk
  * every reader has a byte / page / member / char cap (class Limits); zip members are size-checked before inflating
  * every subprocess (textutil, bsdtar, ffprobe, mdimport, hdiutil) has a timeout
  * run extract() inside sift_worker.ExtractWorker so a hang or native crash in a parser cannot stall the indexer
"""
from __future__ import annotations

import bz2
import csv
import email
import gzip
import html as _html
import io
import json
import lzma
import mailbox
import os
import plistlib
import re
import struct
import subprocess
import tarfile
import zipfile
from dataclasses import dataclass
from email import policy
from typing import Any, Callable, Optional

import sift_detect
from sift_detect import Detected, decode_text, detect

TEXTUTIL = "/usr/bin/textutil"
BSDTAR = "/usr/bin/bsdtar"
MDIMPORT = "/usr/bin/mdimport"
PLUTIL = "/usr/bin/plutil"
HDIUTIL = "/usr/bin/hdiutil"


@dataclass
class Limits:
    max_text_chars: int = 2_000_000      # stored/indexed text per file
    max_read_bytes: int = 32 << 20       # plain text / html / json: read at most this many bytes
    max_member_bytes: int = 64 << 20     # largest zip member we will inflate (zip-bomb guard)
    max_pdf_pages: int = 3000
    max_archive_members: int = 20_000
    max_mbox_messages: int = 2_000
    max_sheet_strings: int = 200_000
    subprocess_timeout: float = 30.0
    spotlight_fallback: bool = True      # try `mdimport -t -d3` when we have no extractor / got no text
    pdf_min_chars_per_page: int = 16     # fewer non-space chars than this => page needs OCR


def _result(**kw) -> dict:
    base = {"text": "", "title": None, "meta": {}, "needs_ocr": False, "needs_transcription": False, "ocr_pages": [],
            "symbols": [], "method": None, "truncated": False, "error": None, "warnings": []}
    base.update(kw)
    return base


_TAG = re.compile(r"<[^>]+>")
_WS = re.compile(r"[ \t\r\f\v]+")
_NL = re.compile(r"\n\s*\n+")


def _tidy(s: str) -> str:
    return _NL.sub("\n", _WS.sub(" ", s)).strip()


def _first_line(text: str, max_len: int = 120) -> Optional[str]:
    for ln in text.splitlines():
        ln = ln.strip()
        if len(ln) >= 3:
            return ln[:max_len]
    return None


def _run(cmd: list, timeout: float, input: bytes | None = None) -> subprocess.CompletedProcess:
    return subprocess.run(cmd, capture_output=True, timeout=timeout, input=input)


def _zread(z: zipfile.ZipFile, name: str, limit: int) -> tuple[bytes, bool]:
    """Read one member, refusing to inflate more than `limit` bytes (returns (data, truncated))."""
    zi = z.getinfo(name)
    with z.open(zi) as f:
        data = f.read(limit + 1)
    return (data[:limit], True) if len(data) > limit else (data, False)


def _xml_text(xml: str, breaks: str) -> str:
    return _html.unescape(_TAG.sub("", re.sub(breaks, "\n", xml)))


# ============================================================================================ plain text / code / data
def _read_text(det: Detected, lim: Limits) -> tuple[str, str, bool]:
    with open(det.path, "rb") as f:
        data = f.read(lim.max_read_bytes + 1)
    trunc = len(data) > lim.max_read_bytes
    text, enc = decode_text(data[:lim.max_read_bytes], det.encoding)
    if len(text) > lim.max_text_chars:
        text, trunc = text[:lim.max_text_chars], True
    return text, enc, trunc


def x_text(det: Detected, lim: Limits) -> dict:
    text, enc, trunc = _read_text(det, lim)
    r = _result(text=text, method="decode", truncated=trunc)
    r["meta"] = {"encoding": enc, "lines": text.count("\n") + 1 if text else 0}
    if det.language == "Markdown":
        m = re.search(r"^#{1,3}[ \t]+(.+?)[ \t#]*$", text, re.M) or re.search(r"^(.+)\n=+\s*$", text, re.M)
        if m:
            r["title"] = m.group(1).strip()[:200]
    return r


def x_code(det: Detected, lim: Limits) -> dict:
    import sift_symbols
    r = x_text(det, lim)
    r["method"] = "decode+symbols"
    r["meta"]["language"] = det.language
    try:
        r["symbols"] = sift_symbols.extract_symbols(r["text"], det.language or "", det.name)
    except Exception as e:  # symbols are a bonus; never fail the file for them
        r["warnings"].append(f"symbols: {e}")
    return r


def x_csv(det: Detected, lim: Limits) -> dict:
    r = x_text(det, lim)
    r["method"] = "decode+csv header"
    first = r["text"].split("\n", 1)[0]
    delim = "\t" if det.ext in (".tsv", ".tab") or first.count("\t") > first.count(",") else (";" if first.count(";") > first.count(",") else ",")
    try:
        cols = next(csv.reader([first], delimiter=delim))
        r["meta"]["columns"] = [c.strip() for c in cols][:200]
    except Exception:
        pass
    r["meta"]["rows"] = r["text"].count("\n")
    return r


def x_xml(det: Detected, lim: Limits, raw: Optional[bytes] = None) -> dict:
    """Generic XML: index text nodes AND attribute values (tags dropped). SVG <text>/<title> included."""
    if raw is None:
        text, enc, trunc = _read_text(det, lim)
    else:
        (text, enc), trunc = decode_text(raw), False
    attrs = " ".join(m for m in re.findall(r'="([^"<>]{3,200})"', text) if not m.startswith(("http://", "https://", "#")))
    body = _tidy(_html.unescape(_TAG.sub(" ", re.sub(r"<!--.*?-->|<\?.*?\?>|<!DOCTYPE[^>]*>", " ", text, flags=re.S))))
    r = _result(text=(body + ("\n" + attrs if attrs else ""))[:lim.max_text_chars], method="xml strip tags", truncated=trunc, meta={"encoding": enc})
    t = re.search(r"<title[^>]*>([^<]+)</title>", text, re.I)
    if t:
        r["title"] = _html.unescape(t.group(1)).strip()[:200]
    return r


def x_plist(det: Detected, lim: Limits) -> dict:
    with open(det.path, "rb") as f:
        data = f.read(lim.max_read_bytes)
    obj = plistlib.loads(data)
    out: list[str] = []

    def walk(o, depth=0):
        if depth > 12 or len(out) > 50_000:
            return
        if isinstance(o, dict):
            for k, v in o.items():
                out.append(str(k)); walk(v, depth + 1)
        elif isinstance(o, (list, tuple)):
            for v in o:
                walk(v, depth + 1)
        elif isinstance(o, str):
            out.append(o)
        elif isinstance(o, (int, float)) and not isinstance(o, bool):
            out.append(str(o))
    walk(obj)
    r = _result(text="\n".join(out)[:lim.max_text_chars], method="plistlib")
    if isinstance(obj, dict):
        r["title"] = obj.get("CFBundleDisplayName") or obj.get("CFBundleName")
    return r


def x_ipynb(det: Detected, lim: Limits) -> dict:
    """Notebook: markdown + code cell sources + *text* outputs. Base64 images/HTML widgets are dropped
    (a 20 KB notebook here is 99% base64 PNG)."""
    with open(det.path, "rb") as f:
        nb = json.loads(f.read(lim.max_read_bytes))
    parts, code = [], []
    cells = nb.get("cells") or [c for ws in nb.get("worksheets", []) for c in ws.get("cells", [])]
    for c in cells:
        src = c.get("source", c.get("input", ""))
        src = "".join(src) if isinstance(src, list) else str(src)
        parts.append(src)
        if c.get("cell_type") == "code":
            code.append(src)
            for o in c.get("outputs", []):
                t = o.get("text") or (o.get("data") or {}).get("text/plain") or ""
                t = "".join(t) if isinstance(t, list) else str(t)
                if t:
                    parts.append(t[:20_000])
    lang = ((nb.get("metadata") or {}).get("kernelspec") or {}).get("language") or ((nb.get("metadata") or {}).get("language_info") or {}).get("name")
    r = _result(text="\n\n".join(parts)[:lim.max_text_chars], method="json cells", meta={"cells": len(cells), "kernel_language": lang})
    m = re.search(r"^#{1,3}[ \t]+(.+)$", "\n".join(parts), re.M)
    if m:
        r["title"] = m.group(1).strip()[:200]
    try:
        import sift_symbols
        r["symbols"] = sift_symbols.extract_symbols("\n".join(code), {"python": "Python", "r": "R", "julia": "Julia"}.get((lang or "python").lower(), "Python"))
    except Exception:
        pass
    return r


# ============================================================================================ html
def html_to_text(s: str) -> tuple[str, Optional[str]]:
    """(text, title). selectolax/lexbor when installed (measured on a 2.3 MB page: 67 ms CPU, vs 1116 ms for stdlib
    html.parser and 3017 ms for bs4+lxml); otherwise a regex strip (50 ms) that scored the same on the test pages."""
    try:
        from selectolax.lexbor import LexborHTMLParser
        t = LexborHTMLParser(s)
        tn = t.css_first("title")
        title = tn.text(strip=True) if tn else None
        for n in t.css("script,style,noscript,template,head"):
            n.decompose()
        body = t.body
        return _tidy(body.text(separator="\n", strip=True) if body else t.text(separator="\n")), (title or None)
    except ImportError:
        pass
    title = re.search(r"<title[^>]*>(.*?)</title>", s, re.S | re.I)
    s2 = re.sub(r"<(script|style|noscript|template|head)\b.*?</\1>", " ", s, flags=re.S | re.I)
    s2 = re.sub(r"<!--.*?-->", " ", s2, flags=re.S)
    s2 = re.sub(r"</?(p|div|br|li|tr|h[1-6]|td|th|section|article|blockquote|pre)\b[^>]*>", "\n", s2, flags=re.I)
    return _tidy(_html.unescape(_TAG.sub("", s2))), (_html.unescape(title.group(1).strip()) if title else None)


def x_html(det: Detected, lim: Limits) -> dict:
    raw, enc, trunc = _read_text(det, lim)
    text, title = html_to_text(raw)
    r = _result(text=text[:lim.max_text_chars], title=title, method="html strip (selectolax)", truncated=trunc, meta={"encoding": enc})
    for name in ("description", "author", "keywords"):
        m = re.search(rf'<meta[^>]+name=["\']{name}["\'][^>]+content=["\']([^"\']+)', raw[:20000], re.I)
        if m:
            r["meta"][name] = _html.unescape(m.group(1))[:1000]
    return r


# ============================================================================================ PDF
_JUNK_TITLE = re.compile(r"^(untitled|microsoft word - |document\d*$|.*\.(docx?|pdf|pptx?|xlsx?|indd|qxd)$)", re.I)


def x_pdf(det: Detected, lim: Limits) -> dict:
    """pypdfium2 (PDFium, BSD/Apache licence): fastest of the four libraries tested and also renders pages for OCR.
    Fallback pypdf (pure python) when PDFium cannot open the file. PDFium is NOT thread-safe: one PDF at a time per process."""
    r = _result(method="pypdfium2")
    try:
        import pypdfium2 as pdfium
        try:
            doc = pdfium.PdfDocument(det.path)
        except pdfium.PdfiumError as e:
            msg = str(e)
            if "password" in msg.lower():
                r["error"] = "encrypted"; r["meta"]["encrypted"] = True
                return r
            raise
        try:
            n = len(doc)
            r["meta"]["pages"] = n
            md = doc.get_metadata_dict(skip_empty=True)
            for k in ("Title", "Author", "Subject", "Keywords", "Creator", "Producer", "CreationDate"):
                if md.get(k):
                    r["meta"][k.lower()] = md[k]
            parts, total, ocr = [], 0, []
            for i in range(min(n, lim.max_pdf_pages)):
                page = doc[i]
                tp = page.get_textpage()
                t = tp.get_text_bounded()
                tp.close(); page.close()
                if len(t) - t.count(" ") - t.count("\n") - t.count("\r") < lim.pdf_min_chars_per_page:
                    ocr.append(i)
                parts.append(t)
                total += len(t)
                if total > lim.max_text_chars:
                    r["truncated"] = True
                    break
            if n > lim.max_pdf_pages:
                r["truncated"] = True
            r["text"] = "\f".join(parts).replace("\r\n", "\n")[:lim.max_text_chars]   # \f keeps page boundaries
            r["ocr_pages"] = ocr
            r["needs_ocr"] = bool(ocr)
            r["meta"]["text_pages"] = len(parts) - len(ocr)
            r["meta"]["scanned"] = len(ocr) == len(parts) and len(parts) > 0
        finally:
            doc.close()
    except Exception as e:
        r["warnings"].append(f"pypdfium2: {type(e).__name__}: {str(e)[:120]}")
        try:
            import logging
            import pypdf
            logging.getLogger("pypdf").setLevel(logging.CRITICAL)   # it logs "EOF marker not found" etc. for broken files
            rd = pypdf.PdfReader(det.path)
            if rd.is_encrypted and not rd.decrypt(""):
                r["error"] = "encrypted"; r["meta"]["encrypted"] = True
                return r
            parts = [(pg.extract_text() or "") for pg in rd.pages[:lim.max_pdf_pages]]
            r["text"] = "\f".join(parts)[:lim.max_text_chars]
            r["method"] = "pypdf (fallback)"
            r["meta"]["pages"] = len(rd.pages)
            r["ocr_pages"] = [i for i, t in enumerate(parts) if len(t.strip()) < lim.pdf_min_chars_per_page]
            r["needs_ocr"] = bool(r["ocr_pages"])
        except Exception as e2:
            r["error"] = f"pdf unreadable: {type(e2).__name__}: {str(e2)[:120]}"
            return r
    t = r["meta"].get("title")
    r["title"] = t if (t and not _JUNK_TITLE.match(t.strip())) else _first_line(r["text"])
    return r


def rasterize_pdf_page(path: str, page_index: int, dpi: int = 200, grayscale: bool = True):
    """PIL.Image of one page for the OCR stage. Measured 82-92 ms CPU for an A4 full-page scan at 150-300 dpi."""
    import pypdfium2 as pdfium
    doc = pdfium.PdfDocument(path)
    try:
        page = doc[page_index]
        try:
            return page.render(scale=dpi / 72.0, grayscale=grayscale).to_pil()
        finally:
            page.close()
    finally:
        doc.close()


# ============================================================================================ OOXML / ODF / EPUB / iWork
def _ooxml_props(z: zipfile.ZipFile, names: set) -> dict:
    meta = {}
    if "docProps/core.xml" in names:
        x = _zread(z, "docProps/core.xml", 1 << 20)[0].decode("utf-8", "replace")
        for k, v in re.findall(r"<(?:dc|cp|dcterms):(\w+)[^>]*>([^<]+)<", x):
            meta[{"creator": "author", "lastModifiedBy": "last_modified_by"}.get(k, k)] = _html.unescape(v)
    if "docProps/app.xml" in names:
        x = _zread(z, "docProps/app.xml", 1 << 20)[0].decode("utf-8", "replace")
        for k in ("Pages", "Words", "Slides", "Application", "Company"):
            m = re.search(rf"<{k}>([^<]+)</{k}>", x)
            if m:
                meta[k.lower()] = m.group(1)
    return meta


def x_docx(det: Detected, lim: Limits) -> dict:
    """zip + regex over word/*.xml: 1.3 ms vs 13 ms CPU for python-docx, and it also gets headers/footers/footnotes/comments."""
    r = _result(method="zip+xml (stdlib)")
    with zipfile.ZipFile(det.path) as z:
        names = set(z.namelist())
        r["meta"] = _ooxml_props(z, names)
        order = ["word/document.xml"] + sorted(n for n in names if re.fullmatch(r"word/(header\d*|footer\d*|footnotes|endnotes|comments)\.xml", n))
        parts = []
        for n in order:
            if n in names:
                data, tr = _zread(z, n, lim.max_member_bytes)
                r["truncated"] |= tr
                parts.append(_xml_text(data.decode("utf-8", "replace"), r"</w:p>|<w:br\s*/>|<w:tab\s*/>|</w:tc>"))
    r["text"] = _tidy("\n".join(parts))[:lim.max_text_chars]
    r["title"] = r["meta"].get("title") or _first_line(r["text"])
    return r


def x_xlsx(det: Detected, lim: Limits) -> dict:
    """Sheet names + shared strings + inline strings (every distinct text cell). Numeric cells are deliberately not indexed.
    6.5 ms vs 134 ms CPU for openpyxl(read_only) on a 2000-row sheet."""
    r = _result(method="zip+xml (stdlib)")
    out: list[str] = []
    with zipfile.ZipFile(det.path) as z:
        names = set(z.namelist())
        r["meta"] = _ooxml_props(z, names)
        if "xl/workbook.xml" in names:
            sheets = [_html.unescape(s) for s in re.findall(r'<sheet\b[^>]*\bname="([^"]*)"', _zread(z, "xl/workbook.xml", 8 << 20)[0].decode("utf-8", "replace"))]
            r["meta"]["sheets"] = sheets
            out += sheets
        if "xl/sharedStrings.xml" in names:
            data, tr = _zread(z, "xl/sharedStrings.xml", lim.max_member_bytes)
            r["truncated"] |= tr
            for i, m in enumerate(re.finditer(r"<si>(.*?)</si>", data.decode("utf-8", "replace"), re.S)):
                if i >= lim.max_sheet_strings:
                    r["truncated"] = True
                    break
                out.append(_html.unescape(_TAG.sub("", re.sub(r"<rPh\b.*?</rPh>", "", m.group(1), flags=re.S))))
        budget = lim.max_text_chars - sum(map(len, out))
        for n in sorted(n for n in names if n.startswith("xl/worksheets/") and n.endswith(".xml")):
            if budget <= 0:
                r["truncated"] = True
                break
            data, tr = _zread(z, n, lim.max_member_bytes)
            r["truncated"] |= tr
            if b"<is>" in data:
                for m in re.finditer(r"<is>(.*?)</is>", data.decode("utf-8", "replace"), re.S):
                    s = _html.unescape(_TAG.sub("", m.group(1)))
                    out.append(s); budget -= len(s)
                    if budget <= 0:
                        break
    r["text"] = "\n".join(out)[:lim.max_text_chars]
    r["title"] = r["meta"].get("title")
    return r


def x_pptx(det: Detected, lim: Limits) -> dict:
    r = _result(method="zip+xml (stdlib)")
    parts = []
    with zipfile.ZipFile(det.path) as z:
        names = z.namelist()
        r["meta"] = _ooxml_props(z, set(names))
        num = lambda n: int(re.search(r"(\d+)\.xml$", n).group(1))  # noqa: E731
        slides = sorted((n for n in names if re.fullmatch(r"ppt/slides/slide\d+\.xml", n)), key=num)
        notes = {num(n): n for n in names if re.fullmatch(r"ppt/notesSlides/notesSlide\d+\.xml", n)}
        r["meta"]["slides"] = len(slides)
        for n in slides:
            data, tr = _zread(z, n, lim.max_member_bytes)
            r["truncated"] |= tr
            parts.append(_xml_text(data.decode("utf-8", "replace"), r"</a:p>|<a:br\s*/>"))
            if num(n) in notes:
                parts.append(_xml_text(_zread(z, notes[num(n)], lim.max_member_bytes)[0].decode("utf-8", "replace"), r"</a:p>|<a:br\s*/>"))
    r["text"] = _tidy("\n".join(parts))[:lim.max_text_chars]
    r["title"] = r["meta"].get("title") or _first_line(r["text"])
    return r


def x_odf(det: Detected, lim: Limits) -> dict:
    """OpenDocument text/spreadsheet/presentation: content.xml + meta.xml."""
    r = _result(method="zip+xml (stdlib)")
    with zipfile.ZipFile(det.path) as z:
        names = set(z.namelist())
        data, tr = _zread(z, "content.xml", lim.max_member_bytes)
        r["truncated"] = tr
        r["text"] = _tidy(_xml_text(data.decode("utf-8", "replace"), r"</text:(p|h)>|<text:line-break\s*/>|<text:tab\s*/>|</table:table-cell>"))[:lim.max_text_chars]
        if "meta.xml" in names:
            x = _zread(z, "meta.xml", 1 << 20)[0].decode("utf-8", "replace")
            for k, v in re.findall(r"<(?:dc|meta):([\w\-]+)[^>]*>([^<]+)<", x):
                r["meta"][{"creator": "author", "initial-creator": "author"}.get(k, k)] = _html.unescape(v)
    r["title"] = r["meta"].get("title") or _first_line(r["text"])
    return r


def x_epub(det: Detected, lim: Limits) -> dict:
    """EPUB: OPF metadata + spine order, each XHTML chapter through html_to_text. ~9 ms CPU for a 12-chapter book."""
    r = _result(method="zip+opf spine (stdlib)")
    with zipfile.ZipFile(det.path) as z:
        names = z.namelist()
        nset = set(names)
        opf = None
        if "META-INF/container.xml" in nset:
            m = re.search(r'full-path="([^"]+)"', _zread(z, "META-INF/container.xml", 1 << 20)[0].decode("utf-8", "replace"))
            opf = m.group(1) if m else None
        opf = opf if opf in nset else next((n for n in names if n.endswith(".opf")), None)
        order = []
        if opf:
            x = _zread(z, opf, 8 << 20)[0].decode("utf-8", "replace")
            for k in ("title", "creator", "language", "publisher", "date", "description", "subject", "identifier"):
                m = re.search(rf"<dc:{k}[^>]*>([^<]+)<", x)
                if m:
                    r["meta"][{"creator": "author"}.get(k, k)] = _html.unescape(m.group(1)).strip()
            items = {}
            for tag in re.findall(r"<item\b[^>]*>", x):
                i = re.search(r'\bid="([^"]+)"', tag); h = re.search(r'\bhref="([^"]+)"', tag)
                if i and h:
                    items[i.group(1)] = h.group(1)
            base = os.path.dirname(opf)
            for idref in re.findall(r'<itemref\b[^>]*\bidref="([^"]+)"', x):
                if idref in items:
                    order.append(os.path.normpath(os.path.join(base, items[idref].split("#")[0])).replace("\\", "/"))
        if not order:
            order = sorted(n for n in names if n.lower().endswith((".xhtml", ".html", ".htm")))
        parts, total = [], 0
        for name in order:
            if name not in nset:
                continue
            data, tr = _zread(z, name, lim.max_member_bytes)
            t = html_to_text(data.decode("utf-8", "replace"))[0]
            parts.append(t)
            total += len(t)
            if total > lim.max_text_chars:
                r["truncated"] = True
                break
        r["meta"]["chapters"] = len(order)
    r["text"] = "\n\n".join(parts)[:lim.max_text_chars]
    r["title"] = r["meta"].get("title")
    return r


def x_iwork(det: Detected, lim: Limits) -> dict:
    import sift_iwork
    res = sift_iwork.extract_iwork(det.path, lim.max_member_bytes, lim.max_text_chars)
    r = _result(text=res["text"], method=f"iwa snappy+protobuf ({res['format']})")
    r["meta"]["has_preview"] = bool(res["preview"])
    if not res["text"] and lim.spotlight_fallback:
        sp = spotlight_import(det.path, lim.subprocess_timeout)
        if sp.get("text"):
            r["text"], r["method"] = sp["text"][:lim.max_text_chars], "mdimport (iWork.mdimporter)"
    r["title"] = _first_line(r["text"])
    return r


# ============================================================================================ textutil formats / legacy office
_TEXTUTIL_OK = {"doc", "rtf", "rtfd", "webarchive", "wordml", "odt", "docx", "html"}   # NEVER call textutil on anything else:
# it exits 0 and returns the raw bytes for .pdf/.xls and "" for .pptx/.xlsx/.epub (measured).


def x_textutil(det: Detected, lim: Limits) -> dict:
    """macOS textutil for .doc / .rtf / .rtfd / .webarchive / Word 2003 XML. 30-90 ms CPU per file (process spawn + AppKit)."""
    r = _result(method="textutil")
    fmt = {"doc": "doc", "rtf": "rtf", "rtfd": "rtfd", "webarchive": "webarchive", "wordml": "wordml"}.get(det.subtype or "")
    cmd = [TEXTUTIL, "-convert", "txt", "-stdout"] + (["-format", fmt] if fmt else []) + [det.path]
    p = _run(cmd, lim.subprocess_timeout)
    text = p.stdout.decode("utf-8", "replace")
    if p.returncode != 0 or (not text.strip() and p.stderr):
        if det.subtype == "rtf":   # pure-python fallback
            from striprtf.striprtf import rtf_to_text
            with open(det.path, "rb") as f:
                text = rtf_to_text(f.read(lim.max_read_bytes).decode("latin-1"), errors="ignore")
            r["method"] = "striprtf (fallback)"
        else:
            r["error"] = "textutil: " + p.stderr.decode("utf-8", "replace")[:200]
            return r
    r["text"] = text[:lim.max_text_chars]
    r["truncated"] = len(text) > lim.max_text_chars
    r["title"] = _first_line(r["text"])
    return r


def x_xls(det: Detected, lim: Limits) -> dict:
    import xlrd
    r = _result(method="xlrd")
    out = []
    budget = lim.max_text_chars
    wb = xlrd.open_workbook(det.path, on_demand=True)
    r["meta"]["sheets"] = wb.sheet_names()
    out += wb.sheet_names()
    for name in wb.sheet_names():
        sh = wb.sheet_by_name(name)
        for rx in range(sh.nrows):
            vals = [str(c.value) for c in sh.row(rx) if c.ctype == xlrd.XL_CELL_TEXT and c.value]
            if vals:
                line = "\t".join(vals)
                out.append(line); budget -= len(line)
            if budget <= 0:
                r["truncated"] = True
                break
        wb.unload_sheet(name)
        if budget <= 0:
            break
    r["text"] = "\n".join(out)[:lim.max_text_chars]
    return r


def x_spotlight(det: Detected, lim: Limits) -> dict:
    """Last resort: ask the system Spotlight importer (covers .ppt, .key '09, .msg?, vendor formats with an installed importer)."""
    sp = spotlight_import(det.path, lim.subprocess_timeout)
    r = _result(text=(sp.get("text") or "")[:lim.max_text_chars], method=f"mdimport ({sp.get('importer')})", meta=sp.get("meta", {}))
    r["title"] = sp.get("meta", {}).get("title") or None
    if not sp.get("importer"):
        r["method"] = None
    return r


_SP_KEYS = {"kMDItemTitle": "title", "kMDItemAuthors": "author", "kMDItemDescription": "description", "kMDItemKeywords": "keywords",
            "kMDItemNumberOfPages": "pages", "kMDItemCreator": "creator", "kMDItemComment": "comment", "kMDItemDurationSeconds": "duration_s",
            "kMDItemPixelWidth": "width", "kMDItemPixelHeight": "height", "kMDItemLatitude": "lat", "kMDItemLongitude": "lon",
            "kMDItemAcquisitionMake": "camera_make", "kMDItemAcquisitionModel": "camera_model", "kMDItemContentType": "uti",
            "kMDItemAlbum": "album", "kMDItemMusicalGenre": "genre", "kMDItemCodecs": "codecs", "kMDItemFonts": "fonts",
            "kMDItemEmailAddresses": "emails", "kMDItemNamedLocation": "location", "kMDItemContentCreationDate": "created"}


def spotlight_import(path: str, timeout: float = 30.0) -> dict:
    """`mdimport -t -d3 FILE`: run the Spotlight importer on demand WITHOUT touching the Spotlight index.
    Works in un-indexed locations (where `mdls` only returns file-system attributes). ~30 ms CPU here, 50-150 ms wall
    warm, up to 2.5 s wall on the first call per importer.
    -> {"importer": "Office.mdimporter", "text": str, "meta": {...}}"""
    try:
        p = _run([MDIMPORT, "-t", "-d3", path], timeout)
    except subprocess.TimeoutExpired:
        return {"importer": None, "text": "", "meta": {}, "error": "timeout"}
    out = (p.stdout + p.stderr).decode("utf-8", "replace")
    m = re.search(r"with plugIn (\S+?)\.?\n", out)
    importer = os.path.basename(m.group(1)) if m else None
    i = out.find("\n{")
    if i < 0:
        return {"importer": importer, "text": "", "meta": {}}
    body = out[i + 1: out.rfind("}") + 1]
    c = _run([PLUTIL, "-convert", "xml1", "-o", "-", "-"], timeout, input=body.encode("utf-8"))   # OpenStep plist -> XML plist
    if c.returncode != 0:
        return {"importer": importer, "text": "", "meta": {}, "error": "plist parse"}
    d = plistlib.loads(c.stdout)
    meta = {}
    for k, name in _SP_KEYS.items():
        v = d.get(k)
        if v in (None, "", "<null>", [], [""]):
            continue
        meta[name] = v if isinstance(v, (str, int, float, list)) else str(v)
    return {"importer": importer, "text": d.get("kMDItemTextContent") or "", "meta": meta}


# ============================================================================================ email
def _msg_fields(m) -> tuple[dict, str]:
    meta = {k: str(m[k]) for k in ("subject", "from", "to", "cc", "date") if m[k]}
    try:
        body = m.get_body(preferencelist=("plain", "html"))
        text = body.get_content() if body is not None else ""
        if body is not None and body.get_content_type() == "text/html":
            text = html_to_text(text)[0]
    except Exception:
        text = ""
    try:
        atts = [a.get_filename() for a in m.iter_attachments() if a.get_filename()]
    except Exception:
        atts = []
    if atts:
        meta["attachments"] = atts
    return meta, text


def x_eml(det: Detected, lim: Limits) -> dict:
    with open(det.path, "rb") as f:
        m = email.message_from_bytes(f.read(lim.max_read_bytes), policy=policy.default)
    meta, text = _msg_fields(m)
    head = "\n".join(f"{k}: {v}" for k, v in meta.items() if k != "attachments")
    r = _result(text=(head + "\n\n" + text + ("\n" + "\n".join(meta.get("attachments", []))))[:lim.max_text_chars], meta=meta, method="stdlib email")
    r["title"] = meta.get("subject")
    return r


def x_mbox(det: Detected, lim: Limits) -> dict:
    r = _result(method="stdlib mailbox")
    parts, total, n = [], 0, 0
    mb = mailbox.mbox(det.path, factory=lambda f: email.message_from_binary_file(f, policy=policy.default), create=False)
    try:
        for m in mb:
            n += 1
            meta, text = _msg_fields(m)
            s = f"{meta.get('subject', '')}\n{meta.get('from', '')}\n{text}"
            parts.append(s); total += len(s)
            if n >= lim.max_mbox_messages or total > lim.max_text_chars:
                r["truncated"] = True
                break
    finally:
        mb.close()
    r["text"] = "\n\n".join(parts)[:lim.max_text_chars]
    r["meta"]["messages_indexed"] = n
    return r


def x_msg(det: Detected, lim: Limits) -> dict:
    """Outlook .msg via raw OLE streams (olefile only). UNTESTED: no sample could be generated on this Mac."""
    import olefile
    r = _result(method="olefile msg streams (untested)")
    with olefile.OleFileIO(det.path) as ole:
        def s(tag):
            for suffix, enc in (("001F", "utf-16-le"), ("001E", "cp1252")):
                name = f"__substg1.0_{tag}{suffix}"
                if ole.exists(name):
                    return ole.openstream(name).read(lim.max_read_bytes).decode(enc, "replace")
            return ""
        subj, body, sender, to = s("0037"), s("1000"), s("0C1A"), s("0E04")
    r["meta"] = {k: v for k, v in (("subject", subj), ("from", sender), ("to", to)) if v}
    r["text"] = f"{subj}\n{sender}\n{to}\n\n{body}"[:lim.max_text_chars]
    r["title"] = subj or None
    return r


# ============================================================================================ media
def x_image(det: Detected, lim: Limits) -> dict:
    import sift_media
    r = _result(method="pillow exif", needs_ocr=True)
    if det.mime == "image/svg+xml" or det.subtype == "svg":
        raw = None
        if det.magic_mime == "application/gzip":   # .svgz
            with gzip.open(det.path, "rb") as f:
                raw = f.read(min(lim.max_read_bytes, 16 << 20))
        r2 = x_xml(det, lim, raw)                # SVG text nodes are real text: no OCR needed
        r2["method"], r2["needs_ocr"] = "svg xml text", False
        return r2
    try:
        r["meta"] = sift_media.image_meta(det.path)
    except Exception as e:
        r["warnings"].append(f"pillow: {type(e).__name__}: {str(e)[:100]}")
        if lim.spotlight_fallback:              # camera RAW etc.: Image.mdimporter knows them
            sp = spotlight_import(det.path, lim.subprocess_timeout)
            r["meta"], r["method"] = sp.get("meta", {}), f"mdimport ({sp.get('importer')})"
    r["text"] = sift_media.meta_text(r["meta"])
    r["title"] = r["meta"].get("title") or r["meta"].get("description")
    return r


def x_audio(det: Detected, lim: Limits) -> dict:
    import sift_media
    r = _result(method="mutagen", needs_transcription=True)
    try:
        r["meta"] = sift_media.audio_meta(det.path)
    except Exception as e:
        r["warnings"].append(f"mutagen: {type(e).__name__}: {str(e)[:100]}")
    if not r["meta"]:
        try:
            r["meta"], r["method"] = sift_media.video_meta(det.path, lim.subprocess_timeout), "ffprobe"
        except Exception as e:
            r["error"] = f"audio unreadable: {str(e)[:120]}"
            r["needs_transcription"] = False
    r["text"] = sift_media.meta_text(r["meta"])
    r["title"] = r["meta"].get("title")
    return r


def x_video(det: Detected, lim: Limits) -> dict:
    import sift_media
    r = _result(method="ffprobe", needs_ocr=True)
    try:
        r["meta"] = sift_media.video_meta(det.path, lim.subprocess_timeout)
    except Exception as e:
        r["error"] = f"video unreadable: {str(e)[:120]}"
        r["needs_ocr"] = False
        return r
    r["needs_ocr"] = bool(r["meta"].get("has_video"))
    r["needs_transcription"] = bool(r["meta"].get("has_audio"))
    text = sift_media.meta_text(r["meta"])
    if r["meta"].get("subtitle_streams"):       # embedded subtitles are a free transcript
        try:
            subs = sift_media.embedded_subtitles(det.path, 0, lim.subprocess_timeout * 2, lim.max_text_chars)
            if subs.strip():
                text += "\n" + subs
                r["meta"]["subtitles_indexed"] = True
                r["method"] = "ffprobe + embedded subtitles"
                r["needs_transcription"] = False    # policy choice: a subtitle track replaces speech-to-text
        except Exception as e:
            r["warnings"].append(f"subtitles: {e}")
    r["text"] = text
    r["title"] = r["meta"].get("title")
    return r


# ============================================================================================ archives
def _human_listing(names: list[str], lim: Limits) -> str:
    return "\n".join(names)[:lim.max_text_chars]


def x_zip(det: Detected, lim: Limits) -> dict:
    """Central-directory listing only: member names + sizes, nothing is inflated (a 1 GB zip-bomb member costs 0.1 ms)."""
    r = _result(method="zipfile namelist")
    with zipfile.ZipFile(det.path) as z:
        infos = z.infolist()
        r["meta"] = {"members": len(infos), "uncompressed_bytes": sum(i.file_size for i in infos),
                     "encrypted": any(i.flag_bits & 0x1 for i in infos)}
        names = [i.filename for i in infos[:lim.max_archive_members]]
        r["truncated"] = len(infos) > lim.max_archive_members
    r["text"] = _human_listing(names, lim)
    return r


def x_bsdtar(det: Detected, lim: Limits) -> dict:
    """/usr/bin/bsdtar (libarchive, ships with macOS): lists tar(.gz/.bz2/.xz/.zst), 7z, rar, iso, cpio, cab, xar/pkg, lha.
    ~9x less CPU than python tarfile on a 20k-member tar.gz (100 ms vs 945 ms). Streams; killed at the member cap or timeout."""
    r = _result(method="bsdtar -tf")
    names: list[str] = []
    p = subprocess.Popen([BSDTAR, "-tf", det.path], stdout=subprocess.PIPE, stderr=subprocess.PIPE)
    import threading
    timer = threading.Timer(lim.subprocess_timeout, p.kill)
    timer.start()
    try:
        for raw in p.stdout:
            names.append(raw.decode("utf-8", "replace").rstrip("\n"))
            if len(names) >= lim.max_archive_members:
                r["truncated"] = True
                p.kill()
                break
        err = p.stderr.read().decode("utf-8", "replace")
        p.wait()
    finally:
        timer.cancel()
    if not names and p.returncode not in (0, None, -9):
        if "encrypted" in err.lower():
            r["meta"]["encrypted"] = True
            r["error"] = "encrypted archive (names not readable)"
        else:
            r["error"] = "bsdtar: " + err.strip()[:160]
        if det.mime == "application/x-7z-compressed" and not r["meta"].get("encrypted"):
            try:   # pure-python second opinion
                import py7zr
                with py7zr.SevenZipFile(det.path, "r") as z:
                    names = z.getnames()[:lim.max_archive_members]
                r["error"], r["method"] = None, "py7zr"
            except Exception as e:
                r["warnings"].append(f"py7zr: {type(e).__name__}")
    r["meta"]["members"] = len(names)
    r["text"] = _human_listing(names, lim)
    return r


def x_compressed_single(det: Detected, lim: Limits) -> dict:
    """foo.log.gz / dump.sql.bz2 / data.csv.xz: if it is not a tar, peek at the first bytes of the inner stream and
    index it when it is text (bounded: at most 4 MB inflated)."""
    opener = {"application/gzip": gzip.open, "application/x-bzip2": bz2.open, "application/x-xz": lzma.open}.get(det.mime)
    if opener is None:
        return x_bsdtar(det, lim)
    cap = min(4 << 20, lim.max_read_bytes)
    try:
        with opener(det.path, "rb") as f:
            data = f.read(cap + 1)
    except Exception as e:
        return _result(error=f"decompress: {type(e).__name__}: {str(e)[:100]}", method="gzip/bz2/lzma")
    if len(data) > 262 and data[257:262] == b"ustar":
        return x_bsdtar(det, lim)
    is_text, enc = sift_detect.sniff_text(data[:16384])
    r = _result(method="decompress head (stdlib)", truncated=len(data) > cap)
    inner = det.name.rsplit(".", 1)[0]
    r["meta"]["inner_name"] = inner
    if is_text:
        r["text"] = decode_text(data[:cap], enc)[0][:lim.max_text_chars]
    else:
        r["text"] = inner
    return r


def x_dmg(det: Detected, lim: Limits) -> dict:
    """Disk images are never mounted. `hdiutil imageinfo -plist` gives format/size only."""
    r = _result(method="hdiutil imageinfo")
    p = _run([HDIUTIL, "imageinfo", "-plist", det.path], lim.subprocess_timeout)
    if p.returncode == 0:
        try:
            info = plistlib.loads(p.stdout)
            r["meta"] = {"format": info.get("Format"), "format_description": info.get("Format Description"),
                         "encrypted": bool((info.get("Properties") or {}).get("Encrypted")),
                         "total_bytes": (info.get("Size Information") or {}).get("Total Bytes")}
        except Exception:
            pass
    return r


# ============================================================================================ misc
def x_sqlite(det: Detected, lim: Limits) -> dict:
    """Schema only (table/column names), opened read-only + immutable so no -wal/-shm files are created next to the user's DB."""
    import sqlite3
    from urllib.parse import quote
    r = _result(method="sqlite3 schema (ro, immutable)")
    con = sqlite3.connect(f"file:{quote(det.path)}?mode=ro&immutable=1", uri=True, timeout=1)
    try:
        rows = con.execute("select type, name, sql from sqlite_master where name not like 'sqlite_%' limit 2000").fetchall()
    finally:
        con.close()
    r["meta"]["tables"] = [n for t, n, _ in rows if t == "table"]
    r["text"] = "\n".join(f"{n}\n{s or ''}" for _, n, s in rows)[:lim.max_text_chars]
    return r


def x_font(det: Detected, lim: Limits) -> dict:
    """sfnt `name` table (family, style, full name, designer, copyright) with ~30 lines of struct; no fontTools needed."""
    r = _result(method="sfnt name table")
    with open(det.path, "rb") as f:
        data = f.read(min(lim.max_read_bytes, 40 << 20))
    offsets = [0]
    if data[:4] == b"ttcf":
        n = struct.unpack(">I", data[8:12])[0]
        offsets = list(struct.unpack(f">{min(n, 16)}I", data[12:12 + 4 * min(n, 16)]))
    names: dict[int, list] = {}
    for base in offsets:
        num = struct.unpack(">H", data[base + 4:base + 6])[0]
        for i in range(num):
            tag, _, off, length = struct.unpack(">4sIII", data[base + 12 + 16 * i: base + 28 + 16 * i])
            if tag != b"name":
                continue
            _, count, str_off = struct.unpack(">HHH", data[off:off + 6])
            for j in range(count):
                pid, eid, lid, nid, ln, o = struct.unpack(">6H", data[off + 6 + 12 * j: off + 18 + 12 * j])
                # English names only: Windows/US-English, Unicode platform, or Mac/English (fonts carry ~30 localised copies)
                if nid not in (0, 1, 2, 4, 8, 9) or not ((pid == 3 and lid == 0x409) or pid == 0 or (pid == 1 and lid == 0)):
                    continue
                raw = data[off + str_off + o: off + str_off + o + ln]
                s = raw.decode("utf-16-be" if pid in (0, 3) else "mac_roman", "replace").strip()
                if s and s not in names.setdefault(nid, []):
                    names[nid].append(s)
    key = {0: "copyright", 1: "family", 2: "style", 4: "full_name", 8: "manufacturer", 9: "designer"}
    r["meta"] = {key[k]: (v[0] if len(v) == 1 else v) for k, v in names.items()}
    r["title"] = (names.get(4) or names.get(1) or [None])[0]
    r["text"] = "\n".join(s for v in names.values() for s in v)[:4000]
    return r


def x_bundle(det: Detected, lim: Limits) -> dict:
    """.app and friends: Info.plist name/identifier/version. iWork/rtfd directory packages go to their own extractors."""
    r = _result(method="Info.plist")
    for rel in ("Contents/Info.plist", "Info.plist", "Resources/Info.plist"):
        p = os.path.join(det.path, rel)
        if os.path.exists(p):
            try:
                with open(p, "rb") as f:
                    info = plistlib.load(f)
                r["meta"] = {k: info.get(v) for k, v in (("name", "CFBundleName"), ("display_name", "CFBundleDisplayName"),
                                                         ("identifier", "CFBundleIdentifier"), ("version", "CFBundleShortVersionString"),
                                                         ("copyright", "NSHumanReadableCopyright"), ("category", "LSApplicationCategoryType")) if info.get(v)}
                r["title"] = r["meta"].get("display_name") or r["meta"].get("name")
                r["text"] = "\n".join(str(v) for v in r["meta"].values())
            except Exception as e:
                r["warnings"].append(f"Info.plist: {e}")
            break
    return r


def x_none(det: Detected, lim: Limits) -> dict:
    return _result(method=None)


# ============================================================================================ registry
# key -> extractor.  Keys are tried in this order:  subtype, mime, "ext:<.ext>", "lang:<Language>", "kind:<kind>"
EXTRACTORS: dict[str, Callable[[Detected, Limits], dict]] = {
    # --- containers / subtypes set by sift_detect
    "pdf": x_pdf, "docx": x_docx, "xlsx": x_xlsx, "pptx": x_pptx, "odt": x_odf, "ods": x_odf, "odp": x_odf, "odf": x_odf,
    "epub": x_epub, "iwork": x_iwork, "doc": x_textutil, "rtf": x_textutil, "rtfd": x_textutil, "webarchive": x_textutil,
    "wordml": x_textutil, "xls": x_xls, "ppt": x_spotlight, "msg": x_msg, "html": x_html, "eml": x_eml, "mbox": x_mbox,
    "ipynb": x_ipynb, "plist": x_xml, "xml": x_xml, "svg": x_image, "vcard": x_text, "ical": x_text,
    "zip": x_zip, "jar": x_zip, "apk": x_zip, "ipa": x_zip, "cbz": x_zip, "kmz": x_zip, "sketch": x_zip, "xd": x_zip, "3mf": x_zip,
    # --- mime
    "application/x-bplist": x_plist, "application/vnd.sqlite3": x_sqlite, "application/x-sqlite3": x_sqlite,
    "application/x-apple-diskimage": x_dmg, "application/x-tar": x_bsdtar, "application/x-7z-compressed": x_bsdtar,
    "application/vnd.rar": x_bsdtar, "application/x-rar-compressed": x_bsdtar, "application/x-xar": x_bsdtar,
    "application/vnd.ms-cab-compressed": x_bsdtar, "application/x-rpm": x_bsdtar, "application/x-archive": x_bsdtar,
    "application/gzip": x_compressed_single, "application/x-bzip2": x_compressed_single, "application/x-xz": x_compressed_single,
    "application/zstd": x_bsdtar, "application/postscript": x_spotlight, "image/vnd.adobe.photoshop": x_image,
    # --- extension (only reached when nothing above matched)
    "ext:.iso": x_bsdtar, "ext:.cpio": x_bsdtar, "ext:.pkg": x_bsdtar, "ext:.csv": x_csv, "ext:.tsv": x_csv,
    # --- language
    "lang:CSV": x_csv, "lang:TSV": x_csv, "lang:HTML": x_html, "lang:XML": x_xml, "lang:Jupyter Notebook": x_ipynb,
    # --- kind fallbacks
    "kind:code": x_code, "kind:text": x_text, "kind:data": x_text, "kind:spreadsheet": x_text, "kind:document": x_spotlight,
    "kind:presentation": x_spotlight, "kind:image": x_image, "kind:audio": x_audio, "kind:video": x_video,
    "kind:font": x_font, "kind:archive": x_none, "kind:ebook": x_spotlight, "kind:email": x_spotlight,
    "kind:design": x_spotlight, "kind:app": x_none, "kind:folder": x_none, "kind:other": x_none,
}


def pick_extractor(det: Detected) -> tuple[str, Callable]:
    if det.container == "bundle":
        if det.subtype in ("iwork", "rtfd"):
            return det.subtype, EXTRACTORS[det.subtype]
        return "bundle", x_bundle
    for key in (det.subtype, det.mime, f"ext:{det.ext}", f"lang:{det.language}" if det.is_text else None):
        if key and key in EXTRACTORS:
            # binary data files (parquet, npy ...) must not go to the text reader
            return key, EXTRACTORS[key]
    if det.kind in ("code", "text", "data", "spreadsheet") and not det.is_text:
        return "kind:other", (x_spotlight if det.kind == "spreadsheet" else x_none)
    key = f"kind:{det.kind}"
    return key, EXTRACTORS.get(key, x_none)


def extract(path: str, det: Optional[Detected] = None, limits: Optional[Limits] = None) -> dict:
    """Never raises. Always returns the result dict (see module docstring) plus "kind", "mime", "language", "extractor"."""
    lim = limits or Limits()
    det = det or detect(path)
    key, fn = pick_extractor(det)
    try:
        r = fn(det, lim)
    except subprocess.TimeoutExpired as e:
        r = _result(error=f"timeout: {os.path.basename(str(e.cmd[0]))} > {e.timeout}s", method=getattr(fn, "__name__", "?"))
    except Exception as e:  # corrupt files, password-protected zips, parser bugs ...
        r = _result(error=f"{type(e).__name__}: {str(e)[:200]}", method=getattr(fn, "__name__", "?"))
    # generic fallback: no text from a document-like file -> ask Spotlight's importer
    if (lim.spotlight_fallback and not r["text"] and not r["needs_ocr"] and fn is not x_spotlight
            and det.kind in ("document", "presentation", "spreadsheet", "ebook", "email", "design") and r["error"] != "encrypted"):
        try:
            sp = spotlight_import(det.path, lim.subprocess_timeout)
            if sp.get("text"):
                r["warnings"].append(f"primary extractor failed ({r['error']}); used mdimport")
                r.update(text=sp["text"][:lim.max_text_chars], method=f"mdimport ({sp.get('importer')})", error=None)
                r["meta"] = {**sp.get("meta", {}), **r["meta"]}
        except Exception:
            pass
    if len(r["text"]) > lim.max_text_chars:
        r["text"], r["truncated"] = r["text"][:lim.max_text_chars], True
    r["text"] = r["text"].replace("\x00", "")
    r.update(kind=det.kind, mime=det.mime, language=det.language, extractor=key)
    return r


if __name__ == "__main__":
    import sys, time
    for p in sys.argv[1:]:
        t = time.perf_counter()
        d = detect(p)
        r = extract(p, d)
        ms = (time.perf_counter() - t) * 1000
        print(f"{os.path.basename(p):28} {d.kind:12} {str(r['method']):32} {ms:7.1f} ms chars={len(r['text']):7} title={r['title']!r} "
              f"ocr={r['needs_ocr']} stt={r['needs_transcription']} err={r['error']}")
