"""
Local speech-to-text for Sift:  whisper.cpp on the Metal GPU (pywhispercpp wheel) + Silero VAD (onnxruntime).

    from transcribe import transcribe
    result = transcribe("/path/to/anything.mp4", model_dir="/app/data/models",
                        on_progress=lambda done_s, total_s: ...)
    # -> {"language": "en", "duration": 58.0, "segments": [{"start": 0.0, "end": 3.8, "text": "..."}], ...}

Pipeline
    ffmpeg pipe (any container/codec) -> 16 kHz mono PCM, read in ~5 minute blocks
    -> Silero VAD marks where speech is (music, noise and silence never reach Whisper)
    -> speech is grouped into chunks of <= 28 s; every chunk is transcribed INDEPENDENTLY by whisper.cpp
    -> chunk timestamps are mapped back to positions in the original file

Guarantees (all exercised by test_transcribe.py / prove_offline.py in this spike)
  * NO network.  The model is a plain file in `model_dir`; this module imports no HTTP client and never
    downloads.  A missing model raises ModelNotInstalled.  (download_models.py is the only opt-in online step.)
  * Reads the source file only (through an ffmpeg pipe).  Never writes next to it; no temp audio files.
  * Bounded memory for long files (blocks), progress callbacks, cooperative cancellation.
  * Silent / music-only / no-audio-track / corrupt files return cleanly (empty segments or a typed error).

Pip:   pywhispercpp==1.5.1  onnxruntime==1.23.2  numpy==2.2.6     System: ffmpeg + ffprobe
Files: <model_dir>/ggml-{tiny,base,small}.bin   Whisper weights (one-time opt-in download)
       vendor/silero_vad_v6.onnx                1.2 MB VAD model, vendored in the repo (see vad.py)
"""
from __future__ import annotations

import json
import os
import re
import shutil
import subprocess
import tempfile
import threading
import time
from pathlib import Path
from typing import Callable, Iterator, Optional

import numpy as np

import vad

SAMPLE_RATE = 16000
BLOCK_SECONDS = 300          # audio is pulled from ffmpeg in blocks of this length (~19 MB float32 each)
MAX_CARRY_SECONDS = 60       # an utterance that straddles a block edge is carried into the next block
CHUNK_SECONDS = 28.0         # max speech per Whisper call (Whisper's window is 30 s)
MIN_SPEECH_SECONDS = 0.4     # a chunk with less speech than this is ignored
SILENCE_PEAK = 10 ** (-60 / 20)   # blocks peaking below -60 dBFS skip even the VAD

ProgressFn = Callable[[float, Optional[float]], None]   # (seconds_done, total_seconds_or_None)


class TranscribeError(Exception):
    """Base class. `.code` is a stable string the indexer can store next to the file."""
    code = "error"


class ModelNotInstalled(TranscribeError):
    code = "model_missing"


class FfmpegNotFound(TranscribeError):
    code = "ffmpeg_missing"


class DecodeError(TranscribeError):
    code = "decode_failed"


class Cancelled(TranscribeError):
    code = "cancelled"


# --------------------------------------------------------------------------------------------------------------
# ffmpeg / ffprobe
# --------------------------------------------------------------------------------------------------------------
def find_tool(name: str) -> str:
    """Locate ffmpeg/ffprobe.  An app launched from Finder does NOT inherit the shell PATH, so
    /opt/homebrew/bin is checked explicitly.  SIFT_FFMPEG / SIFT_FFPROBE override."""
    for c in (os.environ.get(f"SIFT_{name.upper()}"), shutil.which(name),
              f"/opt/homebrew/bin/{name}", f"/usr/local/bin/{name}"):
        if c and os.path.isfile(c) and os.access(c, os.X_OK):
            return c
    raise FfmpegNotFound(f"{name} not found (looked in PATH, /opt/homebrew/bin, /usr/local/bin)")


def probe_audio(path: str) -> dict:
    """-> {"has_audio": bool, "duration": float|None, "codec": str|None}."""
    cmd = [find_tool("ffprobe"), "-v", "error", "-select_streams", "a",
           "-show_entries", "stream=codec_name,duration:format=duration", "-of", "json", str(path)]
    p = subprocess.run(cmd, capture_output=True, text=True, timeout=120, stdin=subprocess.DEVNULL)
    if p.returncode != 0:
        raise DecodeError(p.stderr.strip()[-300:] or "ffprobe failed")
    info = json.loads(p.stdout or "{}")
    streams = info.get("streams") or []

    def _f(x):
        try:
            return float(x)
        except (TypeError, ValueError):
            return None

    duration = _f((info.get("format") or {}).get("duration"))
    if streams and _f(streams[0].get("duration")):
        duration = _f(streams[0]["duration"])          # audio stream length beats container length
    return {"has_audio": bool(streams), "duration": duration,
            "codec": streams[0].get("codec_name") if streams else None}


def read_pcm(path: str, cancel: Optional[threading.Event] = None,
             block_seconds: float = BLOCK_SECONDS) -> Iterator[tuple[np.ndarray, bool]]:
    """Stream any media file as 16 kHz mono float32.  Yields (samples, is_last_block).

    ffmpeg picks the best audio stream when a file has several, downmixes and resamples.  A damaged tail
    is tolerated (whatever decoded is kept); a file that yields no audio at all raises DecodeError.
    """
    cmd = [find_tool("ffmpeg"), "-nostdin", "-hide_banner", "-loglevel", "error",
           "-i", str(path), "-vn", "-sn", "-dn", "-ac", "1", "-ar", str(SAMPLE_RATE), "-f", "s16le", "-"]
    errf = tempfile.TemporaryFile()                    # not a PIPE: a chatty ffmpeg could deadlock us
    proc = subprocess.Popen(cmd, stdout=subprocess.PIPE, stderr=errf, stdin=subprocess.DEVNULL)
    want = int(block_seconds * SAMPLE_RATE) * 2        # bytes of s16le per block
    got_any = False
    try:
        pending = b""
        while True:
            parts, need = [pending], want - len(pending)
            while need > 0:
                if cancel is not None and cancel.is_set():
                    raise Cancelled()
                b = proc.stdout.read(min(need, 1 << 20))
                if not b:
                    break
                parts.append(b)
                need -= len(b)
            raw = b"".join(parts)
            eof = need > 0
            if not eof:                                # peek so the last block is flagged correctly
                pending = proc.stdout.read(2)
                eof = len(pending) == 0
            else:
                pending = b""
            raw = raw[: len(raw) - (len(raw) % 2)]
            if raw:
                got_any = True
                yield np.frombuffer(raw, dtype=np.int16).astype(np.float32) / 32768.0, eof
            if eof:
                break
        rc = proc.wait(timeout=30)
        if not got_any:
            errf.seek(0)
            raise DecodeError(errf.read().decode("utf-8", "replace").strip()[-300:]
                              or f"no audio decoded (ffmpeg exit {rc})")
    finally:
        if proc.poll() is None:
            proc.kill()
            proc.wait()
        proc.stdout.close()
        errf.close()


# --------------------------------------------------------------------------------------------------------------
# model handling
# --------------------------------------------------------------------------------------------------------------
_MODELS: dict[tuple[str, str], object] = {}
_LOCK = threading.Lock()      # a whisper context is not re-entrant: one transcription at a time per process
NATIVE_LOG: list[str] = []    # last lines whisper.cpp / ggml logged (diagnostics only)


def _on_native_log(level: int, text: str) -> None:
    """Receives every whisper.cpp / ggml log line instead of letting it flood the process's stderr."""
    NATIVE_LOG.append(text.rstrip())
    if len(NATIVE_LOG) > 200:
        del NATIVE_LOG[:100]


def model_file(model_dir, size: str = "base") -> Path:
    return Path(model_dir) / f"ggml-{size}.bin"


def _load_model(model_dir, size: str, threads: int):
    key = (str(Path(model_dir).resolve()), size)
    if key in _MODELS:
        return _MODELS[key]
    path = model_file(model_dir, size)
    if not path.is_file():
        raise ModelNotInstalled(f"speech model not installed: {path}")
    from pywhispercpp.model import Model      # imported lazily: the app starts fine without the wheel
    import _pywhispercpp as pw
    pw.whisper_log_set(_on_native_log)
    # A FULL PATH is passed, so pywhispercpp's own "download by model name" code path is never taken.
    # Greedy decoding (the default) on purpose: beam search measured 1.3-1.9x slower with no accuracy gain.
    model = Model(str(path), n_threads=threads, print_progress=False, print_realtime=False,
                  print_timestamps=False)
    _MODELS.clear()                           # keep at most one model in RAM
    _MODELS[key] = model
    return model


def unload_models() -> None:
    """Free the model (0.2-0.8 GB incl. GPU buffers) when the indexer goes idle."""
    with _LOCK:
        _MODELS.clear()


# --------------------------------------------------------------------------------------------------------------
# text clean-up
# --------------------------------------------------------------------------------------------------------------
# whisper.cpp writes sound annotations such as "[BLANK_AUDIO]", "[MUSIC PLAYING]", "(upbeat music)", "*music*",
# "♪♪".  They are not speech and would make every such file match a search for "music", so they are dropped.
_NON_SPEECH = re.compile(r"^\s*(?:[\[\(\*♪][^\]\)\*]*[\]\)\*♪]?|[♪\s\.\-–—…]+)\s*$")


def _clean(text: str) -> str:
    text = text.replace("\ufffd", "").strip()          # half a UTF-8 character at a token boundary
    return "" if _NON_SPEECH.match(text) else text


def _collapse_repeats(segments: list[dict], max_run: int = 2) -> list[dict]:
    """Whisper can get stuck repeating one line.  Keep at most `max_run` identical consecutive segments."""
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


# --------------------------------------------------------------------------------------------------------------
# public API
# --------------------------------------------------------------------------------------------------------------
def transcribe(path: str, model_dir: str, on_progress: Optional[ProgressFn] = None, *,
               model_size: str = "base", language: Optional[str] = None,
               cancel: Optional[threading.Event] = None, threads: int = 4) -> dict:
    """Transcribe the audio of any media file, fully on-device.

    path         any audio/video file ffmpeg understands
    model_dir    app-owned folder containing ggml-<model_size>.bin
    on_progress  on_progress(seconds_done, total_seconds_or_None); called about once per 28 s of speech and
                 once per block, on the calling thread.  Keep it cheap.
    language     ISO code such as "en" to skip auto-detection; None = auto-detect on the first ~30 s of speech,
                 then that language is used for the whole file
    cancel       threading.Event; set it from another thread -> raises Cancelled within ~1-2 s

    Returns {"language": str|None, "language_probability": float|None, "duration": float,
             "segments": [{"start": s, "end": s, "text": str}, ...],
             "has_audio": bool, "speech_seconds": float, "model": str, "engine": str, "elapsed": float}
    `language` is None and `segments` is [] when no speech was found (silent / music-only / no audio track).
    Raises ModelNotInstalled, FfmpegNotFound, DecodeError, Cancelled.
    """
    t0 = time.perf_counter()
    result = {"language": None, "language_probability": None, "duration": 0.0, "segments": [],
              "has_audio": False, "speech_seconds": 0.0,
              "model": f"ggml-{model_size}", "engine": "whisper.cpp", "elapsed": 0.0}
    # Fail on a missing model BEFORE spending time decoding anything.
    if not model_file(model_dir, model_size).is_file():
        raise ModelNotInstalled(f"speech model not installed: {model_file(model_dir, model_size)}")

    info = probe_audio(path)
    if not info["has_audio"]:
        result["elapsed"] = round(time.perf_counter() - t0, 3)
        return result                                   # e.g. a screen recording without sound
    result["has_audio"] = True
    total = info["duration"]

    def progress(done: float) -> None:
        if on_progress is not None:
            try:
                on_progress(min(done, total) if total else done, total)
            except Exception:
                pass                                    # a UI bug must not kill a transcription

    def cancelled() -> bool:
        return cancel is not None and cancel.is_set()

    segments: list[dict] = []
    lang, lang_prob = language, None
    speech_s = 0.0
    model = None
    offset = 0                                          # samples of the file consumed before `buf`
    carry = np.zeros(0, dtype=np.float32)

    with _LOCK:
        for block, eof in read_pcm(path, cancel):
            buf = np.concatenate([carry, block]) if carry.size else block
            del block
            cut = buf.size                              # samples of `buf` finished in this round
            spans: list[tuple[int, int]] = []
            probs = None
            if float(np.abs(buf).max()) >= SILENCE_PEAK:        # digital silence skips even the VAD
                probs = vad.speech_probabilities(buf)
                spans = vad.speech_spans(buf, probs=probs)
            if spans and not eof and spans[-1][1] >= buf.size - SAMPLE_RATE // 2:
                # Speech runs into the block edge.  Never cut a word in half:
                a, b = spans[-1]
                if buf.size - a <= MAX_CARRY_SECONDS * SAMPLE_RATE:
                    cut = a                             # carry the whole utterance into the next block
                    spans = spans[:-1]
                else:                                   # non-stop talking: cut at the quietest moment
                    cut = vad.quietest_point(probs, buf.size - 10 * SAMPLE_RATE, buf.size)
                    spans[-1] = (a, cut)
            block_t0 = offset / SAMPLE_RATE

            for group in (vad.chunk_spans(spans, probs, CHUNK_SECONDS) if spans else []):
                if cancelled():
                    raise Cancelled()
                packed = vad.PackedSpeech(buf, group)
                if packed.seconds < MIN_SPEECH_SECONDS:
                    continue
                if model is None:                       # loaded only once a file really contains speech
                    model = _load_model(model_dir, model_size, threads)
                pcm = packed.audio
                if pcm.size < int(1.1 * SAMPLE_RATE):   # whisper.cpp refuses inputs shorter than 1 s
                    pcm = np.concatenate([pcm, np.zeros(int(1.1 * SAMPLE_RATE) - pcm.size, np.float32)])
                if lang is None:
                    # Detect once, on up to 30 s of real speech, then pin it for the whole file.
                    sample = vad.PackedSpeech(buf, spans).audio[: 30 * SAMPLE_RATE]
                    (lang, p), _ = model.auto_detect_language(sample, offset_ms=0)
                    lang_prob = round(float(p), 3)
                # NB: pywhispercpp params are STICKY across calls on one Model -> always pass all of them.
                # no_context=True: chunks are independent; feeding previous text back in caused loops.
                out = model.transcribe(pcm, abort_callback=(cancel.is_set if cancel is not None else None),
                                       language=lang, translate=False, no_context=True, suppress_blank=True,
                                       token_timestamps=False, single_segment=False)
                if cancelled():
                    raise Cancelled()
                speech_s += packed.seconds
                for seg in out:
                    text = _clean(seg.text)
                    if not text:
                        continue
                    # whisper.cpp times are centiseconds inside the packed chunk -> seconds in the file
                    start = block_t0 + packed.to_original(min(seg.t0 / 100.0, packed.seconds))
                    end = block_t0 + packed.to_original(min(seg.t1 / 100.0, packed.seconds), is_end=True)
                    segments.append({"start": round(start, 2), "end": round(max(end, start), 2), "text": text})
                progress(block_t0 + group[-1][1] / SAMPLE_RATE)

            carry = buf[cut:].copy()
            offset += cut
            progress(offset / SAMPLE_RATE)
            del buf

    done_s = (offset + carry.size) / SAMPLE_RATE
    result["segments"] = _collapse_repeats(segments)
    if result["segments"]:
        result["language"] = lang
        result["language_probability"] = lang_prob      # None when the caller forced a language
    result["speech_seconds"] = round(speech_s, 2)
    result["duration"] = round(total if total else done_s, 2)
    result["elapsed"] = round(time.perf_counter() - t0, 3)
    progress(result["duration"])
    return result


def full_text(result: dict) -> str:
    """What goes into the FTS5 index."""
    return " ".join(s["text"] for s in result["segments"])


if __name__ == "__main__":
    import sys

    here = Path(__file__).resolve().parent
    res = transcribe(sys.argv[1], sys.argv[2] if len(sys.argv) > 2 else str(here / "models" / "ggml"),
                     on_progress=lambda d, t: print(f"\r  {d:7.1f}s / {t or 0:.1f}s", end="", file=sys.stderr),
                     model_size=sys.argv[3] if len(sys.argv) > 3 else "base")
    print(file=sys.stderr)
    print(json.dumps(res, indent=1, ensure_ascii=False))
