"""macOS integration: open / reveal / Quick Look / Trash / folder picker / TCC probing.

Rules followed here:
  * never build a shell string - always argv lists, always absolute paths
  * callers pass paths that came out of the index (looked up by integer id),
    never a path that came from the browser
"""
from __future__ import annotations

import errno
import os
import subprocess
from pathlib import Path

# Opening these "in the default app" EXECUTES them. For such files the UI
# should offer "Reveal in Finder" instead of "Open".
EXECUTABLE_EXTS = {
    ".app", ".command", ".tool", ".sh", ".zsh", ".bash", ".csh", ".fish", ".py", ".rb", ".pl",
    ".scpt", ".scptd", ".applescript", ".workflow", ".action", ".terminal", ".inetloc", ".webloc",
    ".fileloc", ".pkg", ".mpkg", ".dmg", ".jar", ".jnlp", ".prefpane", ".qlgenerator", ".saver",
    ".shortcut", ".url", ".desktop", ".exe", ".bat", ".cmd",
}


def is_launch_risky(path: str) -> bool:
    p = Path(path)
    if p.suffix.lower() in EXECUTABLE_EXTS:
        return True
    try:
        return p.is_file() and os.access(p, os.X_OK) and p.suffix == ""
    except OSError:
        return False


def open_default(path: str) -> bool:
    """Open in the default app (LaunchServices). Refuses executable-ish files."""
    if is_launch_risky(path):
        return reveal(path)
    return subprocess.run(["/usr/bin/open", path], capture_output=True, timeout=15).returncode == 0


def reveal(path: str) -> bool:
    """Select the file in a Finder window."""
    return subprocess.run(["/usr/bin/open", "-R", path], capture_output=True, timeout=15).returncode == 0


_ql_proc: subprocess.Popen | None = None


def quicklook(path: str) -> bool:
    """Quick Look panel via `qlmanage -p` (own process; no pyobjc needed, works
    in browser-fallback mode too). Only one panel at a time."""
    global _ql_proc
    quicklook_close()
    _ql_proc = subprocess.Popen(["/usr/bin/qlmanage", "-p", path],
                                stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    return True


def quicklook_close() -> None:
    global _ql_proc
    if _ql_proc and _ql_proc.poll() is None:
        _ql_proc.terminate()
        try:
            _ql_proc.wait(timeout=2)
        except subprocess.TimeoutExpired:
            _ql_proc.kill()
    _ql_proc = None


def quicklook_thumbnail(path: str, out_dir: str, size: int = 256) -> str | None:
    """Thumbnail for ANY type Quick Look understands (pdf, docx, video, heic,
    psd, ...). Writes <out_dir>/<basename>.png. ~0.2-0.5 s per file (process
    spawn dominated) - batch several files per call for bulk work."""
    r = subprocess.run(["/usr/bin/qlmanage", "-t", "-s", str(size), "-o", out_dir, path],
                       capture_output=True, timeout=30)
    out = os.path.join(out_dir, os.path.basename(path) + ".png")
    return out if r.returncode == 0 and os.path.exists(out) else None


def trash(path: str) -> str | None:
    """Move to the system Trash and RETURN WHERE IT WENT (needed for undo).

    NSFileManager.trashItemAtURL gives the resulting URL; send2trash (same
    call underneath when pyobjc is present) throws that away, so prefer the
    direct call and keep send2trash as the fallback.
    Returns the path inside the Trash, or None if unknown (fallback path).
    """
    try:
        from Foundation import NSURL, NSFileManager  # pyobjc, already a pywebview dependency
        ok, result_url, err = NSFileManager.defaultManager().trashItemAtURL_resultingItemURL_error_(
            NSURL.fileURLWithPath_(path), None, None)
        if not ok:
            raise OSError(str(err))
        return str(result_url.path())
    except ImportError:
        from send2trash import send2trash
        send2trash(path)
        return None


def pick_folder_osascript(prompt: str = "Choose a folder for Sift to index") -> str | None:
    """Native folder chooser with no GUI toolkit: works in browser-fallback
    mode. Returns None on cancel. (In pywebview mode use
    window.create_file_dialog(webview.FileDialog.FOLDER) - it is sheet-attached.)"""
    script = f'POSIX path of (choose folder with prompt "{prompt}")'
    r = subprocess.run(["/usr/bin/osascript", "-e", script], capture_output=True, text=True)
    if r.returncode != 0:      # user cancelled -> "execution error: User canceled. (-128)"
        return None
    return r.stdout.strip().rstrip("/") or None


# --------------------------------------------------------------------- TCC
PRIVACY_PANE_FILES = "x-apple.systempreferences:com.apple.preference.security?Privacy_FilesAndFolders"
PRIVACY_PANE_FDA = "x-apple.systempreferences:com.apple.preference.security?Privacy_AllFiles"


def probe_access(folder: str) -> dict:
    """Can we list this folder? Distinguishes the cases the UI must explain.

    macOS privacy (TCC) denial surfaces as EPERM ("Operation not permitted"),
    which is different from POSIX permission denial EACCES ("Permission denied").
    NOTE: the *first* call on Desktop/Documents/Downloads/removable/network
    volumes is what makes macOS show its consent prompt, and it BLOCKS until the
    user answers - so call this from a worker thread, right after the user picked
    the folder (so the prompt has obvious context), never at startup.
    """
    try:
        with os.scandir(folder) as it:
            next(it, None)
        return {"ok": True, "state": "ok"}
    except FileNotFoundError:
        return {"ok": False, "state": "missing"}          # deleted, or drive not mounted
    except PermissionError as e:
        if e.errno == errno.EPERM:
            return {"ok": False, "state": "tcc_denied", "settings_url": PRIVACY_PANE_FILES}
        return {"ok": False, "state": "posix_denied"}
    except NotADirectoryError:
        return {"ok": False, "state": "not_a_directory"}
    except OSError as e:
        return {"ok": False, "state": "error", "errno": e.errno}


def open_privacy_settings(full_disk: bool = False) -> None:
    subprocess.run(["/usr/bin/open", PRIVACY_PANE_FDA if full_disk else PRIVACY_PANE_FILES], timeout=15)
