"""On-screen text in videos (sift.media.video_text; docs/SPEC.md §7.1, §14.1 P04: timestamps within ±1 s)."""
from __future__ import annotations

import pytest

from sift.errors import SiftError

VT = pytest.importorskip("sift.media.video_text")
QUOTA_T = 10.0                                    # the fixture shows "Error: disk quota exceeded" from 10 s to 20 s


@pytest.mark.parametrize("rel", ["video/Screen Recording 2024-06-02.mov", "video/clip.webm"])
def test_video_text_finds_on_screen_text_with_timestamps(fixtures_tree, needs_ffmpeg, rel):
    fx, _ = fixtures_tree
    stats: dict = {}
    lines = VT.video_text(str(fx / rel), stats=stats)
    hit = next(l for l in lines if "disk quota" in l["text"].lower())
    assert abs(hit["t_start"] - QUOTA_T) <= 1.0
    assert hit["t_end"] >= 19.0 and hit["t_end"] <= 20.0 + 1e-6
    assert stats["sampled"] >= 19 and stats["ocr"] <= 6      # smart gate: static frames are not re-OCRed
    x, y, w, h = hit["box"]
    assert 0 <= x < 1 and 0 <= y < 1 and w > 0 and h > 0
    text, rows = VT.to_doc(lines)
    assert "disk quota exceeded" in text.lower()
    for r in rows:
        assert text[r["char_start"]:r["char_end"]] in [l["text"] for l in lines]
        assert r["t_start"] <= r["t_end"]


def test_probe_reports_display_size(fixtures_tree, needs_ffmpeg):
    fx, _ = fixtures_tree
    info = VT.probe(str(fx / "video" / "Screen Recording 2024-06-02.mov"))
    assert info["ok"] and info["has_video"]
    assert info["video"]["width"] > 0 and info["video"]["height"] > 0
    assert 19 <= info["duration"] <= 21
    bad = VT.probe(str(fx / "docs" / "memo.rtf"))
    assert not bad["ok"] or not bad["has_video"]


def test_audio_only_file_has_no_video_text(fixtures_tree, needs_ffmpeg):
    fx, _ = fixtures_tree
    assert VT.video_text(str(fx / "audio" / "song.mp3")) == []


def test_garbage_raises_corrupt(tmp_path, needs_ffmpeg):
    p = tmp_path / "broken.mp4"
    p.write_bytes(b"\x00\x00\x00\x18ftypmp42" + b"\x13" * 4000)
    with pytest.raises(SiftError) as ei:
        VT.video_text(str(p))
    assert ei.value.code in ("E_CORRUPT", "E_CODEC")


def test_cancel(fixtures_tree, needs_ffmpeg):
    fx, _ = fixtures_tree
    with pytest.raises(SiftError) as ei:
        VT.video_text(str(fx / "video" / "clip.webm"), cancelled=lambda: True)
    assert ei.value.code == "E_CANCELLED"


def test_keyframe_gap(tmp_path, fixtures_tree, needs_ffmpeg):
    from sift import ffmpeg
    fx, _ = fixtures_tree
    out = tmp_path / "gop.mp4"
    # re-encode a fixture with a fixed 2 s GOP (10 fps, keyframe every 20 frames), through sift.ffmpeg as well
    cp = ffmpeg.run(["-an", "-vf", "fps=10", "-c:v", "libx264", "-g", "20", "-keyint_min", "20", "-sc_threshold", "0",
                     "-pix_fmt", "yuv420p", "-y", str(out)], input_path=str(fx / "video" / "clip.webm"), timeout=120)
    assert cp.returncode == 0 and out.stat().st_size > 0
    info = VT.probe(str(out))
    gap = VT.keyframe_gap(str(out), info)
    assert gap is not None and abs(gap - 2.0) < 0.3
    # long-video path (keyframes only), forced on for this 20 s clip by lowering the threshold
    stats: dict = {}
    lines = VT.video_text(str(out), keyframes_after=5, stats=stats)
    assert stats["keyframes_only"] is True and not stats["hwaccel"]
    hit = next(l for l in lines if "disk quota" in l["text"].lower())
    assert abs(hit["t_start"] - QUOTA_T) <= 2.0


def test_ffmpeg_goes_through_sift_ffmpeg(fixtures_tree, needs_ffmpeg, monkeypatch):
    """Every decode runs through sift.ffmpeg.run (whitelist injected there), never a direct subprocess."""
    from sift import ffmpeg
    seen = []
    real = ffmpeg.run

    def spy(args, **kw):
        seen.append((list(args), kw))
        return real(args, **kw)
    monkeypatch.setattr(ffmpeg, "run", spy)
    fx, _ = fixtures_tree
    VT.video_text(str(fx / "video" / "clip.webm"))
    assert seen and all(a[-1] == "pipe:1" for a, _ in seen)
    cmd = ffmpeg.command_preview(seen[0][0], input_path="/x.webm", pre_input=seen[0][1].get("pre_input"))
    assert "-protocol_whitelist" in cmd and cmd[cmd.index("-protocol_whitelist") + 1] == "file,pipe"


# ------------------------------------------------------------------------------------------- tracker unit tests
def _ln(text, box=(0.1, 0.4, 0.5, 0.05), conf=1.0):
    return {"text": text, "box": list(box), "conf": conf}


def test_tracker_merges_typing_and_jitter():
    tr = VT.LineTracker()
    tr.update(0.0, [_ln("git push orig")])
    tr.update(1.0, [_ln("git push origin main")])     # typed prefix: same track
    tr.update(2.0, [_ln("git push origin main")])
    tr.update(3.0, [_ln("git push origln main")])     # OCR jitter: fuzzy match
    tr.update(4.0, [])
    tr.update(5.0, [])
    out = tr.finish(6.0)
    assert len(out) == 1
    assert out[0]["text"] == "git push origin main"   # the reading on screen longest wins
    assert out[0]["t_start"] == 0.0 and out[0]["t_end"] == 4.0


def test_tracker_clock_digits_one_track_and_noise_dropped():
    tr = VT.LineTracker()
    for t in range(5):
        tr.update(float(t), [_ln(f"Elapsed 00:0{t}"), _ln("42", box=(0.8, 0.9, 0.05, 0.03))])
    out = tr.finish(5.0)
    assert len(out) == 1 and out[0]["text"].startswith("Elapsed 00:0")


def test_tracker_latin_only_drops_lookalikes():
    tr = VT.LineTracker(latin_only=True)
    tr.update(0.0, [_ln("сотаасаат"), _ln("Normal words")])
    out = tr.finish(1.0)
    assert [o["text"] for o in out] == ["Normal words"]


def test_to_doc_offsets_are_code_points():
    lines = [{"t_start": 1.0, "t_end": 2.0, "text": "Café 😀 menu", "box": [0.1, 0.1, 0.2, 0.05]},
             {"t_start": 3.0, "t_end": 4.0, "text": "𠀋 second", "box": [0.1, 0.2, 0.2, 0.05]}]
    text, rows = VT.to_doc(lines)
    assert text == "Café 😀 menu\n𠀋 second"
    assert rows[1]["char_start"] == len("Café 😀 menu") + 1
    assert text[rows[1]["char_start"]:rows[1]["char_end"]] == "𠀋 second"


class _FakeStream:
    """Stands in for FFStream: yields `frames` raw frames, then EOF with `error` set (as when sift.ffmpeg.run raised
    E_TIMEOUT after ffmpeg's time limit, or could not run at all)."""

    def __init__(self, frames, error, frame_bytes):
        self.frames, self.error, self.frame_bytes = frames, error, frame_bytes
        self.returncode, self.stderr_tail = None, ""

    def readinto(self, mv):
        if self.frames <= 0:
            return 0
        self.frames -= 1
        mv[:] = bytes(len(mv))
        return len(mv)

    def close(self, wait=10.0):
        pass


def _fake_video(monkeypatch, frames, error):
    from sift.media import video_text as VT
    from sift.media import vision as V
    info = {"ok": True, "has_video": True, "duration": 60.0,
            "video": {"width": 64, "height": 48, "codec": "h264", "stream_index": 0, "duration": 60.0}}
    monkeypatch.setattr(VT, "FFStream", lambda args, **kw: _FakeStream(frames, error, 64 * 48 * 3))
    monkeypatch.setattr(V, "ocr_raw", lambda *a, **k: [{"text": "Quarterly kestrel report", "box": [0.1, 0.1, 0.5, 0.1]}])
    return VT, info


@pytest.mark.parametrize("error, code", [(SiftError("E_TIMEOUT", "ffmpeg took too long"), "E_TIMEOUT"),
                                         (FileNotFoundError("ffmpeg not found"), "E_IO")])
def test_stream_error_after_frames_is_not_a_partial_success(monkeypatch, tmp_path, error, code):
    """ffmpeg stopped (its time limit) after 2 sampled frames: the text of those 2 frames is NOT stored as the
    video's text (StageResult has no truncation flag): E_TIMEOUT (retried) or E_IO."""
    VT, info = _fake_video(monkeypatch, 2, error)
    with pytest.raises(SiftError) as ei:
        VT.video_text(str(tmp_path / "clip.mp4"), languages=["en-US"], info=info, gate="none", hwaccel=False)
    assert ei.value.code == code
    # through the stage: a retryable error, never a done result with partial text
    from sift.media import stagekit as K
    res = K.from_exception(ei.value, None, "p")
    assert res.error["code"] == code and res.error["retry"] is True and res.doc is None


def test_stream_without_error_returns_its_lines(monkeypatch, tmp_path):
    VT, info = _fake_video(monkeypatch, 2, None)
    segs = VT.video_text(str(tmp_path / "clip.mp4"), languages=["en-US"], info=info, gate="none", hwaccel=False)
    assert [s["text"] for s in segs] == ["Quarterly kestrel report"]
