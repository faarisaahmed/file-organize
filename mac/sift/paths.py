"""App-data locations and private-permission helpers (docs/SPEC.md §5.5; lifted from the shell spike).

Everything is overridable with SIFT_DATA_DIR (tests never touch $HOME): data = $SIFT_DATA_DIR,
cache = $SIFT_DATA_DIR/cache, logs = $SIFT_DATA_DIR/logs. Directories are 0700, files 0600.
"""
from __future__ import annotations

import os
import stat
import sys
from pathlib import Path

APP_NAME = "Sift"
REPO_ROOT = Path(__file__).resolve().parents[2]


def harden_process() -> None:
    """First thing in main(): every file created from now on is owner-only by default."""
    os.umask(0o077)


def _override() -> Path | None:
    v = os.environ.get("SIFT_DATA_DIR")
    return Path(v) if v else None


def _default(kind: str) -> Path:
    """The standard place of 'data', 'cache' or 'logs'."""
    if sys.platform == "win32":
        from sift.win import places
        return places.folder(kind)
    return Path.home() / "Library" / {"data": "Application Support", "cache": "Caches", "logs": "Logs"}[kind] / APP_NAME


def data_dir() -> Path:
    o = _override()
    return ensure_private_dir(o if o else _default("data"))


def cache_dir() -> Path:
    o = _override()
    return ensure_private_dir(o / "cache" if o else _default("cache"))


def log_dir() -> Path:
    o = _override()
    return ensure_private_dir(o / "logs" if o else _default("logs"))


_backup_excluded: set[str] = set()


def models_dir() -> Path:
    """Downloaded models; never backed up (§5.5: backup-exclude xattr, set once per process and path)."""
    p = ensure_private_dir(data_dir() / "models")
    if str(p) not in _backup_excluded:
        exclude_from_backup(p)
        _backup_excluded.add(str(p))
    return p


def tmp_dir() -> Path:
    return ensure_private_dir(cache_dir() / "tmp")


def clear_tmp() -> int:
    """Empty tmp_dir() (§5.5: "cleared at start"). Never follows symlinks; returns the number of entries removed.
    Best effort: an entry that can't be removed is left alone."""
    import shutil
    root = tmp_dir()
    n = 0
    for entry in os.scandir(root):
        try:
            if entry.is_dir(follow_symlinks=False):
                shutil.rmtree(entry.path)
            else:
                os.unlink(entry.path)
            n += 1
        except OSError:
            pass
    return n


def userdata_dir() -> Path:
    return ensure_private_dir(data_dir() / "userdata")


def thumb_path(file_id: int, variant: str) -> Path:
    """cache_dir()/thumbs/<id % 256 as 2 hex>/<id>-<variant>.webp (variants: s96 s256 s512 s1024 f<ms> p<n>w<width>)."""
    if not _valid_variant(variant):
        raise ValueError(f"bad thumbnail variant {variant!r}")
    d = ensure_private_dir(cache_dir() / "thumbs" / f"{int(file_id) % 256:02x}")
    return d / f"{int(file_id)}-{variant}.webp"


def remove_thumbs(file_id: int) -> int:
    """Delete every cached render of one file id (cache_dir()/thumbs/<id % 256>/<id>-*.webp): its row was deleted,
    its content changed, or it became names-only. files.id values are reused, so a stale render must never outlive
    its row. Returns the number of files removed."""
    return remove_thumbs_of([file_id])


def remove_thumbs_of(file_ids) -> int:
    """remove_thumbs for many ids, one directory listing per shard. Never creates directories, never follows a
    symlinked shard or entry, touches only `<id>-<variant>.webp` names inside Sift's cache dir. Best effort: an
    entry that can't be removed is left alone."""
    shards: dict[int, set[str]] = {}
    for i in file_ids:
        fid = int(i)
        shards.setdefault(fid % 256, set()).add(str(fid))
    if not shards:
        return 0
    o = _override()
    thumbs = (o / "cache" if o else _default("cache")) / "thumbs"
    n = 0
    for shard, ids in shards.items():
        base = thumbs / f"{shard:02x}"
        try:
            if base.is_symlink() or not base.is_dir():
                continue
            with os.scandir(base) as it:
                victims = []
                for e in it:
                    stem, sep, rest = e.name.partition("-")
                    if sep and stem in ids and rest.endswith(".webp") and _valid_variant(rest[:-5]) \
                            and not e.is_dir(follow_symlinks=False):
                        victims.append(e.path)
        except OSError:
            continue
        for v in victims:
            try:
                os.unlink(v)
                n += 1
            except OSError:
                pass
    return n


def _valid_variant(v: str) -> bool:
    import re
    return bool(re.fullmatch(r"s(96|256|512|1024)|f\d{1,9}|p\d{1,5}w\d{2,5}", v))


def index_db() -> Path:
    return data_dir() / "index.sqlite3"


def journal_db() -> Path:
    return data_dir() / "journal.sqlite3"


def settings_json() -> Path:
    return data_dir() / "settings.json"


def static_dir() -> Path:
    return REPO_ROOT / "site" / "app"


def shared_dir() -> Path:
    return REPO_ROOT / "site" / "app" / "shared"


def vendor_dir() -> Path:
    return REPO_ROOT / "mac" / "vendor"


def ensure_private_dir(p: Path | str) -> Path:
    """mkdir -p with 0700, repairing the mode of an existing directory."""
    p = Path(p)
    p.mkdir(parents=True, exist_ok=True)
    if sys.platform == "win32":                      # permissions there are access lists, inherited by everything below
        if p == (_override() or _default("data")):
            from sift.win import acl
            acl.private(str(p))
        return p
    if stat.S_IMODE(p.stat().st_mode) != 0o700:
        os.chmod(p, 0o700)
    return p


def ensure_private_file(p: Path | str) -> Path:
    """Create the file 0600 before any library opens it, and repair an existing one."""
    p = Path(p)
    ensure_private_dir(p.parent)
    try:
        fd = os.open(p, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600)
        os.close(fd)
    except FileExistsError:
        pass
    if sys.platform != "win32" and stat.S_IMODE(p.stat().st_mode) != 0o600:
        os.chmod(p, 0o600)
    return p


def exclude_from_backup(p: Path | str) -> None:
    """Set the Time Machine exclusion xattr (§5.5). Best effort; never raises."""
    if sys.platform == "win32":                      # %LOCALAPPDATA% is not part of File History or OneDrive
        return
    try:
        import plistlib
        val = plistlib.dumps("com.apple.backupd", fmt=plistlib.FMT_BINARY)
        os.setxattr(str(p), "com.apple.metadata:com_apple_backup_excludeItem", val)  # type: ignore[attr-defined]
    except (AttributeError, OSError):
        try:
            import subprocess
            subprocess.run(["/usr/bin/xattr", "-w", "com.apple.metadata:com_apple_backup_excludeItem",
                            "com.apple.backupd", str(p)], capture_output=True, timeout=5)
        except Exception:
            pass


def mode_of(p: Path | str) -> int:
    return stat.S_IMODE(os.stat(p).st_mode)
