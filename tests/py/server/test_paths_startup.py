"""Storage locations at startup (docs/SPEC.md §5.5): tmp/ cleared at start, models/ excluded from backups,
log rotated 5 x 2 MB."""
from __future__ import annotations

import logging.handlers
import os
import subprocess

from engine_helper import Engine
from sift import paths

XATTR = "com.apple.metadata:com_apple_backup_excludeItem"


def _has_exclude(p) -> bool:
    r = subprocess.run(["/usr/bin/xattr", "-p", XATTR, str(p)], capture_output=True)
    return r.returncode == 0


def test_clear_tmp_empties_without_following_symlinks(data_dir, tmp_path):
    t = paths.tmp_dir()
    (t / "stderr-1.txt").write_text("x")
    (t / "job").mkdir()
    (t / "job" / "frame.png").write_bytes(b"\0")
    keep = tmp_path / "keep"
    keep.mkdir()
    (keep / "precious.txt").write_text("user data")
    os.symlink(keep, t / "link")
    assert paths.clear_tmp() == 3
    assert list(t.iterdir()) == []
    assert (keep / "precious.txt").read_text() == "user data"
    assert paths.mode_of(t) == 0o700


def test_models_dir_is_backup_excluded(data_dir):
    m = paths.models_dir()
    assert m.is_dir() and paths.mode_of(m) == 0o700
    assert _has_exclude(m)


def test_log_rotation_is_five_files_of_two_mb(data_dir, monkeypatch):
    from sift import log
    monkeypatch.delenv("SIFT_DEV", raising=False)
    monkeypatch.setattr(log, "_configured", False)
    root = log.setup("info")
    try:
        hs = [h for h in root.handlers if isinstance(h, logging.handlers.RotatingFileHandler)]
        assert len(hs) == 1
        assert hs[0].maxBytes == 2 * 1024 * 1024 and hs[0].backupCount + 1 == 5
    finally:
        for h in list(root.handlers):
            root.removeHandler(h)
            h.close()
        log._configured = False


def test_engine_start_clears_tmp_and_marks_models(tmp_path):
    d = tmp_path / "data"
    tmp = d / "cache" / "tmp"
    tmp.mkdir(parents=True, mode=0o700)
    os.chmod(d, 0o700)
    os.chmod(d / "cache", 0o700)
    (tmp / "leftover-from-crash.txt").write_text("x")
    e = Engine(d)
    try:
        assert not (tmp / "leftover-from-crash.txt").exists()
        assert _has_exclude(d / "models")
    finally:
        assert e.stop() == 0
