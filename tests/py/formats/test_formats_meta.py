"""The meta stage and sift.formats.media_meta (docs/SPEC.md §7.1, §14.1 P03): EXIF date, GPS flag, camera,
dimensions, audio tags, audio track, embedded titles, subtitles (embedded + sidecar), duration."""
from __future__ import annotations

import time

import pytest

from formats_helpers import file_row, run_stages
from sift import ffmpeg
from sift.formats import media_meta
from sift.stages.meta import STAGE as META
from sift.stages.meta import cues_to_transcript

needs_ffmpeg = pytest.mark.skipif(ffmpeg.find() is None, reason="ffmpeg/ffprobe not installed")


def _local(y, mo, d, h, mi, s):
    return float(time.mktime((y, mo, d, h, mi, s, 0, 0, -1)))


def test_exif_photo(corpus):
    root, _ = corpus
    m, _t, kind = run_stages(root / "photo_exif.jpg")
    f = m.files
    assert kind == "image" and f["mime"] == "image/jpeg"
    assert f["camera"] == "FUJIFILM X-T5"
    assert f["gps"] == 1
    assert (f["width"], f["height"]) == (1200, 1600)            # EXIF orientation 6 swaps the axes
    assert f["taken_at"] == _local(2026, 5, 4, 18, 22, 10)      # EXIF has no offset: local wall-clock time
    assert f["embedded_title"] == "Harbour at sunset"
    assert "Harbour at sunset" in m.doc["meta"] and "FUJIFILM" in m.doc["meta"]
    assert "ctime" in f


def test_gps_is_a_flag_only(corpus):
    """Coordinates never leave the stage (privacy): only gps = 1."""
    root, _ = corpus
    m, _t, _ = run_stages(root / "photo_exif.jpg")
    flat = repr(m.files) + repr(m.doc)
    assert "38.7" not in flat and "9.13" not in flat


def test_heic(corpus):
    root, samples = corpus
    if "photo_exif.heic" not in samples:
        pytest.skip("pillow-heif could not encode")
    m, _t, _ = run_stages(root / "photo_exif.heic")
    assert m.files["mime"] == "image/heic"
    assert m.files["camera"] == "FUJIFILM X-T5" and m.files["gps"] == 1


def test_fixture_photos(fixtures_tree):
    root, _ = fixtures_tree
    m, _t, _ = run_stages(root / "photos/IMG_4821.jpg")
    assert m.files["camera"] == "Apple iPhone 13"
    assert m.files["taken_at"] == _local(2024, 3, 3, 10, 11, 12)
    assert m.files["gps"] == 0
    m, _t, _ = run_stages(root / "photos/IMG_5520.heic")
    assert m.files["kind"] == "image" and m.files["width"] == 1600


def test_camera_name():
    assert media_meta.camera_name("Apple", "iPhone 13") == "Apple iPhone 13"
    assert media_meta.camera_name("Canon", "Canon EOS R5") == "Canon EOS R5"
    assert media_meta.camera_name("NIKON CORPORATION", "NIKON Z 6") == "NIKON Z 6"
    assert media_meta.camera_name(None, None) is None


def test_exif_time_with_offset():
    assert media_meta.exif_time("2024:03:03 10:11:12", "+01:00") == 1709457072.0
    assert media_meta.exif_time("0000:00:00 00:00:00") is None
    assert media_meta.exif_time("garbage") is None


@needs_ffmpeg
def test_audio_tags(corpus, fixtures_tree):
    root, samples = corpus
    for ext in ("mp3", "m4a", "flac", "ogg", "opus"):
        rel = f"memo.{ext}"
        if rel not in samples:
            continue
        m, _t, kind = run_stages(root / rel)
        assert kind == "audio", rel
        assert m.files["audio_tags"] == 1, rel
        assert m.files["embedded_title"] == "Budget voice memo", rel
        assert "Priya Raman" in m.doc["meta"] and "Lighthouse Memos" in m.doc["meta"], rel
        assert 2.5 < m.files["duration"] < 3.5, rel
    m, _t, _ = run_stages(root / "memo.wav")
    assert 2.5 < m.files["duration"] < 3.5
    froot, _ = fixtures_tree
    m, _t, _ = run_stages(froot / "audio/song.mp3")
    assert m.files["embedded_title"] == "Lantern Waltz" and m.files["audio_tags"] == 1
    assert "Pelican Brass" in m.doc["meta"] and "Harbour Nights" in m.doc["meta"]


@needs_ffmpeg
def test_video(corpus):
    root, samples = corpus
    m, _t, kind = run_stages(root / "clip.mp4")
    f = m.files
    assert kind == "video"
    assert (f["width"], f["height"]) == (640, 360)
    assert 3.5 < f["duration"] < 4.5
    assert f["audio_track"] == 1 and f["subtitles"] == 0
    assert f["embedded_title"] == "Lighthouse demo clip"
    assert f.get("taken_at") == 1777918930.0, ffmpeg.probe(str(root / "clip.mp4"))["format"].get("tags")                         # creation_time 2026-05-04T18:22:10Z
    assert f["gps"] == 1
    m, _t, _ = run_stages(root / "silent.mp4")
    assert m.files["audio_track"] == 0
    for rel in ("clip.mov", "clip.mkv", "clip.webm"):
        if rel in samples:
            m, _t, kind = run_stages(root / rel)
            assert kind == "video" and m.files["audio_track"] == 1, rel


@needs_ffmpeg
def test_audio_only_container_is_audio(tmp_path):
    import subprocess
    p = tmp_path / "voice note.webm"
    subprocess.run([ffmpeg.find()[0], "-y", "-loglevel",
                    "error", "-f", "lavfi", "-i", "sine=duration=2", "-c:a", "libopus", str(p)], check=True, timeout=60)
    m, _t, kind = run_stages(p)
    assert kind == "audio" and m.files["mime"].startswith("audio/")
    assert "audio_track" not in m.files


@needs_ffmpeg
def test_embedded_subtitles(corpus, fixtures_tree):
    root, _ = corpus
    m, _t, _ = run_stages(root / "subbed.mkv")
    assert m.files["subtitles"] == 1
    assert "meet at the zebracorn pier" in m.doc["transcript"]
    seg = m.segments["transcript"][0]
    assert seg["t_start"] == 1.0 and seg["t_end"] == 3.0
    froot, _ = fixtures_tree
    m, _t, _ = run_stages(froot / "subs/movie.mkv")
    assert m.files["subtitles"] == 1 and "old observatory" in m.doc["transcript"]


@needs_ffmpeg
def test_sidecar_subtitles(corpus):
    root, _ = corpus
    m, _t, _ = run_stages(root / "sidecar.mp4")
    assert m.files["subtitles"] == 1
    assert m.doc["transcript"] == "the zebracorn sidecar line"
    assert m.segments["transcript"] == [{"char_start": 0, "char_end": 26, "t_start": 0.5, "t_end": 1.5}]


def test_parse_subtitles():
    srt = "1\n00:00:01,000 --> 00:00:02,500\n<i>Hello</i>\nworld\n\n2\n00:01:00,000 --> 00:01:01,000\nBye\n"
    assert media_meta.parse_subtitles(srt) == [(1.0, 2.5, "Hello world"), (60.0, 61.0, "Bye")]
    vtt = "WEBVTT\n\nNOTE x\n\ncue1\n00:00:01.000 --> 00:00:02.000 align:start\n<v Ada>Hi</v>\n"
    assert media_meta.parse_subtitles(vtt) == [(1.0, 2.0, "Hi")]


def test_cues_to_transcript_offsets():
    text, segs = cues_to_transcript([(0, 1, "one"), (1, 2, ""), (2, 3, "three\x02")])
    assert text == "one\nthree"
    assert segs == [{"char_start": 0, "char_end": 3, "t_start": 0.0, "t_end": 1.0},
                    {"char_start": 4, "char_end": 9, "t_start": 2.0, "t_end": 3.0}]


def test_font(corpus):
    root, samples = corpus
    if "font.ttf" not in samples:
        pytest.skip("no system font")
    m, _t, kind = run_stages(root / "font.ttf")
    assert kind == "font" and m.files["embedded_title"].startswith("Arial")
    assert "Arial" in m.doc["meta"]


def test_meta_column_owner(corpus):
    """doc.meta is written by meta for media kinds and by text for document kinds, never by both."""
    root, _ = corpus
    m, t, _ = run_stages(root / "memo.docx")
    assert "meta" not in (m.doc or {}) and "meta" in t.doc
    m, t, _ = run_stages(root / "photo.png")
    assert "meta" in m.doc and t is None


def test_damaged_media_still_detected(tmp_path):
    p = tmp_path / "broken.jpg"
    p.write_bytes(b"\xff\xd8\xff\xe0" + b"\x00" * 50)
    r = META.run(file_row(p), None, None)
    assert not r.error and r.files["kind"] == "image"


def test_names_only_files_are_not_read(corpus):
    root, _ = corpus
    f = file_row(root / "photo_exif.jpg", sensitivity=1)
    assert not META.applies(f)


# ------------------------------------------------------------------------------------- per-run deadline (B2)
class _Ctx:
    def __init__(self, seconds_left):
        self.deadline = time.time() + seconds_left


def _fake_video(tmp_path, monkeypatch, probe_s, with_sidecar=False):
    """A file detected as video; ffprobe/subtitle extraction replaced by fakes that record their time limits."""
    import sift.stages.meta as M
    p = tmp_path / "talk.mp4"
    p.write_bytes(b"\x00\x00\x00\x18ftypisom\x00\x00\x02\x00isomiso2" + b"\x00" * 4096)
    if with_sidecar:
        (tmp_path / "talk.srt").write_text("1\n00:00:01,000 --> 00:00:02,000\nsidecar kestrel line\n")
    got = {}

    def video_meta(path, timeout=30.0):
        got["probe"] = timeout
        time.sleep(probe_s)
        return {"has_video": True, "has_audio": True, "duration_s": 12.0, "subtitle_streams": [{"index": 2}]}

    def embedded(path, meta, timeout=60.0):
        got["subs"] = timeout
        return [(0.0, 1.0, "embedded kestrel line")]
    monkeypatch.setattr(M.media_meta, "video_meta", video_meta)
    monkeypatch.setattr(M.media_meta, "embedded_subtitles", embedded)
    monkeypatch.setattr(ffmpeg, "find", lambda refresh=False: ("/usr/bin/true", "/usr/bin/true"))
    return p, got


def test_video_meta_calls_share_the_stage_budget(tmp_path, monkeypatch):
    """ffprobe and the subtitle extraction get what is left of ONE deadline (budget - 10%), not 30 s + 60 s
    against a 60 s budget."""
    p, got = _fake_video(tmp_path, monkeypatch, probe_s=0.5)
    f = file_row(p, kind="video")
    assert META.timeout(f) == 60.0
    r = META.run(f, _Ctx(20.0), None)                    # 20 s left of the budget: deadline = 20 - 6 = 14 s
    assert not r.error and r.files["subtitles"] == 1
    assert 13.0 < got["probe"] <= 14.01
    assert got["subs"] <= got["probe"] - 0.45             # the time ffprobe used is gone
    assert got["probe"] + 0.5 <= 20.0 * 0.9 + 0.1
    # without a scheduler deadline: the whole budget minus the margin, ffprobe capped at 30 s
    got.clear()
    META.run(f, None, None)
    assert got["probe"] == 30.0 and got["subs"] <= 60.0 * 0.9 - 0.45


def test_video_meta_skips_embedded_subtitles_when_time_is_up(tmp_path, monkeypatch):
    p, got = _fake_video(tmp_path, monkeypatch, probe_s=1.0, with_sidecar=True)
    f = file_row(p, kind="video")
    r = META.run(f, _Ctx(8.5), None)                     # deadline = 8.5 - 6 = 2.5 s; ffprobe takes 1 s
    assert not r.error
    assert "subs" not in got                               # < SUBS_MIN_S left: not started
    assert r.doc["transcript"] == "sidecar kestrel line"   # the sidecar file is still read
    assert r.files["duration"] == 12.0                     # the metadata is kept
