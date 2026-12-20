"""The `video` stage (docs/SPEC.md §7.1, §7.4; owner P04): on-screen text in videos with timestamps.

Applies to videos while the setting `reading.videoTextAuto` is on (default); otherwise only through
`prioritize(ids, {include:['video']})`, which enqueues it at P0 with args {'forced': True}. Needs ffmpeg
(blocked as 'needs_ffmpeg' while missing). ffmpeg + VideoToolbox sampling at 1 s (stretched so at most
limits.videoMaxSamples = 1,800 samples), the smart gate, at most limits.videoMaxOcr = 600 Vision recognitions.

Output: doc.ocr (one line per tracked on-screen line, '\\n') + segments['ocr'] rows
{char_start, char_end, t_start, t_end, box}: a hit seeks the player to t_start (within 0-1 s in the spike).

`applies()` only receives the file row, so the live setting is read through `set_settings_source()`, which
`sift.media.register(state)` points at `state.settings.get` (default when unset: on). `run()` checks the setting
again (§6.7: a stage whose work depends on a setting decides in run()): tasks queued before the user turned it off
finish 'skipped' ('disabled') unless forced, like the browser stage; a later prioritize resets that row.
"""
from __future__ import annotations

from typing import Any, Callable, Optional

from sift.media import stagekit as K
from sift.stages.base import FileRow, Stage, StageResult, media_timeout

PRODUCER = "ffmpeg-vision-video"
_settings_get: Optional[Callable[..., Any]] = None


def set_settings_source(get: Optional[Callable[..., Any]]) -> None:
    global _settings_get
    _settings_get = get


def video_text_auto() -> bool:
    if _settings_get is None:
        return True
    try:
        v = _settings_get("reading.videoTextAuto")
    except Exception:  # noqa: BLE001
        return True
    return True if v is None else bool(v)


class VideoStage(Stage):
    name = "video"
    lane = "video"
    version = int(K.const("stageVersions.video", 1))
    priority = int(K.const("priorities.video", 6))
    requires = ("meta",)
    needs_ffmpeg = True
    isolated = True

    def applies(self, f: FileRow) -> bool:
        return K.eligible(f) and f.kind == "video" and video_text_auto()

    def timeout(self, f: FileRow) -> float:
        return media_timeout(f.duration, float(K.const("timeouts.mediaPerSecMac", 1.0)), size=f.size)

    def cost(self, f: FileRow) -> float:
        return max(1.0, float(f.duration or 0.0) / 10.0)

    def run(self, f: FileRow, ctx: Any, args: Optional[dict]) -> StageResult:
        settings = getattr(ctx, "settings", None) or {}
        if not K.forced(args) and settings.get("reading.videoTextAuto") is False:
            return StageResult(skip="disabled", producer=PRODUCER)
        try:
            from sift.media import video_text as VT
            from sift.media import vision as V
            wanted = (getattr(ctx, "settings", None) or {}).get("reading.ocrLanguages")
            langs = V.pick_languages(wanted if isinstance(wanted, list) else None)
            lines = VT.video_text(f.abspath or f.path, languages=langs, cancelled=K.cancel_fn(ctx),
                                  timeout=K.time_left(ctx),
                                  max_samples=int(K.const("limits.videoMaxSamples", 1800)),
                                  max_ocr=int(K.const("limits.videoMaxOcr", 600)))
        except Exception as e:  # noqa: BLE001
            return K.from_exception(e, ctx, PRODUCER)
        text, rows = VT.to_doc(lines)
        return StageResult(doc={"ocr": text}, segments={"ocr": rows}, producer=PRODUCER)


STAGE = VideoStage()
