"""Minimal Apple Vision OCR helper (pyobjc) - no temp files, no network, on-device.

    pip install pyobjc-framework-Vision pyobjc-framework-Quartz

Public API
    ocr_raw(buf, width, height, channels=1|3|4, level="accurate", ...) -> [Line]
    ocr_file(path, ...)                                                 -> [Line]

A Line is a dict: {"text": str, "conf": float, "box": (x, y, w, h)} where box is
normalised 0..1 with origin at the TOP-left (Vision's native origin is bottom-left;
we flip it so it matches how images/CSS are addressed).

Notes that matter (measured on macOS 13.5.2 / M1, see FINDINGS.md):
  * performRequests_* is synchronous.  pyobjc should release the GIL while it runs, so a small
    thread pool may help - NOT benchmarked in this spike; each thread gets its own handler.
  * Build ONE request per call. VNRecognizeTextRequest objects are cheap; sharing one
    across threads is not safe because .results() is per-request state.
  * MEMORY LEAK (measured): a fresh VNImageRequestHandler per call keeps roughly one decoded
    copy of every image alive until the calling THREAD exits, autorelease pool or not:
    +15 MB/call for a 1080p rgb24 CGImage, +20 MB/call rgbx32, +3 MB/call initWithURL (PNG/JPEG).
    A 10 min video reached 2 GB.  Reusing ONE VNSequenceRequestHandler per thread
    (performRequests_onCGImage_error_ / _onImageURL_error_) stays flat (~210-260 MB after 90
    calls) at the same speed, so every entry point below goes through _handler().
  * Wrap each call in objc.autorelease_pool() anyway (observation arrays are autoreleased).
"""
from __future__ import annotations

import objc
import Quartz
import Vision
from Foundation import NSData, NSURL
import threading

_LEVELS = {
    "accurate": Vision.VNRequestTextRecognitionLevelAccurate,  # neural net, slower, reads small text
    "fast": Vision.VNRequestTextRecognitionLevelFast,          # character-detector, much weaker
}

_GRAY = Quartz.CGColorSpaceCreateDeviceGray()
_RGB = Quartz.CGColorSpaceCreateDeviceRGB()


_TLS = threading.local()


def _handler():
    """One VNSequenceRequestHandler per thread (they are not documented as thread-safe).
    See the MEMORY LEAK note above for why this is not a per-call VNImageRequestHandler."""
    h = getattr(_TLS, "h", None)
    if h is None:
        h = _TLS.h = Vision.VNSequenceRequestHandler.alloc().init()
    return h


def _perform(req, img=None, url=None):
    if url is not None:
        ok, err = _handler().performRequests_onImageURL_error_([req], url, None)
    else:
        ok, err = _handler().performRequests_onCGImage_error_([req], img, None)
    if not ok:
        raise RuntimeError(f"Vision request failed: {err}")


def _cgimage_from_raw(buf, width: int, height: int, channels: int):
    """Wrap raw pixel bytes (gray8 / rgb24 / rgba32, row-major, no padding) in a CGImage.

    No copy beyond the NSData wrapper and no PNG/JPEG encode - that encode costs more
    than the dedupe logic for 1080p frames.
    """
    data = NSData.dataWithBytes_length_(bytes(buf) if not isinstance(buf, bytes) else buf, width * height * channels)
    provider = Quartz.CGDataProviderCreateWithCFData(data)
    if channels == 1:
        cs, info = _GRAY, Quartz.kCGImageAlphaNone
    elif channels == 3:
        cs, info = _RGB, Quartz.kCGImageAlphaNone
    elif channels == 4:
        cs, info = _RGB, Quartz.kCGImageAlphaNoneSkipLast
    else:
        raise ValueError("channels must be 1, 3 or 4")
    return Quartz.CGImageCreate(
        width, height, 8, 8 * channels, width * channels, cs, info, provider, None, False,
        Quartz.kCGRenderingIntentDefault,
    )


def _run(level, languages, correction, min_text_height, min_conf, img=None, url=None):
    req = Vision.VNRecognizeTextRequest.alloc().init()
    req.setRecognitionLevel_(_LEVELS[level])
    req.setUsesLanguageCorrection_(bool(correction))
    if languages:
        req.setRecognitionLanguages_(list(languages))
    elif hasattr(req, "setAutomaticallyDetectsLanguage_"):  # macOS 13+
        req.setAutomaticallyDetectsLanguage_(True)
    if min_text_height:
        # Fraction of image height. Raising this makes Vision skip tiny text and run faster.
        req.setMinimumTextHeight_(float(min_text_height))
    _perform(req, img=img, url=url)
    out = []
    for obs in req.results() or []:
        cands = obs.topCandidates_(1)
        if not cands:
            continue
        c = cands[0]
        conf = float(c.confidence())
        if conf < min_conf:
            continue
        bb = obs.boundingBox()  # normalised, origin bottom-left
        x, y, w, h = bb.origin.x, bb.origin.y, bb.size.width, bb.size.height
        out.append({"text": str(c.string()), "conf": conf, "box": (x, 1.0 - y - h, w, h)})
    # Reading order: top-to-bottom, then left-to-right (Vision's own order is close to
    # this but not guaranteed across revisions).
    out.sort(key=lambda l: (round(l["box"][1], 2), l["box"][0]))
    return out


def ocr_raw(buf, width, height, channels=1, level="accurate", languages=None,
            correction=True, min_text_height=0.0, min_conf=0.0):
    """OCR one raw frame. `buf` is bytes/bytearray/memoryview/numpy of w*h*channels."""
    with objc.autorelease_pool():
        img = _cgimage_from_raw(buf, width, height, channels)
        return _run(level, languages, correction, min_text_height, min_conf, img=img)


def ocr_file(path, level="accurate", languages=None, correction=True,
             min_text_height=0.0, min_conf=0.0):
    """OCR an image file (anything ImageIO opens: png, jpg, heic, tiff, gif, bmp, ...)."""
    with objc.autorelease_pool():
        url = NSURL.fileURLWithPath_(str(path))
        return _run(level, languages, correction, min_text_height, min_conf, url=url)


def detect_text_boxes(buf, width, height, channels=1):
    """Text DETECTION only (VNDetectTextRectanglesRequest): where is text, not what it says.

    ~20 ms on a 1080p frame vs 200-600 ms for recognition, so it is a cheap gate:
    "did the text layout change since the last frame I OCRed?".  Returns [(x, y, w, h)]
    normalised, top-left origin.  Must be run at full resolution: at 1280 px wide it finds
    nothing in 14 px screen-recording text.
    """
    with objc.autorelease_pool():
        img = _cgimage_from_raw(buf, width, height, channels)
        req = Vision.VNDetectTextRectanglesRequest.alloc().init()
        req.setReportCharacterBoxes_(False)
        _perform(req, img=img)
        out = []
        for o in req.results() or []:
            bb = o.boundingBox()
            out.append((bb.origin.x, 1.0 - bb.origin.y - bb.size.height, bb.size.width, bb.size.height))
        return out


def ocr_tiled(frame, nx=2, ny=2, overlap=0.08, **kw):
    """OCR an HxWxC numpy uint8 frame as nx*ny overlapping tiles; boxes are mapped back to
    whole-frame coordinates and duplicates from the overlaps are dropped.

    Why this exists: on macOS 13.5.2 the accurate recogniser sometimes returns ZERO lines for
    a whole frame that plainly contains text (seen with a screen recording that had a small,
    very busy picture-in-picture video in one corner; it returns in ~60 ms, so it is an early
    bail-out, and it is deterministic for that frame).  Tiling isolates the offending region.
    It also reads small text slightly better than one full-frame pass, at 1.3-1.6x the time.
    """
    import numpy as np
    H, W = frame.shape[:2]
    ch = 1 if frame.ndim == 2 else frame.shape[2]
    out = []
    for j in range(ny):
        for i in range(nx):
            x0 = max(0, int(W * (i / nx - overlap / 2))); x1 = min(W, int(W * ((i + 1) / nx + overlap / 2)))
            y0 = max(0, int(H * (j / ny - overlap / 2))); y1 = min(H, int(H * ((j + 1) / ny + overlap / 2)))
            sub = np.ascontiguousarray(frame[y0:y1, x0:x1])
            for l in ocr_raw(sub.tobytes(), x1 - x0, y1 - y0, ch, **kw):
                bx, by, bw, bh = l["box"]
                l["box"] = ((x0 + bx * (x1 - x0)) / W, (y0 + by * (y1 - y0)) / H, bw * (x1 - x0) / W, bh * (y1 - y0) / H)
                out.append(l)
    # A line inside an overlap strip is read twice (often once truncated): keep the longer one.
    key = lambda t: "".join(c for c in t.lower() if c.isalnum())
    out.sort(key=lambda l: -len(key(l["text"])))
    kept = []
    for l in out:
        k, (x, y, w, h) = key(l["text"]), l["box"]
        dup = False
        for m in kept:
            mx, my, mw, mh = m["box"]
            same_row = abs((y + h / 2) - (my + mh / 2)) < 0.6 * max(h, mh)
            x_overlap = min(x + w, mx + mw) - max(x, mx) > 0
            if same_row and x_overlap and k and k in key(m["text"]):
                dup = True
                break
        if not dup:
            kept.append(l)
    kept.sort(key=lambda l: (round(l["box"][1], 2), l["box"][0]))
    return kept


_PREF = None


def preferred_languages(max_n=1):
    """The user's primary system language(s) that Vision can recognise, e.g. ['en-US'].

    Only the first `max_n` are used on purpose: NSLocale.preferredLanguages() in a plain
    python process can list every installed UI language (35 on the spike machine), and a
    list that includes CJK makes Vision switch to its slower multi-script model.
    English is always appended as a fallback.  Make this a user setting in the app."""
    global _PREF
    if _PREF is None:
        from Foundation import NSLocale
        sup = supported_languages()
        out = []
        for tag in NSLocale.preferredLanguages() or []:
            tag = str(tag)
            m = next((x for x in sup if x == tag), None) or next((x for x in sup if x.split("-")[0] == tag.split("-")[0]), None)
            if m and m not in out:
                out.append(m)
        _PREF = out
    out = _PREF[:max_n]
    if "en-US" not in out:
        out.append("en-US")
    return out


def supported_languages(level="accurate"):
    req = Vision.VNRecognizeTextRequest.alloc().init()
    req.setRecognitionLevel_(_LEVELS[level])
    langs, err = req.supportedRecognitionLanguagesAndReturnError_(None)
    return list(langs or [])


if __name__ == "__main__":
    import sys, time
    for p in sys.argv[1:]:
        t = time.perf_counter()
        lines = ocr_file(p)
        print(f"{p}: {len(lines)} lines in {time.perf_counter() - t:.3f}s")
        for l in lines:
            print(f"  {l['conf']:.2f} {l['text']}")
