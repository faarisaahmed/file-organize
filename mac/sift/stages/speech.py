"""The `speech` stage (docs/SPEC.md §7.1, §7.4, §7.5; owner P04): speech-to-text of audio and video audio tracks.

Applies to audio (not MIDI), and to video with `audio_track` = 1 or NULL and `subtitles` = 0 (embedded/sidecar subtitles
already fill the transcript, P03's meta stage), with duration <= limits.speechMaxSecMac (3 h; unknown counts as
short) unless enqueued by `prioritize(..., {include:['speech']})` (args {'forced': True}). Blocked until the
`whisper-base` model is ready (needs_model) and ffmpeg is present (needs_ffmpeg).

whisper.cpp `base` on Metal (pywhispercpp) behind Silero VAD, independent chunks <= 28 s, language detected once
per file. Output: doc.transcript (one segment per line, '\\n') + segments['transcript'] rows
{char_start, char_end, t_start, t_end} ("Said at 2:05"). Silence, music and files without audio finish `done`
with an empty transcript. Budget: timeouts.mediaBaseSec + duration x timeouts.mediaPerSecMac (duration estimated
from the file size when the container has none, e.g. streamed WebM/Opus recordings; `media_timeout`).
A missing model or one whisper.cpp cannot load is the model's fault, not the file's: retryable E_IO (never
E_CORRUPT); the models service reports the model as not ready until its hash check passed and re-blocks these
tasks (needs_model) when the check fails.
"""
from __future__ import annotations

from typing import Any, Optional

from sift.core import midi
from sift.media import stagekit as K
from sift.stages.base import FileRow, Stage, StageResult, media_timeout

MODEL_ID = "whisper-base"
PRODUCER = "whisper.cpp-base"


class SpeechStage(Stage):
    name = "speech"
    lane = "speech"
    version = int(K.const("stageVersions.speech", 1))
    priority = int(K.const("priorities.speech", 5))
    requires = ("meta",)
    needs_model = MODEL_ID
    needs_ffmpeg = True
    isolated = True

    def applies(self, f: FileRow) -> bool:
        if not K.eligible(f):
            return False
        if f.kind == "audio":
            if midi.is_midi(f):             # notes, not sound: there is nothing to listen to
                return False
        elif f.kind == "video":
            if f.audio_track == 0 or int(f.subtitles or 0):
                return False
        else:
            return False
        return f.duration is None or float(f.duration) <= float(K.const("limits.speechMaxSecMac", 10800))

    def timeout(self, f: FileRow) -> float:
        return media_timeout(f.duration, float(K.const("timeouts.mediaPerSecMac", 1.0)), size=f.size)

    def cost(self, f: FileRow) -> float:
        return max(1.0, float(f.duration or 0.0) / 30.0)

    def run(self, f: FileRow, ctx: Any, args: Optional[dict]) -> StageResult:
        from sift.errors import E_IO, E_TOO_LARGE
        if not K.forced(args) and f.duration is not None \
                and float(f.duration) > float(K.const("limits.speechMaxSecMac", 10800)):
            return StageResult(skip=E_TOO_LARGE, producer=PRODUCER)
        model = ctx.model_path(MODEL_ID) if hasattr(ctx, "model_path") else None
        if not model:
            return K.error(E_IO, "speech model not installed", True, PRODUCER)
        try:
            from sift.media import speech as S
            r = S.transcribe(f.abspath or f.path, model, cancelled=K.cancel_fn(ctx), timeout=K.time_left(ctx))
        except Exception as e:  # noqa: BLE001
            return K.from_exception(e, ctx, PRODUCER)
        text, rows = S.to_doc(r["segments"])
        return StageResult(doc={"transcript": text}, segments={"transcript": rows}, producer=PRODUCER)


STAGE = SpeechStage()
