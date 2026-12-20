"""
Voice-activity detection (Silero VAD v6, ONNX) -- finds where speech is, in ~1 s of CPU per hour of audio.

Why the app needs it (all measured in this spike, see FINDINGS.md):
  * whisper.cpp fed a silent/music lead-in can answer "[BLANK_AUDIO]" for the WHOLE file and miss real speech.
  * Whisper models invent text ("You", "Thank you.") on silence and loop on music/noise.
  * Skipping non-speech makes music-only / silent files cost ~nothing.
whisper.cpp ships its own VAD, but it measured ~35 CPU-seconds per minute of audio here, so it is not used.

Deps: onnxruntime, numpy.  Model file: silero_vad_v6.onnx (1.2 MB, MIT licence) -- the batched export that ships
inside the faster-whisper wheel (faster_whisper/assets/).  It is VENDORED into the repo: no download.
"""
from __future__ import annotations

from pathlib import Path

import numpy as np

SR = 16000
WIN = 512          # the model scores 32 ms windows ...
CTX = 64           # ... each prefixed with the last 4 ms of the previous window
DEFAULT_MODEL = Path(__file__).resolve().parent / "vendor" / "silero_vad_v6.onnx"

_session = None


def _get_session(model_path=None):
    global _session
    if _session is None:
        import onnxruntime as ort
        opts = ort.SessionOptions()
        opts.inter_op_num_threads = 1
        opts.intra_op_num_threads = 1          # tiny model: more threads only add contention
        opts.enable_cpu_mem_arena = False
        opts.log_severity_level = 4
        _session = ort.InferenceSession(str(model_path or DEFAULT_MODEL), sess_options=opts,
                                        providers=["CPUExecutionProvider"])
    return _session


def speech_probabilities(audio: np.ndarray, model_path=None) -> np.ndarray:
    """audio: float32 mono 16 kHz in [-1, 1]  ->  one speech probability per 32 ms window."""
    sess = _get_session(model_path)
    n = -(-audio.size // WIN)                                   # ceil
    frames = np.zeros((n, WIN), dtype=np.float32)
    frames.reshape(-1)[: audio.size] = audio
    context = np.zeros((n, CTX), dtype=np.float32)
    context[1:] = frames[:-1, -CTX:]
    x = np.concatenate([context, frames], axis=1)
    h = np.zeros((1, 1, 128), dtype=np.float32)
    c = np.zeros((1, 1, 128), dtype=np.float32)
    out = []
    for i in range(0, n, 1000):       # 1000 windows = 32 s per call (10000 at once cost ~300 MB of RAM)
        p, h, c = sess.run(None, {"input": x[i:i + 1000], "h": h, "c": c})
        out.append(p.reshape(-1))
    return np.concatenate(out) if out else np.zeros(0, dtype=np.float32)


def speech_spans(audio: np.ndarray, *, probs: np.ndarray | None = None, threshold: float = 0.5,
                 min_speech_s: float = 0.25, min_silence_s: float = 1.0, pad_s: float = 0.3,
                 model_path=None) -> list[tuple[int, int]]:
    """-> [(start_sample, end_sample), ...] of speech, padded and merged, in order, non-overlapping.

    probs          pass speech_probabilities(audio) if you already have it
    threshold      probability at which speech starts; it ends once it drops below threshold-0.15
    min_silence_s  gaps shorter than this stay inside one span (keeps sentences together)
    pad_s          margin added on both sides so word onsets/tails are not clipped
    """
    if probs is None:
        probs = speech_probabilities(audio, model_path)
    lo = max(threshold - 0.15, 0.01)
    min_sil = int(min_silence_s * SR / WIN)
    raw: list[list[int]] = []
    start, last_voiced = None, 0
    for i, p in enumerate(probs):
        if start is None:
            if p >= threshold:
                start, last_voiced = i, i
        else:
            if p >= lo:
                last_voiced = i
            elif i - last_voiced > min_sil:
                raw.append([start, last_voiced + 1])
                start = None
    if start is not None:
        raw.append([start, last_voiced + 1])

    pad = int(pad_s * SR)
    spans: list[list[int]] = []
    for a, b in raw:
        a, b = a * WIN, min(b * WIN, audio.size)
        if b - a < min_speech_s * SR:
            continue
        a, b = max(0, a - pad), min(audio.size, b + pad)
        if spans and a <= spans[-1][1]:
            spans[-1][1] = b                                    # padding made them touch: merge
        else:
            spans.append([a, b])
    return [(a, b) for a, b in spans]


def quietest_point(probs: np.ndarray, lo_sample: int, hi_sample: int) -> int:
    """Sample index of the least speech-like 32 ms window in [lo_sample, hi_sample): the best place to cut."""
    w0, w1 = lo_sample // WIN, max(lo_sample // WIN + 1, hi_sample // WIN)
    return (w0 + int(np.argmin(probs[w0:w1]))) * WIN + WIN // 2


def chunk_spans(spans: list[tuple[int, int]], probs: np.ndarray, max_s: float = 28.0) -> list[list[tuple[int, int]]]:
    """Group speech spans into chunks of at most `max_s` seconds of speech -- one Whisper window each.

    Each chunk is then transcribed INDEPENDENTLY.  This is what makes long files reliable: Whisper never has
    to carry its position ("seek") or its previous text across windows, which is where it loses content or
    starts looping (measured: exp_decode_offsets.py).  Spans longer than max_s are split at the least
    speech-like point in their second half.
    """
    pieces: list[tuple[int, int]] = []
    limit = int(max_s * SR)
    for a, b in spans:
        while b - a > limit:
            cut = quietest_point(probs, a + limit // 2, a + limit)
            pieces.append((a, cut))
            a = cut
        pieces.append((a, b))
    chunks: list[list[tuple[int, int]]] = []
    cur: list[tuple[int, int]] = []
    cur_len = 0
    for a, b in pieces:
        if cur and cur_len + (b - a) > limit:
            chunks.append(cur)
            cur, cur_len = [], 0
        cur.append((a, b))
        cur_len += b - a
    if cur:
        chunks.append(cur)
    return chunks


class PackedSpeech:
    """Speech spans glued together into one array (what Whisper gets) + the way back to file time."""

    def __init__(self, audio: np.ndarray, spans: list[tuple[int, int]]):
        self.spans = spans
        self.audio = np.concatenate([audio[a:b] for a, b in spans]) if spans else np.zeros(0, np.float32)
        lengths = np.array([b - a for a, b in spans], dtype=np.int64)
        self._packed_start = np.concatenate([[0], np.cumsum(lengths)[:-1]]) / SR if spans else np.zeros(0)
        self._orig_start = np.array([a for a, _ in spans]) / SR
        self._orig_end = np.array([b for _, b in spans]) / SR

    @property
    def seconds(self) -> float:
        return self.audio.size / SR

    def to_original(self, t: float, is_end: bool = False) -> float:
        """Map a time in the packed audio back to a time in the original audio."""
        if not self.spans:
            return t
        probe = t - 1e-3 if is_end else t                       # an end AT a seam belongs to the earlier span
        i = int(np.searchsorted(self._packed_start, probe, side="right")) - 1
        i = min(max(i, 0), len(self.spans) - 1)
        return float(min(self._orig_start[i] + (t - self._packed_start[i]), self._orig_end[i]))


if __name__ == "__main__":
    import subprocess, sys, time
    raw = subprocess.run(["/opt/homebrew/bin/ffmpeg", "-nostdin", "-v", "error", "-i", sys.argv[1], "-vn",
                          "-ac", "1", "-ar", "16000", "-f", "f32le", "-"], capture_output=True, check=True).stdout
    a = np.frombuffer(raw, np.float32)
    t = time.perf_counter(); pr = speech_probabilities(a); spans = speech_spans(a, probs=pr); dt = time.perf_counter() - t
    speech = sum(b - s for s, b in spans) / SR
    print(f"{sys.argv[1]}: {a.size/SR:.1f}s audio, {speech:.1f}s speech in {len(spans)} spans "
          f"-> {len(chunk_spans(spans, pr))} chunks, VAD took {dt:.2f}s")
    print([(round(s / SR, 1), round(b / SR, 1)) for s, b in spans][:30])
