"""The `ocr` stage (docs/SPEC.md §7.1, §7.4; owner P04): text in images and scanned PDF pages via Apple Vision.

Applies to images with width x height >= limits.ocrMinPixels (40,000; unknown size counts as large enough),
except SVG. Scanned PDF pages are never picked by `applies()`: the text stage enqueues `ocr` as an override with
`tasks.args = {'pages': [...]}` (1-based, at most limits.ocrMaxPagesPerPdf = 200 are read).

Images: accurate level, overlapping tiles for large screen-like images, a 2x pass for tiny text, language
correction only for camera photos; a camera photo the classifier calls a document is tiled too.
PDF pages: rendered with pypdfium2 (<= 300 dpi, long side ~2200 px) in the vision worker, then OCRed the same way.

Output: doc.ocr (one line per OCR line, '\\n'; a blank line between pages) + segments['ocr'] rows
{char_start, char_end, box[, page]} (box = [x, y, w, h] normalised, top-left origin, EXIF orientation applied).
Priority: 2 for screenshots (cats bit 1), PNGs and PDF pages; 4 for camera photos and other images.
"""
from __future__ import annotations

import sys
from typing import Any, Optional

from sift.media import stagekit as K
from sift.stages.base import FileRow, Stage, StageResult

PRODUCER = "apple-vision-ocr" if sys.platform != "win32" else "ppocr-v5"
RENDER_DPI_MAX = 300
RENDER_LONG_SIDE = 2200


class OcrStage(Stage):
    name = "ocr"
    lane = "vision"
    version = int(K.const("stageVersions.ocr", 1))
    priority = int(K.const("priorities.ocrPhotos", 4))
    requires = ("meta",)
    isolated = True

    def applies(self, f: FileRow) -> bool:
        if not K.eligible(f) or not K.is_vision_image(f):
            return False
        if f.width and f.height:
            return int(f.width) * int(f.height) >= int(K.const("limits.ocrMinPixels", 40000))
        return True

    def priority_for(self, f: FileRow) -> int:
        screens = int(K.const("priorities.ocrScreens", 2))
        photos = int(K.const("priorities.ocrPhotos", 4))
        if f.kind != "image":
            return screens                                  # scanned PDF pages (override path)
        if f.camera:
            return photos
        if int(f.cats or 0) & 1 or K.ext_of(f) == "png":
            return screens
        return photos

    def timeout(self, f: FileRow) -> float:
        per = float(K.const("timeouts.ocrSecMac", 30))
        if f.kind == "image":
            return per
        n = min(int(f.pages or 1), int(K.const("limits.ocrMaxPagesPerPdf", 200)))
        return per * max(1, n) + per

    def cost(self, f: FileRow) -> float:
        return 1.0

    def run(self, f: FileRow, ctx: Any, args: Optional[dict]) -> StageResult:
        try:
            langs = _languages(ctx)
            pages = (args or {}).get("pages") if isinstance(args, dict) else None
            if f.kind == "pdf" or (pages and f.kind != "image"):
                groups = _ocr_pdf(f.abspath or f.path, pages, langs, K.cancel_fn(ctx))
            else:
                groups = [(None, _ocr_image(f.abspath or f.path, langs))]
        except _Unreadable as e:
            if sys.platform == "win32" and e.code == "E_CORRUPT":       # the labels stage reports it on a Mac; here it may wait for its model
                return K.error(e.code, "damaged image", False, PRODUCER)
            return StageResult(skip=e.code, producer=PRODUCER)
        except Exception as e:  # noqa: BLE001 - mapped to stage error codes
            return K.from_exception(e, ctx, PRODUCER)
        text, rows = K.lines_to_doc(groups)
        return StageResult(doc={"ocr": text}, segments={"ocr": rows}, producer=PRODUCER)


class _Unreadable(Exception):
    def __init__(self, code: str) -> None:
        super().__init__(code)
        self.code = code


def _languages(ctx: Any) -> list[str]:
    from sift.media import vision as V
    wanted = (getattr(ctx, "settings", None) or {}).get("reading.ocrLanguages")
    return V.pick_languages(wanted if isinstance(wanted, list) else None)


def _ocr_image(path: str, langs: list[str]) -> list[dict]:
    from sift.errors import E_CORRUPT, E_TOO_LARGE, E_UNSUPPORTED_FORMAT, SiftError
    from sift.media import vision as V
    try:
        img = V.load_image(path)
    except V.VisionError as e:
        msg = str(e)
        if "too small" in msg:
            return []
        if "too large" in msg:
            raise SiftError(E_TOO_LARGE, "image file too large") from None
        raise _Unreadable(E_UNSUPPORTED_FORMAT if "not a readable" in msg else E_CORRUPT) from None
    texty = False
    if img.camera:
        try:
            texty = any(l["label"] in V.TEXT_LABELS for l in V.classify(img, min_conf=0.3, max_labels=15))
        except V.VisionError:
            texty = False
    try:
        return V.ocr(img, languages=langs, correction="auto", texty=texty)["lines"]
    except V.VisionError:
        raise _Unreadable(E_CORRUPT) from None


def _page_list(pages: Any, n_pages: int) -> list[int]:
    cap = int(K.const("limits.ocrMaxPagesPerPdf", 200))
    if isinstance(pages, list) and pages:
        out = sorted({int(p) for p in pages if isinstance(p, (int, float)) and 1 <= int(p) <= n_pages})
    else:
        out = list(range(1, n_pages + 1))
    return out[:cap]


def _ocr_pdf(path: str, pages: Any, langs: list[str], cancelled) -> list[tuple[int, list[dict]]]:
    import pypdfium2 as pdfium  # type: ignore
    from sift import fsutil
    from sift.errors import E_CANCELLED, E_CORRUPT, E_ENCRYPTED, SiftError
    from sift.media import vision as V
    out: list[tuple[int, list[dict]]] = []
    with fsutil.open_file(path) as fh:
        try:
            pdf = pdfium.PdfDocument(fh)
        except pdfium.PdfiumError as e:
            if "password" in str(e).lower():
                raise SiftError(E_ENCRYPTED, "password-protected") from None
            raise SiftError(E_CORRUPT, "damaged PDF") from None
        try:
            limit = int(K.const("limits.pdfPagesMac", 3000))
            n = min(len(pdf), limit)
            for pno in _page_list(pages, n):
                if cancelled():
                    raise SiftError(E_CANCELLED, "cancelled")
                page = pdf[pno - 1]
                try:
                    w_pt, h_pt = page.get_size()
                    scale = min(RENDER_DPI_MAX / 72.0, RENDER_LONG_SIDE / max(w_pt, h_pt, 1.0))
                    bitmap = page.render(scale=scale)
                    pil = bitmap.to_pil().convert("RGB")
                    w, h = pil.size
                    if w < 3 or h < 3:
                        continue
                    cg = V.cgimage_from_raw(pil.tobytes(), w, h, 3)
                    img = V.Image(cg, 1, w, h, {})
                    lines = V.ocr(img, languages=langs, correction="auto")["lines"]
                finally:
                    page.close()
                out.append((pno, lines))
        finally:
            pdf.close()
    return out


STAGE = OcrStage()
