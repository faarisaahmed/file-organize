"""macOS integration (docs/SPEC.md §9.7). Lifted from docs/spikes/shell/sift_shell/native.py.

Rules: never a shell string (argv lists, absolute paths only); callers pass paths that came out of the index
(looked up by integer id), never a path that came from the page. Trash has NO fallback: undo needs the
resulting URL that only NSFileManager.trashItemAtURL returns.
"""
from __future__ import annotations

import errno
import os
import stat
import subprocess
from pathlib import Path
from typing import Any, Optional

RISKY_EXTS = frozenset(("app", "command", "tool", "sh", "bash", "zsh", "py", "rb", "pl", "js", "jar", "pkg", "dmg",
                        "workflow", "scpt", "terminal", "webloc", "inetloc", "fileloc", "url", "desktop", "exe", "bat",
                        "msi", "mpkg", "scptd", "applescript", "action", "prefpane", "qlgenerator", "saver",
                        "shortcut", "cmd", "csh", "fish", "jnlp"))
DOCUMENT_KINDS = frozenset(("document", "pdf", "text", "ebook", "email", "spreadsheet", "presentation", "image",
                            "video", "audio"))
PRIVACY_PANES = {
    "files": "x-apple.systempreferences:com.apple.preference.security?Privacy_FilesAndFolders",
    "fda": "x-apple.systempreferences:com.apple.preference.security?Privacy_AllFiles",
    "removable": "x-apple.systempreferences:com.apple.preference.security?Privacy_RemovableVolumes",
    "network": "x-apple.systempreferences:com.apple.preference.security?Privacy_NetworkVolumes",
}
_window: Any = None
_ql_proc: Optional[subprocess.Popen] = None


def set_window(window: Any) -> None:
    """sift.shell.window registers the pywebview window (dialogs are sheet-attached to it)."""
    global _window
    _window = window


def is_launch_risky(path: str, kind: Optional[str] = None) -> bool:
    p = Path(path)
    ext = p.suffix.lower().lstrip(".")
    if ext in RISKY_EXTS:
        return True
    try:
        st = os.lstat(path)
    except OSError:
        return True
    if stat.S_ISDIR(st.st_mode):
        return ext in RISKY_EXTS
    return bool(st.st_mode & 0o111) and (kind not in DOCUMENT_KINDS)


def _nsurl(path: str) -> Any:
    from Foundation import NSURL  # type: ignore
    return NSURL.fileURLWithPath_(path)


def open_default(path: str, kind: Optional[str] = None) -> bool:
    """Open in the default app; risky types are revealed instead (returns False then)."""
    if is_launch_risky(path, kind):
        reveal(path)
        return False
    try:
        from AppKit import NSWorkspace  # type: ignore
        return bool(NSWorkspace.sharedWorkspace().openURL_(_nsurl(path)))
    except ImportError:
        return subprocess.run(["/usr/bin/open", "--", path], capture_output=True, timeout=15).returncode == 0


def reveal(path: str) -> None:
    try:
        from AppKit import NSWorkspace  # type: ignore
        NSWorkspace.sharedWorkspace().activateFileViewerSelectingURLs_([_nsurl(path)])
    except ImportError:
        subprocess.run(["/usr/bin/open", "-R", "--", path], capture_output=True, timeout=15)


def quick_look(paths: list[str]) -> None:
    """Quick Look panel via `qlmanage -p` in its own process; one panel at a time."""
    global _ql_proc
    quick_look_close()
    if not paths:
        return
    _ql_proc = subprocess.Popen(["/usr/bin/qlmanage", "-p", *paths], stdin=subprocess.DEVNULL,
                                stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, close_fds=True)


def quick_look_close() -> None:
    global _ql_proc
    if _ql_proc and _ql_proc.poll() is None:
        _ql_proc.terminate()
        try:
            _ql_proc.wait(timeout=2)
        except subprocess.TimeoutExpired:
            _ql_proc.kill()
    _ql_proc = None


def to_trash(path: str) -> str:
    """Move to the system Trash; returns where it went (for undo). Raises OSError on failure (file untouched)."""
    from Foundation import NSFileManager  # type: ignore
    ok, result_url, err = NSFileManager.defaultManager().trashItemAtURL_resultingItemURL_error_(
        _nsurl(path), None, None)
    if not ok or result_url is None:
        raise OSError(errno.EIO, "could not move to Trash")
    return str(result_url.path())


def trash_supported(path: str) -> bool:
    """Probe the volume of `path` for a Trash (URLForDirectory:NSTrashDirectory appropriateForURL:create:NO)."""
    try:
        from Foundation import NSFileManager  # type: ignore
        NSTrashDirectory = 102
        NSUserDomainMask = 1
        url, err = NSFileManager.defaultManager().URLForDirectory_inDomain_appropriateForURL_create_error_(
            NSTrashDirectory, NSUserDomainMask, _nsurl(path), False, None)
        return url is not None
    except Exception:
        return False


def _dialog(folder: bool, multiple: bool) -> list[str]:
    w = _window
    if w is None:
        if not folder:
            return []
        r = subprocess.run(["/usr/bin/osascript", "-e",
                            'POSIX path of (choose folder with prompt "Choose a folder for Sift")'],
                           capture_output=True, text=True, stdin=subprocess.DEVNULL)
        if r.returncode != 0:
            return []
        p = r.stdout.strip().rstrip("/")
        return [p] if p else []
    import webview  # type: ignore
    res = w.create_file_dialog(webview.FileDialog.FOLDER, allow_multiple=multiple)
    return [str(p).rstrip("/") or "/" for p in (res or [])]


def pick_folders() -> list[str]:
    return _dialog(True, True)


def pick_destination() -> Optional[str]:
    r = _dialog(True, False)
    return r[0] if r else None


def open_privacy_settings(kind: str = "files") -> None:
    url = PRIVACY_PANES.get(kind, PRIVACY_PANES["files"])
    subprocess.run(["/usr/bin/open", url], capture_output=True, timeout=15, stdin=subprocess.DEVNULL)


def probe_access(folder: str) -> dict:
    """Can we list this folder? TCC denial is EPERM, POSIX denial EACCES. The first call on protected folders
    shows the macOS consent prompt and BLOCKS: call it off the main thread right after the user picked."""
    try:
        with os.scandir(folder) as it:
            next(it, None)
        return {"ok": True, "state": "ok"}
    except FileNotFoundError:
        return {"ok": False, "state": "missing"}
    except PermissionError as e:
        if e.errno == errno.EPERM:
            return {"ok": False, "state": "tcc_denied"}
        return {"ok": False, "state": "posix_denied"}
    except NotADirectoryError:
        return {"ok": False, "state": "not_a_directory"}
    except OSError as e:
        return {"ok": False, "state": "error", "errno": e.errno}


def volume_info(path: str) -> dict:
    """{uuid, name, removable, case_sensitive, local} for the volume holding `path` (NSURL resource values)."""
    info: dict = {"uuid": None, "name": None, "removable": False, "case_sensitive": False, "local": True}
    try:
        from Foundation import NSURL  # type: ignore
        url = NSURL.fileURLWithPath_(path)
        keys = {"uuid": "NSURLVolumeUUIDStringKey", "name": "NSURLVolumeNameKey",
                "removable": "NSURLVolumeIsRemovableKey", "local": "NSURLVolumeIsLocalKey"}
        for k, key in keys.items():
            ok, val, _err = url.getResourceValue_forKey_error_(None, key, None)
            if ok and val is not None:
                info[k] = bool(val) if k in ("removable", "local") else str(val)
    except Exception:
        pass
    info["case_sensitive"] = _case_sensitive(path)
    return info


_PC_CASE_SENSITIVE = 11   # <unistd.h> _PC_CASE_SENSITIVE on macOS; Python 3.10 has no name for it


def _case_sensitive(path: str) -> bool:
    """pathconf(_PC_CASE_SENSITIVE): by name when os.pathconf_names knows it, else by the macOS number."""
    name = os.pathconf_names.get("PC_CASE_SENSITIVE", _PC_CASE_SENSITIVE)
    try:
        return bool(os.pathconf(path, name))
    except (OSError, ValueError):
        return False
