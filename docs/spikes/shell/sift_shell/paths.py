"""App-data locations and private-permission helpers.

Production layout (recommended):
    ~/Library/Application Support/Sift/      0700   index.sqlite3 (+ -wal/-shm), undo log, settings
    ~/Library/Application Support/Sift/models/      speech model (opt-in download)
    ~/Library/Caches/Sift/                   0700   thumbnails, extracted frames (regenerable, not backed up)
    ~/Library/Logs/Sift/                     0700   sift.log (0600, rotated)

Everything is overridable with SIFT_DATA_DIR so tests/spikes never touch $HOME.
"""
from __future__ import annotations

import os
import sqlite3
import stat
from pathlib import Path

APP_NAME = "Sift"


def harden_process() -> None:
    """Call once, first thing in main(): every file we create from now on is
    owner-only by default (covers SQLite -wal/-shm/-journal, thumbnails, logs,
    temp files made by libraries that we do not control)."""
    os.umask(0o077)


def data_dir() -> Path:
    override = os.environ.get("SIFT_DATA_DIR")
    base = Path(override) if override else Path.home() / "Library" / "Application Support" / APP_NAME
    return ensure_private_dir(base)


def cache_dir() -> Path:
    override = os.environ.get("SIFT_DATA_DIR")
    base = Path(override) / "cache" if override else Path.home() / "Library" / "Caches" / APP_NAME
    return ensure_private_dir(base)


def log_dir() -> Path:
    override = os.environ.get("SIFT_DATA_DIR")
    base = Path(override) / "logs" if override else Path.home() / "Library" / "Logs" / APP_NAME
    return ensure_private_dir(base)


def ensure_private_dir(p: Path) -> Path:
    """mkdir -p with 0700, and *repair* the mode if the dir already existed
    with something looser (makedirs(mode=) is ignored for existing dirs and is
    masked by umask for new ones, so always chmod explicitly)."""
    p.mkdir(parents=True, exist_ok=True)
    if stat.S_IMODE(p.stat().st_mode) != 0o700:
        os.chmod(p, 0o700)
    return p


def ensure_private_file(p: Path) -> Path:
    """Create the file 0600 *before* any library opens it (no window in which
    it exists with default perms), and repair an existing one."""
    try:
        fd = os.open(p, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600)
        os.close(fd)
    except FileExistsError:
        pass
    if stat.S_IMODE(p.stat().st_mode) != 0o600:
        os.chmod(p, 0o600)
    return p


def open_private_db(p: Path) -> sqlite3.Connection:
    """SQLite gives -wal/-shm/-journal the same mode as the main db file, so
    pre-creating the main file 0600 is enough (verified in tests/test_security.py)."""
    ensure_private_file(p)
    con = sqlite3.connect(p, check_same_thread=False, isolation_level=None)
    con.execute("PRAGMA journal_mode=WAL")
    con.execute("PRAGMA synchronous=NORMAL")
    con.execute("PRAGMA foreign_keys=ON")
    con.execute("PRAGMA secure_delete=ON")  # deleted rows (old extracted text) are zeroed on disk
    return con


def mode_of(p: Path) -> str:
    return oct(stat.S_IMODE(os.stat(p).st_mode))
