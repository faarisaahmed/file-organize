"""Preview pictures of files that Pillow, PDFium and ffmpeg cannot draw (Windows' part of sift.formats.render.ql_thumb).

Runs in the sandboxed reader. Windows' own preview handlers are not used: they are other programs' code, need the file on disk and
may fetch what a document links to. So: a camera's raw file shows its built-in JPEG, a font shows letters, and everything else shows
its text or its icon, as the page does for files without a picture.
"""
from __future__ import annotations

import io
from typing import Optional

from sift import fsutil
from sift.win import wpath

FONTS = frozenset(("ttf", "otf", "ttc", "otc"))


def picture(path: str, max_side: int) -> Optional[bytes]:
    """PNG or JPEG bytes, or None."""
    ext = wpath.splitext(path)[1][1:].lower()
    from sift.win import vision
    try:
        if ext in vision.RAW_EXTS:
            with fsutil.open_file(path) as fh:
                return vision.raw_preview(fh.read(vision.MAX_FILE_BYTES))
        if ext in FONTS:
            return _font(path, max_side)
    except fsutil.SiftError:                                            # type: ignore[attr-defined]
        raise
    except Exception:  # noqa: BLE001 - damaged file: no picture
        return None
    return None


def _font(path: str, side: int) -> bytes:
    from PIL import Image, ImageDraw, ImageFont
    with fsutil.open_file(path) as fh:
        data = fh.read(64 << 20)
    im = Image.new("RGB", (side, side), "white")
    d = ImageDraw.Draw(im)
    for text, size, y in (("Aa", 0.42, 0.40), ("AaBbCc 123", 0.11, 0.78)):
        d.text((side / 2, side * y), text, fill=(29, 29, 31), font=ImageFont.truetype(io.BytesIO(data), int(side * size)), anchor="mm")
    out = io.BytesIO()
    im.save(out, "PNG")
    return out.getvalue()
