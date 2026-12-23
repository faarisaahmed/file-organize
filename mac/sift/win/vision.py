"""Twin of sift.media.vision (same functions and result shapes): text in pictures with PP-OCRv5 on ONNX Runtime, pictures decoded with Pillow.

Compared with Windows' own OCR (Windows.Media.Ocr) on the project's test pictures: docs/WINDOWS-APP.md §6. Everything runs in the
sandboxed reader; user files are opened by sift.fsutil and handed over as bytes.
"""
from __future__ import annotations

import io
import json
import re
import warnings
from typing import Any, Optional, Sequence

import numpy as np

from sift import fsutil
from sift.win import models, ppocr

__all__ = ["VisionError", "Image", "load_image", "load_image_bytes", "ocr", "ocr_file", "classify", "cgimage_from_raw", "ocr_raw",
           "detect_text_boxes", "ocr_tiled", "supported_languages", "pick_languages", "is_camera_photo", "TEXT_LABELS"]

DEFAULT_MAX_PIXELS = 50_000_000
MAX_FILE_BYTES = 512 * 1024 * 1024
RAW_EXTS = frozenset("cr2 cr3 nef arw dng raf orf rw2 pef srw nrw 3fr erf kdc mos mrw x3f".split())
SCREEN = {"pixels": 2560 * 1600, "long_max": 4096}      # screenshots and scans: small letters on a big picture
PHOTO = {"pixels": 1600 * 1600, "long_max": 2560}
FRAME = {"pixels": 1280 * 1280, "long_max": 1920}       # a video frame
PICTURES = (b"\xff\xd8\xff", b"\x89PNG\r\n\x1a\n", b"GIF8", b"II*\0", b"MM\0*")      # it is a picture: a damaged one
TEXT_LABELS = frozenset({
    "document", "printed_page", "screenshot", "receipt", "handwriting", "newspaper", "magazine", "book", "whiteboard",
    "chalkboard", "flipchart", "sticky_note", "diagram", "chart", "map", "calendar", "ticket", "checkbook", "envelope"})
_LATIN = ("en", "fr", "it", "de", "es", "pt", "nl", "sv", "da", "no", "fi", "pl", "cs", "sk", "hu", "ro", "tr", "hr", "sl", "et",
          "lv", "lt", "vi", "id", "ms", "ca", "ga", "cy", "is", "sq", "af", "eu", "gl")
_chars: Optional[list[str]] = None


class VisionError(RuntimeError):
    """The image could not be read (not an image, too small, damaged)."""


class Image:
    __slots__ = ("rgb", "width", "height", "props", "frames")

    def __init__(self, rgb: np.ndarray, frames: int, width: int, height: int, props: dict) -> None:
        self.rgb, self.frames, self.width, self.height, self.props = rgb, frames, width, height, props

    @property
    def camera(self) -> bool:
        return is_camera_photo(self.props)


def is_camera_photo(props: Any) -> bool:
    props = props or {}
    tiff, exif = props.get("{TIFF}") or {}, props.get("{Exif}") or {}
    return bool(tiff.get("Make") or tiff.get("Model") or exif.get("LensModel") or exif.get("ExposureTime") or exif.get("FNumber"))


def _props(im: Any) -> dict:
    try:
        ex = im.getexif()
        sub = ex.get_ifd(0x8769)
    except Exception:  # noqa: BLE001 - damaged EXIF
        return {}
    tiff = {k: str(ex[t]).strip("\0 ") for k, t in (("Make", 271), ("Model", 272)) if ex.get(t)}
    exif = {k: str(sub[t]) for k, t in (("ExposureTime", 33434), ("FNumber", 33437), ("LensModel", 42036)) if sub.get(t)}
    return {k: v for k, v in (("{TIFF}", tiff), ("{Exif}", exif)) if v}


def raw_preview(data: bytes) -> Optional[bytes]:
    """The largest JPEG inside a camera's raw file (every maker stores one for the camera's own screen)."""
    from PIL import Image as P
    best, area = None, 0
    for m in list(re.finditer(rb"\xff\xd8\xff[\xdb\xe0-\xef\xc4\xfe]", data))[:64]:
        try:
            with P.open(io.BytesIO(data[m.start():])) as im:
                if im.size[0] * im.size[1] > area:
                    best, area = m.start(), im.size[0] * im.size[1]
        except Exception:  # noqa: BLE001
            continue
    return data[best:] if best is not None and area >= 160 * 120 else None


def load_image_bytes(data: bytes, max_pixels: Optional[int] = DEFAULT_MAX_PIXELS, max_side: Optional[int] = None) -> Image:
    """Upright RGB pixels; transparent parts become white; a big picture is reduced while it is decoded."""
    from PIL import Image as P, ImageOps
    from sift.formats import media_meta
    if not data:
        raise VisionError("empty file")
    media_meta.register_heif()
    P.MAX_IMAGE_PIXELS = 400_000_000
    try:
        with warnings.catch_warnings():
            warnings.simplefilter("ignore")
            im = P.open(io.BytesIO(data))
    except P.DecompressionBombError:
        raise VisionError("image too large") from None
    except Exception:  # noqa: BLE001
        raise VisionError("cannot decode image" if data.startswith(PICTURES) else "not a readable image") from None
    with im:
        w, h = im.size
        if w < 3 or h < 3:
            raise VisionError("image is too small")
        props, frames = _props(im), int(getattr(im, "n_frames", 1) or 1)
        scale = 1.0
        if max_pixels and w * h > max_pixels:
            scale = (max_pixels / (w * h)) ** 0.5
        if max_side and max(w, h) * scale > max_side:
            scale = max_side / max(w, h)
        try:
            if scale < 1:
                im.draft("RGB", (max(1, int(w * scale)), max(1, int(h * scale))))
            im.load()
            out = im
            if im.mode in ("RGBA", "LA", "PA") or "transparency" in im.info:
                rgba = im.convert("RGBA")
                out = P.new("RGB", rgba.size, "white")
                out.paste(rgba, mask=rgba.getchannel("A"))
            elif im.mode.startswith("I;16") or im.mode in ("I", "F"):
                a = np.asarray(im, np.float32)
                top = 65535.0 if a.max() > 255 else 255.0
                out = P.fromarray((np.clip(a / top, 0, 1) * 255).astype(np.uint8)).convert("RGB")
            else:
                out = im.convert("RGB")
            if scale < 1:
                out.thumbnail((max(3, round(w * scale)), max(3, round(h * scale))), P.LANCZOS)
            if im.getexif().get(274, 1) != 1:
                ex = P.Exif()
                ex[274] = im.getexif()[274]
                out.info["exif"] = ex.tobytes()
                out._exif = None                                    # type: ignore[attr-defined]
                out = ImageOps.exif_transpose(out)
        except Exception:  # noqa: BLE001
            raise VisionError("cannot decode image") from None
        a = np.asarray(out)
        if min(a.shape[:2]) < 3:
            raise VisionError("image is too small")
        return Image(a, frames, a.shape[1], a.shape[0], props)


def load_image(path: str, max_pixels: Optional[int] = DEFAULT_MAX_PIXELS, max_side: Optional[int] = None) -> Image:
    with fsutil.open_file(path) as fh:
        data = fh.read(MAX_FILE_BYTES + 1)
    if len(data) > MAX_FILE_BYTES:
        raise VisionError("image file too large")
    if path.rsplit(".", 1)[-1].lower() in RAW_EXTS:
        data = raw_preview(data) or data
    return load_image_bytes(data, max_pixels, max_side)


# ------------------------------------------------------------------------------------------------ text
def _alphabet() -> list[str]:
    global _chars
    if _chars is None:
        d = models.folder(models.OCR)
        if d is None:
            raise FileNotFoundError("model ppocr-v5 is not installed")
        _chars = json.loads((d / "rec.chars.json").read_text("utf-8"))
    return _chars


def _resize(img: np.ndarray, w: int, h: int) -> np.ndarray:
    from PIL import Image as P
    if img.shape[1] == w and img.shape[0] == h:
        return img
    return np.asarray(P.fromarray(img).resize((w, h), P.BILINEAR))


def _read(rgb: np.ndarray, size: dict, tiled: bool = False) -> list[dict]:
    m = models.OCR
    return ppocr.read(rgb, models.run(m, "det.onnx"), models.run(m, "cls.onnx"), models.run(m, "rec.onnx"), _alphabet(), _resize,
                      tiled=tiled, **size)


def ocr(image: Image, *, languages: Optional[Sequence[str]] = None, correction: "bool | str" = "auto", tiling: str = "auto",
        small_text_boost: bool = True, texty: bool = False) -> dict:
    """`languages`, `correction`, `tiling` and `small_text_boost` belong to Apple's reader; one model reads all Latin scripts here."""
    size = PHOTO if image.camera and not texty else SCREEN
    rgb, n = image.rgb, image.width * image.height
    tiled = size is SCREEN and tiling != "never" and n > 1.25 * SCREEN["pixels"]      # small letters on a very large screenshot or scan
    if tiled and n > ppocr.TILED_MAX:
        f = (ppocr.TILED_MAX / n) ** 0.5
        rgb = _resize(rgb, int(image.width * f), int(image.height * f))
    lines = _read(rgb, size, tiled)
    return {"text": "\n".join(x["text"] for x in lines), "lines": lines, "width": image.width, "height": image.height,
            "tiles": len(ppocr.tiles(rgb.shape[1], rgb.shape[0])) if tiled else 0, "upscaled": False}


def ocr_file(path: str, **kw: Any) -> dict:
    return ocr(load_image(path), **kw)


def classify(image: "Image | str", min_conf: float = 0.3, max_labels: int = 15) -> list[dict]:
    """What a photo shows needs the photo model, which this version does not have: no labels."""
    return []


# ------------------------------------------------------------------------------------------------ raw frames (video)
def cgimage_from_raw(buf: Any, width: int, height: int, channels: int) -> np.ndarray:
    if channels not in (1, 3, 4):
        raise ValueError("channels must be 1, 3 or 4")
    a = np.frombuffer(buf, np.uint8, width * height * channels).reshape(height, width, channels)
    return np.repeat(a, 3, axis=2) if channels == 1 else a[:, :, :3]


def ocr_raw(buf: Any, width: int, height: int, channels: int = 3, *, languages: Optional[Sequence[str]] = None,
            correction: bool = False) -> list[dict]:
    return _read(cgimage_from_raw(buf, width, height, channels), FRAME)


def detect_text_boxes(buf: Any, width: int, height: int, channels: int = 3) -> list[tuple]:
    img = cgimage_from_raw(buf, width, height, channels)
    out = []
    for b in ppocr.detect(img, models.run(models.OCR, "det.onnx"), _resize, pixels=640 * 640, long_max=960):
        xs, ys = [p[0] / width for p in b["pts"]], [p[1] / height for p in b["pts"]]
        out.append((max(0.0, min(xs)), max(0.0, min(ys)), min(1.0, max(xs)) - max(0.0, min(xs)), min(1.0, max(ys)) - max(0.0, min(ys))))
    return out


def ocr_tiled(frame: Any, nx: int = 2, ny: int = 2, overlap: float = 0.08, **kw: Any) -> list[dict]:
    """Apple's reader sometimes misses a whole frame and is asked again in tiles; this one is asked once more at full size."""
    a = frame if frame.ndim == 3 else np.repeat(frame[:, :, None], 3, axis=2)
    return _read(np.ascontiguousarray(a[:, :, :3]), PHOTO)


# ------------------------------------------------------------------------------------------------ languages
def supported_languages() -> list[str]:
    return ["en-US", *(x for x in _LATIN if x != "en")]


def pick_languages(wanted: Optional[Sequence[str]]) -> list[str]:
    out = [str(t) for t in wanted or [] if str(t).split("-")[0].lower() in _LATIN][:2]
    return out if "en-US" in out else [*out, "en-US"]


def latin_only(languages: Sequence[str]) -> bool:
    return True
