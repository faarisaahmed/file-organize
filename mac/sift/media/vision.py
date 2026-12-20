"""On-device OCR and image labels through Apple Vision (pyobjc). Owner: P04 (docs/SPEC.md §7.1, §7.3).

Lifted from docs/spikes/ocr/vision_ocr.py (tiling, small-text boost, merge, language correction rule) and
docs/spikes/video/vision_ocr.py (leak-free VNSequenceRequestHandler per thread, raw-pixel CGImages, text
detection, 2x2 tile fallback). Runs only inside the vision/video lane worker processes (spawn context; never
fork after this module is imported).

Public API (all synchronous, local, read-only on the file):
    load_image(path)                       -> Image (decoded CGImage + upright size + EXIF props)
    ocr(image, languages=..., ...)         -> {"text", "lines": [{"text","box","conf"}], "width","height","tiles","upscaled"}
    ocr_file(path, ...)                    -> same, decoding the file first
    classify(image | path, min_conf, max)  -> [{"label", "confidence"}]   (Vision taxonomy identifiers)
    cgimage_from_raw(buf, w, h, channels)  -> CGImage from raw gray8/rgb24/rgbx32 pixels (no encode)
    ocr_raw(buf, w, h, channels, ...)      -> [{"text","box","conf"}]   one video frame
    detect_text_boxes(buf, w, h, channels) -> [(x, y, w, h)]           cheap text DETECTION gate
    ocr_tiled(frame, nx, ny, ...)          -> [{"text","box","conf"}]   numpy frame as overlapping tiles
    supported_languages() / pick_languages(wanted)

Conventions (see the spike FINDINGS):
  * box = [x, y, w, h] normalised 0..1, origin TOP-LEFT, EXIF orientation applied (Vision reports bottom-left).
  * conf is Vision's own value (accurate level: only 0.3 / 0.5 / 1.0); never filtered on.
  * Every Vision call goes through ONE VNSequenceRequestHandler per thread: a fresh VNImageRequestHandler per
    call keeps a decoded copy of every image alive until the thread exits (video spike pitfall 0, 2 GB after a
    10 min video). Requests and language lists are native NSArray/NSString and handler options are never a
    Python dict (ocr spike pitfall 4: SIGTRAP at interpreter exit).
  * User files are opened with sift.fsutil.open_regular (O_NOFOLLOW, regular, not dataless) and handed to
    ImageIO as bytes, so a symlink swapped in after the check can never be followed.
"""
from __future__ import annotations

import os
import threading
from difflib import SequenceMatcher
from typing import Any, Optional, Sequence

import objc  # type: ignore
import Quartz  # type: ignore
import Vision  # type: ignore
from Foundation import NSData, NSMutableArray, NSMutableDictionary, NSNumber, NSString  # type: ignore

from sift import fsutil

__all__ = ["VisionError", "Image", "load_image", "load_image_bytes", "ocr", "ocr_file", "classify",
           "cgimage_from_raw", "ocr_raw", "detect_text_boxes", "ocr_tiled", "supported_languages",
           "pick_languages", "is_camera_photo", "TEXT_LABELS"]

# A 100 MP scan is 400 MB as RGBA: images above this are downsampled while decoding (tiling still reads them).
DEFAULT_MAX_PIXELS = 50_000_000
MAX_FILE_BYTES = 512 * 1024 * 1024
# Vision's accurate model downsizes internally: 11-13 px glyphs vanish above ~1800 px long side (ocr spike
# results/large_images.json), so larger screen-like images are OCRed in overlapping tiles of ~1600 px.
TILE_TRIGGER_PX = 1800
TILE_TARGET_PX = 1600
TILE_MIN_OVERLAP_PX = 64
MAX_TILES = 48
# Small-text boost: median line height < 20 px -> one more pass on a 2x copy (recall 0.85-0.93 -> 0.95-0.98).
SMALL_TEXT_PX = 20
UPSCALE_FACTOR = 2
UPSCALE_MAX_PIXELS = 24_000_000
# Classifier labels meaning "mostly text": a camera photo with one of these is tiled too.
TEXT_LABELS = frozenset({
    "document", "printed_page", "screenshot", "receipt", "handwriting", "newspaper", "magazine", "book",
    "whiteboard", "chalkboard", "flipchart", "sticky_note", "diagram", "chart", "map", "calendar", "ticket",
    "checkbook", "envelope",
})
_LATIN_LANGS = {"en", "fr", "it", "de", "es", "pt"}


class VisionError(RuntimeError):
    """The image could not be read or Vision refused it (not an image, < 3x3 px, decode failure)."""


# ----------------------------------------------------------------------------------------- handler + natives
_TLS = threading.local()
_GRAY = Quartz.CGColorSpaceCreateDeviceGray()
_RGB = Quartz.CGColorSpaceCreateDeviceRGB()


def _handler():
    """One VNSequenceRequestHandler per thread (not documented as thread-safe; leak-free, see module doc)."""
    h = getattr(_TLS, "h", None)
    if h is None:
        h = _TLS.h = Vision.VNSequenceRequestHandler.alloc().init()
    return h


def _native_array(items: Sequence[Any]):
    arr = NSMutableArray.alloc().init()
    for it in items:
        arr.addObject_(NSString.alloc().initWithString_(it) if isinstance(it, str) else it)
    return arr


def _perform(cgimage, orientation: int, requests: list) -> None:
    if not requests:
        return
    ok, err = _handler().performRequests_onCGImage_orientation_error_(
        _native_array(requests), cgimage, int(orientation or 1), None)
    if not ok:
        raise VisionError(str(err.localizedDescription()) if err is not None else "Vision request failed")


# ----------------------------------------------------------------------------------------- image loading
class Image:
    """A decoded image ready for Vision: CGImage, EXIF orientation to apply, UPRIGHT size, ImageIO props."""

    __slots__ = ("cg", "orientation", "width", "height", "props", "frames")

    def __init__(self, cg, orientation: int, width: int, height: int, props: dict, frames: int = 1) -> None:
        self.cg, self.orientation, self.width, self.height = cg, orientation, width, height
        self.props, self.frames = props, frames

    @property
    def camera(self) -> bool:
        return is_camera_photo(self.props)


def is_camera_photo(props: Any) -> bool:
    """True when EXIF says a camera made this (vs screenshot / scan / export)."""
    props = props or {}
    tiff = props.get("{TIFF}") or {}
    exif = props.get("{Exif}") or {}
    return bool(tiff.get("Make") or tiff.get("Model") or exif.get("LensModel") or exif.get("ExposureTime")
                or exif.get("FNumber"))


def _read_user_file(path: str) -> bytes:
    fd = fsutil.open_regular(path)
    try:
        size = os.fstat(fd).st_size
        if size > MAX_FILE_BYTES:
            raise VisionError("image file too large")
        chunks, left = [], size
        while left > 0:
            b = os.read(fd, min(left, 1 << 22))
            if not b:
                break
            chunks.append(b)
            left -= len(b)
        return b"".join(chunks)
    finally:
        os.close(fd)


def load_image_bytes(data: bytes, max_pixels: Optional[int] = DEFAULT_MAX_PIXELS,
                     max_side: Optional[int] = None) -> Image:
    """Decode with ImageIO (JPEG/PNG/HEIC/TIFF/GIF/WebP/BMP/RAW/PSD...). Normal case: no resampling and the EXIF
    orientation is passed on to Vision. Oversized (or max_side): ImageIO downsamples while decoding and bakes the
    rotation in (orientation becomes 1). Width/height are always the upright size Vision sees."""
    if not data:
        raise VisionError("empty file")
    with objc.autorelease_pool():
        src = Quartz.CGImageSourceCreateWithData(NSData.dataWithBytes_length_(data, len(data)), None)
        if src is None or Quartz.CGImageSourceGetCount(src) < 1:
            raise VisionError("not a readable image")
        props = Quartz.CGImageSourceCopyPropertiesAtIndex(src, 0, None) or {}
        pw = int(props.get(Quartz.kCGImagePropertyPixelWidth, 0) or 0)
        ph = int(props.get(Quartz.kCGImagePropertyPixelHeight, 0) or 0)
        if pw < 1 or ph < 1:
            raise VisionError("cannot read image size")
        orientation = int(props.get(Quartz.kCGImagePropertyOrientation, 1) or 1)
        limit = max(pw, ph)
        if max_pixels and pw * ph > max_pixels:
            limit = int(limit * (max_pixels / (pw * ph)) ** 0.5)
        if max_side:
            limit = min(limit, int(max_side))
        if limit < max(pw, ph):
            opts = NSMutableDictionary.alloc().init()
            opts.setObject_forKey_(True, Quartz.kCGImageSourceCreateThumbnailFromImageAlways)
            opts.setObject_forKey_(True, Quartz.kCGImageSourceCreateThumbnailWithTransform)
            opts.setObject_forKey_(NSNumber.numberWithInt_(max(1, limit)), Quartz.kCGImageSourceThumbnailMaxPixelSize)
            img = Quartz.CGImageSourceCreateThumbnailAtIndex(src, 0, opts)
            orientation = 1
        else:
            img = Quartz.CGImageSourceCreateImageAtIndex(src, 0, None)
        if img is None:
            raise VisionError("cannot decode image")
        w, h = int(Quartz.CGImageGetWidth(img)), int(Quartz.CGImageGetHeight(img))
        if orientation >= 5:                      # EXIF 5..8 are the 90-degree rotations
            w, h = h, w
        if w < 3 or h < 3:
            raise VisionError("image is too small")
        plain = _plain(props)
        return Image(img, orientation, w, h, plain, int(Quartz.CGImageSourceGetCount(src)))


def _plain(props: Any) -> dict:
    """The two EXIF dictionaries we read, as plain Python (the NSDictionary must not outlive the pool)."""
    out: dict = {}
    for k in ("{TIFF}", "{Exif}"):
        d = props.get(k) if props else None
        if d:
            out[k] = {str(kk): (str(vv) if not isinstance(vv, (int, float)) else vv) for kk, vv in dict(d).items()
                      if str(kk) in ("Make", "Model", "LensModel", "ExposureTime", "FNumber")}
    return out


def load_image(path: str, max_pixels: Optional[int] = DEFAULT_MAX_PIXELS, max_side: Optional[int] = None) -> Image:
    return load_image_bytes(_read_user_file(path), max_pixels, max_side)


# ----------------------------------------------------------------------------------------- requests + results
def _text_request(languages: Optional[Sequence[str]], correction: bool, roi=None):
    req = Vision.VNRecognizeTextRequest.alloc().init()
    req.setRecognitionLevel_(Vision.VNRequestTextRecognitionLevelAccurate)
    req.setUsesLanguageCorrection_(bool(correction))
    if languages:
        req.setRecognitionLanguages_(_native_array(list(languages)))
    if roi is not None:
        req.setRegionOfInterest_(Quartz.CGRectMake(*roi))
    return req


def _text_results(req, roi=None) -> list[dict]:
    """roi = (x, y, w, h) normalised bottom-left as given to the request; boxes are relative to it."""
    lines = []
    for obs in req.results() or []:
        cands = obs.topCandidates_(1)
        if not cands:
            continue
        cand = cands[0]
        r = obs.boundingBox()
        x, y, w, h = r.origin.x, r.origin.y, r.size.width, r.size.height
        if roi is not None:
            x, y, w, h = roi[0] + x * roi[2], roi[1] + y * roi[3], w * roi[2], h * roi[3]
        text = str(cand.string())
        if not text.strip():
            continue
        lines.append({"text": text, "box": [round(x, 5), round(1.0 - y - h, 5), round(w, 5), round(h, 5)],
                      "conf": round(float(cand.confidence()), 3)})
    return lines


def _reading_order(lines: list[dict]) -> list[dict]:
    """Top-to-bottom, then left-to-right for boxes on the same visual row."""
    rows: list[list[dict]] = []
    for ln in sorted(lines, key=lambda l: l["box"][1] + l["box"][3] / 2):
        cy, h = ln["box"][1] + ln["box"][3] / 2, ln["box"][3]
        if rows:
            p = rows[-1][-1]
            pcy, ph_ = p["box"][1] + p["box"][3] / 2, p["box"][3]
            if abs(cy - pcy) < 0.5 * min(h, ph_):
                rows[-1].append(ln)
                continue
        rows.append([ln])
    return [ln for row in rows for ln in sorted(row, key=lambda l: l["box"][0])]


def _tile_rois(w: int, h: int) -> list[tuple[float, float, float, float]]:
    """Overlapping tiles as normalised bottom-left-origin ROIs; [] = no tiling needed."""
    def cuts(n_px: int, target: float) -> list[tuple[float, float]]:
        if n_px <= TILE_TRIGGER_PX:
            return [(0.0, 1.0)]
        n = -(-n_px // int(target))
        step = n_px / n
        ov = max(TILE_MIN_OVERLAP_PX, 0.06 * step)
        return [(max(0.0, (i * step - ov) / n_px), min(1.0, ((i + 1) * step + ov) / n_px)) for i in range(n)]

    target = float(TILE_TARGET_PX)
    while True:
        xs, ys = cuts(w, target), cuts(h, target)
        if len(xs) * len(ys) <= MAX_TILES:
            break
        target *= 1.25
    if len(xs) * len(ys) == 1:
        return []
    return [(x0, y0, x1 - x0, y1 - y0) for (y0, y1) in ys for (x0, x1) in xs]


def _inter(a, b) -> float:
    w = min(a[0] + a[2], b[0] + b[2]) - max(a[0], b[0])
    h = min(a[1] + a[3], b[1] + b[3]) - max(a[1], b[1])
    return w * h if w > 0 and h > 0 else 0.0


def _squash(t: str) -> str:
    return "".join(t.lower().split())


def _fragment_of(small: str, big: str) -> bool:
    """`small` looks like (part of) the same text as `big`: >= 60 % of its characters form one common run."""
    s, b = _squash(small), _squash(big)
    if not s or s in b:
        return True
    m = SequenceMatcher(None, s, b, autojunk=False).find_longest_match(0, len(s), 0, len(b))
    return m.size >= 0.6 * len(s)


def _merge_tiled(full: list[dict], tiled: list[dict], w: int, h: int) -> list[dict]:
    """Whole-image pass + tile passes, recall first (ocr spike): large text trusts the whole-image read, small
    text trusts the tiles; a line is dropped only when a kept line covers the same place and the same text."""
    def area(l: dict) -> float:
        return l["box"][2] * l["box"][3]
    tile_kept: list[dict] = []
    for ln in sorted(tiled, key=lambda l: (-area(l), -l["conf"])):
        if any(_inter(ln["box"], k["box"]) > 0.5 * area(ln) and _fragment_of(ln["text"], k["text"])
               for k in tile_kept):
            continue
        tile_kept.append(ln)
    full_kept: list[dict] = []
    long_side = max(w, h)
    for f in full:
        fa = area(f) or 1e-12
        if f["box"][3] * h >= 0.012 * long_side:
            survivors, keep_f = [], True
            for k in tile_kept:
                i = _inter(f["box"], k["box"])
                union = fa + area(k) - i
                if i > 0.6 * union and _fragment_of(k["text"], f["text"]):
                    if len(_squash(k["text"])) >= len(_squash(f["text"])) and k["conf"] >= f["conf"]:
                        keep_f = False
                        survivors.append(k)
                elif i > 0.7 * area(k) and _fragment_of(k["text"], f["text"]):
                    pass
                else:
                    survivors.append(k)
            tile_kept = survivors
            if keep_f:
                full_kept.append(f)
        elif sum(_inter(f["box"], k["box"]) for k in tile_kept) <= 0.5 * fa:
            full_kept.append(f)
    # a tile read that joins several whole-image lines of large text ("Espresso" + "2.50" -> "Espresso 2.50")
    # repeats them: keep the whole-image lines
    out_tiles = []
    for k in tile_kept:
        inside = [f for f in full_kept if f["box"][3] * h >= 0.012 * long_side
                  and _inter(f["box"], k["box"]) > 0.7 * (area(f) or 1e-12) and _fragment_of(f["text"], k["text"])]
        if len(inside) >= 2 and sum(len(_squash(f["text"])) for f in inside) >= 0.8 * len(_squash(k["text"])):
            continue
        out_tiles.append(k)
    return out_tiles + full_kept


def _upscaled(cgimage, factor: int):
    w, h = Quartz.CGImageGetWidth(cgimage) * factor, Quartz.CGImageGetHeight(cgimage) * factor
    ctx = Quartz.CGBitmapContextCreate(None, w, h, 8, 0, _RGB, Quartz.kCGImageAlphaNoneSkipLast)
    if ctx is None:
        return None
    Quartz.CGContextSetInterpolationQuality(ctx, Quartz.kCGInterpolationHigh)
    Quartz.CGContextDrawImage(ctx, Quartz.CGRectMake(0, 0, w, h), cgimage)
    return Quartz.CGBitmapContextCreateImage(ctx)


def _text_is_small(lines: list[dict], w: int, h: int) -> bool:
    hs = sorted(l["box"][3] * h for l in lines if l["box"][2] * w > l["box"][3] * h)
    return len(hs) >= 3 and hs[len(hs) // 2] < SMALL_TEXT_PX


def _pass(cg, orientation: int, w: int, h: int, languages, correction: bool, tile: bool) -> tuple[list[dict], int]:
    full = _text_request(languages, correction)
    tiles = [(_text_request(languages, correction, roi), roi) for roi in _tile_rois(w, h)] if tile else []
    _perform(cg, orientation, [full] + [r for r, _ in tiles])
    lines = _text_results(full)
    if tiles:
        lines = _merge_tiled(lines, [l for r, roi in tiles for l in _text_results(r, roi)], w, h)
    return _reading_order(lines), len(tiles)


def ocr(image: Image, *, languages: Optional[Sequence[str]] = None, correction: bool | str = "auto",
        tiling: str = "auto", small_text_boost: bool = True, texty: bool = False) -> dict:
    """Recognise text (accurate level). correction "auto" = on for camera photos only (correction turns
    `json.load` into `ison. load` in screenshots). tiling "auto" tiles non-camera images (and camera photos with
    `texty=True`, i.e. the classifier called them a document) whose long side exceeds 1800 px."""
    with objc.autorelease_pool():
        cam = image.camera
        lc = cam if correction == "auto" else bool(correction)
        tile = tiling == "always" or (tiling == "auto" and (texty or not cam))
        lines, n_tiles = _pass(image.cg, image.orientation, image.width, image.height, languages, lc, tile)
        upscaled = False
        if small_text_boost and _text_is_small(lines, image.width, image.height) \
                and image.width * image.height * UPSCALE_FACTOR ** 2 <= UPSCALE_MAX_PIXELS:
            big = _upscaled(image.cg, UPSCALE_FACTOR)
            if big is not None:
                bw, bh = image.width * UPSCALE_FACTOR, image.height * UPSCALE_FACTOR
                better, bt = _pass(big, image.orientation, bw, bh, languages, lc, tile)
                if sum(len(l["text"]) for l in better) >= 0.9 * sum(len(l["text"]) for l in lines):
                    lines, n_tiles, upscaled = better, bt, True
        return {"text": "\n".join(l["text"] for l in lines), "lines": lines, "width": image.width,
                "height": image.height, "tiles": n_tiles, "upscaled": upscaled}


def ocr_file(path: str, **kw: Any) -> dict:
    return ocr(load_image(path), **kw)


def classify(image: "Image | str", min_conf: float = 0.3, max_labels: int = 15) -> list[dict]:
    """Vision scene/object labels (1303-label taxonomy on macOS 13; independent scores incl. hierarchy parents).
    The classifier looks at a small copy, so files are decoded at <= 1024 px."""
    with objc.autorelease_pool():
        img = load_image(image, max_side=1024) if isinstance(image, str) else image
        req = Vision.VNClassifyImageRequest.alloc().init()
        _perform(img.cg, img.orientation, [req])
        out = [{"label": str(o.identifier()), "confidence": round(float(o.confidence()), 3)}
               for o in (req.results() or []) if float(o.confidence()) >= min_conf]
        out.sort(key=lambda d: (-d["confidence"], d["label"]))
        return out[:max_labels]


# ----------------------------------------------------------------------------------------- raw frames (video)
def cgimage_from_raw(buf: Any, width: int, height: int, channels: int):
    """Wrap raw pixel bytes (gray8 / rgb24 / rgbx32, row-major, no padding) in a CGImage (no PNG/JPEG encode)."""
    raw = buf if isinstance(buf, bytes) else bytes(buf)
    if len(raw) < width * height * channels:
        raise ValueError("buffer smaller than width*height*channels")
    data = NSData.dataWithBytes_length_(raw, width * height * channels)
    provider = Quartz.CGDataProviderCreateWithCFData(data)
    if channels == 1:
        cs, info = _GRAY, Quartz.kCGImageAlphaNone
    elif channels == 3:
        cs, info = _RGB, Quartz.kCGImageAlphaNone
    elif channels == 4:
        cs, info = _RGB, Quartz.kCGImageAlphaNoneSkipLast
    else:
        raise ValueError("channels must be 1, 3 or 4")
    return Quartz.CGImageCreate(width, height, 8, 8 * channels, width * channels, cs, info, provider, None, False,
                                Quartz.kCGRenderingIntentDefault)


def ocr_raw(buf: Any, width: int, height: int, channels: int = 3, *, languages: Optional[Sequence[str]] = None,
            correction: bool = False) -> list[dict]:
    """OCR one raw frame (one whole-frame accurate pass; language correction off by default for video)."""
    with objc.autorelease_pool():
        img = cgimage_from_raw(buf, width, height, channels)
        req = _text_request(languages, correction)
        _perform(img, 1, [req])
        out = _text_results(req)
        out.sort(key=lambda l: (round(l["box"][1], 2), l["box"][0]))
        return out


def detect_text_boxes(buf: Any, width: int, height: int, channels: int = 3) -> list[tuple]:
    """Text DETECTION only (VNDetectTextRectanglesRequest, ~10-20 ms): where text is, not what it says."""
    with objc.autorelease_pool():
        img = cgimage_from_raw(buf, width, height, channels)
        req = Vision.VNDetectTextRectanglesRequest.alloc().init()
        req.setReportCharacterBoxes_(False)
        _perform(img, 1, [req])
        out = []
        for o in req.results() or []:
            bb = o.boundingBox()
            out.append((bb.origin.x, 1.0 - bb.origin.y - bb.size.height, bb.size.width, bb.size.height))
        return out


def ocr_tiled(frame: Any, nx: int = 2, ny: int = 2, overlap: float = 0.08, **kw: Any) -> list[dict]:
    """OCR an HxWxC uint8 numpy frame as nx*ny overlapping tiles (Vision sometimes returns ZERO lines for a whole
    frame that plainly has text; tiling isolates the offending region). Overlap duplicates are dropped."""
    import numpy as np
    H, W = frame.shape[:2]
    ch = 1 if frame.ndim == 2 else frame.shape[2]
    out = []
    for j in range(ny):
        for i in range(nx):
            x0 = max(0, int(W * (i / nx - overlap / 2)))
            x1 = min(W, int(W * ((i + 1) / nx + overlap / 2)))
            y0 = max(0, int(H * (j / ny - overlap / 2)))
            y1 = min(H, int(H * ((j + 1) / ny + overlap / 2)))
            if x1 - x0 < 3 or y1 - y0 < 3:
                continue
            sub = np.ascontiguousarray(frame[y0:y1, x0:x1])
            for ln in ocr_raw(sub.tobytes(), x1 - x0, y1 - y0, ch, **kw):
                bx, by, bw, bh = ln["box"]
                ln["box"] = [round((x0 + bx * (x1 - x0)) / W, 5), round((y0 + by * (y1 - y0)) / H, 5),
                             round(bw * (x1 - x0) / W, 5), round(bh * (y1 - y0) / H, 5)]
                out.append(ln)

    def key(t: str) -> str:
        return "".join(c for c in t.lower() if c.isalnum())
    out.sort(key=lambda l: -len(key(l["text"])))
    kept: list[dict] = []
    for ln in out:
        k, (x, y, w, h) = key(ln["text"]), ln["box"]
        dup = False
        for m in kept:
            mx, my, mw, mh = m["box"]
            same_row = abs((y + h / 2) - (my + mh / 2)) < 0.6 * max(h, mh)
            if same_row and min(x + w, mx + mw) - max(x, mx) > 0 and k and k in key(m["text"]):
                dup = True
                break
        if not dup:
            kept.append(ln)
    kept.sort(key=lambda l: (round(l["box"][1], 2), l["box"][0]))
    return kept


# ----------------------------------------------------------------------------------------- languages
_SUPPORTED: Optional[list[str]] = None


def supported_languages() -> list[str]:
    """Accurate-level recognition languages of this macOS (14 on macOS 13.5)."""
    global _SUPPORTED
    if _SUPPORTED is None:
        with objc.autorelease_pool():
            req = Vision.VNRecognizeTextRequest.alloc().init()
            req.setRecognitionLevel_(Vision.VNRequestTextRecognitionLevelAccurate)
            langs, _err = req.supportedRecognitionLanguagesAndReturnError_(None)
            _SUPPORTED = [str(x) for x in (langs or [])]
    return list(_SUPPORTED)


def pick_languages(wanted: Optional[Sequence[str]]) -> list[str]:
    """Settings `reading.ocrLanguages` -> the languages Vision can read, in order, en-US always included. Order
    matters (the first picks the model; CJK lines are dropped unless that language comes first), and only the
    first two are used: a long list switches Vision to its slower multi-script model (video spike pitfall 3)."""
    sup = supported_languages()
    out: list[str] = []
    for tag in wanted or []:
        tag = str(tag)
        m = next((x for x in sup if x.lower() == tag.lower()), None) or \
            next((x for x in sup if x.split("-")[0].lower() == tag.split("-")[0].lower()), None)
        if m and m not in out:
            out.append(m)
    out = out[:2]
    if "en-US" not in out:
        out.append("en-US")
    return out


def latin_only(languages: Sequence[str]) -> bool:
    return bool(languages) and all(str(l).split("-")[0] in _LATIN_LANGS for l in languages)
