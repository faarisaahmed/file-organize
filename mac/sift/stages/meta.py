"""The `meta` stage (docs/SPEC.md §7.1; owner P03): deep type detection + metadata for every file that is not
names-only.

Output (StageResult, §6.7): files.kind/mime/lang (content beats the extension), ctime (birth time), and per kind
    image   width, height, taken_at (EXIF DateTimeOriginal), gps (flag only), camera, embedded_title; meta text
    midi    duration, embedded_title; meta text (track names, lyrics, instruments, tempo, key ...: sift.core.midi)
    audio   duration, audio_tags (artist or album present), embedded_title; meta text (artist, album, ...)
    video   duration, width, height, audio_track, taken_at, gps, camera, embedded_title; meta text; the first text
            subtitle track (embedded, else a sidecar <stem>.srt/.vtt) -> doc.transcript + time-coded segments +
            subtitles = 1 (so speech-to-text is not needed)
    font    embedded_title (full name) + family/designer meta text;  app bundles: Info.plist name/version
doc.meta is written only for kinds the text stage does not handle (the text stage owns doc.meta for documents).
Video metadata needs ffprobe; without it the stage still finishes (detection only) and speech/video stay blocked.
Time: ffprobe and the subtitle extraction share one per-run deadline (the stage budget, or what is left of
ctx.deadline, minus a 10% margin); each gets the remaining time (ffprobe at most PROBE_MAX_S) and the embedded
subtitle extraction is skipped (sidecar files are still read) when less than SUBS_MIN_S are left, so a slow video
finishes with its metadata instead of the worker being killed at the budget.
"""
from __future__ import annotations

import os
import time
from typing import Any, Optional

from sift import constants
from sift.core import midi
from sift.errors import E_DATALESS, E_IO, SiftError
from sift.formats import media_meta
from sift.formats.detect import detect
from sift.stages.base import FILES_WHITELIST, FileRow, Stage, StageResult, run_deadline

# kinds the text stage reads (§7.1 table; it writes doc.meta for them, the meta stage for every other kind)
TEXT_STAGE_KINDS = frozenset({"document", "pdf", "text", "code", "data", "email", "ebook", "spreadsheet",
                              "presentation", "archive"})


def _error(code: str, message: str, retry: bool) -> StageResult:
    return StageResult(error={"code": code, "message": message, "retry": retry}, producer=PRODUCER)


PRODUCER = "sift-formats-meta"
PROBE_MAX_S = 30.0
SUBS_MIN_S = 2.0



class MetaStage(Stage):
    name = "meta"
    lane = "io"
    version = int(constants.get("stageVersions.meta", 1) or 1)
    priority = int(constants.get("priorities.metaText", 1) or 1)
    requires = ()
    isolated = True

    def applies(self, f: FileRow) -> bool:
        return int(f.sensitivity or 0) == 0 and (f.status or "ok") == "ok"

    def timeout(self, f: FileRow) -> float:
        base = float(constants.get("timeouts.textSec", 30) or 30)
        return base * 2 if f.kind == "video" else base

    def cost(self, f: FileRow) -> float:
        return 0.1 if f.kind == "video" else 0.01

    def run(self, f: FileRow, ctx: Any, args: Optional[dict]) -> StageResult:
        path = f.abspath or f.path
        deadline = run_deadline(self.timeout(f), ctx)
        try:
            det = detect(path)
        except SiftError as e:
            return _error(e.code, e.message, e.code not in (E_DATALESS,))
        if det.source == "error":
            return _error(E_IO, "couldn't open", True)
        files: dict[str, Any] = {"kind": det.kind, "mime": det.mime, "lang": det.lang}
        if det.birthtime:
            files["ctime"] = float(det.birthtime)
        doc: dict[str, str] = {}
        segments: dict[str, list[dict]] = {}
        meta: dict[str, Any] = {}
        is_dir = det.container == "bundle"
        try:
            if det.kind == "image" and (det.subtype in ("svg", "svgz") or det.ext in ("svg", "svgz")) and not is_dir:
                meta = media_meta.svg_meta(path)
                _put(files, width=meta.get("width"), height=meta.get("height"),
                     embedded_title=_title(meta.get("title")))
            elif det.kind == "image" and not is_dir:
                meta = media_meta.image_meta(path)
                _put(files, width=meta.get("width"), height=meta.get("height"), taken_at=meta.get("taken_at"),
                     gps=1 if meta.get("gps") else 0, camera=meta.get("camera"),
                     embedded_title=_title(meta.get("title") or meta.get("description")))
            elif det.mime == midi.MIME and not is_dir:       # ffprobe and mutagen cannot read these
                meta = media_meta.midi_meta(path)
                _put(files, duration=meta.get("duration_s"), audio_tags=0, embedded_title=meta.get("title"))
            elif det.kind == "audio" and not is_dir:
                meta = media_meta.audio_meta(path)
                if not meta.get("duration_s"):
                    meta.update({k: v for k, v in _probe(path, deadline).items() if k not in meta})
                _put(files, duration=meta.get("duration_s"),
                     audio_tags=1 if (meta.get("artist") or meta.get("album") or meta.get("albumartist")) else 0,
                     embedded_title=_title(meta.get("title")))
            elif det.kind == "video" and not is_dir:
                meta = _probe(path, deadline)
                _put(files, duration=meta.get("duration_s"), width=meta.get("width"), height=meta.get("height"),
                     taken_at=meta.get("taken_at"), gps=1 if meta.get("gps") else 0, camera=meta.get("camera"),
                     embedded_title=_title(meta.get("title")))
                if meta:
                    files["audio_track"] = 1 if meta.get("has_audio") else 0
                    if not meta.get("has_video") and meta.get("has_audio"):
                        # an audio-only WebM/MP4/Matroska ("voice note.webm") is audio: content beats the extension
                        files["kind"] = "audio"
                        if det.mime and det.mime.startswith("video/"):
                            files["mime"] = "audio/" + det.mime.split("/", 1)[1]
                        files.pop("audio_track", None)
                        files.pop("width", None)
                        files.pop("height", None)
                cues = _subtitles(path, meta, deadline)
                if cues:
                    text, segs = cues_to_transcript(cues)
                    doc["transcript"] = text
                    segments["transcript"] = segs
                    files["subtitles"] = 1
                else:
                    files["subtitles"] = 0
            elif det.kind == "font" and not is_dir:
                meta = media_meta.font_meta(path)
                _put(files, embedded_title=_title(meta.get("title")))
            elif is_dir and det.kind == "app":
                meta = media_meta.bundle_meta(path)
                _put(files, embedded_title=_title(meta.get("title")))
        except SiftError as e:
            if e.code == E_DATALESS:
                return _error(e.code, e.message, False)
            meta = {}
        except Exception:
            # damaged media: the file keeps its detection result and stays findable by name/date/tags
            meta = {}
        if files.get("kind") not in TEXT_STAGE_KINDS:
            doc["meta"] = meta["text"] if "text" in meta else media_meta.meta_text(meta)
        files = {k: v for k, v in files.items() if k in FILES_WHITELIST}
        return StageResult(doc=doc or None, files=files, segments=segments or None, producer=PRODUCER).validate()


def _put(files: dict, **kw) -> None:
    for k, v in kw.items():
        if v is None or v == "":
            continue
        if k in ("width", "height", "gps", "audio_tags"):
            try:
                v = int(v)
            except (TypeError, ValueError):
                continue
        elif k in ("duration", "taken_at"):
            try:
                v = float(v)
            except (TypeError, ValueError):
                continue
            if v <= 0:
                continue
        files[k] = v


def _title(t: Any) -> Optional[str]:
    if not t:
        return None
    s = " ".join(str(t).replace("\x00", "").split())
    return s[:300] or None


def _left(deadline: Optional[float]) -> float:
    return float("inf") if deadline is None else deadline - time.monotonic()


def _probe(path: str, deadline: Optional[float] = None) -> dict:
    from sift import ffmpeg
    if ffmpeg.find() is None:
        return {}
    timeout = min(PROBE_MAX_S, _left(deadline))
    if timeout < 0.5:
        return {}
    try:
        return media_meta.video_meta(path, timeout=timeout)
    except (SiftError, FileNotFoundError, ValueError):
        return {}


def _subtitles(path: str, meta: dict, deadline: Optional[float] = None) -> list[tuple[float, float, str]]:
    cues: list[tuple[float, float, str]] = []
    if meta.get("subtitle_streams"):
        timeout = min(60.0, _left(deadline))
        if timeout >= SUBS_MIN_S:
            try:
                cues = media_meta.embedded_subtitles(path, meta, timeout=timeout)
            except (SiftError, FileNotFoundError, ValueError):
                cues = []
    if not cues:
        cues, _name = media_meta.sidecar_subtitles(path)
    return cues


def cues_to_transcript(cues: list[tuple[float, float, str]], max_chars: Optional[int] = None
                       ) -> tuple[str, list[dict]]:
    """Cue texts joined by '\\n' and one transcript segment per cue (t_start/t_end in seconds; code points)."""
    max_chars = max_chars or int(constants.get("limits.maxChars", 2_000_000))
    parts: list[str] = []
    segs: list[dict] = []
    pos = 0
    for start, end, text in cues:
        text = text.replace("\x00", "").replace("\x02", "").replace("\x03", "").strip()
        if not text:
            continue
        if parts:
            pos += 1
        if pos + len(text) > max_chars:
            break
        parts.append(text)
        segs.append({"char_start": pos, "char_end": pos + len(text), "t_start": float(start), "t_end": float(end)})
        pos += len(text)
    return "\n".join(parts), segs


STAGE = MetaStage()
