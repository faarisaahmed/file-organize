"""Detection (sift.formats.detect): kinds agree with filetypes.json, content beats the extension (docs/SPEC.md §7.1,
§14.1 P03)."""
from __future__ import annotations

import os

import pytest

from sift.core import filetypes
from sift.formats.detect import decode_text, detect, sniff_text


def test_corpus_size(corpus):
    _root, samples = corpus
    assert len(samples) >= 100, f"only {len(samples)} samples were generated"


def test_every_sample_kind(corpus):
    root, samples = corpus
    wrong = []
    for rel, s in samples.items():
        d = detect(str(root / rel))
        kind = d.kind
        if kind != s.kind:
            wrong.append((rel, kind, s.kind))
    assert not wrong


def test_kind_agrees_with_filetypes_json(corpus):
    """Unless the content overrides the extension on purpose, the kind is the one filetypes.json gives the name."""
    root, samples = corpus
    wrong = []
    for rel, s in samples.items():
        if s.content_override:
            continue
        name = os.path.basename(rel)
        want = filetypes.classify(name)["kind"]
        got = detect(str(root / rel)).kind
        if got != want:
            wrong.append((rel, got, want))
    assert not wrong


def test_fixture_manifest_kinds(fixtures_tree):
    """The final kind after the meta stage matches the manifest. private/ files are names-only in the engine
    (sensitivity 1 -> no meta stage), so their kind stays the extension's ('other')."""
    from formats_helpers import run_stages
    root, manifest = fixtures_tree
    wrong = []
    for e in manifest["entries"]:
        p = root / e["file"]
        if not p.exists() or p.is_symlink() or e["file"].startswith("private/"):
            continue
        got = run_stages(p)[2]
        want = e["kind"]
        if e["file"].endswith(".html"):
            want = filetypes.classify(p.name)["kind"]     # SPEC-GAP: manifest says text, filetypes.json says document
        if got != want:
            wrong.append((e["file"], got, want))
    assert not wrong


def test_content_beats_extension(corpus):
    root, samples = corpus
    d = detect(str(root / "lying_extension.png"))
    assert (d.kind, d.mime) == ("image", "image/jpeg") and d.ext_mismatch
    assert detect(str(root / "no_extension_png")).mime == "image/png"
    assert detect(str(root / "fake_pdf_is_text.pdf")).kind == "text"
    assert detect(str(root / "no_extension_text")).kind == "text"
    assert detect(str(root / "binary_blob.dat")).kind == "other"
    assert detect(str(root / "macho_binary")).kind == "app"
    run_backup = detect(str(root / "code/run-backup"))
    assert (run_backup.kind, run_backup.lang) == ("code", "python")


def test_language_and_mime(corpus):
    root, _ = corpus
    py = detect(str(root / "code/parse_invoice.py"))
    assert (py.kind, py.lang) == ("code", "python")
    assert detect(str(root / "code/main.go")).lang == "go"
    assert detect(str(root / "memo.docx")).mime == \
        "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
    assert detect(str(root / "book.epub")).mime == "application/epub+zip"
    assert detect(str(root / "photo_exif.jpg")).lang is None          # lang only for textual kinds


def test_encrypted_ooxml_is_flagged(corpus):
    root, _ = corpus
    d = detect(str(root / "secret.docx"))
    assert d.kind == "document" and d.subtype == "encrypted"


def test_bundles(corpus):
    root, samples = corpus
    for rel in ("legacy.rtfd", "iwork.pages", "iwork.key", "iwork.numbers"):
        if rel in samples and (root / rel).is_dir():
            assert detect(str(root / rel)).kind == samples[rel].kind, rel


def test_symlink_and_special(tmp_path):
    t = tmp_path / "a.txt"
    t.write_text("hello")
    (tmp_path / "link.txt").symlink_to(t)
    assert detect(str(tmp_path / "link.txt")).source == "special"
    os.mkfifo(tmp_path / "pipe")
    assert detect(str(tmp_path / "pipe")).source == "special"


def test_empty_file(corpus):
    root, _ = corpus
    d = detect(str(root / "empty.txt"))
    assert d.kind == "text" and d.size == 0


@pytest.mark.parametrize("raw,enc,needle", [
    ("Résumé für Zoë, naïve café, señor. " * 6, "latin-1", "señor"),
    ("“Smart quotes” — the € sign. " * 6, "cp1252", "€"),
    ("これは日本語のテキストです。" * 8, "shift_jis", "日本語"),
    ("Это русский текст о бюджете. " * 8, "koi8-r", "русский"),
])
def test_legacy_encodings(raw, enc, needle):
    b = raw.encode(enc)
    is_text, guess = sniff_text(b)
    assert is_text
    assert needle in decode_text(b, guess)[0]


def test_binary_is_not_text():
    assert not sniff_text(bytes(range(256)) * 16)[0]
