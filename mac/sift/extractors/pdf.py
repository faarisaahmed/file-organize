"""PDF (owner P03; lifted from docs/spikes/formats/sift_extract.py x_pdf).

pypdfium2 5.15.2 (PDFium; 262 ms CPU for 300 pages, fastest of four libraries, also renders pages), pypdf as the
fallback when PDFium refuses a file. PDFium is not thread-safe: one PDF at a time per process (the io worker).

Output: page texts joined by a blank line, one `pages` entry (page, char_start, char_end) per non-empty page
(1-based page numbers, code-point offsets into the text). Pages with fewer than 16 non-space characters are scanned
pages: `ocr_pages` lists them (1-based, at most limits.ocrMaxPagesPerPdf) for the ocr stage (§7.1).
"""
from __future__ import annotations

import logging

from sift import constants
from sift.errors import E_CORRUPT, E_ENCRYPTED, SiftError
from sift.extractors._common import Base, DetectInfo, Extracted, Limits, clean_title, meta_lines
from sift import fsutil

MIN_CHARS_PER_PAGE = 16
PAGE_SEP = "\n\n"


def _ocr_cap() -> int:
    return int(constants.get("limits.ocrMaxPagesPerPdf", 200) or 200)


def _visible(t: str) -> int:
    return len(t) - t.count(" ") - t.count("\n") - t.count("\r") - t.count("\t") - t.count("\x0c")


def _assemble(texts: list[str], limits: Limits) -> tuple[str, list[tuple[int, int, int]], list[int], bool]:
    parts: list[str] = []
    pages: list[tuple[int, int, int]] = []
    ocr: list[int] = []
    pos = 0
    truncated = False
    for i, t in enumerate(texts, start=1):
        t = t.replace("\r\n", "\n").replace("\r", "\n").replace("\x00", "").replace("\x02", "").replace("\x03", "")
        t = t.replace("\ufffe", "").replace("\x0c", "\n").strip("\n")
        if _visible(t) < MIN_CHARS_PER_PAGE:
            ocr.append(i)
        if not t.strip():
            continue
        if parts:
            parts.append(PAGE_SEP)
            pos += len(PAGE_SEP)
        room = limits.max_chars - pos
        if room <= 0:
            truncated = True
            break
        if len(t) > room:
            t = t[:room]
            truncated = True
        parts.append(t)
        pages.append((i, pos, pos + len(t)))
        pos += len(t)
        if truncated:
            break
    return "".join(parts), pages, ocr[:_ocr_cap()], truncated


class Pdf(Base):
    name = "pdf"
    exts = frozenset({"pdf", "ai"})
    mimes = frozenset({"application/pdf"})
    priority = 10

    def extract(self, path: str, info: DetectInfo, limits: Limits) -> Extracted:
        try:
            return self._pdfium(path, limits)
        except SiftError:
            raise
        except _Encrypted:
            return Extracted(error=E_ENCRYPTED, method="pypdfium2")
        except Exception:
            return self._pypdf(path, limits)

    def _pdfium(self, path: str, limits: Limits) -> Extracted:
        import pypdfium2 as pdfium
        with fsutil.open_file(path) as fh:
            try:
                doc = pdfium.PdfDocument(fh)
            except pdfium.PdfiumError as e:
                if "password" in str(e).lower():
                    raise _Encrypted() from None
                raise
            try:
                n = len(doc)
                md = {}
                try:
                    md = doc.get_metadata_dict(skip_empty=True)
                except Exception:
                    pass
                texts: list[str] = []
                total = 0
                for i in range(min(n, limits.pdf_pages)):
                    page = doc[i]
                    try:
                        tp = page.get_textpage()
                        try:
                            t = tp.get_text_bounded()
                        finally:
                            tp.close()
                    finally:
                        page.close()
                    texts.append(t)
                    total += len(t)
                    if total > limits.max_chars:
                        break
            finally:
                doc.close()
        text, pages, ocr, trunc = _assemble(texts, limits)
        if n > len(texts):
            trunc = True
        fields = {"pages": n}
        return Extracted(text=text, pages=pages or None, ocr_pages=ocr or None, needs_ocr=bool(ocr),
                         embedded_title=clean_title(md.get("Title")),
                         meta_text=meta_lines([md.get("Author"), md.get("Subject"), md.get("Keywords")]),
                         fields=fields, truncated=trunc, method="pypdfium2")

    def _pypdf(self, path: str, limits: Limits) -> Extracted:
        import pypdf
        logging.getLogger("pypdf").setLevel(logging.CRITICAL)
        with fsutil.open_file(path) as fh:
            try:
                rd = pypdf.PdfReader(fh)
                if rd.is_encrypted and not rd.decrypt(""):
                    return Extracted(error=E_ENCRYPTED, method="pypdf")
                n = len(rd.pages)
                texts = []
                total = 0
                for pg in rd.pages[:limits.pdf_pages]:
                    t = pg.extract_text() or ""
                    texts.append(t)
                    total += len(t)
                    if total > limits.max_chars:
                        break
                md = rd.metadata or {}
            except SiftError:
                raise
            except Exception:
                return Extracted(error=E_CORRUPT, method="pypdf")
        text, pages, ocr, trunc = _assemble(texts, limits)
        title = md.get("/Title") if hasattr(md, "get") else None
        return Extracted(text=text, pages=pages or None, ocr_pages=ocr or None, needs_ocr=bool(ocr),
                         embedded_title=clean_title(str(title) if title else ""), fields={"pages": n},
                         truncated=trunc or n > len(texts), method="pypdf")


class _Encrypted(Exception):
    pass


EXTRACTORS = [Pdf()]
