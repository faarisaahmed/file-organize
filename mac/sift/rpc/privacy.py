"""privacyReport, exportUserData, importUserData, exportIndex, wipeAll (docs/SPEC.md §5.5, §5.6, §6.2, §12).
Owner: P05.

- privacyReport: data locations with sizes, the Python network log (journal `net_log`) and the guard status
  (per-lane sandbox, SocketGuard, blocked count, ffmpeg whitelist).
- exportUserData({save}) / importUserData(doc): `services['userdata']` (sift.search.userdata).
- exportIndex: `VACUUM INTO` a new file in ~/Downloads (never automatic).
- wipeAll('DELETE'): answers first, then on a background (non-daemon) thread: stops the snapshot timer, clears the
  thumbnail cache, freezes settings, runs the orderly shutdown (publishes `bye {reason:'wipe'}`, stops services,
  closes the databases, releases the lock), deletes everything "Delete all Sift data" covers in §5.5 (index,
  journal, settings.json, userdata/, models/, caches, logs, WebKit data) except `app/` and `launch-target`, then
  quits. The shutdown runs WITHOUT its 5 s os._exit watchdog (that would cut the deletion short after the RPC
  already answered ok); a longer WIPE_BUDGET_S watchdog covers shutdown + deletion instead and is cancelled once
  everything is deleted. Users' folders and files are never touched.
"""
from __future__ import annotations

import json
import os
import shutil
import sqlite3
import stat
import sys
import threading
import time
from pathlib import Path
from typing import Any, Optional

from sift import log, net, paths
from sift.errors import E_BAD_REQUEST, E_INTERNAL, SiftError
from sift.search import get_userdata
from sift.search.userdata import downloads_dir, unique_path

_LOG = log.get("rpc.privacy")
NET_LOG_ROWS = 200
WIPE_BUDGET_S = 60.0                         # shutdown + deletion; then the process exits regardless
KEEP_ON_WIPE = ("app", "launch-target")      # §5.5: the installed release and the launcher target survive a wipe
WEBKIT_DIR = Path.home() / "Library" / "WebKit" / "local.sift.app"


# ---------------------------------------------------------------------------------------------- report

def _size(p: Path) -> int:
    """Bytes under p (files only; symlinks are not followed)."""
    try:
        st = os.lstat(p)
    except OSError:
        return 0
    if stat.S_ISREG(st.st_mode):
        return st.st_size
    if not stat.S_ISDIR(st.st_mode):
        return 0
    total = 0
    stack = [str(p)]
    while stack:
        d = stack.pop()
        try:
            with os.scandir(d) as it:
                for e in it:
                    try:
                        if e.is_dir(follow_symlinks=False):
                            stack.append(e.path)
                        elif e.is_file(follow_symlinks=False):
                            total += e.stat(follow_symlinks=False).st_size
                    except OSError:
                        pass
        except OSError:
            pass
    return total


def _display(p: Path) -> str:
    home = str(Path.home())
    s = str(p)
    if sys.platform == "win32":
        return s                                                 # C:\\Users\\… can be pasted into Explorer
    return "~" + s[len(home):] if s == home or s.startswith(home + "/") else s


def _with_sidecars(p: Path) -> list[Path]:
    return [p, Path(str(p) + "-wal"), Path(str(p) + "-shm")]


def locations() -> list[dict]:
    data = paths.data_dir()
    groups = [
        ("Search index", _with_sidecars(paths.index_db()), paths.index_db()),
        ("Organize history, settings and tag backups",
         [*_with_sidecars(paths.journal_db()), paths.settings_json(), data / "userdata"], data),
        ("Helpers (downloaded models)", [data / "models"], data / "models"),
        ("Thumbnails and temporary files", [paths.cache_dir()], paths.cache_dir()),
        ("Logs", [paths.log_dir()], paths.log_dir()),
    ]
    return [{"label": label, "path": _display(shown), "bytes": sum(_size(p) for p in items)}
            for label, items, shown in groups]


def _allowed_hosts() -> list[str]:
    try:
        doc = json.loads((paths.shared_dir() / "models-mac.json").read_text("utf-8"))
        rule = doc.get("allowedHosts") or {}
    except (OSError, ValueError):
        return []
    return [*rule.get("exact", []), *("*" + s if s.startswith(".") else "*." + s for s in rule.get("suffixes", []))]


def _net_log(state: Any) -> list[dict]:
    journal = getattr(state, "journal", None)
    if journal is None:
        return []
    lock = getattr(state, "journal_lock", None) or threading.Lock()
    try:
        with lock:
            rows = journal.execute("SELECT at, host, purpose, allowed FROM net_log ORDER BY id DESC LIMIT ?",
                                   (NET_LOG_ROWS,)).fetchall()
    except sqlite3.Error:
        return []
    out = []
    for r in rows:
        r = r if isinstance(r, dict) else {"at": r[0], "host": r[1], "purpose": r[2], "allowed": r[3]}
        out.append({"at": float(r["at"]), "host": r["host"], "purpose": r["purpose"], "allowed": bool(r["allowed"])})
    return out


def privacy_report(ctx: Any) -> dict:
    sched = ctx.services.get("scheduler")
    sandbox: dict = {}
    if sched is not None and hasattr(sched, "sandbox_status"):
        try:
            sandbox = dict(sched.sandbox_status())
        except Exception as e:  # noqa: BLE001
            _LOG.warning("sandbox status failed: %s", log.exc_summary(e))
    return {"locations": locations(),
            "network": {"allowedHosts": _allowed_hosts(), "log": _net_log(ctx.state)},
            "guard": {"engine": "mac", "sandbox": sandbox, "socketGuard": bool(net.installed()),
                      "blocked": int(net.blocked_count()), "ffmpegWhitelist": True}}


# ---------------------------------------------------------------------------------------------- user data

def export_user_data(ctx: Any, opts: Optional[dict] = None) -> dict:
    if opts is not None and not isinstance(opts, dict):
        raise SiftError(E_BAD_REQUEST, "options must be an object")
    ud = get_userdata(ctx.state)
    if opts and opts.get("save"):
        return ud.save_export()
    return ud.export()


def import_user_data(ctx: Any, doc: Any) -> dict:
    return get_userdata(ctx.state).import_(doc)


def export_index(ctx: Any) -> dict:
    folder = downloads_dir()
    folder.mkdir(parents=True, exist_ok=True)
    stem = "Sift index " + time.strftime("%Y-%m-%d")
    with ctx.read() as c:
        for _ in range(100):
            target = unique_path(folder, stem, ".sqlite3")
            try:
                c.execute("VACUUM INTO ?", (str(target),))
            except sqlite3.OperationalError as e:
                if "exists" in str(e).lower():
                    continue
                raise SiftError(E_INTERNAL, "The index could not be exported.") from None
            try:
                os.chmod(target, 0o600)
            except OSError:
                pass
            return {"path": str(target)}
    raise SiftError(E_INTERNAL, "The index could not be exported.")


# ---------------------------------------------------------------------------------------------- wipe

class _FrozenSettings:
    """Stands in for the settings object while Sift wipes and quits: reads still work, nothing is persisted (the
    window's closing hook would otherwise write settings.json again after it was deleted)."""

    def __init__(self, inner: Any) -> None:
        self._inner = inner
        try:
            self._values = dict(inner.all())
        except Exception:  # noqa: BLE001
            self._values = {}

    def get(self, key: str) -> Any:
        return self._values[key]

    def all(self) -> dict:
        return dict(self._values)

    def update(self, patch: dict) -> dict:
        return dict(self._values)

    def boot(self, key: str, default: Any = None) -> Any:
        return default

    def set_boot(self, key: str, value: Any) -> None:
        return None


def wipe_targets() -> list[Path]:
    """Everything "Delete all Sift data" removes (§5.5), as a list of paths."""
    data = paths.data_dir()
    out: list[Path] = []
    for e in sorted(os.listdir(data)):
        if e in KEEP_ON_WIPE:
            continue
        out.append(data / e)
    for d in (paths.cache_dir(), paths.log_dir()):
        if not any(d == t or t in d.parents for t in out):
            out.append(d)
    if not os.environ.get("SIFT_DATA_DIR"):
        out.append(WEBKIT_DIR)
    return out


def _remove(p: Path) -> None:
    try:
        st = os.lstat(p)
    except OSError:
        return
    try:
        if stat.S_ISDIR(st.st_mode):
            shutil.rmtree(p, ignore_errors=True)    # Sift's own data, cache and log dirs only
        else:
            os.unlink(p)
    except OSError:
        pass


def _accepts(fn: Any, kw: str) -> bool:
    import inspect
    try:
        return kw in inspect.signature(fn).parameters
    except (TypeError, ValueError):
        return False


def wipe_now(state: Any) -> list[str]:
    """The wipe itself (runs on the wipe thread). Returns the names of what was removed (for tests)."""
    ud = state.services.get("userdata") if getattr(state, "services", None) is not None else None
    if ud is not None:
        ud.disabled = True
        ud.cancel()
    targets = wipe_targets()
    _remove(paths.cache_dir() / "thumbs")          # the largest part, safe to drop while still running
    if getattr(state, "settings", None) is not None:
        state.settings = _FrozenSettings(state.settings)
    arm = getattr(state, "arm_watchdog", None)
    watchdog = arm(WIPE_BUDGET_S) if callable(arm) else None
    shutdown = getattr(state, "shutdown", None)
    if callable(shutdown):
        try:
            if _accepts(shutdown, "exit_watchdog"):
                shutdown("wipe", exit_watchdog=False)
            else:
                shutdown("wipe")
        except Exception as e:  # noqa: BLE001
            _LOG.error("shutdown before wipe failed: %s", log.exc_summary(e))
    log.close()
    removed = []
    for t in targets:
        if os.path.lexists(t):
            _remove(t)
            removed.append(t.name)
    if watchdog is not None:
        watchdog.cancel()
    quit_ = getattr(state, "request_quit", None)
    if callable(quit_):
        try:
            quit_()
        except Exception:  # noqa: BLE001
            pass
    return removed


def wipe_all(ctx: Any, confirm: Any) -> None:
    if confirm != "DELETE":
        raise SiftError(E_BAD_REQUEST, "Type DELETE to confirm.")
    state = ctx.state
    if getattr(state, "wipe_thread", None) is not None:
        return None

    def run() -> None:
        time.sleep(0.2)                            # let the RPC answer reach the page first
        try:
            wipe_now(state)
        except Exception as e:  # noqa: BLE001
            _LOG.error("wipe failed: %s", log.exc_summary(e))

    t = threading.Thread(target=run, name="sift-wipe", daemon=False)   # non-daemon: finishes before exit
    state.wipe_thread = t
    t.start()
    return None


METHODS = {"privacyReport": privacy_report, "exportUserData": export_user_data, "importUserData": import_user_data,
           "exportIndex": export_index, "wipeAll": wipe_all}
