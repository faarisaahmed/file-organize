"""P04 stages through the plug-in interface (docs/SPEC.md §6.7, §7.1, §7.4, §14.1 P04): ocr (images + only the
PDF pages in args.pages), labels (labels.json mapping), video (setting / forced), speech (model, limits)."""
from __future__ import annotations

import os
import shutil
from pathlib import Path

import pytest

from sift import constants
from sift.stages import discover
from sift.stages.base import DOC_WHITELIST, StageResult

FONT = "/System/Library/Fonts/Supplemental/Arial.ttf" if os.path.exists("/System") else "C:/Windows/Fonts/arial.ttf"


@pytest.fixture(scope="module")
def stages():
    return discover()


def _font(size):
    from PIL import ImageFont
    try:
        return ImageFont.truetype(FONT, size)
    except OSError:
        return ImageFont.load_default(size=size)


def _valid(res: StageResult):
    assert isinstance(res, StageResult)
    assert set(res.doc or {}) <= set(DOC_WHITELIST)
    for col, rows in (res.segments or {}).items():
        assert col in ("content", "ocr", "transcript")
        text = (res.doc or {}).get(col, "")
        for r in rows:
            assert 0 <= r["char_start"] < r["char_end"] <= len(text)


def test_discovery_metadata(stages):
    for name, lane in (("ocr", "vision"), ("labels", "vision"), ("video", "video"), ("speech", "speech")):
        s = stages[name]
        assert s.name == name and s.lane == lane
        assert s.version == constants.get(f"stageVersions.{name}")
        assert s.requires == ("meta",)
    assert stages["speech"].needs_model == "whisper-base" and stages["speech"].needs_ffmpeg
    assert stages["video"].needs_ffmpeg and stages["video"].needs_model is None
    assert stages["ocr"].needs_model is None and not stages["ocr"].needs_ffmpeg
    assert stages["speech"].priority == constants.get("priorities.speech") == 5
    assert stages["video"].priority == constants.get("priorities.video") == 6
    assert stages["labels"].priority == constants.get("priorities.hashLabels") == 3


# ----------------------------------------------------------------------------------------------- ocr
def test_ocr_applies_and_priorities(stages, row):
    s = stages["ocr"]
    assert s.applies(row("/x/a.png", "image", width=200, height=200))            # exactly 40,000 px
    assert not s.applies(row("/x/a.png", "image", width=199, height=200))
    assert s.applies(row("/x/a.jpg", "image"))                                     # size unknown
    assert not s.applies(row("/x/a.svg", "image", width=1000, height=1000))
    assert not s.applies(row("/x/a.pdf", "pdf", pages=3))                          # only via text-stage override
    assert not s.applies(row("/x/a.png", "image", width=800, height=800, sensitivity=1))
    assert not s.applies(row("/x/a.mp4", "video"))
    assert s.priority_for(row("/x/Screenshot.png", "image", cats=1)) == 2
    assert s.priority_for(row("/x/diagram.png", "image")) == 2
    assert s.priority_for(row("/x/IMG_1.jpg", "image", camera="Apple iPhone 13")) == 4
    assert s.priority_for(row("/x/IMG_1.png", "image", camera="Apple iPhone 13")) == 4
    assert s.priority_for(row("/x/scan.pdf", "pdf", pages=2)) == 2
    assert s.timeout(row("/x/a.png", "image")) == constants.get("timeouts.ocrSecMac") == 30
    assert s.timeout(row("/x/s.pdf", "pdf", pages=5)) >= 5 * 30


def test_ocr_stage_on_fixture_images(stages, fixtures_tree, fake_ctx, row):
    fx, _ = fixtures_tree
    s = stages["ocr"]
    for rel, want in (("photos/IMG_4821.jpg", "lighthouse4821"),
                      ("Screenshots/Screenshot 2024-05-01 at 10.00.00.png", "pelican"),
                      ("photos/IMG_5520.heic", "ferry timetable")):
        res = s.run(row(fx / rel, "image"), fake_ctx(), None)
        _valid(res)
        assert res.error is None and res.skip is None
        assert want in res.doc["ocr"].lower().replace(" 4821", "4821")
        rows = res.segments["ocr"]
        assert rows and all(len(r["box"]) == 4 and "page" not in r for r in rows)
        hit = next(r for r in rows if want.split()[0] in res.doc["ocr"][r["char_start"]:r["char_end"]].lower())
        assert hit["box"][2] > 0
        assert res.producer


def _scanned_pdf(path: Path, texts):
    from PIL import Image, ImageDraw
    pages = []
    for t in texts:
        im = Image.new("RGB", (1240, 1754), "white")                 # A4 at 150 dpi, image only
        ImageDraw.Draw(im).text((120, 300), t, fill="black", font=_font(56))
        pages.append(im)
    pages[0].save(path, "PDF", resolution=150, save_all=True, append_images=pages[1:])


def test_ocr_reads_only_args_pages(stages, tmp_path, fake_ctx, row):
    pdf = tmp_path / "scan.pdf"
    _scanned_pdf(pdf, ["Page one albatross", "Page two kingfisher", "Page three cormorant"])
    s = stages["ocr"]
    res = s.run(row(pdf, "pdf", pages=3), fake_ctx(), {"pages": [2]})
    _valid(res)
    text = res.doc["ocr"].lower()
    assert "kingfisher" in text and "albatross" not in text and "cormorant" not in text
    assert {r["page"] for r in res.segments["ocr"]} == {2}
    both = s.run(row(pdf, "pdf", pages=3), fake_ctx(), {"pages": [3, 1, 99]})
    t2 = both.doc["ocr"]
    assert "albatross" in t2.lower() and "cormorant" in t2.lower() and "kingfisher" not in t2.lower()
    assert "\n\n" in t2                                                # blank line between pages
    assert sorted({r["page"] for r in both.segments["ocr"]}) == [1, 3]
    assert t2.lower().index("albatross") < t2.lower().index("cormorant")


def test_ocr_fixture_scanned_receipt(stages, fixtures_tree, fake_ctx, row):
    fx, _ = fixtures_tree
    res = stages["ocr"].run(row(fx / "scans" / "scan0007.pdf", "pdf", pages=1), fake_ctx(), {"pages": [1]})
    assert "total 42.50" in res.doc["ocr"].lower()
    lines = res.doc["ocr"].split("\n")
    assert len(lines) == len(set(lines))                 # tile + whole-image passes do not repeat lines


def test_ocr_page_cap(stages, tmp_path, fake_ctx, row, monkeypatch):
    from sift.stages import ocr as ocr_mod
    assert ocr_mod._page_list(list(range(1, 400)), 500) == list(range(1, 201))
    assert ocr_mod._page_list(None, 3) == [1, 2, 3]
    assert ocr_mod._page_list([0, -1, "2", 2.0, 4], 3) == [2]


def test_ocr_errors(stages, tmp_path, fake_ctx, row):
    s = stages["ocr"]
    fake = tmp_path / "fake.jpg"
    fake.write_bytes(b"this is not a jpeg" * 100)
    res = s.run(row(fake, "image"), fake_ctx(), None)
    assert res.skip == "E_UNSUPPORTED_FORMAT" or (res.error and res.error["code"] == "E_CORRUPT")
    from pypdf import PdfReader, PdfWriter
    src = tmp_path / "plain.pdf"
    _scanned_pdf(src, ["secret"])
    w = PdfWriter()
    for pg in PdfReader(src).pages:
        w.add_page(pg)
    w.encrypt(user_password="u", owner_password="o", algorithm="RC4-128")
    enc = tmp_path / "enc.pdf"
    with open(enc, "wb") as fh:
        w.write(fh)
    res = s.run(row(enc, "pdf", pages=1), fake_ctx(), {"pages": [1]})
    assert res.error["code"] == "E_ENCRYPTED" and res.error["retry"] is False
    bad = tmp_path / "bad.pdf"
    bad.write_bytes(b"%PDF-1.4\n garbage")
    res = s.run(row(bad, "pdf", pages=1), fake_ctx(), {"pages": [1]})
    assert res.error["code"] == "E_CORRUPT"
    missing = s.run(row(tmp_path / "gone.png", "image"), fake_ctx(), None)
    assert missing.error["code"] in ("E_IO", "E_NOT_FOUND") and missing.error["retry"] is True


def test_ocr_blank_image_is_done_with_empty_output(stages, tmp_path, fake_ctx, row):
    from PIL import Image
    p = tmp_path / "white.png"
    Image.new("RGB", (640, 480), "white").save(p)
    res = stages["ocr"].run(row(p, "image"), fake_ctx(), None)
    assert res.error is None and res.doc == {"ocr": ""} and res.segments == {"ocr": []}


# ----------------------------------------------------------------------------------------------- labels
def test_labels_applies(stages, row):
    s = stages["labels"]
    assert s.applies(row("/x/a.jpg", "image"))
    assert s.applies(row("/x/a.png", "image", width=10, height=10))
    assert not s.applies(row("/x/a.svg", "image"))
    assert not s.applies(row("/x/a.pdf", "pdf"))
    assert not s.applies(row("/x/a.jpg", "image", sensitivity=1))


def test_labels_mapping_rules():
    from sift.core import shared
    from sift.stages.labels import map_labels
    lj = shared.load()["labels"]
    vision_ids = list(lj["vision"])[:12]
    raw = [{"label": v, "confidence": 0.9 - i * 0.05} for i, v in enumerate(vision_ids)]
    raw += [{"label": "not_a_vision_label", "confidence": 0.99}, {"label": vision_ids[0], "confidence": 0.95},
            {"label": "low_one", "confidence": 0.1}]
    out = map_labels(raw, lj, 0.3, 8)
    assert len(out) == 8
    assert out[0] == {"label": lj["vision"][vision_ids[0]], "confidence": 0.95, "source": "vision"}
    assert all(o["label"] in lj["canonical"] for o in out)
    assert all(o["confidence"] >= 0.3 for o in out)
    assert len({o["label"] for o in out}) == len(out)
    # a custom vision map: two Vision ids -> one canonical id, highest confidence wins
    custom = {"vision": {"a": "dog", "b": "dog"}, "canonical": {"dog": {}}}
    assert map_labels([{"label": "a", "confidence": 0.4}, {"label": "b", "confidence": 0.7}], custom, 0.3, 8) == \
        [{"label": "dog", "confidence": 0.7, "source": "vision"}]


def test_labels_stage_on_real_picture(stages, tmp_path, fake_ctx, row):
    import glob
    import os
    pics = [os.path.realpath(p) for p in sorted(glob.glob("/Library/User Pictures/Animals/*.heic"))]
    pics = [p for p in pics if os.path.isfile(p)]
    if not pics:
        pytest.skip("no macOS sample pictures")
    src = next((p for p in pics if "Owl" in p or "Eagle" in p), pics[0])
    dst = tmp_path / "bird.heic"
    shutil.copyfile(src, dst)
    res = stages["labels"].run(row(dst, "image"), fake_ctx(), None)
    _valid(res)
    names = [l["label"] for l in res.labels]
    assert "animal" in names and len(names) <= 8
    assert all(l["source"] == "vision" and l["confidence"] >= 0.3 for l in res.labels)


def test_labels_stage_with_fake_classifier(stages, tmp_path, fake_ctx, row, monkeypatch):
    from PIL import Image
    from sift.media import vision as V
    p = tmp_path / "x.png"
    Image.new("RGB", (300, 300), "white").save(p)
    monkeypatch.setattr(V, "classify", lambda img, min_conf=0.3, max_labels=64: [
        {"label": "dog", "confidence": 0.8}, {"label": "document", "confidence": 0.5}])
    res = stages["labels"].run(row(p, "image"), fake_ctx(), None)
    assert [l["label"] for l in res.labels] == ["dog", "document"]
    tiny = tmp_path / "t.png"
    Image.new("RGB", (8, 8), "white").save(tiny)
    assert stages["labels"].run(row(tiny, "image"), fake_ctx(), None).labels == []


# ----------------------------------------------------------------------------------------------- video
def test_video_applies_follows_setting(stages, row):
    from sift.stages import video
    s = stages["video"]
    v = row("/x/a.mov", "video", duration=20)
    try:
        assert s.applies(v)
        video.set_settings_source(lambda k, d=None: False if k == "reading.videoTextAuto" else d)
        assert not s.applies(v)
        video.set_settings_source(lambda k, d=None: True)
        assert s.applies(v)
        assert not s.applies(row("/x/a.mp3", "audio"))
    finally:
        video.set_settings_source(None)
    assert s.timeout(row("/x/a.mov", "video", duration=100)) == pytest.approx(120 + 100 * 1.0)


def test_video_stage_run(stages, fixtures_tree, fake_ctx, row, needs_ffmpeg):
    fx, _ = fixtures_tree
    res = stages["video"].run(row(fx / "video" / "Screen Recording 2024-06-02.mov", "video", duration=20),
                              fake_ctx(), None)
    _valid(res)
    assert res.error is None
    text = res.doc["ocr"]
    hit = next(r for r in res.segments["ocr"] if "disk quota" in text[r["char_start"]:r["char_end"]].lower())
    assert abs(hit["t_start"] - 10.0) <= 1.0 and hit["t_end"] > hit["t_start"] and len(hit["box"]) == 4
    forced = stages["video"].run(row(fx / "video" / "clip.webm", "video", duration=20), fake_ctx(), {"forced": True})
    assert "disk quota" in forced.doc["ocr"].lower()


def test_video_stage_no_frames_text(stages, tmp_path, fake_ctx, row, needs_ffmpeg, fixtures_tree):
    fx, _ = fixtures_tree
    res = stages["video"].run(row(fx / "audio" / "song.mp3", "video"), fake_ctx(), None)
    assert res.error is None and res.doc == {"ocr": ""} and res.segments == {"ocr": []}
    bad = tmp_path / "bad.mov"
    bad.write_bytes(b"\x00" * 5000)
    res = stages["video"].run(row(bad, "video"), fake_ctx(), None)
    assert res.error and res.error["code"] in ("E_CORRUPT", "E_CODEC") and res.error["retry"] is False


def test_video_stage_budget_exhausted_is_timeout(stages, fixtures_tree, fake_ctx, row, needs_ffmpeg):
    fx, _ = fixtures_tree
    ctx = fake_ctx(budget=-1, cancel_after=0)
    res = stages["video"].run(row(fx / "video" / "clip.webm", "video", duration=20), ctx, None)
    assert res.error["code"] == "E_TIMEOUT" and res.error["retry"] is True


# ----------------------------------------------------------------------------------------------- speech
def test_speech_applies(stages, row):
    s = stages["speech"]
    assert s.applies(row("/x/a.m4a", "audio", duration=60))
    assert s.applies(row("/x/a.m4a", "audio"))                                      # duration unknown
    assert not s.applies(row("/x/a.m4a", "audio", duration=10801))
    assert s.applies(row("/x/a.m4a", "audio", duration=10800))
    assert s.applies(row("/x/a.mov", "video", audio_track=1, subtitles=0))
    assert s.applies(row("/x/a.mov", "video", audio_track=None, subtitles=0))
    assert not s.applies(row("/x/a.mov", "video", audio_track=0, subtitles=0))
    assert not s.applies(row("/x/a.mkv", "video", audio_track=1, subtitles=1))
    assert not s.applies(row("/x/a.jpg", "image"))
    assert not s.applies(row("/x/a.m4a", "audio", sensitivity=1))
    assert s.timeout(row("/x/a.m4a", "audio", duration=600)) == pytest.approx(120 + 600)


def test_speech_without_model_is_retryable_error(stages, fixtures_tree, fake_ctx, row):
    fx, _ = fixtures_tree
    res = stages["speech"].run(row(fx / "audio" / "song.mp3", "audio", duration=5), fake_ctx(models={}), None)
    assert res.error["code"] == "E_IO" and res.error["retry"] is True


def test_speech_too_long_unless_forced(stages, fake_ctx, row, tmp_path):
    res = stages["speech"].run(row(tmp_path / "long.mp3", "audio", duration=20000), fake_ctx(), None)
    assert res.skip == "E_TOO_LARGE"
    forced = stages["speech"].run(row(tmp_path / "long.mp3", "audio", duration=20000), fake_ctx(models={}),
                                  {"forced": True})
    assert forced.skip is None                           # forced past the limit; fails later only for lack of model


def test_speech_stage_run(stages, fixtures_tree, fake_ctx, row, whisper_model, needs_ffmpeg):
    fx, _ = fixtures_tree
    p = fx / "audio" / "New Recording 12.m4a"
    if not p.exists():
        pytest.skip("speech fixture not generated")
    ctx = fake_ctx(models={"whisper-base": whisper_model})
    res = stages["speech"].run(row(p, "audio", duration=4), ctx, None)
    _valid(res)
    assert res.error is None
    assert "passport" in res.doc["transcript"].lower()
    seg = res.segments["transcript"][0]
    assert seg["t_start"] <= 1.0 < seg["t_end"]
    music = stages["speech"].run(row(fx / "audio" / "song.mp3", "audio", duration=5), ctx, None)
    assert music.error is None and music.doc == {"transcript": ""} and music.segments == {"transcript": []}
