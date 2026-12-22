"""Sift for Mac: process entry point (docs/SPEC.md §9.10, §6.6).

    python -m sift [--headless] [--browser] [--port N] [--data-dir DIR]

--headless prints the one-time bootstrap URL on stdout and serves until SIGINT/SIGTERM (tests, CI, scripts);
--browser opens the default browser instead of the native window.
"""
from __future__ import annotations

import argparse
import importlib
import os
import socket
import sqlite3
import sys
import threading
import time
from dataclasses import dataclass, field
from typing import Any, Callable, Optional

from sift import __version__, paths

PACKAGES = ("sift.pipeline", "sift.formats", "sift.media", "sift.search", "sift.organize")
SHUTDOWN_BUDGET_S = 5.0


@dataclass
class AppState:
    settings: Any = None
    writer: Any = None
    readers: Any = None
    journal: Any = None
    bus: Any = None
    services: dict = field(default_factory=dict)
    caps: dict = field(default_factory=dict)
    version: str = __version__
    port: int = 0
    secrets: Any = None
    # runtime extras (P00)
    handlers: Optional[dict] = None
    notices: dict = field(default_factory=dict)
    journal_lock: threading.Lock = field(default_factory=threading.Lock)
    index_conn: Any = None
    readonly: bool = False
    quitting: bool = False
    window: Any = None
    take_dropped: Optional[Callable[[], list]] = None
    show_window: Optional[Callable[[], None]] = None
    request_quit: Optional[Callable[[], None]] = None
    stop_event: threading.Event = field(default_factory=threading.Event)
    server: Any = None
    rejects: dict = field(default_factory=dict)
    _shutdown_done: bool = False
    _shutdown_lock: threading.Lock = field(default_factory=threading.Lock)

    def on_reject(self, reason: str) -> None:
        self.rejects[reason] = self.rejects.get(reason, 0) + 1

    def bootstrap_url(self) -> str:
        return f"http://127.0.0.1:{self.port}/?t={self.secrets.mint_nonce()}"

    def add_notice(self, notice: dict) -> None:
        n = dict(notice)
        n.setdefault("at", time.time())
        n.setdefault("level", "info")
        self.notices[str(n["id"])] = n
        if self.bus is not None:
            self.bus.publish("notice", n)

    def shutdown(self, reason: str = "quit", exit_watchdog: bool = True) -> None:
        """Orderly shutdown (§9.10 step 7); idempotent; bounded by SHUTDOWN_BUDGET_S, then os._exit(0).
        `exit_watchdog=False` (wipeAll) skips the os._exit timer: the caller still has work to finish after the
        shutdown (deleting the data) and arms its own, longer watchdog (`arm_watchdog`)."""
        with self._shutdown_lock:
            if self._shutdown_done:
                return
            self._shutdown_done = True
        if exit_watchdog:
            self.arm_watchdog(SHUTDOWN_BUDGET_S)
        try:
            _shutdown(self, reason)
        finally:
            self.stop_event.set()

    def arm_watchdog(self, seconds: float) -> threading.Timer:
        """os._exit(0) after `seconds` unless the returned timer is cancelled first (daemon timer)."""
        t = threading.Timer(seconds, lambda: os._exit(0))
        t.daemon = True
        t.start()
        return t


def _bind(port: int) -> socket.socket:
    """Bind first, then hand the socket to uvicorn: the port is ours from this moment (no race)."""
    s = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    # Windows' SO_REUSEADDR would let another program take over the port; its opposite is SO_EXCLUSIVEADDRUSE
    s.setsockopt(socket.SOL_SOCKET, getattr(socket, "SO_EXCLUSIVEADDRUSE", socket.SO_REUSEADDR), 1)
    try:
        s.bind(("127.0.0.1", port))
    except OSError:
        if port == 0:
            raise
        s.bind(("127.0.0.1", 0))
    s.set_inheritable(False)
    s.listen(64)
    return s


class ServerThread:
    """uvicorn on a background thread with a bounded, clean stop (shell spike)."""

    def __init__(self, app: Any, sock: socket.socket) -> None:
        import uvicorn
        self.sock = sock
        cfg = uvicorn.Config(app, ws="none", access_log=False, lifespan="off", log_level="warning",
                             server_header=False, date_header=False, timeout_graceful_shutdown=2)
        self.server = uvicorn.Server(cfg)
        self.thread = threading.Thread(target=self._run, name="sift-http", daemon=True)

    def _run(self) -> None:
        self.server.run(sockets=[self.sock])

    def start(self, timeout: float = 10.0) -> None:
        self.thread.start()
        t0 = time.monotonic()
        while not self.server.started and time.monotonic() - t0 < timeout and self.thread.is_alive():
            time.sleep(0.02)

    def stop(self, timeout: float = 3.0) -> None:
        self.server.should_exit = True
        self.thread.join(timeout)


# sqlite's SQLITE_NOTADB / SQLITE_CORRUPT messages ("file is not a database", older "file is encrypted or is not a
# database", "database disk image is malformed", "malformed database schema")
_CORRUPT_MARKERS = ("not a database", "malformed")
QUICK_CHECK_ROWS = 20


def is_corruption(e: BaseException) -> bool:
    """A sqlite3 error that means the index file is damaged (not: can't open, I/O error, locked, read-only...)."""
    if not isinstance(e, sqlite3.DatabaseError):
        return False
    code = getattr(e, "sqlite_errorcode", None)
    if code is not None and code & 0xFF in (11, 26):          # SQLITE_CORRUPT, SQLITE_NOTADB
        return True
    msg = str(e).lower()
    return any(m in msg for m in _CORRUPT_MARKERS)


def quick_check(conn: Any) -> bool:
    """PRAGMA quick_check (bounded output): True when the index answers 'ok'."""
    try:
        rows = conn.execute(f"PRAGMA quick_check({QUICK_CHECK_ROWS})").fetchall()
    except sqlite3.DatabaseError as e:
        if is_corruption(e):
            return False
        raise
    if len(rows) != 1:
        return False
    r = rows[0]
    val = next(iter(r.values()), None) if isinstance(r, dict) else r[0]
    return str(val).lower() == "ok"


def _move_aside(path: Any) -> None:
    broken = path.with_name(f"{path.name}.broken-{int(time.time())}")
    for suffix in ("", "-wal", "-shm"):
        p = path.with_name(path.name + suffix)
        if p.exists():
            os.replace(p, broken.with_name(broken.name + suffix))


def _open_index(state: AppState) -> None:
    """Open + migrate the index. A damaged index (§5.4: sqlite says it is not a database / malformed, at open,
    migrate or in `PRAGMA quick_check`) is moved aside and rebuilt with the `index_rebuilt` notice (tags come back
    from the journal). Any other database error (can't open, I/O error, locked) propagates: a startup error, and
    the index is left where it is."""
    from sift.db import connection, migrate
    from sift.errors import SiftError
    path = paths.index_db()
    conn = None
    try:
        conn = connection.open_writer(path)
        migrate.migrate(conn, paths.shared_dir() / "schema.sql", paths.shared_dir() / "migrations")
        if not quick_check(conn):
            raise sqlite3.DatabaseError("database disk image is malformed (quick_check)")
    except SiftError:
        try:
            conn.close()  # type: ignore[possibly-undefined]
        except Exception:
            pass
        state.readonly = True
        state.add_notice({"id": "index_newer", "level": "error", "code": "E_READONLY_INDEX",
                          "message": "This index was made by a newer version of Sift."})
        state.index_conn = None
        return
    except sqlite3.DatabaseError as e:
        try:
            if conn is not None:
                conn.close()
        except Exception:
            pass
        if not is_corruption(e):
            raise
        _move_aside(path)
        conn = connection.open_writer(path)
        migrate.migrate(conn, paths.shared_dir() / "schema.sql", paths.shared_dir() / "migrations")
        state.add_notice({"id": "index_rebuilt", "level": "warn", "code": "index_rebuilt",
                          "message": "Sift's index was damaged and is being rebuilt. Your tags are kept."})
    state.index_conn = conn


def _attach_index(state: AppState) -> None:
    """Writer + ReaderPool + DB-backed settings for the index opened by _open_index. A newer-version index
    (state.readonly, §5.4) is opened read-only: readers work (search, getFile, ...), the writer is a
    ReadOnlyWriter that answers every write E_READONLY_INDEX, and a settings change that would have to be stored
    in the index is refused with E_READONLY_INDEX (boot keys still go to settings.json)."""
    from sift import constants, settings as settings_mod
    from sift.db import connection, repo, writer
    from sift.errors import E_READONLY_INDEX, SiftError
    nreaders = int(constants.get("mac.readers", 4))
    if state.index_conn is not None:
        state.writer = writer.Writer(state.index_conn)
        state.writer.start()
        rows = state.writer.run(lambda c: repo.all_settings(c))
        state.settings.attach_db(rows, lambda patch: state.writer.submit(
            lambda c: [repo.set_setting(c, k, v) for k, v in patch.items()], urgent=True))
        state.readers = connection.ReaderPool(paths.index_db(), nreaders)
        return
    state.writer = writer.ReadOnlyWriter()
    state.readers = connection.ReaderPool(paths.index_db(), nreaders)
    try:
        with state.readers.read() as c:
            rows = repo.all_settings(c)
    except Exception:  # noqa: BLE001 - a newer schema may have changed the settings table
        rows = {}

    def refuse(patch: dict) -> None:
        if any(k not in settings_mod.BOOT_KEYS for k in patch):
            raise SiftError(E_READONLY_INDEX, "This index was made by a newer version of Sift; settings can't be saved.")

    state.settings.attach_db(rows, refuse)


def _startup(state: AppState, port: int) -> None:
    from sift import capabilities, constants, events, log, net, settings as settings_mod
    from sift.db import connection, migrate, repo, writer
    from sift.server import http
    from sift.server.security import Secrets

    for d in (paths.data_dir(), paths.cache_dir(), paths.log_dir(), paths.tmp_dir()):
        paths.ensure_private_dir(d)
    paths.clear_tmp()                              # §5.5: worker scratch is cleared at start (single instance held)
    paths.models_dir()                             # created with the backup-exclude xattr (§5.5)
    state.bus = events.bus
    state.settings = settings_mod.Settings(bus=state.bus)
    log.setup(state.settings.get("log.level"))
    _LOG = log.get("app")
    state.journal = connection.open_journal(paths.journal_db())
    migrate.migrate(state.journal, paths.shared_dir() / "journal.sql", None)

    def net_record(host: str, purpose: str, allowed: bool) -> None:
        try:
            with state.journal_lock:
                state.journal.execute("INSERT INTO net_log(at, host, purpose, allowed) VALUES (?, ?, ?, ?)",
                                      (time.time(), host[:255], purpose[:64], 1 if allowed else 0))
        except Exception:
            pass

    net.set_recorder(net_record)
    tz = os.environ.get("TZ")
    if not tz and sys.platform == "win32":
        from sift.win import places
        tz = places.timezone()
    elif not tz:
        try:
            link = os.readlink("/etc/localtime")
            tz = link.split("zoneinfo/", 1)[1] if "zoneinfo/" in link else None
        except OSError:
            tz = None
    repo.set_timezone(tz)
    _open_index(state)
    _attach_index(state)
    state.caps = capabilities.compute(state)
    for name in PACKAGES:
        try:
            importlib.import_module(name).register(state)
        except Exception as e:  # noqa: BLE001
            _LOG.error("register %s failed: %s", name, log.exc_summary(e))
    org = state.services.get("organizer")
    if org is not None:
        try:
            for item in org.pending_recovery() or []:
                if isinstance(item, dict) and "id" in item:
                    state.add_notice(item)
        except Exception as e:  # noqa: BLE001
            _LOG.error("organize recovery check failed: %s", log.exc_summary(e))
    state.secrets = Secrets()
    sock = _bind(port or int(state.settings.boot("port", 0) or 0))
    state.port = sock.getsockname()[1]
    app = http.create_app(state)
    state.server = ServerThread(app, sock)
    state.server.start()
    for name in (() if state.readonly else ("roots", "scheduler", "models")):  # read-only index: no indexing
        svc = state.services.get(name)
        if svc is not None and hasattr(svc, "start"):
            try:
                svc.start()
            except Exception as e:  # noqa: BLE001
                _LOG.error("start %s failed: %s", name, log.exc_summary(e))
    importlib.import_module("sift.pipeline.retitle").start(state)  # titles stored by older rules, once, in the background


def _shutdown(state: AppState, reason: str) -> None:
    from sift import log
    _LOG = log.get("app")
    if state.bus is not None:
        state.bus.publish("bye", {"reason": reason})
        time.sleep(0.15)                         # let SSE deliver it
    for name in ("scheduler", "roots", "models"):
        svc = state.services.get(name)
        if svc is not None and hasattr(svc, "stop"):
            try:
                svc.stop()
            except Exception as e:  # noqa: BLE001
                _LOG.error("stop %s failed: %s", name, log.exc_summary(e))
    if state.server is not None:
        state.server.stop()
    ud = state.services.get("userdata")
    if ud is not None and not getattr(ud, "disabled", False) and hasattr(ud, "flush"):
        try:
            ud.flush()                           # a debounced tag snapshot due in the next seconds (§5.2)
        except Exception as e:  # noqa: BLE001
            _LOG.error("userdata snapshot at quit failed: %s", log.exc_summary(e))
    if state.writer is not None:
        try:
            state.writer.flush(timeout=3.0)
        except Exception:
            pass
        state.writer.stop(timeout=3.0)
    if state.readers is not None:
        state.readers.close()
    if state.index_conn is not None:
        try:
            state.index_conn.execute("PRAGMA wal_checkpoint(TRUNCATE)")
            state.index_conn.close()
        except sqlite3.Error:
            pass
    if state.journal is not None:
        try:
            with state.journal_lock:
                state.journal.execute("PRAGMA wal_checkpoint(TRUNCATE)")
                state.journal.close()
        except sqlite3.Error:
            pass
    from sift.shell import single_instance
    single_instance.release()


def parse_args(argv: list[str]) -> argparse.Namespace:
    ap = argparse.ArgumentParser(prog="sift", description="Sift: private file search for your computer.")
    ap.add_argument("--headless", action="store_true", help="serve only; print the bootstrap URL on stdout")
    ap.add_argument("--browser", action="store_true", help="open the default browser instead of a window")
    ap.add_argument("--port", type=int, default=0, help="port on 127.0.0.1 (default: random)")
    ap.add_argument("--data-dir", default=None, help="data directory (default: ~/Library/Application Support/Sift, on Windows %%LOCALAPPDATA%%\\Sift)")
    return ap.parse_args(argv)


def main(argv: list[str] | None = None) -> int:
    paths.harden_process()
    args = parse_args(list(sys.argv[1:] if argv is None else argv))
    if args.data_dir:
        os.environ["SIFT_DATA_DIR"] = os.path.abspath(args.data_dir)
    from sift import net
    net.install()                                  # before anything imports a networking library
    from sift.shell import single_instance
    paths.ensure_private_dir(paths.data_dir())
    if not single_instance.acquire():
        single_instance.notify_existing()
        print("Sift is already running.", file=sys.stderr)
        return 0
    state = AppState()
    try:
        _startup(state, args.port)
    except Exception:
        single_instance.release()
        raise

    def on_show() -> None:
        if state.show_window is not None:
            state.show_window()
        elif args.browser:
            from sift.shell import window
            window.open_browser(state.bootstrap_url())

    if sys.platform == "win32":                    # the installer asks a running Sift to quit
        single_instance.listen(on_show, on_quit=lambda: (state.request_quit or state.stop_event.set)())
    else:
        single_instance.listen(on_show)
    if args.headless or args.browser:
        from sift.shell import signals
        signals.install(lambda: state.stop_event.set())
        state.request_quit = lambda: state.stop_event.set()
        if args.headless:
            print(state.bootstrap_url(), flush=True)
        else:
            from sift.shell import window
            window.open_browser(state.bootstrap_url())
        while not state.stop_event.wait(0.25):
            pass
        state.shutdown("quit")
        return 0
    try:
        from sift.shell import window
        window.run_window(state.bootstrap_url(), state)
    except ImportError:
        from sift.shell import signals, window
        signals.install(lambda: state.stop_event.set())
        window.open_browser(state.bootstrap_url())
        while not state.stop_event.wait(0.25):
            pass
    state.shutdown("quit")
    return 0
