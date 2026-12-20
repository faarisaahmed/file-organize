"""Starlette + uvicorn local server: JSON API, SSE progress, Range media streaming.

Lift-able pieces:
  * bind_localhost()      - 127.0.0.1 on a kernel-chosen free port, no race
  * Hub                   - thread -> asyncio fan-out for Server-Sent Events
  * media()               - serves ONLY files that are rows in the index, by integer id,
                            with Range support (Starlette FileResponse does 206/416/If-Range itself;
                            MediaResponse raises its chunk size, which matters a lot)
  * ServerThread          - uvicorn in a background thread with a bounded, clean stop
"""
from __future__ import annotations

import asyncio
import contextlib
import json
import mimetypes
import os
import socket
import stat
import threading
import time
from pathlib import Path

import uvicorn
from starlette.applications import Starlette
from starlette.requests import Request
from starlette.responses import FileResponse, HTMLResponse, JSONResponse, Response, StreamingResponse
from starlette.routing import Mount, Route
from starlette.staticfiles import StaticFiles

from . import native
from .paths import open_private_db
from .security import MEDIA_CSP, PDF_CSP, Guard, Secrets

STATIC_DIR = Path(__file__).resolve().parent.parent / "static"

JUNK_DIRS = {".git", ".hg", ".svn", "node_modules", "__pycache__", ".venv", "venv", ".tox", ".mypy_cache",
             ".pytest_cache", ".cache", "Caches", ".Trash", ".Spotlight-V100", ".fseventsd",
             ".DocumentRevisions-V100", ".TemporaryItems", "DerivedData", ".gradle", ".idea"}
JUNK_FILES = {".DS_Store", ".localized", "Thumbs.db", "desktop.ini", "Icon\r"}
BUNDLE_EXTS = {".app", ".framework", ".bundle", ".photoslibrary", ".xcodeproj", ".xcworkspace", ".plugin",
               ".kext", ".pkg", ".lproj", ".musiclibrary", ".tvlibrary", ".fcpbundle", ".imovielibrary"}

# Content types the UI is allowed to render inline from user files. Everything
# else is sent as an opaque download so the webview never interprets it.
INLINE_PREFIXES = ("image/", "video/", "audio/")
INLINE_EXACT = {"application/pdf", "text/plain"}
# image/svg+xml is script-capable when NAVIGATED to. It is still served with its
# real type (so <img src> works - scripts never run in <img>), and MEDIA_CSP's
# `sandbox` neutralises a direct navigation (verified with Playwright in both
# Chromium and WebKit: tests/browser_check.mjs).


class MediaResponse(FileResponse):
    """FileResponse with 1 MiB chunks. Starlette's default is 64 KiB, and every
    chunk costs a thread hop + an h11 frame: measured 15-20 MB/s with the default
    vs 300-530 MB/s with 1 MiB on this (busy) machine; a 1 MiB Range request
    dropped from 22-74 ms to 8-11 ms (bench/range_tuning.py)."""
    chunk_size = 1024 * 1024


def bind_localhost() -> socket.socket:
    """Bind first, then hand the socket to uvicorn: the port is ours from this
    moment, so there is no 'find a free port, then lose it' race."""
    s = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    s.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
    s.bind(("127.0.0.1", 0))          # loopback ONLY - never "", never 0.0.0.0, never ::
    s.set_inheritable(False)          # children (ffmpeg, qlmanage, open) must not inherit the listener
    return s


class Hub:
    """Fan-out of progress events from worker threads to SSE subscribers."""

    def __init__(self) -> None:
        self.loop: asyncio.AbstractEventLoop | None = None
        self.subs: set[asyncio.Queue] = set()
        self.closing = False

    def publish(self, event: str, data: dict) -> None:      # callable from ANY thread
        loop = self.loop
        if loop is None or loop.is_closed():
            return
        try:
            loop.call_soon_threadsafe(self._fanout, (event, data))
        except RuntimeError:
            pass                                             # loop shut down between check and call

    def _fanout(self, item) -> None:
        for q in list(self.subs):
            if q.full():                                     # slow client: drop oldest, keep newest
                try:
                    q.get_nowait()
                except asyncio.QueueEmpty:
                    pass
            q.put_nowait(item)

    def close(self) -> None:
        self.closing = True
        self.publish("bye", {})


class State:
    def __init__(self, data_dir: Path, port: int, roots: list[str] | None = None):
        self.data_dir = data_dir
        self.port = port
        self.secrets = Secrets()
        self.hub = Hub()
        self.stop = threading.Event()
        self.rejects: dict[str, int] = {}
        self.range_requests = 0
        self.db_path = data_dir / "index.sqlite3"
        self.db = open_private_db(self.db_path)
        self.db_lock = threading.Lock()
        self.db.execute("""CREATE TABLE IF NOT EXISTS files(
            id INTEGER PRIMARY KEY, path TEXT UNIQUE NOT NULL, size INTEGER, mtime_ns INTEGER,
            dev INTEGER, ino INTEGER, status TEXT DEFAULT 'present')""")
        self.db.execute("""CREATE TABLE IF NOT EXISTS oplog(
            id INTEGER PRIMARY KEY, ts REAL, action TEXT, src TEXT, dst TEXT, undone INTEGER DEFAULT 0)""")
        self.roots = list(roots or [])
        self.window = None            # pywebview window, set by the launcher (None in browser mode)
        self.request_quit = None      # set by the launcher
        self.take_dropped = None      # set by the launcher in native-window mode
        self.indexer: threading.Thread | None = None

    def q(self, sql: str, args=()):
        with self.db_lock:
            return self.db.execute(sql, args).fetchall()

    def path_for_id(self, file_id: int) -> str | None:
        rows = self.q("SELECT path FROM files WHERE id=? AND status='present'", (file_id,))
        return rows[0][0] if rows else None

    # -- demo indexer: walks roots, records stat identity, reports progress ----
    def start_indexer(self) -> None:
        self.indexer = threading.Thread(target=self._index_all, name="sift-indexer", daemon=False)
        self.indexer.start()

    def _index_all(self) -> None:
        n = 0
        for root in self.roots:
            for dirpath, dirnames, filenames in os.walk(root):
                dirnames[:] = [d for d in dirnames
                               if d not in JUNK_DIRS and os.path.splitext(d)[1].lower() not in BUNDLE_EXTS]
                for fn in filenames:
                    if self.stop.is_set():            # cooperative cancel: checked per file
                        return
                    if fn in JUNK_FILES or fn.startswith("._"):
                        continue
                    p = os.path.join(dirpath, fn)
                    try:
                        st = os.stat(p, follow_symlinks=False)
                    except OSError:
                        continue
                    if not stat.S_ISREG(st.st_mode):  # no symlinks, sockets, fifos, devices
                        continue
                    with self.db_lock:
                        self.db.execute(
                            "INSERT INTO files(path,size,mtime_ns,dev,ino) VALUES(?,?,?,?,?) "
                            "ON CONFLICT(path) DO UPDATE SET size=excluded.size, mtime_ns=excluded.mtime_ns,"
                            " dev=excluded.dev, ino=excluded.ino, status='present'",
                            (p, st.st_size, st.st_mtime_ns, st.st_dev, st.st_ino))
                    n += 1
                    self.hub.publish("progress", {"indexed": n})
        self.hub.publish("done", {"indexed": n})

    def shutdown(self) -> None:
        """Idempotent. Order matters: stop producers, then close the DB."""
        self.stop.set()
        self.hub.close()
        native.quicklook_close()
        if self.indexer and self.indexer.is_alive():
            self.indexer.join(timeout=5)
        with self.db_lock:
            try:
                self.db.execute("PRAGMA wal_checkpoint(TRUNCATE)")
                self.db.close()
            except Exception:
                pass


def build_app(state: State):
    S = state

    def index(request: Request):
        html = (STATIC_DIR / "index.html").read_text("utf-8")
        # the CSRF secret goes in a <meta>; the session secret stays in the HttpOnly cookie
        return HTMLResponse(html.replace("{{CSRF}}", S.secrets.csrf))

    def status(request: Request):
        n = S.q("SELECT count(*) FROM files WHERE status='present'")[0][0]
        return JSONResponse({"ok": True, "files": n, "native_window": S.window is not None, "pid": os.getpid(),
                             "rejects": S.rejects})        # counts per fixed reason code; no request data

    def files(request: Request):
        rows = S.q("SELECT id, path, size FROM files WHERE status='present' ORDER BY id LIMIT 200")
        return JSONResponse([{"id": i, "name": os.path.basename(p), "size": s,
                              "type": mimetypes.guess_type(p)[0] or "application/octet-stream"}
                             for i, p, s in rows])

    def media(request: Request):
        """The ONLY way file bytes leave the server. The client supplies an
        integer id; the path comes from the index. There is no code path in
        which a client-supplied string is joined into a filesystem path."""
        path = S.path_for_id(request.path_params["file_id"])
        if path is None:
            return Response(status_code=404)
        if "range" in request.headers:
            S.range_requests += 1
        try:
            st = os.stat(path, follow_symlinks=False)
        except OSError:
            return Response(status_code=404)           # vanished / drive unmounted
        if not stat.S_ISREG(st.st_mode):               # indexed path got replaced by a symlink/dir
            return Response(status_code=404)
        ctype = mimetypes.guess_type(path)[0] or "application/octet-stream"
        # no-store, not "private, max-age=0": with anything cacheable WKWebView
        # writes the user's file bytes into ~/Library/Caches/<bundle id>/WebKit/
        # NetworkCache (observed in this spike), i.e. outside our 0600 data dir.
        headers = {"Cache-Control": "no-store"}
        if ctype == "application/pdf":
            headers["Content-Security-Policy"] = PDF_CSP
        else:
            headers["Content-Security-Policy"] = MEDIA_CSP
        if not (ctype.startswith(INLINE_PREFIXES) or ctype.split(";")[0] in INLINE_EXACT):
            # html, js, xml, office docs, unknown: never rendered by the webview
            ctype = "application/octet-stream"
            headers["Content-Disposition"] = "attachment"
        return MediaResponse(path, media_type=ctype, headers=headers, stat_result=st)

    async def events(request: Request):
        q: asyncio.Queue = asyncio.Queue(maxsize=256)
        S.hub.subs.add(q)

        async def gen():
            try:
                yield "retry: 2000\n\n"
                yield f"event: hello\ndata: {json.dumps({'t': time.time()})}\n\n"
                while not S.hub.closing:
                    try:
                        ev, data = await asyncio.wait_for(q.get(), timeout=15)
                    except asyncio.TimeoutError:
                        yield ": keepalive\n\n"        # also lets us notice dead clients
                        continue
                    yield f"event: {ev}\ndata: {json.dumps(data)}\n\n"
                    if ev == "bye":
                        break
            finally:
                S.hub.subs.discard(q)

        return StreamingResponse(gen(), media_type="text/event-stream",
                                 headers={"Cache-Control": "no-store", "X-Accel-Buffering": "no"})

    def _act(fn):
        def endpoint(request: Request):
            path = S.path_for_id(request.path_params["file_id"])
            if path is None:
                return JSONResponse({"ok": False, "error": "not_found"}, status_code=404)
            return JSONResponse({"ok": bool(fn(path))})
        return endpoint

    def trash(request: Request):
        fid = request.path_params["file_id"]
        path = S.path_for_id(fid)
        if path is None:
            return JSONResponse({"ok": False, "error": "not_found"}, status_code=404)
        dst = native.trash(path)
        with S.db_lock:   # log BEFORE reporting success; this row is what "undo" replays
            S.db.execute("INSERT INTO oplog(ts,action,src,dst) VALUES(?,?,?,?)", (time.time(), "trash", path, dst))
            S.db.execute("UPDATE files SET status='trashed' WHERE id=?", (fid,))
        return JSONResponse({"ok": True, "undoable": dst is not None})

    def pick_folder(request: Request):
        """Blocks a worker thread until the user answers the native panel."""
        if S.window is not None:
            import webview
            res = S.window.create_file_dialog(webview.FileDialog.FOLDER)
            folder = res[0] if res else None
        else:
            folder = native.pick_folder_osascript()
        if not folder:
            return JSONResponse({"ok": False, "cancelled": True})
        access = native.probe_access(folder)
        if access["ok"]:
            S.roots.append(folder)
            S.start_indexer()
        return JSONResponse({"ok": access["ok"], "access": access, "name": os.path.basename(folder)})

    def dropped(request: Request):
        """Page says 'a drop just happened'. Real paths come from the native
        side (never from the request body)."""
        if S.take_dropped is None:
            return JSONResponse({"ok": False, "reason": "browser_mode_has_no_paths"})
        paths = S.take_dropped()
        added = 0
        for p in paths:
            if os.path.isdir(p):
                S.roots.append(p); added += 1
            elif os.path.isfile(p):
                S.roots.append(p); added += 1      # demo: os.walk on a file yields nothing; real app indexes it
        if added:
            S.start_indexer()
        return JSONResponse({"ok": True, "count": len(paths),
                             "kinds": ["dir" if os.path.isdir(p) else "file" for p in paths]})

    def quit_(request: Request):
        if S.request_quit:
            threading.Thread(target=S.request_quit, daemon=True).start()
        return JSONResponse({"ok": True})

    routes = [
        Route("/", index),
        Route("/api/status", status),
        Route("/api/files", files),
        Route("/api/events", events),
        Route("/api/pick-folder", pick_folder, methods=["POST"]),
        Route("/api/open/{file_id:int}", _act(native.open_default), methods=["POST"]),
        Route("/api/reveal/{file_id:int}", _act(native.reveal), methods=["POST"]),
        Route("/api/quicklook/{file_id:int}", _act(native.quicklook), methods=["POST"]),
        Route("/api/trash/{file_id:int}", trash, methods=["POST"]),
        Route("/api/dropped", dropped, methods=["POST"]),
        Route("/api/quit", quit_, methods=["POST"]),
        Route("/media/{file_id:int}", media),
        Mount("/static", StaticFiles(directory=str(STATIC_DIR), follow_symlink=False)),
    ]

    # Starlette 1.x removed on_startup/on_shutdown: lifespan is the only hook.
    @contextlib.asynccontextmanager
    async def lifespan(app):
        S.hub.loop = asyncio.get_running_loop()
        yield

    inner = Starlette(routes=routes, lifespan=lifespan)

    def count(reason: str):
        S.rejects[reason] = S.rejects.get(reason, 0) + 1

    return Guard(inner, port=S.port, secrets_=S.secrets, on_reject=count)


class ServerThread:
    """uvicorn in a background thread (the main thread belongs to Cocoa)."""

    def __init__(self, state: State, sock: socket.socket):
        self.state = state
        self.sock = sock
        cfg = uvicorn.Config(
            build_app(state),
            access_log=False,            # the access log would contain /?t=<nonce> and file ids
            log_level="warning",
            server_header=False, date_header=False,
            timeout_graceful_shutdown=2,  # open SSE / video streams must not block quit
            timeout_keep_alive=5,
            lifespan="on", ws="none",    # no WebSocket surface at all - SSE covers progress
        )
        self.server = uvicorn.Server(cfg)
        self.thread = threading.Thread(target=self._run, name="sift-http", daemon=False)

    def _run(self):
        # uvicorn only installs signal handlers on the main thread, so running
        # it here leaves SIGINT/SIGTERM to the launcher.
        self.server.run(sockets=[self.sock])

    def start(self, timeout: float = 10.0) -> None:
        self.thread.start()
        t0 = time.monotonic()
        while not self.server.started:
            if not self.thread.is_alive() or time.monotonic() - t0 > timeout:
                raise RuntimeError("server failed to start")
            time.sleep(0.005)

    def stop(self, timeout: float = 6.0) -> bool:
        self.server.should_exit = True
        self.thread.join(timeout)
        if self.thread.is_alive():       # graceful window expired: drop connections
            self.server.force_exit = True
            self.thread.join(2)
        return not self.thread.is_alive()
