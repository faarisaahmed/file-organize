"""Thumbnails / previews for any file:  make_thumbnail(path, out_path, size=512) -> (ok, method)

Strategy (cheapest reliable source first; measured in experiments/exp_thumbs.py):
  image (jpeg/png/webp/gif/tiff/bmp/heic/avif) -> Pillow  (JPEG draft-mode decode, EXIF orientation applied)
  pdf                                          -> pypdfium2 render of page 1
  video                                        -> ffmpeg single frame (works for mkv/webm/ts that Quick Look cannot do)
  audio                                        -> embedded cover art (mutagen); none -> no thumbnail (UI shows an icon)
  iWork                                        -> preview.jpg stored inside the document
  docx/xlsx/pptx                               -> docProps/thumbnail.jpeg when the author app saved one
  epub                                         -> cover image named in the OPF
  everything else worth a picture              -> Quick Look (QLThumbnailGenerator via PyObjC, see sift_thumbs_ql.py)
  text / code / data / archives / binaries     -> no thumbnail: the UI should show a text snippet or a kind icon

Output is WebP (q80) by default: ~8-20 KB per 512 px thumbnail. Thumbnails live in the app's cache dir, never next to the files.
Never call `qlmanage -t` blindly: it hangs forever on types without a generator (measured).
"""
from __future__ import annotations

import io
import os
import re
import subprocess
import zipfile
from typing import Optional

from sift_detect import Detected, detect

FFMPEG = "/opt/homebrew/bin/ffmpeg"
QL_KINDS = {"document", "spreadsheet", "presentation", "font", "design", "ebook"}   # kinds worth asking Quick Look for


def _save(im, out_path: str, size: int) -> None:
    from PIL import Image, ImageOps
    im = ImageOps.exif_transpose(im)
    if im.mode not in ("RGB", "RGBA", "L"):
        im = im.convert("RGBA" if "A" in im.getbands() or im.mode == "P" else "RGB")
    im.thumbnail((size, size), Image.LANCZOS)
    ext = os.path.splitext(out_path)[1].lower()
    if ext in (".jpg", ".jpeg"):
        im.convert("RGB").save(out_path, "JPEG", quality=82, optimize=True)
    elif ext == ".png":
        im.save(out_path, "PNG", optimize=True)
    else:
        im.save(out_path, "WEBP", quality=80, method=4)


def thumb_image(path: str, out_path: str, size: int = 512) -> bool:
    from PIL import Image
    import sift_media
    sift_media._register_heif()
    Image.MAX_IMAGE_PIXELS = 400_000_000
    with Image.open(path) as im:
        # JPEG DCT-domain downscale (decode at 1/2, 1/4, 1/8). Image.thumbnail() also does this by itself; measured on a
        # realistic 24 MP photo: 72 ms CPU with draft vs 162 ms for full decode + resize (270 ms for a worst-case noisy 15 MB JPEG).
        im.draft("RGB", (size * 2, size * 2))
        if getattr(im, "n_frames", 1) > 1:
            im.seek(0)
        _save(im, out_path, size)
    return True


def thumb_bytes(data: bytes, out_path: str, size: int = 512) -> bool:
    from PIL import Image
    with Image.open(io.BytesIO(data)) as im:
        _save(im, out_path, size)
    return True


def thumb_pdf(path: str, out_path: str, size: int = 512) -> bool:
    import pypdfium2 as pdfium
    doc = pdfium.PdfDocument(path)
    try:
        page = doc[0]
        w, h = page.get_size()
        im = page.render(scale=size / max(w, h)).to_pil()
        page.close()
    finally:
        doc.close()
    _save(im, out_path, size)
    return True


def thumb_video(path: str, out_path: str, size: int = 512, timeout: float = 20.0, at_seconds: float = 1.0) -> bool:
    """One frame. `-ss` BEFORE `-i` = keyframe seek (fast even for long films). Falls back to the first frame for short clips."""
    for ss in (at_seconds, 0.0):
        p = subprocess.run([FFMPEG, "-v", "error", "-y", "-ss", str(ss), "-i", path, "-frames:v", "1",
                            "-vf", f"scale='min({size},iw)':-2", "-f", "image2pipe", "-vcodec", "mjpeg", "-q:v", "4", "-"],
                           capture_output=True, timeout=timeout)
        if p.returncode == 0 and len(p.stdout) > 100:
            return thumb_bytes(p.stdout, out_path, size)
    return False


def _zip_member_image(path: str, candidates) -> Optional[bytes]:
    with zipfile.ZipFile(path) as z:
        names = set(z.namelist())
        for c in candidates:
            if c in names and z.getinfo(c).file_size < 20 << 20:
                return z.read(c)
    return None


def _epub_cover(path: str) -> Optional[bytes]:
    with zipfile.ZipFile(path) as z:
        names = z.namelist()
        opf = next((n for n in names if n.endswith(".opf")), None)
        href = None
        if opf:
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
            if href:
                full = os.path.normpath(os.path.join(os.path.dirname(opf), href)).replace("\\", "/")
                if full in names:
                    return z.read(full)
        cand = [n for n in names if re.search(r"cover.*\.(jpe?g|png)$", n, re.I)]
        return z.read(cand[0]) if cand else None


def make_thumbnail(path: str, out_path: str, size: int = 512, det: Optional[Detected] = None, ql_timeout: float = 10.0) -> tuple[bool, Optional[str]]:
    """-> (ok, method). Never raises."""
    det = det or detect(path)
    try:
        if det.kind == "image" and det.mime != "image/svg+xml":
            try:
                return thumb_image(path, out_path, size), "pillow"
            except Exception:
                pass                                      # RAW / PSD / exotic -> Quick Look below
        elif det.kind == "pdf" or det.subtype == "pdf":
            try:
                return thumb_pdf(path, out_path, size), "pypdfium2"
            except Exception:
                pass
        elif det.kind == "video":
            if thumb_video(path, out_path, size):
                return True, "ffmpeg frame"
        elif det.kind == "audio":
            import sift_media
            cover = sift_media.audio_cover(path)
            if cover:
                return thumb_bytes(cover, out_path, size), "embedded cover"
            return False, None                            # Quick Look only returns a generic audio icon
        elif det.subtype == "iwork":
            import sift_iwork
            prev = sift_iwork.extract_iwork(path, max_member_bytes=0)["preview"] if os.path.isdir(path) else \
                _zip_member_image(path, ("preview.jpg", "QuickLook/Thumbnail.jpg", "QuickLook/Preview.jpg", "preview-web.jpg"))
            if prev:
                return thumb_bytes(prev, out_path, size), "embedded preview.jpg"
        elif det.subtype == "epub":
            data = _epub_cover(path)
            if data:
                return thumb_bytes(data, out_path, size), "epub cover"
            return False, None
    except Exception:
        pass
    if det.kind in QL_KINDS or det.kind == "image" or det.kind == "pdf":
        try:
            import sift_thumbs_ql
            tmp = out_path + ".ql.png"
            ok, kind, err = sift_thumbs_ql.ql_thumbnail(os.path.abspath(path), tmp, size, ql_timeout)
            if ok:
                try:
                    with open(tmp, "rb") as f:
                        thumb_bytes(f.read(), out_path, size)
                finally:
                    os.unlink(tmp)
                return True, "quicklook"
        except Exception:
            pass
    if det.subtype in ("docx", "xlsx", "pptx"):
        # LAST resort only: docProps/thumbnail.jpeg is whatever the authoring tool left there. Files written by
        # python-docx / python-pptx carry the *template's* thumbnail (measured: 426-byte blank image), so Quick Look goes first.
        try:
            data = _zip_member_image(path, ("docProps/thumbnail.jpeg", "docProps/thumbnail.jpg", "docProps/thumbnail.png"))
            if data:
                return thumb_bytes(data, out_path, size), "embedded docProps/thumbnail (may be stale)"
        except Exception:
            pass
    return False, None


if __name__ == "__main__":
    import sys, time
    out = sys.argv[1]
    os.makedirs(out, exist_ok=True)
    for p in sys.argv[2:]:
        t = time.perf_counter(); c = time.process_time()
        dst = os.path.join(out, os.path.basename(p.rstrip("/")) + ".webp")
        ok, how = make_thumbnail(p, dst)
        print(f"{os.path.basename(p):30} ok={ok!s:5} {str(how):28} {(time.process_time()-c)*1000:7.1f} ms cpu {(time.perf_counter()-t)*1000:7.1f} ms wall "
              f"{os.path.getsize(dst) if ok else 0:7} bytes")
