"""sift.formats.render (docs/SPEC.md §7.1 "Rendering is not a stage", §14.1 P03): image, HEIC, PDF page, video
frame, Quick Look fallback; names-only files are never rendered."""
from __future__ import annotations

import io

import pytest
from PIL import Image

from formats_helpers import file_row
from sift import ffmpeg
from sift.formats import render


def _img(result):
    assert result is not None
    mime, data = result
    assert mime == "image/webp"
    im = Image.open(io.BytesIO(data))
    assert im.format == "WEBP"
    return im


def _render(path, variant, **kw):
    return render.render(str(path), file_row(path, **kw), variant)


def test_parse_variant():
    assert render.parse_variant("s256") == ("s", 256, 0)
    assert render.parse_variant("f12000")[0] == "f"
    assert render.parse_variant("p3w1200") == ("p", 3, 1200)
    for bad in ("s100", "x1", "p0w100", "f-1", "s256/../x", ""):
        with pytest.raises(ValueError):
            render.parse_variant(bad)


@pytest.mark.parametrize("variant,side", [("s96", 96), ("s256", 256), ("s512", 512), ("s1024", 1024)])
def test_image_sizes(corpus, variant, side):
    root, _ = corpus
    im = _img(_render(root / "photo.png", variant))
    assert max(im.size) == side


def test_exif_orientation_applied(corpus):
    root, _ = corpus
    im = _img(_render(root / "photo_exif.jpg", "s256"))
    assert im.size == (192, 256)                       # 1600x1200 stored, orientation 6 -> portrait


def test_heic(corpus, fixtures_tree):
    root, samples = corpus
    froot, _ = fixtures_tree
    im = _img(_render(froot / "photos/IMG_5520.heic", "s1024"))
    assert max(im.size) == 1024
    if "photo_sips.heic" in samples:
        _img(_render(root / "photo_sips.heic", "s256"))


def test_pdf_page_variant(fixtures_tree):
    root, _ = fixtures_tree
    p = root / "docs/Lease agreement - Draft 2.pdf"
    im = _img(_render(p, "p2w1200"))
    assert abs(im.size[0] - 1200) <= 1
    assert _render(p, "p9w1200") is None               # no page 9
    thumb = _img(_render(p, "s256"))
    assert max(thumb.size) == 256


def test_page_variant_only_for_pdf(corpus):
    root, _ = corpus
    assert _render(root / "photo.png", "p1w800") is None


@pytest.mark.skipif(ffmpeg.find() is None, reason="no ffmpeg")
def test_video_frame(corpus, fixtures_tree):
    root, _ = corpus
    im = _img(_render(root / "clip.mp4", "f2000"))
    assert im.size == (640, 360)
    im = _img(_render(root / "clip.mp4", "s256"))
    assert max(im.size) == 256
    froot, _ = fixtures_tree
    im = _img(_render(froot / "video/Screen Recording 2024-06-02.mov", "f12000"))
    assert im.size[0] == 1280
    # past the end: falls back to the first frame
    _img(_render(root / "clip.mp4", "f99000"))
    assert _render(root / "photo.png", "f1000") is None


def test_poster_times_and_blank_frames():
    assert render.poster_times(20.0) == [1.0, 2.0, 5.0, 10.0, 15.0]
    assert render.poster_times(4.0) == [0.4, 1.0, 2.0, 3.0]
    assert render.poster_times(None) == [1.0]
    assert render.poster_times(0) == [1.0]
    flat = io.BytesIO()
    Image.new("RGB", (320, 180), (250, 250, 250)).save(flat, "JPEG")
    assert render.frame_is_blank(flat.getvalue())
    from PIL import ImageDraw
    im = Image.new("RGB", (320, 180), (250, 250, 250))
    ImageDraw.Draw(im).rectangle((30, 60, 220, 80), fill=(20, 20, 20))       # a line of "text"
    texty = io.BytesIO()
    im.save(texty, "JPEG")
    assert not render.frame_is_blank(texty.getvalue())


@pytest.mark.skipif(ffmpeg.find() is None, reason="no ffmpeg")
@pytest.mark.parametrize("rel", ["video/Screen Recording 2024-06-02.mov", "video/clip.webm"])
def test_video_thumbnail_skips_a_blank_lead_in(fixtures_tree, rel):
    """The fixture videos show a plain near-white screen for 10 s, then text: the thumbnail (grid tile) must be a
    frame with the text, not a blank tile; with or without the duration from the index."""
    froot, _ = fixtures_tree
    for kw in ({"duration": 20.0}, {}):
        mime, data = _render(froot / rel, "s256", **kw)
        im = Image.open(io.BytesIO(data))
        assert max(im.size) == 256
        buf = io.BytesIO()
        im.convert("RGB").save(buf, "JPEG")
        assert not render.frame_is_blank(buf.getvalue()), f"{rel} thumbnail is a blank frame ({kw})"


def test_video_thumbnail_of_an_all_blank_video_is_still_a_frame(tmp_path):
    """Nothing but one colour: the first frame is used (the UI marks it as a video), never an error."""
    if ffmpeg.find() is None:
        pytest.skip("no ffmpeg")
    import subprocess
    p = tmp_path / "black.mp4"
    subprocess.run([ffmpeg.find()[0], "-loglevel", "error", "-f", "lavfi", "-i", "color=c=black:s=320x180:d=3:r=5",
                    "-pix_fmt", "yuv420p", str(p)], check=True, timeout=60)
    im = _img(_render(p, "s256", duration=3.0))
    assert max(im.size) == 256


def test_quicklook_fallback(corpus):
    """Formats without an own renderer go through QLThumbnailGenerator (docx, rtf here)."""
    root, _ = corpus
    got = [_render(root / rel, "s256") for rel in ("memo.docx", "legacy.rtf", "notes.txt")
           if (root / rel).exists()]                                        # the RTF is made with a Mac tool
    assert any(r is not None for r in got), "Quick Look produced no thumbnail at all"
    for r in got:
        if r is not None:
            _img(r)


def test_svg_through_sanitized_quicklook(corpus):
    root, _ = corpus
    r = _render(root / "drawing.svg", "s256")
    if r is not None:
        _img(r)


def test_epub_and_audio_without_cover(corpus):
    root, _ = corpus
    assert _render(root / "memo.wav", "s256") is None


def test_names_only_never_rendered(corpus):
    root, _ = corpus
    assert _render(root / "photo.png", "s256", sensitivity=1) is None
    assert _render(root / "photo.png", "s256", status="missing") is None


def test_iwork_preview(corpus):
    root, samples = corpus
    for rel in ("iwork.pages", "iwork.key", "iwork.numbers"):
        if rel in samples:
            r = _render(root / rel, "s256")
            if r is not None:
                _img(r)


def test_huge_image_refused(tmp_path):
    """600 megapixels: refused before decoding (no Pillow decode, no Quick Look fallback)."""
    import time
    p = tmp_path / "huge.png"
    import struct
    import zlib

    def chunk(t, d):
        return struct.pack(">I", len(d)) + t + d + struct.pack(">I", zlib.crc32(t + d) & 0xFFFFFFFF)
    # a valid PNG header claiming 30000 x 20000 pixels with a tiny (truncated) image stream
    p.write_bytes(b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", struct.pack(">IIBBBBB", 30000, 20000, 1, 0, 0, 0, 0))
                  + chunk(b"IDAT", zlib.compress(b"\0" * 100)) + chunk(b"IEND", b""))
    t0 = time.time()
    assert _render(p, "s256") is None
    assert time.time() - t0 < 2
