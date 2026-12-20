"""G6 "Private files stay private" (§7.7, §12): scan exclusions, bundles, names-only defaults, and symlinks that are
never followed (a symlink to a fixture `.ssh/id_ed25519`, a symlink loop, a hinted directory reached through a
symlink). The private-key text drop and its survival across rescans are in test_reconcile.py."""
from __future__ import annotations

import os
from pathlib import Path

from pl_helpers import write
from sift.pipeline import identity, scan


def _names(res):
    return {e.rel: e for e in res.entries}


def test_walk_exclusions_bundles_symlinks(tmp_path):
    root = Path(os.path.realpath(tmp_path)) / "root"
    write(root / "doc.txt", "hello")
    write(root / "._doc.txt", "appledouble")
    write(root / "movie.mp4.part", "partial")
    write(root / "big.zip.crdownload", "partial")
    write(root / ".DS_Store", "x")
    write(root / "node_modules" / "lib" / "index.js", "x")
    write(root / ".git" / "HEAD", "x")
    write(root / "Thing.app" / "Contents" / "Info.plist", "x")
    write(root / "Photos Library.photoslibrary" / "database" / "x.db", "x")
    write(root / "keys" / ".env", "SECRET=1")
    write(root / "keys" / "server.pem", "x")
    write(root / "Taxes" / "2024.pdf", "%PDF")
    # fixture home-ish .ssh with a private key, reached through a symlink
    write(tmp_path / "fixture-home" / ".ssh" / "id_ed25519", "-----BEGIN OPENSSH " + "PRIVATE KEY-----\nabc")
    (root / "key-link").symlink_to(tmp_path / "fixture-home" / ".ssh" / "id_ed25519")
    (root / "ssh-dir-link").symlink_to(tmp_path / "fixture-home" / ".ssh", target_is_directory=True)
    (root / "loop").mkdir()
    (root / "loop" / "again").symlink_to(root / "loop", target_is_directory=True)
    os.mkfifo(root / "a.fifo")
    res = scan.walk(str(root), {"exclude": [], "namesOnly": ["Taxes"]}, True)
    by = _names(res)
    assert "doc.txt" in by and by["doc.txt"].kind == "file" and not by["doc.txt"].names_only
    for gone in ("._doc.txt", "movie.mp4.part", "big.zip.crdownload", ".DS_Store", "node_modules/lib/index.js",
                 ".git/HEAD", "Thing.app/Contents/Info.plist", "a.fifo"):
        assert gone not in by, gone
    assert by["Thing.app"].kind == "bundle"
    assert by["Photos Library.photoslibrary"].kind == "bundle"
    assert not any(r.startswith("Photos Library.photoslibrary/") for r in by)
    # sensitive defaults: names only
    assert by["keys/.env"].names_only and by["keys/server.pem"].names_only
    # root namesOnly glob
    assert by["Taxes/2024.pdf"].names_only
    # symlinks: names-only rows, never followed (no id_ed25519 content row, no walk into the loop / .ssh)
    assert by["key-link"].kind == "symlink" and by["key-link"].names_only
    assert by["ssh-dir-link"].kind == "symlink"
    assert by["loop/again"].kind == "symlink"
    assert not any("id_ed25519" in r for r in by)
    assert not any(r.startswith("loop/again/") for r in by)


def test_hinted_dir_below_a_symlink_is_not_walked(tmp_path):
    """FSEvents hints are relative directories; one whose parent is now a symlink must not be listed through it."""
    root = Path(os.path.realpath(tmp_path)) / "root"
    write(tmp_path / "fixture-home" / ".ssh" / "keys" / "id_ed25519", "-----BEGIN OPENSSH " + "PRIVATE KEY-----\nabc")
    write(tmp_path / "fixture-home" / ".ssh" / "keys" / "notes.txt", "x")
    write(root / "real" / "sub" / "ok.txt", "ok")
    (root / "linked").symlink_to(tmp_path / "fixture-home" / ".ssh", target_is_directory=True)
    res = scan.walk(str(root), {"exclude": [], "namesOnly": []}, False, only_dirs=["linked/keys", "real/sub"])
    by = _names(res)
    assert "real/sub/ok.txt" in by
    assert not any(r.startswith("linked/") for r in by)
    assert "linked/keys" in res.gone                     # its old rows (if any) are gone, never re-read
    # the hinted directory itself being a symlink: gone as well
    res = scan.walk(str(root), {"exclude": [], "namesOnly": []}, False, only_dirs=["linked"])
    assert not res.entries and "linked" in res.gone


def test_dir_identity_never_follows_a_final_symlink(tmp_path):
    real = tmp_path / "real"
    real.mkdir()
    (tmp_path / "link").symlink_to(real, target_is_directory=True)
    write(tmp_path / "file.txt", "x")
    uuid = lambda p: "VOL-1"  # noqa: E731
    assert identity.dir_identity(str(real), uuid) == ("VOL-1", os.lstat(real).st_ino)
    assert identity.dir_identity(str(tmp_path / "link"), uuid) is None
    assert identity.dir_identity(str(tmp_path / "file.txt"), uuid) is None
    assert identity.dir_identity(str(tmp_path / "nope"), uuid) is None
