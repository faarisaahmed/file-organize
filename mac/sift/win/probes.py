"""What a lane must be able to do inside the sandbox before it is trusted with files (sift.pipeline.workers.LANE_PROBES)."""
from __future__ import annotations

import os
from typing import Callable


def _io(tmp: str) -> None:
    from sift import fsutil
    p = os.path.join(tmp, "probe.txt")
    with open(p, "wb") as fh:
        fh.write(b"sift probe")
    if fsutil.read_head(p, 64) != b"sift probe":
        raise RuntimeError("read back failed")


def _vision(tmp: str) -> None:
    from PIL import Image, ImageDraw
    from sift.win import vision
    p = os.path.join(tmp, "probe.png")
    im = Image.new("RGB", (240, 80), "white")
    ImageDraw.Draw(im).text((10, 30), "SIFT 42", fill="black")
    im.save(p)
    vision.ocr(vision.load_image(p))


def _render(tmp: str) -> None:
    import PIL.Image  # noqa: F401
    import pypdfium2  # noqa: F401


def lane_probes(shared: dict[str, Callable[[str], None]]) -> dict[str, Callable[[str], None]]:
    return {**shared, "io": _io, "vision": _vision, "render": _render}
