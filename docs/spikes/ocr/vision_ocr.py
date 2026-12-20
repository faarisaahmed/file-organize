"""On-device OCR + image understanding through Apple's Vision framework (pyobjc).

Verified on macOS 13.5.2 / arm64 / Python 3.10.13 with
    pyobjc-core==12.2.2  pyobjc-framework-Cocoa==12.2.2
    pyobjc-framework-Quartz==12.2.2  pyobjc-framework-Vision==12.2.2
    (pyobjc-framework-CoreML==12.2.2 comes in as a dependency of Vision)

Public API (all synchronous, all local, no network, read-only on the file):

    ocr_image(path)        -> {"text", "lines": [{"text","bbox","confidence"}], "width","height","tiles","upscaled"}
    classify_image(path)   -> [{"label", "confidence"}]            (>= 0.3 by default)
    detect_barcodes(path)  -> [{"payload", "symbology", "bbox", "confidence"}]
    image_metadata(path)   -> {"format","width","height","orientation","taken_at","gps",...}
    analyze_image(path)    -> all of the above from ONE decode  <- the indexer should call this
    supported_ocr_languages(level) -> ["en-US", ...]

What ocr_image does beyond a bare VNRecognizeTextRequest (each step is there
because the bare request measurably failed without it - see FINDINGS.md):
  1. whole-image pass (accurate level);
  2. tiled passes via regionOfInterest when the image is large and screen-like,
     because Vision downsizes internally and small text vanishes above ~1800 px;
  3. one more pass on a 2x upscaled copy when the text found is tiny (< 20 px).

Conventions
  * bbox is [x, y, w, h], normalised 0..1, origin TOP-LEFT of the image as a
    human sees it (EXIF orientation already applied). Vision itself reports
    bottom-left origin; we flip it here once so nobody else has to.
  * confidence is Vision's own value; for the accurate level it only ever takes
    the values 0.3 / 0.5 / 1.0, so do not build fine thresholds on it.
  * Every call runs inside objc.autorelease_pool(), so it is safe to call from
    a long-running worker thread (stress_test.py: flat memory over 300 calls).
    The GIL is released while Vision works.
  * Never fork() a process that has imported this module (child aborts); use
    a thread, or a spawned child like ocr_worker.py.
  * Errors (unreadable / not an image / smaller than 3x3 px) raise VisionError;
    "no text found" is a normal empty result.
"""
from __future__ import annotations

import os
from difflib import SequenceMatcher
from typing import Any

import objc
import Quartz
import Vision
from Foundation import NSURL, NSMutableArray, NSMutableDictionary, NSNumber, NSString

__all__ = [
    "VisionError", "ocr_image", "classify_image", "detect_barcodes",
    "image_metadata", "analyze_image", "supported_ocr_languages",
]

# Memory guard: images with more pixels than this are downscaled while decoding
# (a 100 MP scan is 400 MB as RGBA). 12/24/48 MP photos and very tall
# screenshots stay at full resolution, which tiled OCR needs.
DEFAULT_MAX_PIXELS = 50_000_000

# Vision's accurate text model works on an internally downscaled copy of the
# image. Measured on macOS 13.5: 11-13 px glyphs are read reliably while the
# long side is <= ~1800 px, recall collapses to 25 % at 2700 px and to 0 at
# 3600 px (results/large_images.json). Larger screen-like images are therefore OCRed in
# overlapping tiles of about this size via VNRequest.regionOfInterest.
TILE_TRIGGER_PX = 1800
TILE_TARGET_PX = 1600
TILE_MIN_OVERLAP_PX = 64
MAX_TILES = 48

# Small-text boost. Measured (results/upscale.json): when glyphs are only 11-13 px
# high (non-Retina screenshots), OCRing a 2x upscaled copy lifts word recall from
# 0.85-0.93 to 0.95-0.98. So if the first pass finds lines whose median height is
# below SMALL_TEXT_PX, the image is OCRed once more at 2x (tiled when large).
SMALL_TEXT_PX = 20
UPSCALE_FACTOR = 2
UPSCALE_MAX_PIXELS = 24_000_000   # size AFTER upscaling; bounds time and RAM (4 bytes/px)

# Classifier labels that mean "this picture is mostly text": a CAMERA photo that
# gets one of these is tiled too (photo of a page / receipt / whiteboard).
TEXT_LABELS = frozenset({
    "document", "printed_page", "screenshot", "receipt", "handwriting", "newspaper",
    "magazine", "book", "whiteboard", "chalkboard", "flipchart", "sticky_note",
    "diagram", "chart", "map", "calendar", "ticket", "checkbook", "envelope",
})


class VisionError(RuntimeError):
    pass


# --------------------------------------------------------------------------- #
# image loading
# --------------------------------------------------------------------------- #
def _image_source(path: str):
    url = NSURL.fileURLWithPath_(os.fspath(path))
    src = Quartz.CGImageSourceCreateWithURL(url, None)
    if src is None or Quartz.CGImageSourceGetCount(src) < 1:
        raise VisionError(f"not a readable image: {path}")
    return src


def _load(path: str, max_pixels: int | None = DEFAULT_MAX_PIXELS, max_side: int | None = None):
    """Decode with ImageIO (JPEG/PNG/HEIC/TIFF/GIF/WebP/BMP/RAW/PSD ...).

    Returns (cgimage, exif_orientation, width, height, props); width/height are
    the UPRIGHT pixel size (EXIF rotation applied) of what Vision will see.
    Normal case: no resampling, the EXIF orientation is passed on to Vision.
    Oversized case: ImageIO downsamples during decode and bakes the rotation in.
    """
    src = _image_source(path)
    props = Quartz.CGImageSourceCopyPropertiesAtIndex(src, 0, None) or {}
    pw = int(props.get(Quartz.kCGImagePropertyPixelWidth, 0) or 0)
    ph = int(props.get(Quartz.kCGImagePropertyPixelHeight, 0) or 0)
    if pw < 1 or ph < 1:
        raise VisionError(f"cannot read image size: {path}")
    orientation = int(props.get(Quartz.kCGImagePropertyOrientation, 1) or 1)
    limit = max(pw, ph)
    if max_pixels and pw * ph > max_pixels:
        limit = int(limit * (max_pixels / (pw * ph)) ** 0.5)
    if max_side:
        limit = min(limit, max_side)
    if limit < max(pw, ph):
        # "thumbnail" just means "decode at this size"; FromImageAlways makes
        # ImageIO resample the real pixels, never an embedded preview.
        # Native NSDictionary/NSNumber on purpose (see _HANDLER_OPTIONS below).
        opts = NSMutableDictionary.alloc().init()
        opts.setObject_forKey_(True, Quartz.kCGImageSourceCreateThumbnailFromImageAlways)
        opts.setObject_forKey_(True, Quartz.kCGImageSourceCreateThumbnailWithTransform)  # bake EXIF rotation in
        opts.setObject_forKey_(NSNumber.numberWithInt_(limit), Quartz.kCGImageSourceThumbnailMaxPixelSize)
        img = Quartz.CGImageSourceCreateThumbnailAtIndex(src, 0, opts)
        orientation = 1
    else:
        img = Quartz.CGImageSourceCreateImageAtIndex(src, 0, None)
    if img is None:
        raise VisionError(f"cannot decode image: {path}")
    w, h = Quartz.CGImageGetWidth(img), Quartz.CGImageGetHeight(img)
    if orientation >= 5:  # EXIF 5..8 are the 90-degree rotations
        w, h = h, w
    return img, orientation, w, h, props


# IMPORTANT (measured crash, see FINDINGS.md): never hand Vision a Python dict /
# list / str that it may keep. pyobjc wraps those in proxy objects whose dealloc
# needs the GIL; Vision releases its image buffer on a GCD worker thread some
# time AFTER performRequests returns, and if that happens while the interpreter
# is shutting down the process dies with SIGTRAP (exit code 133, "pthread_exit()
# called from a thread not created by pthread_create()"). So: options=None, and
# containers are converted to real NSArray/NSString first. (Python int, float,
# str, list and dict all become OC_*Python* proxies; bool and NSString/NSNumber
# created through alloc/numberWith... are native.)
_HANDLER_OPTIONS = None


def _native_array(items):
    arr = NSMutableArray.alloc().init()
    for it in items:
        # NSString.alloc().initWithString_ yields a real NSString (not a str proxy)
        arr.addObject_(NSString.alloc().initWithString_(it) if isinstance(it, str) else it)
    return arr


def _handler(cgimage, orientation: int):
    return Vision.VNImageRequestHandler.alloc().initWithCGImage_orientation_options_(
        cgimage, orientation, _HANDLER_OPTIONS)


def _run(handler, requests) -> None:
    if not requests:
        return
    ok, err = handler.performRequests_error_(_native_array(requests), None)
    if not ok:
        raise VisionError(str(err.localizedDescription()) if err else "Vision request failed")


def _perform(cgimage, orientation: int, requests) -> None:
    _run(_handler(cgimage, orientation), requests)


def _is_camera_photo(props) -> bool:
    """True when EXIF says a camera made this (vs screenshot / scan / export)."""
    tiff = props.get("{TIFF}") or {}
    exif = props.get("{Exif}") or {}
    return bool(tiff.get("Make") or tiff.get("Model") or exif.get("LensModel")
                or exif.get("ExposureTime") or exif.get("FNumber"))


def _bbox(rect) -> list[float]:
    """Vision CGRect (normalised, origin bottom-left) -> [x, y, w, h] top-left."""
    x, y = rect.origin.x, rect.origin.y
    w, h = rect.size.width, rect.size.height
    return [round(x, 5), round(1.0 - y - h, 5), round(w, 5), round(h, 5)]


# --------------------------------------------------------------------------- #
# request builders + result converters (shared by the single-purpose functions
# and by analyze_image)
# --------------------------------------------------------------------------- #
def _text_request(level: str, languages, language_correction: bool, auto_language: bool):
    req = Vision.VNRecognizeTextRequest.alloc().init()
    req.setRecognitionLevel_(
        Vision.VNRequestTextRecognitionLevelFast if level == "fast"
        else Vision.VNRequestTextRecognitionLevelAccurate)
    req.setUsesLanguageCorrection_(bool(language_correction))
    if languages:
        req.setRecognitionLanguages_(_native_array(languages))
    # macOS 13+ only; guarded so the same code still imports on macOS 12.
    if auto_language and req.respondsToSelector_("setAutomaticallyDetectsLanguage:"):
        req.setAutomaticallyDetectsLanguage_(True)
    return req


def _text_results(req, min_confidence: float, roi=None) -> list[dict[str, Any]]:
    """roi = (x, y, w, h) normalised, bottom-left origin, as given to the request;
    Vision reports boxes relative to the ROI, so map them back to the full image."""
    lines = []
    for obs in req.results() or []:
        cands = obs.topCandidates_(1)
        if not cands:
            continue
        cand = cands[0]
        conf = float(cand.confidence())
        if conf < min_confidence:
            continue
        r = obs.boundingBox()
        x, y, w, h = r.origin.x, r.origin.y, r.size.width, r.size.height
        if roi is not None:
            x, y, w, h = roi[0] + x * roi[2], roi[1] + y * roi[3], w * roi[2], h * roi[3]
        lines.append({
            "text": str(cand.string()),
            "bbox": [round(x, 5), round(1.0 - y - h, 5), round(w, 5), round(h, 5)],  # top-left origin
            "confidence": round(conf, 3),
        })
    return lines


def _reading_order(lines: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """Top-to-bottom, then left-to-right for boxes on the same visual row."""
    rows: list[list[dict[str, Any]]] = []
    for l in sorted(lines, key=lambda l: l["bbox"][1] + l["bbox"][3] / 2):
        cy, h = l["bbox"][1] + l["bbox"][3] / 2, l["bbox"][3]
        if rows:
            p = rows[-1][-1]
            pcy, ph_ = p["bbox"][1] + p["bbox"][3] / 2, p["bbox"][3]
            if abs(cy - pcy) < 0.5 * min(h, ph_):
                rows[-1].append(l)
                continue
        rows.append([l])
    return [l for row in rows for l in sorted(row, key=lambda l: l["bbox"][0])]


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
        target *= 1.25  # absurdly large image: accept coarser tiles over unbounded work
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
    """True if `small` looks like (part of) the same text as `big`: at least 60 %
    of its characters form one common run. Catches 'n Saturday 8am' / 'FARI' /
    'Open §' style cut-offs of a line that another pass read completely."""
    s, b = _squash(small), _squash(big)
    if not s:
        return True
    if s in b:
        return True
    m = SequenceMatcher(None, s, b, autojunk=False).find_longest_match(0, len(s), 0, len(b))
    return m.size >= 0.6 * len(s)


def _merge_tiled(full: list[dict], tiled: list[dict], w: int, h: int) -> list[dict]:
    """Combine the whole-image pass with the tile passes.

    Recall first: a line is only dropped when another kept line covers the same
    place AND (most of) the same text.
      * small text  -> tiles are right, the whole-image pass is blind or garbage
      * large text  -> whole-image pass is right, tiles only see cut-off pieces
    "Large" = line box at least 1.2 % of the long side high, i.e. comfortably
    above the size where the whole-image pass starts failing (results/large_images.json).
    """
    area = lambda l: l["bbox"][2] * l["bbox"][3]  # noqa: E731
    # 1. tile lines: the overlap strips produce duplicates and cut-off fragments
    tile_kept: list[dict] = []
    for l in sorted(tiled, key=lambda l: (-area(l), -l["confidence"])):
        if any(_inter(l["bbox"], k["bbox"]) > 0.5 * area(l) and _fragment_of(l["text"], k["text"])
               for k in tile_kept):
            continue
        tile_kept.append(l)
    # 2. whole-image lines
    full_kept: list[dict] = []
    long_side = max(w, h)
    for f in full:
        fa = area(f) or 1e-12
        if f["bbox"][3] * h >= 0.012 * long_side:  # large text: trust the whole-image read
            survivors, keep_f = [], True
            for k in tile_kept:
                i = _inter(f["bbox"], k["bbox"])
                union = fa + area(k) - i
                if i > 0.6 * union and _fragment_of(k["text"], f["text"]):
                    # same line read twice: the tile only wins if it read at least as
                    # much text at least as confidently (otherwise it is a cut-off copy)
                    if len(_squash(k["text"])) >= len(_squash(f["text"])) and k["confidence"] >= f["confidence"]:
                        keep_f = False
                        survivors.append(k)
                elif i > 0.7 * area(k) and _fragment_of(k["text"], f["text"]):
                    pass  # cut-off piece of f -> drop
                else:
                    survivors.append(k)
            tile_kept = survivors
            if keep_f:
                full_kept.append(f)
        else:  # small text: only keep it where no tile found anything
            if sum(_inter(f["bbox"], k["bbox"]) for k in tile_kept) <= 0.5 * fa:
                full_kept.append(f)
    return tile_kept + full_kept


def _use_language_correction(setting, props) -> bool:
    return _is_camera_photo(props) if setting == "auto" else bool(setting)


def _tile_requests(w, h, level, languages, lc, auto_language):
    """One text request per tile, each restricted with regionOfInterest."""
    tiles = []
    if level == "fast":  # fast path is for previews; tiling it makes no sense
        return tiles
    for roi in _tile_rois(w, h):
        r = _text_request(level, languages, lc, auto_language)
        r.setRegionOfInterest_(Quartz.CGRectMake(*roi))
        tiles.append((r, roi))
    return tiles


def _ocr_collect(full, tiles, w, h, min_confidence) -> list[dict[str, Any]]:
    lines = _text_results(full, min_confidence)
    if tiles:
        tiled = [l for r, roi in tiles for l in _text_results(r, min_confidence, roi)]
        lines = _merge_tiled(lines, tiled, w, h)
    return _reading_order(lines)


def _upscaled(cgimage, factor: int):
    """High-quality resample with CoreGraphics (no PIL needed)."""
    w, h = Quartz.CGImageGetWidth(cgimage) * factor, Quartz.CGImageGetHeight(cgimage) * factor
    ctx = Quartz.CGBitmapContextCreate(None, w, h, 8, 0, Quartz.CGColorSpaceCreateDeviceRGB(),
                                       Quartz.kCGImageAlphaNoneSkipLast)
    if ctx is None:
        return None
    Quartz.CGContextSetInterpolationQuality(ctx, Quartz.kCGInterpolationHigh)
    Quartz.CGContextDrawImage(ctx, Quartz.CGRectMake(0, 0, w, h), cgimage)
    return Quartz.CGBitmapContextCreateImage(ctx)


def _text_is_small(lines, w: int, h: int) -> bool:
    """Median pixel height of the (roughly horizontal) lines found so far."""
    hs = sorted(l["bbox"][3] * h for l in lines if l["bbox"][2] * w > l["bbox"][3] * h)
    return len(hs) >= 3 and hs[len(hs) // 2] < SMALL_TEXT_PX


def _small_text_pass(img, orientation, w, h, lines, level, languages, lc, auto_language, min_confidence):
    """Second OCR pass on a 2x copy when the first pass saw small text.
    Returns (lines, n_tiles) or None when not applicable / not better."""
    if level == "fast" or not _text_is_small(lines, w, h):
        return None
    if w * h * UPSCALE_FACTOR ** 2 > UPSCALE_MAX_PIXELS:
        return None
    big = _upscaled(img, UPSCALE_FACTOR)
    if big is None:
        return None
    bw, bh = w * UPSCALE_FACTOR, h * UPSCALE_FACTOR
    full = _text_request(level, languages, lc, auto_language)
    tiles = _tile_requests(bw, bh, level, languages, lc, auto_language)
    _perform(big, orientation, [full] + [r for r, _ in tiles])
    better = _ocr_collect(full, tiles, bw, bh, min_confidence)  # boxes are normalised: no rescaling
    # keep the first pass if the upscaled one somehow read less
    if sum(len(l["text"]) for l in better) < 0.9 * sum(len(l["text"]) for l in lines):
        return None
    return better, len(tiles)


def _classify_results(req, min_confidence: float, max_labels: int) -> list[dict[str, Any]]:
    out = [
        {"label": str(o.identifier()), "confidence": round(float(o.confidence()), 3)}
        for o in (req.results() or [])
        if o.confidence() >= min_confidence
    ]
    out.sort(key=lambda d: -d["confidence"])
    return out[:max_labels]


def _barcode_results(req) -> list[dict[str, Any]]:
    out = []
    for o in req.results() or []:
        payload = o.payloadStringValue()
        out.append({
            "payload": str(payload) if payload is not None else None,
            "symbology": str(o.symbology()).replace("VNBarcodeSymbology", ""),
            "bbox": _bbox(o.boundingBox()),
            "confidence": round(float(o.confidence()), 3),
        })
    return out


# --------------------------------------------------------------------------- #
# public API
# --------------------------------------------------------------------------- #
def ocr_image(
    path: str,
    level: str = "accurate",
    languages: list[str] | None = None,
    language_correction: bool | str = "auto",
    auto_language: bool = False,
    min_confidence: float = 0.0,
    tiling: str = "auto",
    small_text_boost: bool = True,
    max_pixels: int | None = DEFAULT_MAX_PIXELS,
) -> dict[str, Any]:
    """Recognise text in an image file.

    level: "accurate" (neural; handles rotated / small / noisy text) or "fast"
        (2-5x faster, but misses rotated text and mangles small text - see FINDINGS).
    languages: BCP-47 list in priority order, e.g. ["en-US", "de-DE"]; None =
        Vision default (en-US: reads Latin scripts with accents and Cyrillic;
        Chinese/Japanese/Korean lines are silently DROPPED unless that language
        is listed FIRST). auto_language=True lets macOS 13+ pick (found Chinese
        and Korean in the spike, misread Japanese).
    language_correction: True / False / "auto". "auto" = on for camera photos,
        off for screenshots, scans and exports, where the dictionary "fixes"
        file names and code (json -> ison, .docx -> .doc).
    tiling: "auto" / "always" / "never". "auto" tiles non-camera images whose
        long side exceeds TILE_TRIGGER_PX so small text in big screenshots and
        long scrolling captures is not lost. (analyze_image additionally tiles
        camera photos that the classifier calls a document.)
    small_text_boost: re-OCR a 2x upscaled copy when the text found is tiny.
    Returns {"text": "line1\nline2", "lines": [{"text","bbox","confidence"}],
             "width": px, "height": px, "tiles": n, "upscaled": bool}
    """
    with objc.autorelease_pool():
        img, orientation, w, h, props = _load(path, max_pixels)
        lc = _use_language_correction(language_correction, props)
        full = _text_request(level, languages, lc, auto_language)
        tiles = []
        if tiling == "always" or (tiling == "auto" and not _is_camera_photo(props)):
            tiles = _tile_requests(w, h, level, languages, lc, auto_language)
        _perform(img, orientation, [full] + [r for r, _ in tiles])
        lines, n_tiles, upscaled = _ocr_collect(full, tiles, w, h, min_confidence), len(tiles), False
        if small_text_boost:
            second = _small_text_pass(img, orientation, w, h, lines, level, languages, lc,
                                      auto_language, min_confidence)
            if second:
                (lines, n_tiles), upscaled = second, True
        return {"text": "\n".join(l["text"] for l in lines), "lines": lines,
                "width": w, "height": h, "tiles": n_tiles, "upscaled": upscaled}


def classify_image(
    path: str,
    min_confidence: float = 0.3,
    max_labels: int = 15,
) -> list[dict[str, Any]]:
    """On-device scene/object labels ("dog", "beach", "document", ...).

    The classifier has a fixed taxonomy of 1303 labels on macOS 13 and returns a
    score for every one of them; scores are independent (they do not sum to 1)
    and include hierarchy parents ("animal" + "bird" + "owl"), so a threshold is
    what matters. See FINDINGS.md for why 0.3 is the default.
    The model looks at a small version of the image, so we decode at <= 1024 px.
    """
    with objc.autorelease_pool():
        img, orientation, _, _, _ = _load(path, max_side=1024)
        req = Vision.VNClassifyImageRequest.alloc().init()
        _perform(img, orientation, [req])
        return _classify_results(req, min_confidence, max_labels)


def detect_barcodes(path: str, max_pixels: int | None = DEFAULT_MAX_PIXELS) -> list[dict[str, Any]]:
    """QR / Aztec / DataMatrix / PDF417 / EAN / UPC / Code128 ... payloads."""
    with objc.autorelease_pool():
        img, orientation, _, _, _ = _load(path, max_pixels)
        req = Vision.VNDetectBarcodesRequest.alloc().init()
        _perform(img, orientation, [req])
        return _barcode_results(req)


def analyze_image(
    path: str,
    ocr_level: str = "accurate",
    languages: list[str] | None = None,
    language_correction: bool | str = "auto",
    tiling: str = "auto",
    small_text_boost: bool = True,
    label_min_confidence: float = 0.3,
    max_labels: int = 15,
    max_pixels: int | None = DEFAULT_MAX_PIXELS,
) -> dict[str, Any]:
    """What the indexer should call: OCR + labels + barcodes + metadata with a
    single decode of the file.

    Phase 1 runs whole-image OCR, the classifier and the barcode detector in one
    Vision pass. Phase 2 (only for large images) adds tiled OCR when the image
    is not a camera photo, or is a camera photo the classifier calls a document.
    """
    with objc.autorelease_pool():
        src = _image_source(path)
        img, orientation, w, h, props = _load(path, max_pixels)
        handler = _handler(img, orientation)
        lc = _use_language_correction(language_correction, props)
        full = _text_request(ocr_level, languages, lc, False)
        c_req = Vision.VNClassifyImageRequest.alloc().init()
        b_req = Vision.VNDetectBarcodesRequest.alloc().init()
        _run(handler, [full, c_req, b_req])
        labels = _classify_results(c_req, label_min_confidence, max_labels)

        texty = any(l["label"] in TEXT_LABELS for l in labels)
        tiles = []
        if tiling == "always" or (tiling == "auto" and (texty or not _is_camera_photo(props))):
            tiles = _tile_requests(w, h, ocr_level, languages, lc, False)
            _run(handler, [r for r, _ in tiles])
        lines, n_tiles, upscaled = _ocr_collect(full, tiles, w, h, 0.0), len(tiles), False
        if small_text_boost:
            second = _small_text_pass(img, orientation, w, h, lines, ocr_level, languages, lc, False, 0.0)
            if second:
                (lines, n_tiles), upscaled = second, True
        return {
            "text": "\n".join(l["text"] for l in lines),
            "lines": lines,
            "labels": labels,
            "barcodes": _barcode_results(b_req),
            "width": w,
            "height": h,
            "tiles": n_tiles,
            "upscaled": upscaled,
            "metadata": _metadata_from_source(src),
        }


def supported_ocr_languages(level: str = "accurate") -> list[str]:
    lvl = (Vision.VNRequestTextRecognitionLevelFast if level == "fast"
           else Vision.VNRequestTextRecognitionLevelAccurate)
    rev = Vision.VNRecognizeTextRequest.currentRevision()
    langs, err = Vision.VNRecognizeTextRequest \
        .supportedRecognitionLanguagesForTextRecognitionLevel_revision_error_(lvl, rev, None)
    if langs is None:
        raise VisionError(str(err))
    return [str(l) for l in langs]


# --------------------------------------------------------------------------- #
# metadata (ImageIO: no decode of pixel data, works for HEIC/RAW where Pillow
# alone does not)
# --------------------------------------------------------------------------- #
def _gps_decimal(gps: dict) -> dict[str, float] | None:
    lat, lon = gps.get("Latitude"), gps.get("Longitude")
    if lat is None or lon is None:
        return None
    lat, lon = float(lat), float(lon)
    if str(gps.get("LatitudeRef", "N")).upper().startswith("S"):
        lat = -lat
    if str(gps.get("LongitudeRef", "E")).upper().startswith("W"):
        lon = -lon
    out = {"lat": round(lat, 6), "lon": round(lon, 6)}
    if gps.get("Altitude") is not None:
        out["alt_m"] = round(float(gps["Altitude"]), 1)
    return out


def _metadata_from_source(src) -> dict[str, Any]:
    p = Quartz.CGImageSourceCopyPropertiesAtIndex(src, 0, None) or {}
    exif = p.get("{Exif}") or {}
    tiff = p.get("{TIFF}") or {}
    gps = p.get("{GPS}") or {}
    out: dict[str, Any] = {
        "format": str(Quartz.CGImageSourceGetType(src) or ""),   # UTI, e.g. public.heic
        "width": int(p.get("PixelWidth", 0) or 0),               # stored pixels (pre-rotation)
        "height": int(p.get("PixelHeight", 0) or 0),
        "orientation": int(p.get("Orientation", 1) or 1),        # EXIF 1..8
        "frames": int(Quartz.CGImageSourceGetCount(src)),
    }
    # "2024:03:14 09:26:53" (camera local time, no zone) -> ISO-ish string
    taken = exif.get("DateTimeOriginal") or exif.get("DateTimeDigitized") or tiff.get("DateTime")
    if taken:
        s = str(taken)
        out["taken_at"] = s[:10].replace(":", "-") + "T" + s[11:19] if len(s) >= 19 else s
    for key, src_d, name in (("Make", tiff, "camera_make"), ("Model", tiff, "camera_model"),
                             ("Software", tiff, "software"), ("LensModel", exif, "lens"),
                             ("FocalLength", exif, "focal_length_mm"),
                             ("ISOSpeedRatings", exif, "iso"),
                             ("UserComment", exif, "comment")):
        v = src_d.get(key)
        if v is not None:
            if key == "ISOSpeedRatings":
                v = list(v)[0] if len(v) else None
            out[name] = float(v) if key == "FocalLength" else (int(v) if key == "ISOSpeedRatings" else str(v))
    g = _gps_decimal(gps)
    if g:
        out["gps"] = g
    if p.get("DPIWidth"):
        out["dpi"] = float(p["DPIWidth"])
    if p.get("ColorModel"):
        out["color_model"] = str(p["ColorModel"])
    return out


def image_metadata(path: str) -> dict[str, Any]:
    """EXIF date / camera / GPS / size / orientation without decoding pixels."""
    with objc.autorelease_pool():
        return _metadata_from_source(_image_source(path))


if __name__ == "__main__":
    import json
    import sys
    for p in sys.argv[1:]:
        print(json.dumps(analyze_image(p), indent=1, ensure_ascii=False))
