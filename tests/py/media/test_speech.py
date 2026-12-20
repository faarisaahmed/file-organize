"""Speech-to-text and VAD (sift.media.speech, sift.media.vad; docs/SPEC.md §7.1, §14.1 P04)."""
from __future__ import annotations

import numpy as np
import pytest

from sift.errors import SiftError

S = pytest.importorskip("sift.media.speech")
vad = pytest.importorskip("sift.media.vad")
SR = 16000


def _tone(seconds, freq=220.0, amp=0.3):
    t = np.arange(int(seconds * SR)) / SR
    return (amp * np.sin(2 * np.pi * freq * t)).astype(np.float32)


# --------------------------------------------------------------------------------------------- VAD chunking
def test_chunks_never_exceed_28s_of_speech():
    # one 70 s span and several short ones: every chunk carries <= 28 s of audio
    n = 120 * SR
    probs = np.full(n // vad.WIN + 1, 0.9, dtype=np.float32)
    probs[::37] = 0.2                                    # a few quieter windows to cut at
    spans = [(0, 70 * SR), (72 * SR, 80 * SR), (81 * SR, 90 * SR), (91 * SR, 119 * SR)]
    chunks = vad.chunk_spans(spans, probs, 28.0)
    assert chunks
    for ch in chunks:
        assert sum(b - a for a, b in ch) <= 28 * SR
    covered = sum(b - a for ch in chunks for a, b in ch)
    assert covered == sum(b - a for a, b in spans)       # nothing lost by splitting


def test_packed_speech_maps_back_to_file_time():
    audio = np.zeros(60 * SR, dtype=np.float32)
    spans = [(5 * SR, 10 * SR), (30 * SR, 34 * SR)]
    p = vad.PackedSpeech(audio, spans)
    assert p.seconds == pytest.approx(9.0)
    assert p.to_original(0.0) == pytest.approx(5.0)
    assert p.to_original(6.0) == pytest.approx(31.0)
    assert p.to_original(5.0, is_end=True) == pytest.approx(10.0)


def test_vad_on_real_speech_fixture(fixtures_tree, needs_ffmpeg):
    fx, _ = fixtures_tree
    path = fx / "audio" / "New Recording 12.m4a"
    if not path.exists():
        pytest.skip("speech fixture not generated (no say/espeak-ng)")
    blocks = list(S.read_pcm(str(path)))
    audio = np.concatenate([b for b, _ in blocks])
    assert blocks[-1][1] is True
    probs = vad.speech_probabilities(audio)
    spans = vad.speech_spans(audio, probs=probs)
    assert spans and spans[0][0] < 1 * SR
    silence = np.zeros(10 * SR, dtype=np.float32)
    assert vad.speech_spans(silence) == []
    assert vad.speech_spans(_tone(5)) == []                # a pure tone is not speech


def test_read_pcm_blocks_and_eof(fixtures_tree, needs_ffmpeg):
    fx, _ = fixtures_tree
    blocks = list(S.read_pcm(str(fx / "audio" / "song.mp3"), block_seconds=2.0))
    assert len(blocks) >= 2
    assert all(not eof for _, eof in blocks[:-1]) and blocks[-1][1]
    assert all(b.dtype == np.float32 for b, _ in blocks)


def test_read_pcm_errors(tmp_path, needs_ffmpeg):
    bad = tmp_path / "bad.mp3"
    bad.write_bytes(b"ID3" + b"\x00" * 64 + b"garbage" * 100)
    with pytest.raises(SiftError) as ei:
        list(S.read_pcm(str(bad)))
    assert ei.value.code in ("E_CODEC", "E_CORRUPT")
    link = tmp_path / "l.mp3"
    link.symlink_to(bad)
    with pytest.raises(SiftError) as ei:
        list(S.read_pcm(str(link)))
    assert ei.value.code == "E_IO"


# --------------------------------------------------------------------------------------------- clean-up
def test_clean_drops_sound_annotations():
    for junk in ("[BLANK_AUDIO]", "(upbeat music)", "*music*", "♪♪", " ... ", "[MUSIC PLAYING]"):
        assert S.clean(junk) == ""
    assert S.clean(" Deploy the staging server. ") == "Deploy the staging server."


def test_collapse_repeats():
    segs = [{"start": i, "end": i + 1, "text": "Thank you."} for i in range(5)] + \
           [{"start": 9, "end": 10, "text": "Bye"}]
    out = S.collapse_repeats(segs)
    assert [s["text"] for s in out] == ["Thank you.", "Thank you.", "Bye"]


def test_to_doc_offsets():
    text, rows = S.to_doc([{"start": 0.0, "end": 1.5, "text": " Hello  there "},
                           {"start": 2.0, "end": 3.0, "text": ""},
                           {"start": 4.0, "end": 5.0, "text": "𠀋 again"}])
    assert text == "Hello there\n𠀋 again"
    assert rows == [{"char_start": 0, "char_end": 11, "t_start": 0.0, "t_end": 1.5},
                    {"char_start": 12, "char_end": 19, "t_start": 4.0, "t_end": 5.0}]


# --------------------------------------------------------------------------------------------- transcription
def test_missing_model_fails_before_decoding(tmp_path, fixtures_tree):
    fx, _ = fixtures_tree
    with pytest.raises(S.ModelNotInstalled):
        S.transcribe(str(fx / "audio" / "song.mp3"), str(tmp_path / "nope.bin"))


def test_unloadable_model_is_a_retryable_model_error_not_a_corrupt_file(tmp_path, monkeypatch):
    """A damaged model is the model's fault: E_IO (retryable; the models service re-blocks the tasks), never
    E_CORRUPT on the user's file. A file that is not a ggml model never reaches whisper.cpp (it crashes on it)."""
    from sift.media import stagekit as K
    junk = tmp_path / "junk.bin"
    junk.write_bytes(b"\x00" * 4096)
    with pytest.raises(SiftError) as ei:
        S._load_model(str(junk), 1)
    assert ei.value.code == "E_IO" and ei.value.details.get("reason") == "model_load"
    res = K.from_exception(ei.value, None, "p")
    assert res.error["code"] == "E_IO" and res.error["retry"] is True
    # right magic, but whisper.cpp refuses it
    model = tmp_path / "bad-ggml.bin"
    model.write_bytes(S.GGML_MAGIC + b"\x01" * 4096)
    pywhisper = pytest.importorskip("pywhispercpp.model")

    def boom(*a, **k):
        raise RuntimeError("failed to load model")
    monkeypatch.setattr(pywhisper, "Model", boom)
    S._MODELS.clear()
    with pytest.raises(SiftError) as ei:
        S._load_model(str(model), 1)
    assert ei.value.code == "E_IO" and ei.value.details.get("reason") == "model_load"
    assert K.from_exception(ei.value, None, "p").error["retry"] is True


def test_transcribe_say_fixture_with_segment_times(fixtures_tree, whisper_model, needs_ffmpeg):
    fx, _ = fixtures_tree
    path = fx / "audio" / "New Recording 12.m4a"
    if not path.exists():
        pytest.skip("speech fixture not generated (no say/espeak-ng)")
    progress = []
    r = S.transcribe(str(path), whisper_model, on_progress=lambda d, t: progress.append(d))
    text = " ".join(s["text"] for s in r["segments"]).lower()
    assert "passport" in text and "drawer" in text
    assert r["language"] == "en" and r["has_audio"]
    first = r["segments"][0]
    assert 0.0 <= first["start"] <= 1.0 and first["end"] <= r["duration"] + 0.5
    assert progress and progress == sorted(progress)


def test_transcribe_video_audio_track(fixtures_tree, whisper_model, needs_ffmpeg):
    fx, _ = fixtures_tree
    r = S.transcribe(str(fx / "video" / "Screen Recording 2024-06-02.mov"), whisper_model)
    if not r["has_audio"]:
        pytest.skip("video fixture built without a speech track")
    assert "staging server" in " ".join(s["text"] for s in r["segments"]).lower()


def test_music_and_no_audio_give_empty_transcripts(fixtures_tree, whisper_model, needs_ffmpeg):
    fx, _ = fixtures_tree
    music = S.transcribe(str(fx / "audio" / "song.mp3"), whisper_model)
    assert music["segments"] == [] and music["language"] is None and music["has_audio"]
    silent = S.transcribe(str(fx / "video" / "clip.webm"), whisper_model)
    assert silent["segments"] == [] and not silent["has_audio"]


def test_transcribe_cancel(fixtures_tree, whisper_model, needs_ffmpeg):
    fx, _ = fixtures_tree
    path = fx / "audio" / "New Recording 12.m4a"
    if not path.exists():
        pytest.skip("speech fixture not generated")
    with pytest.raises(SiftError) as ei:
        S.transcribe(str(path), whisper_model, cancelled=lambda: True)
    assert ei.value.code == "E_CANCELLED"
    # the module still works afterwards
    assert S.transcribe(str(path), whisper_model)["segments"]
