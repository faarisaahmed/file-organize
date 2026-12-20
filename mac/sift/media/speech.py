"""Local speech-to-text: whisper.cpp `base` on the Metal GPU (pywhispercpp) + Silero VAD. Owner: P04
(docs/SPEC.md §7.1, §7.3). Lifted from docs/spikes/speech/transcribe.py; ffmpeg/ffprobe now go through
`sift.ffmpeg` (streamed with `sift.media.ffstream`), errors are `SiftError` stage codes, and cancellation is a
callable (the lane worker's `ctx.cancelled`).

    transcribe(path, model_path, on_progress=None, *, language=None, cancelled=None) ->
        {"language", "language_probability", "duration", "segments": [{"start","end","text"}], "has_audio",
         "speech_seconds", "model", "engine", "elapsed"}

Pipeline: ffmpeg pipe (any container/codec) -> 16 kHz mono PCM in ~5 min blocks -> Silero VAD finds speech
(music, noise and silence never reach Whisper) -> speech grouped into chunks of <= 28 s, each transcribed
INDEPENDENTLY (`no_context=True`) -> chunk times mapped back to file time (max error 0.25 s in the spike).

Guarantees: no network (the model is a plain file passed by absolute path, so pywhispercpp's download-by-name
path is never taken; a missing model raises before any decode), the source is only read through the ffmpeg
pipe, bounded memory, one whisper context per process (module lock), cooperative cancellation.
"""
from __future__ import annotations

import re
import threading
import time
from pathlib import Path
from typing import Callable, Iterator, Optional

import numpy as np

from sift import ffmpeg
from sift.errors import E_CANCELLED, E_CODEC, E_CORRUPT, E_IO, SiftError
from sift.media import vad
from sift.media.ffstream import FFStream

SAMPLE_RATE = 16000
BLOCK_SECONDS = 300          # audio pulled from ffmpeg in blocks of this length (~19 MB float32 each)
MAX_CARRY_SECONDS = 60       # an utterance straddling a block edge is carried into the next block
CHUNK_SECONDS = 28.0         # max speech per Whisper call (Whisper's window is 30 s)
MIN_SPEECH_SECONDS = 0.4     # a chunk with less speech than this is ignored
SILENCE_PEAK = 10 ** (-60 / 20)   # blocks peaking below -60 dBFS skip even the VAD
ENGINE = "whisper.cpp"
GGML_MAGIC = b"lmgg"          # 0x67676d6c little-endian: the first 4 bytes of every whisper.cpp ggml model

ProgressFn = Callable[[float, Optional[float]], None]
CancelFn = Callable[[], bool]


class ModelNotInstalled(SiftError):
    """The whisper model file is missing (the stage is normally blocked until the model is ready, §7.2)."""

    def __init__(self, message: str = "speech model not installed") -> None:
        super().__init__(E_IO, message, {"reason": "model_missing"})


class ModelLoadFailed(SiftError):
    """The model file is there but whisper.cpp could not load it (damaged or wrong file, missing engine wheel).
    The model is at fault, not the user's file: E_IO, which the stage reports as retryable (never E_CORRUPT, which
    would mark the file failed without retry); the models service re-blocks the speech tasks once its hash check
    fails."""

    def __init__(self, message: str = "speech model could not be loaded") -> None:
        super().__init__(E_IO, message, {"reason": "model_load"})


def _cancel_check(cancelled: Optional[CancelFn]) -> None:
    if cancelled is not None and cancelled():
        raise SiftError(E_CANCELLED, "cancelled")


# ---------------------------------------------------------------------------------------------- decoding
def _f(x) -> Optional[float]:
    try:
        v = float(x)
        return v if v == v else None
    except (TypeError, ValueError):
        return None


def probe_audio(path: str, timeout: float = 60.0) -> dict:
    """-> {"has_audio", "duration", "codec"} from `sift.ffmpeg.probe` (raises SiftError E_CORRUPT on garbage)."""
    info = ffmpeg.probe(path, timeout=timeout)
    streams = [s for s in info.get("streams") or [] if s.get("codec_type") == "audio"]
    duration = _f((info.get("format") or {}).get("duration"))
    if streams and _f(streams[0].get("duration")):
        duration = _f(streams[0]["duration"])          # audio stream length beats container length
    return {"has_audio": bool(streams), "duration": duration,
            "codec": streams[0].get("codec_name") if streams else None}


def read_pcm(path: str, cancelled: Optional[CancelFn] = None, block_seconds: float = BLOCK_SECONDS,
             timeout: float = 3 * 3600.0) -> Iterator[tuple[np.ndarray, bool]]:
    """Stream any media file as 16 kHz mono float32, yielding (samples, is_last_block). ffmpeg picks the best audio
    stream, downmixes and resamples. A damaged tail is tolerated; a file that yields no audio raises E_CODEC."""
    want = int(block_seconds * SAMPLE_RATE) * 2        # bytes of s16le per block
    got_any = False
    st = FFStream(["-vn", "-sn", "-dn", "-ac", "1", "-ar", str(SAMPLE_RATE), "-f", "s16le", "pipe:1"],
                  input_path=path, timeout=timeout)
    try:
        pending = b""
        while True:
            _cancel_check(cancelled)
            raw = pending + st.read(want - len(pending))
            eof = len(raw) < want
            if not eof:                                # peek so the last block is flagged correctly
                pending = st.read(2)
                eof = len(pending) == 0
            else:
                pending = b""
            raw = raw[: len(raw) - (len(raw) % 2)]
            if raw:
                got_any = True
                yield np.frombuffer(raw, dtype=np.int16).astype(np.float32) / 32768.0, eof
            if eof:
                break
        st.wait(30)
        if isinstance(st.error, SiftError):
            raise st.error
        if st.error is not None:
            raise SiftError(E_IO, "ffmpeg could not run")
        if not got_any:
            raise SiftError(E_CODEC, st.stderr_tail or f"no audio decoded (ffmpeg exit {st.returncode})")
    finally:
        st.close()


# ---------------------------------------------------------------------------------------------- model
_MODELS: dict[str, object] = {}
_LOCK = threading.Lock()      # a whisper context is not re-entrant: one transcription at a time per process
NATIVE_LOG: list[str] = []    # last lines whisper.cpp / ggml logged (diagnostics only; never file content)


def _on_native_log(level: int, text: str) -> None:
    NATIVE_LOG.append(text.rstrip())
    if len(NATIVE_LOG) > 200:
        del NATIVE_LOG[:100]


def _load_model(model_path: str, threads: int):
    key = str(Path(model_path).resolve())
    if key in _MODELS:
        return _MODELS[key]
    if not Path(model_path).is_file():
        raise ModelNotInstalled()
    try:
        with open(model_path, "rb") as fh:
            magic = fh.read(4)
    except OSError:
        raise ModelNotInstalled() from None
    if magic != GGML_MAGIC:
        # whisper.cpp "loads" any file without an error and then crashes the process on first use (measured: a
        # random 100 KB file -> SIGSEGV in whisper_lang_auto_detect), so a file that is not a ggml model never
        # reaches it
        raise ModelLoadFailed("the speech model file is not a whisper.cpp model")
    try:
        from pywhispercpp.model import Model  # type: ignore  # lazily: the app starts fine without the wheel
        import _pywhispercpp as pw  # type: ignore
    except Exception as e:  # noqa: BLE001
        raise ModelLoadFailed(f"speech engine unavailable ({type(e).__name__})") from None
    try:
        pw.whisper_log_set(_on_native_log)
    except Exception:  # noqa: BLE001
        pass
    # A FULL PATH is passed, so pywhispercpp's own "download by model name" code path is never taken. Greedy
    # decoding (the default): beam search measured 1.3-1.9x slower with no accuracy gain.
    try:
        model = Model(key, n_threads=threads, print_progress=False, print_realtime=False, print_timestamps=False)
    except SiftError:
        raise
    except Exception as e:  # noqa: BLE001 - whisper.cpp reports a bad model file as RuntimeError/ValueError/...
        raise ModelLoadFailed(f"speech model could not be loaded ({type(e).__name__})") from None
    _MODELS.clear()                                   # at most one model in RAM
    _MODELS[key] = model
    return model


def unload_models() -> None:
    """Free the model (0.2-0.8 GB incl. GPU buffers)."""
    with _LOCK:
        _MODELS.clear()


# ---------------------------------------------------------------------------------------------- clean-up
# whisper.cpp writes sound annotations ("[BLANK_AUDIO]", "(upbeat music)", "*music*", "♪♪"): not speech, and
# they would make every such file match a search for "music".
_NON_SPEECH = re.compile(r"^\s*(?:[\[\(\*♪][^\]\)\*]*[\]\)\*♪]?|[♪\s\.\-–—…]+)\s*$")


def clean(text: str) -> str:
    text = text.replace("\ufffd", "").strip()
    return "" if _NON_SPEECH.match(text) else text


def collapse_repeats(segments: list[dict], max_run: int = 2) -> list[dict]:
    """Whisper can get stuck repeating one line: keep at most `max_run` identical consecutive segments."""
    out: list[dict] = []
    run = 0
    for s in segments:
        if out and s["text"].lower() == out[-1]["text"].lower():
            run += 1
            if run >= max_run:
                continue
        else:
            run = 0
        out.append(s)
    return out


# ---------------------------------------------------------------------------------------------- public API
def transcribe(path: str, model_path: str, on_progress: Optional[ProgressFn] = None, *,
               language: Optional[str] = None, cancelled: Optional[CancelFn] = None, threads: int = 4,
               timeout: float = 3 * 3600.0) -> dict:
    """Transcribe the audio of any media file, fully on-device. `language` = ISO code to skip detection (None:
    detected once on up to 30 s of speech, then pinned for the file). `cancelled()` returning True raises
    SiftError(E_CANCELLED) within ~1-2 s (also checked inside whisper.cpp through its abort callback).
    `language` is None and `segments` is [] when no speech was found (silence, music, no audio track)."""
    t0 = time.perf_counter()
    result = {"language": None, "language_probability": None, "duration": 0.0, "segments": [], "has_audio": False,
              "speech_seconds": 0.0, "model": Path(model_path).name, "engine": ENGINE, "elapsed": 0.0}
    if not Path(model_path).is_file():                # fail on a missing model BEFORE decoding anything
        raise ModelNotInstalled()
    try:
        info = probe_audio(path)
    except SiftError as e:
        if e.code == E_CORRUPT:
            raise SiftError(E_CORRUPT, "the file has no readable audio") from None
        raise
    if not info["has_audio"]:
        result["elapsed"] = round(time.perf_counter() - t0, 3)
        return result                                 # e.g. a screen recording without sound
    result["has_audio"] = True
    total = info["duration"]

    def progress(done: float) -> None:
        if on_progress is not None:
            try:
                on_progress(min(done, total) if total else done, total)
            except Exception:  # noqa: BLE001 - a UI bug must not kill a transcription
                pass

    def is_cancelled() -> bool:
        return bool(cancelled is not None and cancelled())

    segments: list[dict] = []
    lang, lang_prob = language, None
    speech_s = 0.0
    model = None
    offset = 0                                        # samples of the file consumed before `buf`
    carry = np.zeros(0, dtype=np.float32)

    with _LOCK:
        for block, eof in read_pcm(path, cancelled, timeout=timeout):
            buf = np.concatenate([carry, block]) if carry.size else block
            del block
            cut = buf.size
            spans: list[tuple[int, int]] = []
            probs = None
            if buf.size and float(np.abs(buf).max()) >= SILENCE_PEAK:
                probs = vad.speech_probabilities(buf)
                spans = vad.speech_spans(buf, probs=probs)
            if spans and not eof and spans[-1][1] >= buf.size - SAMPLE_RATE // 2:
                a, _b = spans[-1]                     # speech runs into the block edge: never cut a word
                if buf.size - a <= MAX_CARRY_SECONDS * SAMPLE_RATE:
                    cut = a
                    spans = spans[:-1]
                else:                                 # non-stop talking: cut at the quietest moment
                    cut = vad.quietest_point(probs, buf.size - 10 * SAMPLE_RATE, buf.size)
                    spans[-1] = (a, cut)
            block_t0 = offset / SAMPLE_RATE
            for group in (vad.chunk_spans(spans, probs, CHUNK_SECONDS) if spans else []):
                _cancel_check(cancelled)
                packed = vad.PackedSpeech(buf, group)
                if packed.seconds < MIN_SPEECH_SECONDS:
                    continue
                if model is None:                     # loaded only once a file really contains speech
                    model = _load_model(model_path, threads)
                pcm = packed.audio
                if pcm.size < int(1.1 * SAMPLE_RATE):  # whisper.cpp refuses inputs shorter than 1 s
                    pcm = np.concatenate([pcm, np.zeros(int(1.1 * SAMPLE_RATE) - pcm.size, np.float32)])
                if lang is None:
                    sample = vad.PackedSpeech(buf, spans).audio[: 30 * SAMPLE_RATE]
                    (lang, p), _ = model.auto_detect_language(sample, offset_ms=0)
                    lang_prob = round(float(p), 3)
                # pywhispercpp params are STICKY across calls on one Model: always pass all of them.
                out = model.transcribe(pcm, abort_callback=is_cancelled, language=lang, translate=False,
                                       no_context=True, suppress_blank=True, token_timestamps=False,
                                       single_segment=False)
                _cancel_check(cancelled)
                speech_s += packed.seconds
                for seg in out:
                    text = clean(seg.text)
                    if not text:
                        continue
                    start = block_t0 + packed.to_original(min(seg.t0 / 100.0, packed.seconds))
                    end = block_t0 + packed.to_original(min(seg.t1 / 100.0, packed.seconds), is_end=True)
                    segments.append({"start": round(start, 2), "end": round(max(end, start), 2), "text": text})
                progress(block_t0 + group[-1][1] / SAMPLE_RATE)
            carry = buf[cut:].copy()
            offset += cut
            progress(offset / SAMPLE_RATE)
            del buf

    done_s = (offset + carry.size) / SAMPLE_RATE
    result["segments"] = collapse_repeats(segments)
    if result["segments"]:
        result["language"] = lang
        result["language_probability"] = lang_prob
    result["speech_seconds"] = round(speech_s, 2)
    result["duration"] = round(total if total else done_s, 2)
    result["elapsed"] = round(time.perf_counter() - t0, 3)
    progress(result["duration"])
    return result


def to_doc(segments: list[dict]) -> tuple[str, list[dict]]:
    """Segments -> (doc_text.transcript, segments rows): one line per segment joined by '\\n', each row
    {char_start, char_end, t_start, t_end} in code points of that text (§6.9)."""
    parts: list[str] = []
    rows: list[dict] = []
    pos = 0
    for s in segments:
        text = " ".join(str(s.get("text") or "").split())
        if not text:
            continue
        if parts:
            pos += 1                                  # the '\n' separator
        rows.append({"char_start": pos, "char_end": pos + len(text), "t_start": float(s["start"]),
                     "t_end": float(s["end"])})
        parts.append(text)
        pos += len(text)
    return "\n".join(parts), rows
