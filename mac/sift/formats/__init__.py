"""sift.formats (owner: P03 after wave 0; docs/SPEC.md §4, §6.6).

`register(state)` is called by sift.app at startup in the fixed order pipeline, formats, media, search,
organize.

Modules: detect (deep type detection), media_meta (EXIF / tags / ffprobe / subtitles), render (thumbnails, PDF pages,
video frames, Quick Look), symbols (symbol definitions), iwork (IWA reader), textutil (macOS tool wrappers),
safeio (zip / bundle access through sift.fsutil).
"""
from __future__ import annotations

from typing import Any


def register(state: Any) -> None:
    """The §6.6 service table has no `formats` service: the meta/text stages are found by sift.stages.discover(),
    the extractors by sift.extractors.discover(), and the render worker imports sift.formats.render directly.
    Kept so sift.app's fixed register order stays uniform; it registers nothing."""
    return None
