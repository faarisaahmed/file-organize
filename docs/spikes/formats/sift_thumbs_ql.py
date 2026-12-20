"""Quick Look thumbnails in-process through QLThumbnailGenerator (PyObjC), instead of spawning `qlmanage`.

Why not qlmanage: `qlmanage -t` HANGS FOREVER (0% CPU) on files that have no thumbnail generator (zip, random binary,
measured here), prints no error, and costs a process spawn per call. QLThumbnailGenerator returns an error
quickly instead, and can be asked for "thumbnail only" (real content preview) vs "icon" representations.

    ql_thumbnail(path, out_png, size=512, timeout=10) -> (ok: bool, kind: "thumbnail"|"icon"|None, error: str|None)

PyObjC is already a dependency of pywebview on macOS, so this adds only pyobjc-framework-QuickLookThumbnailing.
Thread-safe: the completion handler runs on a GCD queue; we wait on a threading.Event (no run loop required).
"""
from __future__ import annotations

import threading

import Quartz
from Foundation import NSURL
from QuickLookThumbnailing import (
    QLThumbnailGenerationRequest,
    QLThumbnailGenerationRequestRepresentationTypeIcon,
    QLThumbnailGenerationRequestRepresentationTypeThumbnail,
    QLThumbnailGenerator,
)

_REP_NAME = {0: "icon", 1: "lowres", 2: "thumbnail"}


def _save_cgimage_png(cgimage, out_path: str) -> bool:
    url = NSURL.fileURLWithPath_(out_path)
    dest = Quartz.CGImageDestinationCreateWithURL(url, "public.png", 1, None)
    if dest is None:
        return False
    Quartz.CGImageDestinationAddImage(dest, cgimage, None)
    return bool(Quartz.CGImageDestinationFinalize(dest))


def ql_thumbnail(path: str, out_png: str, size: int = 512, timeout: float = 10.0, allow_icon: bool = False):
    """Render a Quick Look thumbnail of `path` into `out_png` (PNG, longest side <= size px)."""
    url = NSURL.fileURLWithPath_(path)
    types = QLThumbnailGenerationRequestRepresentationTypeThumbnail
    if allow_icon:
        types |= QLThumbnailGenerationRequestRepresentationTypeIcon
    req = QLThumbnailGenerationRequest.alloc().initWithFileAtURL_size_scale_representationTypes_(
        url, Quartz.CGSizeMake(size, size), 1.0, types)
    done = threading.Event()
    result = {}

    def handler(rep, error):
        if rep is not None:
            result["ok"] = _save_cgimage_png(rep.CGImage(), out_png)
            result["kind"] = _REP_NAME.get(rep.type(), str(rep.type()))
        else:
            result["ok"] = False
            result["error"] = str(error.localizedDescription()) if error is not None else "no representation"
        done.set()

    gen = QLThumbnailGenerator.sharedGenerator()
    gen.generateBestRepresentationForRequest_completionHandler_(req, handler)
    if not done.wait(timeout):
        gen.cancelRequest_(req)
        return False, None, "timeout"
    return bool(result.get("ok")), result.get("kind"), result.get("error")


if __name__ == "__main__":
    import os, sys, time
    out = sys.argv[1]
    os.makedirs(out, exist_ok=True)
    for p in sys.argv[2:]:
        t = time.perf_counter()
        ok, kind, err = ql_thumbnail(os.path.abspath(p), os.path.join(out, os.path.basename(p) + ".png"))
        print(f"{os.path.basename(p):30} {1000*(time.perf_counter()-t):7.0f} ms ok={ok} kind={kind} err={err}")
