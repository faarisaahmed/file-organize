"""Static files of the Mac server (docs/SPEC.md §4.1, §9.1, §14.6): vendor/, models/, boot.js and sw.js are never
served in any spelling (case-insensitive, normalization-insensitive APFS), path traversal and symlink escapes are
refused. Unit level, against a scratch site/app; the end-to-end variants are in test_security.py."""
from __future__ import annotations

import os

import pytest

from sift import paths
from sift.server import http


@pytest.fixture
def site(tmp_path, monkeypatch):
    root = tmp_path / "app"
    (root / "vendor" / "sqlite").mkdir(parents=True)
    (root / "vendor" / "manifest.json").write_text("{}")
    (root / "vendor" / "sqlite" / "sqlite3.mjs").write_text("export default 1;")
    (root / "models" / "m").mkdir(parents=True)
    (root / "models" / "m" / "w.bin").write_bytes(b"\0")
    (root / "ui").mkdir()
    (root / "ui" / "app.js").write_text("// ok")
    (root / "index.html").write_text("<!doctype html>")
    (root / "boot.js").write_text("// web only")
    (root / "sw.js").write_text("// web only")
    outside = tmp_path / "secret.txt"
    outside.write_text("root:x:0:0")
    monkeypatch.setattr(paths, "static_dir", lambda: root)
    return root


def test_normal_files_are_served(site):
    assert http._static_file("/ui/app.js") == (site / "ui" / "app.js").resolve()
    assert http._static_file("/") == (site / "index.html").resolve()


@pytest.mark.parametrize("rel", [
    "vendor/manifest.json", "VENDOR/manifest.json", "Vendor/sqlite/sqlite3.mjs", "vEnDoR/sqlite/sqlite3.mjs",
    "models/m/w.bin", "MODELS/m/w.bin", "Models/m/w.bin", "model\u017f/m/w.bin",    # U+017F folds to 's'
    "boot.js", "Boot.js", "BOOT.JS", "sw.js", "SW.JS", "Sw.Js", "\u017fw.js",
])
def test_blocked_entries_in_every_spelling(site, rel):
    assert http._static_file("/" + rel) is None, rel


def test_traversal_and_hidden_refused(site):
    for rel in ("../secret.txt", "ui/../../secret.txt", "./ui/app.js", ".hidden", "ui//app.js", "ui\\app.js",
                "ui/app.js\x00.png"):
        assert http._static_file("/" + rel) is None, rel


def test_symlink_escape_refused(site, tmp_path):
    os.symlink(tmp_path / "secret.txt", site / "leak.txt")
    os.symlink(tmp_path, site / "up")
    assert http._static_file("/leak.txt") is None
    assert http._static_file("/up/secret.txt") is None


def test_symlink_inside_root_to_blocked_entries_refused(site):
    os.symlink(site / "vendor", site / "v2")
    os.symlink(site / "sw.js", site / "ui" / "worker.js")
    (site / "lib").mkdir()
    os.symlink(site / "models", site / "lib" / "m")
    assert http._static_file("/v2/manifest.json") is None
    assert http._static_file("/ui/worker.js") is None
    assert http._static_file("/lib/m/m/w.bin") is None


def test_hard_link_to_blocked_file_refused(site):
    os.link(site / "boot.js", site / "ui" / "b.js")
    assert http._static_file("/ui/b.js") is None
