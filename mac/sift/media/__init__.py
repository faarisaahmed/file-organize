"""sift.media: Vision OCR and labels, video text, speech, models (owner: P04; docs/SPEC.md §4, §6.6, §7).

`register(state)` is called by sift.app at startup in the fixed order pipeline, formats, media, search,
organize. It registers `services['models']` (§6.6 service table; sift.app calls its start()/stop()) and gives
the `video` stage read access to the live settings (`reading.videoTextAuto`), which `Stage.applies()` cannot
receive as an argument.

Modules: vision (Apple Vision OCR/labels), video_text (ffmpeg frame sampling + smart gate + Vision), speech
(whisper.cpp + Silero VAD), vad, ffstream (streams ffmpeg output through sift.ffmpeg), downloader (the only
network code), models (the service). Heavy imports (pyobjc Vision, numpy, onnxruntime, pywhispercpp) happen
only inside the lane worker processes, never here.
"""
from __future__ import annotations

from typing import Any


def register(state: Any) -> None:
    from sift.media.models import ModelsService
    from sift.stages import video as video_stage
    settings = getattr(state, "settings", None)
    if settings is not None and hasattr(settings, "get"):
        video_stage.set_settings_source(settings.get)
    state.services["models"] = ModelsService(state)
    return None
