"""Apple Vision OCR and labels (sift.media.vision; docs/SPEC.md §7.1, §14.1 P04)."""
from __future__ import annotations

import glob
import os
import shutil
import sys

import pytest

from sift.errors import SiftError

V = pytest.importorskip("sift.media.vision")
FONT = "/System/Library/Fonts/Supplemental/Arial.ttf" if os.path.exists("/System") else "C:/Windows/Fonts/arial.ttf"


def _font(size):
    from PIL import ImageFont
    try:
        return ImageFont.truetype(FONT, size)
    except OSError:
        return ImageFont.load_default(size=size)


def _box_ok(box):
    x, y, w, h = box
    return 0 <= x <= 1 and 0 <= y <= 1 and 0 < w <= 1 and 0 < h <= 1 and x + w <= 1.001 and y + h <= 1.001


def test_ocr_finds_fixture_photo_text_with_boxes(fixtures_tree):
    fx, _ = fixtures_tree
    r = V.ocr_file(str(fx / "photos" / "IMG_4821.jpg"), languages=V.pick_languages(["en-US"]))
    assert "wifi password" in r["text"].lower()
    assert "lighthouse4821" in r["text"].replace(" ", "")
    line = next(l for l in r["lines"] if "password" in l["text"].lower())
    assert _box_ok(line["box"])
    # the text was drawn in the upper-middle of a 1600x900 image, left-aligned
    assert line["box"][0] < 0.3 and 0.2 < line["box"][1] < 0.6


def test_ocr_heic_and_screenshot(fixtures_tree):
    fx, _ = fixtures_tree
    heic = V.ocr_file(str(fx / "photos" / "IMG_5520.heic"))
    assert "ferry timetable" in heic["text"].lower()
    shot = V.ocr_file(str(fx / "Screenshots" / "Screenshot 2024-05-01 at 10.00.00.png"))
    assert "quota exceeded" in shot["text"].lower()
    assert shot["width"] == 2560 and shot["height"] == 1600
    assert shot["tiles"] > 0 or sys.platform == "win32"                       # > 1800 px screen-like image: tiled (ocr spike pitfall 1)


def test_small_text_in_large_image_needs_tiles(tmp_path):
    from PIL import Image, ImageDraw
    im = Image.new("RGB", (3600, 3000), "white")
    d = ImageDraw.Draw(im)
    f = _font(13)
    for i in range(30):
        d.text((60, 60 + i * 90), f"tiny line {i} kestrel quokka", fill="black", font=f)
    p = tmp_path / "big.png"
    im.save(p)
    r = V.ocr_file(str(p))
    assert r["tiles"] >= 4
    found = sum(1 for l in r["lines"] if "kestrel" in l["text"].lower())
    assert found >= 25, r["text"][:300]


def test_exif_rotation_boxes_are_upright(tmp_path):
    """Pixels stored sideways + EXIF Orientation=6: Vision reads it and boxes are in upright space."""
    from PIL import Image, ImageDraw
    im = Image.new("RGB", (1600, 900), "white")
    ImageDraw.Draw(im).text((100, 100), "Rotated harbour notice", fill="black", font=_font(72))
    side = im.rotate(90, expand=True)              # stored pixels: 900x1600
    exif = Image.Exif()
    exif[0x0112] = 6                               # rotate 90 CW to display
    p = tmp_path / "rot.jpg"
    side.save(p, exif=exif.tobytes(), quality=92)
    img = V.load_image(str(p))
    assert (img.width, img.height) == (1600, 900)
    r = V.ocr(img)
    line = next(l for l in r["lines"] if "harbour" in l["text"].lower())
    assert line["box"][2] > line["box"][3]         # wide box: upright text


def test_language_pick():
    sup = V.supported_languages()
    assert "en-US" in sup
    assert V.pick_languages(None) == ["en-US"]
    assert V.pick_languages(["en-US"]) == ["en-US"]
    if "de-DE" in sup:
        assert V.pick_languages(["de-AT", "en-US"]) == ["de-DE", "en-US"]
    if "ja-JP" in sup:
        assert V.pick_languages(["ja"]) == ["ja-JP", "en-US"]
    assert V.pick_languages(["xx-YY"]) == ["en-US"]
    assert len(V.pick_languages(["fr-FR", "de-DE", "it-IT", "es-ES"])) == 3     # first two + en-US
    assert V.latin_only(["en-US", "fr-FR"]) and not V.latin_only(["ja-JP", "en-US"])


def test_symlink_and_non_image_refused(tmp_path, fixtures_tree):
    fx, _ = fixtures_tree
    link = tmp_path / "link.jpg"
    os.symlink(fx / "photos" / "IMG_4821.jpg", link)
    with pytest.raises(SiftError) as ei:
        V.load_image(str(link))
    assert ei.value.code == "E_IO"
    txt = tmp_path / "x.jpg"
    txt.write_text("not an image at all")
    with pytest.raises(V.VisionError):
        V.load_image(str(txt))
    tiny = tmp_path / "tiny.png"
    from PIL import Image
    Image.new("RGB", (2, 2), "white").save(tiny)
    with pytest.raises(V.VisionError, match="too small"):
        V.load_image(str(tiny))


def test_blank_image_gives_empty_result(tmp_path):
    from PIL import Image
    p = tmp_path / "blank.png"
    Image.new("RGB", (800, 600), "white").save(p)
    r = V.ocr_file(str(p))
    assert r["text"] == "" and r["lines"] == []


def test_raw_frame_ocr_and_detection():
    import numpy as np
    from PIL import Image, ImageDraw
    im = Image.new("RGB", (1280, 720), "black")
    ImageDraw.Draw(im).text((80, 300), "Deploy finished OK", fill="white", font=_font(64))
    a = np.asarray(im, dtype=np.uint8)
    lines = V.ocr_raw(a.tobytes(), 1280, 720, 3)
    assert any("deploy finished" in l["text"].lower() for l in lines)
    assert all(_box_ok(l["box"]) for l in lines)
    boxes = V.detect_text_boxes(a.tobytes(), 1280, 720, 3)
    assert boxes
    tiled = V.ocr_tiled(a, 2, 2)
    assert any("finished" in l["text"].lower() for l in tiled)


def test_many_calls_reuse_one_handler(tmp_path):
    """One VNSequenceRequestHandler per thread (video spike pitfall 0): repeated calls keep working."""
    from PIL import Image, ImageDraw
    im = Image.new("RGB", (900, 300), "white")
    ImageDraw.Draw(im).text((40, 100), "Repeat 12345", fill="black", font=_font(48))
    p = tmp_path / "r.png"
    im.save(p)
    h1 = V._handler()
    for _ in range(5):
        assert "12345" in V.ocr_file(str(p))["text"]
    assert V._handler() is h1


def _system_pictures():
    out = []
    for p in sorted(glob.glob("/Library/User Pictures/Animals/*.heic")):
        rp = os.path.realpath(p)
        if os.path.isfile(rp):
            out.append((os.path.basename(p).split(".")[0].lower(), rp))
    return out


def test_classify_and_map_to_canonical_labels(tmp_path):
    pics = _system_pictures()
    if not pics:
        pytest.skip("no macOS sample pictures to classify")
    from sift.core import shared
    from sift.stages.labels import map_labels
    labels_json = shared.load()["labels"]
    hits = 0
    raws = []
    for animal, src in pics:
        dst = tmp_path / f"{animal}.heic"            # a real file (the system ones are symlinks, never followed)
        shutil.copyfile(src, dst)
        raws.append(V.classify(str(dst)))
    # On virtualized macOS (CI runners) Vision answers some pictures with no classification at all; those pictures are
    # not evidence either way. Every picture Vision did classify must map correctly.
    answered = [(p, raw) for p, raw in zip(pics, raws) if raw]
    if not answered:
        pytest.skip("Vision returned no classifications at all on this machine (virtualized macOS)")
    for (animal, src), raw in answered:
        mapped = map_labels(raw, labels_json, 0.3, 8)
        assert all(m["label"] in labels_json["canonical"] and m["source"] == "vision" for m in mapped)
        assert len(mapped) <= 8
        assert [m["confidence"] for m in mapped] == sorted((m["confidence"] for m in mapped), reverse=True)
        names = {m["label"] for m in mapped}
        if animal in names:
            hits += 1
        assert "animal" in names, (animal, raw[:8])
    assert hits >= max(1, len(answered) - 1)
