"""On-demand rendering for the render worker (docs/SPEC.md §7.1 "Rendering is not a stage", decision 23; owner P03).

    render(path, file_row, variant) -> (mime, bytes) | None

Variants (same names as paths.thumb_path and the browser's thumbs.variant):
    's96' | 's256' | 's512' | 's1024'   thumbnail, longest side <= N px
    'f<ms>'                    video frame at <ms> milliseconds, longest side <= FRAME_MAX px
    'p<n>w<width>'             PDF page n (1-based) rendered <width> px wide

Strategy (cheapest reliable source first; docs/spikes/formats/FINDINGS.md §8):
    image -> Pillow (JPEG draft decode, EXIF orientation, HEIC through pillow-heif); RAW/PSD/SVG -> Quick Look
    pdf -> pypdfium2;  video -> ffmpeg frames (through sift.ffmpeg): the thumbnail is the first frame that is not
    blank (a black or white lead-in, a fade) of 1 s, 10 %, 25 %, 50 %, 75 % (video_poster);  audio -> embedded cover art
    iWork -> embedded preview.jpg;  epub -> the OPF cover;  office/design/font -> Quick Look
    (QLThumbnailGenerator in-process: `qlmanage -t` hangs forever on unsupported types), then docProps/thumbnail
    text/code/data/archives/apps -> None (the UI shows a snippet or the kind icon)

Output is WebP (q80). Runs in the sandboxed render worker process started by P02 (PDFium is not thread-safe and
nothing is decoded in the server process). Names-only files (sensitivity = 1) are never rendered. Every file is
opened through sift.fsutil; ffmpeg only through sift.ffmpeg. Before Quick Look sees a file that can reference
remote resources (SVG, Office packages with external relationships), the references are removed (SVG, rendered
from a sanitised copy in tmp_dir()) or Quick Look is not used (Office) - so rendering never touches the network.
"""
from __future__ import annotations

import io
import os
import re
import sys
import tempfile
import threading
import warnings
from typing import Any, Optional

from sift import fsutil
from sift.errors import SiftError
from sift.formats import media_meta
from sift.formats.safeio import open_zip

THUMB_SIZES = (96, 256, 512, 1024)
FRAME_MAX = 1280
PAGE_WIDTHS_MAX = 4000
MAX_PIXELS = 400_000_000          # refuse to decode bigger images (decompression bombs)
WEBP_QUALITY = 80
QL_TIMEOUT = 10.0
POSTER_FLAT_STD = 4.0             # grey-level standard deviation (0-255) under which a frame is blank (lead-in, fade)
MIME = "image/webp"

_VARIANT = re.compile(r"s(96|256|512|1024)|f(\d{1,9})|p(\d{1,5})w(\d{2,5})")
QL_KINDS = {"document", "spreadsheet", "presentation", "font", "design", "ebook", "image", "pdf"}
_NO_QL_EXTS = {"html", "htm", "xhtml", "mht", "mhtml", "webarchive", "xml", "eml", "emlx", "mbox"}
_OFFICE_ZIP_EXTS = {"docx", "docm", "dotx", "xlsx", "xlsm", "xltx", "pptx", "pptm", "potx", "ppsx", "odt", "ods",
                    "odp", "odg", "ott"}


def _get(row: Any, key: str, default: Any = None) -> Any:
    if isinstance(row, dict):
        return row.get(key, default)
    return getattr(row, key, default)


def parse_variant(variant: str) -> tuple[str, int, int]:
    """'s256' -> ('s', 256, 0); 'f12500' -> ('f', 12500, 0); 'p3w1200' -> ('p', 3, 1200)."""
    m = _VARIANT.fullmatch(variant or "")
    if not m:
        raise ValueError(f"bad render variant {variant!r}")
    if m.group(3) and int(m.group(3)) < 1:
        raise ValueError(f"bad render variant {variant!r} (pages are 1-based)")
    if m.group(1):
        return "s", int(m.group(1)), 0
    if m.group(2):
        return "f", int(m.group(2)), 0
    return "p", int(m.group(3)), int(m.group(4))


# ------------------------------------------------------------------------------------------------- encoding
def _encode(im, max_side: int) -> bytes:
    from PIL import Image, ImageOps
    try:
        im = ImageOps.exif_transpose(im)
    except Exception:
        pass
    if im.mode not in ("RGB", "RGBA", "L"):
        im = im.convert("RGBA" if ("A" in im.getbands() or im.mode in ("P", "LA", "PA")) else "RGB")
    if max(im.size) > max_side:
        im.thumbnail((max_side, max_side), Image.LANCZOS)
    buf = io.BytesIO()
    im.save(buf, "WEBP", quality=WEBP_QUALITY, method=4)
    return buf.getvalue()


def _encode_bytes(data: bytes, max_side: int) -> Optional[bytes]:
    from PIL import Image
    media_meta.register_heif()
    Image.MAX_IMAGE_PIXELS = MAX_PIXELS
    with Image.open(io.BytesIO(data)) as im:
        im.draft("RGB", (max_side * 2, max_side * 2))
        return _encode(im, max_side)


# ------------------------------------------------------------------------------------------------- sources
def thumb_image(path: str, max_side: int) -> bytes:
    from PIL import Image
    media_meta.register_heif()
    Image.MAX_IMAGE_PIXELS = MAX_PIXELS
    with fsutil.open_file(path) as fh, warnings.catch_warnings():
        warnings.simplefilter("error", Image.DecompressionBombWarning)
        try:
            im = Image.open(fh)
        except (Image.DecompressionBombWarning, Image.DecompressionBombError):
            raise TooLarge() from None
        with im:
            return _thumb_open_image(im, max_side)


class TooLarge(ValueError):
    """The image has more pixels than we decode (Pillow's decompression-bomb limit or MAX_PIXELS)."""


def _thumb_open_image(im, max_side: int) -> bytes:
    if im.size[0] * im.size[1] > MAX_PIXELS:
        raise TooLarge()
    im.draft("RGB", (max_side * 2, max_side * 2))         # JPEG DCT-domain downscale
    if getattr(im, "n_frames", 1) > 1:
        im.seek(0)
    im.load()
    return _encode(im, max_side)


def pdf_page(path: str, page_no: int, *, width: Optional[int] = None, max_side: Optional[int] = None) -> Optional[bytes]:
    """Render page `page_no` (1-based) at `width` px wide, or fitted in max_side x max_side."""
    import pypdfium2 as pdfium
    with fsutil.open_file(path) as fh:
        return _pdf_page(pdfium.PdfDocument(fh), page_no, width, max_side)   # PDFium reads the file lazily


def _pdf_page(doc, page_no: int, width: Optional[int], max_side: Optional[int]) -> Optional[bytes]:
    try:
        if page_no < 1 or page_no > len(doc):
            return None
        page = doc[page_no - 1]
        try:
            w, h = page.get_size()
            if w <= 0 or h <= 0:
                return None
            if width:
                scale = min(width, PAGE_WIDTHS_MAX) / w
                scale = min(scale, 8000.0 / h)        # keep absurdly tall pages bounded
                side = max(int(w * scale), int(h * scale))
            else:
                scale = (max_side or 1024) / max(w, h)
                side = max_side or 1024
            im = page.render(scale=scale).to_pil()
        finally:
            page.close()
    finally:
        doc.close()
    return _encode(im, max(side, 1))


def _grab_frame(path: str, ss: float, max_side: int, timeout: float) -> Optional[bytes]:
    """One JPEG frame at `ss` through sift.ffmpeg (`-ss` before `-i` = keyframe seek, fast on long films); None past
    the end. Raises SiftError when ffmpeg cannot run."""
    from sift import ffmpeg
    cp = ffmpeg.run(["-frames:v", "1", "-vf", f"scale='min({max_side},iw)':-2", "-f", "image2pipe",
                     "-vcodec", "mjpeg", "-q:v", "3", "pipe:1"],
                    input_path=os.path.abspath(path), timeout=timeout, pre_input=["-ss", f"{ss:.3f}"])
    if cp.returncode == 0 and cp.stdout and len(cp.stdout) > 100:
        return cp.stdout
    return None


def video_frame(path: str, t_seconds: float, max_side: int, timeout: float = 20.0) -> Optional[bytes]:
    """One frame through sift.ffmpeg. Falls back to the first frame for clips shorter than t."""
    from sift import ffmpeg
    if ffmpeg.find() is None:
        return None
    tries = [t_seconds] if t_seconds <= 0 else [t_seconds, 0.0]
    for ss in tries:
        try:
            raw = _grab_frame(path, ss, max_side, timeout)
        except SiftError:
            return None
        if raw:
            return _encode_bytes(raw, max_side)
    return None


def poster_times(duration: Optional[float]) -> list[float]:
    """Candidate times of a video's poster frame, in order: 1 s in, then 10 %, 25 %, 50 % and 75 % of the way."""
    try:
        d = float(duration or 0)
    except (TypeError, ValueError):
        d = 0.0
    if d <= 0:
        return [1.0]
    out: list[float] = []
    for t in (min(1.0, d / 10), d * 0.10, d * 0.25, d * 0.50, d * 0.75):
        t = round(t, 3)
        if t not in out:
            out.append(t)
    return out


def frame_is_blank(data: bytes) -> bool:
    """True for a frame with (almost) one colour: a black or white lead-in, a fade, a title card colour."""
    from PIL import Image, ImageStat
    with Image.open(io.BytesIO(data)) as im:
        g = im.convert("L").resize((160, 90), Image.BILINEAR)
        return ImageStat.Stat(g).stddev[0] < POSTER_FLAT_STD


def video_poster(path: str, max_side: int, duration: Optional[float] = None, timeout: float = 15.0) -> Optional[bytes]:
    """The video's thumbnail: the first frame of poster_times() that is not blank (many recordings start on a plain
    black or white screen; a blank tile looks broken), else the first frame there is."""
    from sift import ffmpeg
    if ffmpeg.find() is None:
        return None
    if duration is None:
        try:
            duration = media_meta.video_meta(path).get("duration_s")
        except Exception:
            duration = None
    first = None
    for ss in poster_times(duration):
        try:
            raw = _grab_frame(path, ss, max_side, timeout)
        except SiftError:
            return None
        if not raw:
            continue
        try:
            if not frame_is_blank(raw):
                return _encode_bytes(raw, max_side)
        except Exception:
            pass
        first = first or raw
    if first:
        return _encode_bytes(first, max_side)
    return video_frame(path, 0.0, max_side, timeout)


def _zip_member(path: str, candidates, limit: int = 20 << 20) -> Optional[bytes]:
    with open_zip(path) as z:
        names = set(z.namelist())
        for c in candidates:
            if c in names and z.getinfo(c).file_size < limit:
                return z.read(c)
    return None


def epub_cover(path: str) -> Optional[bytes]:
    with open_zip(path) as z:
        names = z.namelist()
        nset = set(names)
        opf = next((n for n in names if n.endswith(".opf")), None)
        href = None
        if opf and z.getinfo(opf).file_size < (8 << 20):
            x = z.read(opf).decode("utf-8", "replace")
            m = re.search(r'<item\b[^>]*properties="[^"]*cover-image[^"]*"[^>]*>', x)
            if m:
                h = re.search(r'href="([^"]+)"', m.group(0))
                href = h.group(1) if h else None
            if not href:
                m = re.search(r'<meta\b[^>]*name="cover"[^>]*content="([^"]+)"', x)
                if m:
                    it = re.search(rf'<item\b[^>]*id="{re.escape(m.group(1))}"[^>]*>', x)
                    h = re.search(r'href="([^"]+)"', it.group(0)) if it else None
                    href = h.group(1) if h else None
            if href and "://" not in href:
                full = os.path.normpath(os.path.join(os.path.dirname(opf), href)).replace("\\", "/")
                if full in nset and z.getinfo(full).file_size < (20 << 20):
                    return z.read(full)
        cand = [n for n in names if re.search(r"cover.*\.(jpe?g|png)$", n, re.I)]
        if cand and z.getinfo(cand[0]).file_size < (20 << 20):
            return z.read(cand[0])
    return None


def office_has_external_refs(path: str) -> bool:
    """True when an OOXML/ODF package links anything outside itself (TargetMode="External", xlink:href URLs):
    Quick Look is then not used, so a thumbnail can never fetch it."""
    try:
        with open_zip(path) as z:
            for zi in z.infolist():
                n = zi.filename
                if zi.file_size > (8 << 20):
                    continue
                if n.endswith(".rels") or n in ("content.xml", "styles.xml"):
                    data = z.read(zi)
                    if b'TargetMode="External"' in data or re.search(rb'(?:href|Target)="(?:https?|ftp|file|smb)://', data):
                        return True
    except Exception:
        return True
    return False


_SVG_DROP = re.compile(r"<(script|foreignObject|iframe|object|embed|audio|video)\b.*?</\1\s*>|"
                       r"<(script|foreignObject|iframe|object|embed|audio|video)\b[^>]*/>", re.S | re.I)
_SVG_HREF = re.compile(r"""\s(?:xlink:)?(?:href|src)\s*=\s*(["'])(?!\s*#|\s*data:image/)(.*?)\1""", re.S | re.I)
_SVG_URL = re.compile(r"""url\(\s*(['"]?)(?!\s*#)[^)]*\1\s*\)""", re.I)
_SVG_IMPORT = re.compile(r"@import[^;]*;?", re.I)


def sanitize_svg(svg: str) -> str:
    """Remove everything in an SVG that could load another resource (external href/src, url(...) other than
    fragment references, @import, scripts, foreignObject)."""
    s = _SVG_DROP.sub("", svg)
    s = _SVG_HREF.sub("", s)
    s = _SVG_URL.sub("none", s)
    s = _SVG_IMPORT.sub("", s)
    return s


def svg_thumb(path: str, max_side: int, limit: int = 16 << 20) -> Optional[bytes]:
    from sift import paths
    from sift.formats.detect import decode_text
    with fsutil.open_file(path) as fh:
        raw = fh.read(limit + 1)
    if len(raw) > limit:
        return None
    if raw[:2] == b"\x1f\x8b":               # .svgz
        import gzip
        with gzip.GzipFile(fileobj=io.BytesIO(raw)) as g:
            raw = g.read(limit + 1)
        if len(raw) > limit:
            return None
    clean = sanitize_svg(decode_text(raw)[0])
    # the sanitized copy lives in Sift's private tmp dir only for the Quick Look call (removed on close)
    with tempfile.NamedTemporaryFile(prefix="svg-", suffix=".svg", dir=str(paths.tmp_dir())) as tf:
        tf.write(clean.encode("utf-8"))
        tf.flush()
        return ql_thumb(tf.name, max_side)


def ql_thumb(path: str, max_side: int, timeout: float = QL_TIMEOUT) -> Optional[bytes]:
    """Quick Look thumbnail through QLThumbnailGenerator (PyObjC), real content only (no generic icons).
    Lifted from docs/spikes/formats/sift_thumbs_ql.py; PNG bytes in memory instead of a temp file."""
    if sys.platform == "win32":
        from sift.win import preview
        png = preview.picture(path, max_side)
        return _encode_bytes(png, max_side) if png else None
    try:
        import Quartz
        from Foundation import NSURL, NSMutableData
        from QuickLookThumbnailing import (QLThumbnailGenerationRequest,
                                           QLThumbnailGenerationRequestRepresentationTypeThumbnail,
                                           QLThumbnailGenerator)
    except Exception:
        return None
    url = NSURL.fileURLWithPath_(os.path.abspath(path))
    req = QLThumbnailGenerationRequest.alloc().initWithFileAtURL_size_scale_representationTypes_(
        url, Quartz.CGSizeMake(max_side, max_side), 1.0, QLThumbnailGenerationRequestRepresentationTypeThumbnail)
    done = threading.Event()
    result: dict[str, Any] = {}

    def handler(rep, error):
        try:
            if rep is not None:
                data = NSMutableData.data()
                dest = Quartz.CGImageDestinationCreateWithData(data, "public.png", 1, None)
                if dest is not None:
                    Quartz.CGImageDestinationAddImage(dest, rep.CGImage(), None)
                    if Quartz.CGImageDestinationFinalize(dest):
                        result["png"] = bytes(data)
        finally:
            done.set()

    gen = QLThumbnailGenerator.sharedGenerator()
    gen.generateBestRepresentationForRequest_completionHandler_(req, handler)
    if not done.wait(timeout):
        gen.cancelRequest_(req)
        return None
    png = result.get("png")
    if not png:
        return None
    return _encode_bytes(png, max_side)


# ------------------------------------------------------------------------------------------------- thumbnails
def thumbnail(path: str, kind: str, ext: str, mime: Optional[str], max_side: int,
              duration: Optional[float] = None) -> Optional[bytes]:
    is_dir = os.path.isdir(path) and not os.path.islink(path)
    svg = ext in ("svg", "svgz") or mime == "image/svg+xml"
    try:
        if kind == "image" and svg:
            return svg_thumb(path, max_side)
        if kind == "image" and not is_dir:
            try:
                return thumb_image(path, max_side)
            except SiftError:
                raise
            except TooLarge:
                return None                            # Quick Look would have to decode it as well
            except Exception:
                pass                                   # RAW / PSD / exotic -> Quick Look below
        elif (kind == "pdf" or mime == "application/pdf") and not is_dir:
            try:
                return pdf_page(path, 1, max_side=max_side)
            except SiftError:
                raise
            except Exception:
                pass
        elif kind == "video":
            return video_poster(path, max_side, duration)
        elif kind == "audio":
            cover = media_meta.audio_cover(path)
            return _encode_bytes(cover, max_side) if cover else None
        elif ext in ("pages", "numbers", "key"):
            from sift.formats import iwork
            prev = iwork.preview(path)
            if prev:
                return _encode_bytes(prev, max_side)
        elif ext == "epub" and not is_dir:
            data = epub_cover(path)
            return _encode_bytes(data, max_side) if data else None
    except SiftError:
        raise
    except Exception:
        pass
    if kind in QL_KINDS and ext not in _NO_QL_EXTS and not svg:
        office = ext in _OFFICE_ZIP_EXTS and not is_dir
        if not (office and office_has_external_refs(path)):
            from sift.formats.safeio import check_path
            check_path(path)
            out = ql_thumb(path, max_side)
            if out:
                return out
    if ext in ("docx", "xlsx", "pptx", "docm", "xlsm", "pptm") and not is_dir:
        # last resort only: authoring tools often leave the template's blank thumbnail here
        try:
            data = _zip_member(path, ("docProps/thumbnail.jpeg", "docProps/thumbnail.jpg", "docProps/thumbnail.png"))
            if data:
                return _encode_bytes(data, max_side)
        except SiftError:
            raise
        except Exception:
            pass
    return None


def render(path: str, file_row: Any, variant: str) -> Optional[tuple[str, bytes]]:
    """-> ('image/webp', bytes) or None when this file has no such rendering. Raises SiftError(E_DATALESS/E_IO)
    for unreadable files and ValueError for a malformed variant."""
    if int(_get(file_row, "sensitivity", 0) or 0) != 0:
        return None
    if (_get(file_row, "status", "ok") or "ok") not in ("ok",):
        return None
    kind = _get(file_row, "kind", "other") or "other"
    ext = (_get(file_row, "ext", "") or "").lower()
    mime = _get(file_row, "mime")
    path = path or _get(file_row, "abspath") or _get(file_row, "path")
    what, a, b = parse_variant(variant)
    if what == "s":
        data = thumbnail(path, kind, ext, mime, a, _get(file_row, "duration"))
    elif what == "f":
        if kind != "video":
            return None
        data = video_frame(path, a / 1000.0, FRAME_MAX)
    else:
        if not (kind == "pdf" or mime == "application/pdf" or ext in ("pdf", "ai")):
            return None
        data = pdf_page(path, a, width=b)
    return (MIME, data) if data else None


__all__ = ["render", "parse_variant", "thumbnail", "pdf_page", "video_frame", "video_poster", "poster_times",
           "frame_is_blank", "thumb_image", "ql_thumb",
           "svg_thumb", "sanitize_svg", "epub_cover", "office_has_external_refs", "THUMB_SIZES", "MIME"]
