"""Media routes of the Mac server (docs/SPEC.md §9.1, §9.5, §12 G8). Owner: P05.

    GET /media/{id}            original bytes with Range (206 / 416), allowlisted Content-Type, MEDIA_CSP
    GET /thumb/{id}?s=96|256|512|1024   thumbnail webp from scheduler.render(id, 's<size>', render.waitSec)
    GET /frame/{id}?t=<ms>     video frame webp, scheduler.render(id, 'f<ms>', ...) (t rounded to 100 ms)
    GET /page/{id}/{n}?w=<px>  PDF page webp, scheduler.render(id, 'p<n>w<px>', ...) (w in 600, 1200, 2400)

`/media` serves ONLY files that are rows of the index, looked up by integer id: the path comes from the index,
must still be inside its root (`realpath` may not leave it; any symlink on the way is refused), the row must be
`status='ok'` and not names-only, and the real path that passed that check is opened with
`sift.fsutil.open_regular` (O_NOFOLLOW, regular file, dataless -> 409 E_DATALESS); the fd's (st_dev, st_ino) must
match the lstat taken during the check, so a folder swapped for a symlink in between is refused. Bytes are streamed from that fd in 1 MiB chunks (shell spike: 64 KiB chunks
were 15-20x slower). Content types other than image/* (not SVG), audio/*, video/*, application/pdf and
text/plain are sent as `application/octet-stream` + `Content-Disposition: attachment`, so the webview never
renders a user's HTML/SVG/XML.

Thumbnails, frames and page renders are produced by the render worker (P02, a separate sandboxed process);
nothing is decoded in the server process. The routes wait for `scheduler.render` on a worker thread (several
renders can be waited for at once) and answer 404 when there is nothing (yet) or the wait timed out.
"""
from __future__ import annotations

import json
import os
import re
import sqlite3
import unicodedata
from pathlib import Path
from typing import Any, Optional

import anyio
from starlette.requests import Request
from starlette.responses import Response
from starlette.routing import Route

from sift import constants, fsutil, log, paths
from sift.errors import E_DATALESS, E_NOT_FOUND, E_OFFLINE, SiftError, http_status
from sift.server.security import MEDIA_CSP

_LOG = log.get("server.media")
CHUNK = 1024 * 1024
THUMB_SIZES = (96, 256, 512, 1024)
PAGE_WIDTHS = (600, 1200, 2400)
MAX_ID = 2 ** 53
INLINE_PREFIXES = ("image/", "audio/", "video/")
INLINE_EXACT = ("application/pdf", "text/plain")
NOT_INLINE = ("image/svg+xml",)
_RANGE = re.compile(r"^\s*bytes\s*=\s*(\d*)\s*-\s*(\d*)\s*$", re.I)
_limiter: Optional[anyio.CapacityLimiter] = None


def _lim() -> anyio.CapacityLimiter:
    """Separate from the RPC limiter, so waiting renders never starve RPCs."""
    global _limiter
    if _limiter is None:
        _limiter = anyio.CapacityLimiter(8)
    return _limiter


def _plain(status: int, code: Optional[str] = None, message: str = "") -> Response:
    if code is None:
        return Response(b"", status_code=status, headers={"Cache-Control": "no-store",
                                                           "Content-Security-Policy": MEDIA_CSP})
    body = json.dumps({"ok": False, "e": {"code": code, "message": message or code, "details": {}}})
    return Response(body, status_code=status, media_type="application/json",
                    headers={"Cache-Control": "no-store", "Content-Security-Policy": MEDIA_CSP})


def _state(request: Request) -> Any:
    return request.app.state.sift


def media_type_for(mime: Optional[str]) -> tuple[str, bool]:
    """(Content-Type, inline) from files.mime and the allowlist (§9.5)."""
    m = (mime or "").split(";")[0].strip().lower()
    if m and m not in NOT_INLINE and (m.startswith(INLINE_PREFIXES) or m in INLINE_EXACT):
        return m, True
    return "application/octet-stream", False


def parse_range(header: Optional[str], size: int) -> Optional[tuple[int, int]] | str:
    """None = no (usable) Range: send everything; (start, end) inclusive; 'invalid' = answer 416.
    Only single byte ranges are served; a multi-range request is answered 416."""
    if header is None:
        return None
    h = header.strip()
    if not h.lower().startswith("bytes"):
        return None                                  # other units: ignore the header (RFC 9110)
    if "," in h:
        return "invalid"
    m = _RANGE.match(h)
    if not m:
        return "invalid"
    a, b = m.group(1), m.group(2)
    if a == "" and b == "":
        return "invalid"
    if a == "":                                      # suffix range: the last n bytes
        n = int(b)
        if n == 0 or size == 0:
            return "invalid"
        return (max(0, size - n), size - 1)
    start = int(a)
    end = int(b) if b != "" else size - 1
    if start >= size or end < start:
        return "invalid"
    return (start, min(end, size - 1))


class FdResponse(Response):
    """Streams bytes [start, end] of an open fd; closes the fd when done (or when the client goes away)."""

    def __init__(self, fd: int, start: int, length: int, status_code: int, headers: dict[str, str],
                 head: bool = False) -> None:
        super().__init__(content=None, status_code=status_code, headers=headers)
        self.fd = fd
        self.start = start
        self.length = length
        self.head = head
        self.raw_headers = [(k, v) for k, v in self.raw_headers if k != b"content-length"]
        self.raw_headers.append((b"content-length", str(length).encode()))

    async def __call__(self, scope: Any, receive: Any, send: Any) -> None:
        try:
            await send({"type": "http.response.start", "status": self.status_code, "headers": self.raw_headers})
            if self.head or self.length == 0:
                await send({"type": "http.response.body", "body": b"", "more_body": False})
                return
            pos, left = self.start, self.length
            while left > 0:
                n = min(CHUNK, left)
                chunk = await anyio.to_thread.run_sync(os.pread, self.fd, n, pos)
                if not chunk:                        # the file shrank under us: stop cleanly
                    break
                pos += len(chunk)
                left -= len(chunk)
                await send({"type": "http.response.body", "body": chunk, "more_body": left > 0})
            if left > 0:
                await send({"type": "http.response.body", "body": b"", "more_body": False})
        finally:
            try:
                os.close(self.fd)
            except OSError:
                pass


def _media_row(state: Any, fid: int) -> Optional[dict]:
    with state.readers.read() as c:
        return c.execute("SELECT f.id, f.path, f.rel_path, f.mime, f.status, f.sensitivity, r.path AS root_path, "
                         "r.state AS root_state FROM files f JOIN roots r ON r.id = f.root_id WHERE f.id = ?",
                         (fid,)).fetchone()


def resolve_media_path(row: dict) -> str:
    """The file's real path if it may be served (raises SiftError otherwise): inside a known root, no symlink on the
    way from the root to the file, row ok and not names-only."""
    return _resolve_media(row)[0]


def _resolve_media(row: dict) -> tuple[str, os.stat_result]:
    """(real path, lstat of it taken during the check); see resolve_media_path."""
    if row["status"] == "offline" or row["root_state"] == "offline":
        raise SiftError(E_OFFLINE, "The disk with this file is not connected.")
    if row["status"] != "ok" or row["sensitivity"] or not row["root_path"] or row["root_state"] == "removed":
        raise SiftError(E_NOT_FOUND, "no such file")
    path = row["path"]
    root = os.path.realpath(row["root_path"])
    real = os.path.realpath(path)
    nfc = lambda s: unicodedata.normalize("NFC", s)   # noqa: E731
    expected = os.path.join(root, row["rel_path"])
    if nfc(real) != nfc(expected) or not nfc(real).startswith(nfc(root).rstrip("/") + "/"):
        raise SiftError(E_NOT_FOUND, "no such file")  # a symlink inside the root, or an escape
    try:
        st = os.lstat(real)
    except OSError:
        raise SiftError(E_NOT_FOUND, "no such file") from None
    return real, st


def open_media(row: dict) -> int:
    """Check the row's path and open the real path that passed the check. O_NOFOLLOW only guards the last
    component, so an intermediate folder swapped for a symlink after the check is caught by comparing the opened
    fd's (st_dev, st_ino) with the lstat taken during the check (404 on mismatch)."""
    real, st = _resolve_media(row)
    fd = fsutil.open_regular(real)
    try:
        got = os.fstat(fd)
    except OSError:
        os.close(fd)
        raise SiftError(E_NOT_FOUND, "no such file") from None
    if (got.st_dev, got.st_ino) != (st.st_dev, st.st_ino):
        os.close(fd)
        raise SiftError(E_NOT_FOUND, "no such file")  # the path changed between check and open
    return fd


async def media(request: Request) -> Response:
    state = _state(request)
    fid = int(request.path_params["id"])
    if not 0 < fid < MAX_ID:
        return _plain(404)
    try:
        row = await anyio.to_thread.run_sync(_media_row, state, fid, limiter=_lim())
    except sqlite3.Error:
        return _plain(500)
    if row is None:
        return _plain(404)
    try:
        fd = await anyio.to_thread.run_sync(open_media, row, limiter=_lim())
    except SiftError as e:
        if e.code in (E_DATALESS, E_OFFLINE):
            return _plain(http_status(e.code), e.code, e.message)
        return _plain(404)
    try:
        size = os.fstat(fd).st_size
        ctype, inline = media_type_for(row["mime"])
        headers = {"Accept-Ranges": "bytes", "Content-Type": ctype, "Cache-Control": "no-store",
                   "Content-Security-Policy": MEDIA_CSP, "X-Content-Type-Options": "nosniff"}
        if not inline:
            headers["Content-Disposition"] = "attachment"
        rng = parse_range(request.headers.get("range"), size)
    except BaseException:
        os.close(fd)
        raise
    head = request.method == "HEAD"
    if rng == "invalid":
        os.close(fd)
        return Response(b"", status_code=416, headers={"Content-Range": f"bytes */{size}", "Cache-Control": "no-store",
                                                        "Content-Security-Policy": MEDIA_CSP,
                                                        "Accept-Ranges": "bytes"})
    if rng is None:
        return FdResponse(fd, 0, size, 200, headers, head)
    start, end = rng  # type: ignore[misc]
    headers["Content-Range"] = f"bytes {start}-{end}/{size}"
    return FdResponse(fd, start, end - start + 1, 206, headers, head)


# ---------------------------------------------------------------------------------------------- renders

def _render_path(state: Any, fid: int, variant: str) -> Optional[Path]:
    sched = (getattr(state, "services", None) or {}).get("scheduler")
    if sched is None or not hasattr(sched, "render"):
        return None
    wait = float(constants.get("render.waitSec", 10))
    try:
        p = sched.render(fid, variant, wait)
    except Exception as e:  # noqa: BLE001
        _LOG.warning("render failed: %s", log.exc_summary(e, file_id=fid))
        return None
    if p is None:
        return None
    p = Path(p)
    thumbs = (paths.cache_dir() / "thumbs").resolve()
    try:
        real = p.resolve(strict=True)
    except (OSError, RuntimeError):
        return None
    if thumbs not in real.parents or not real.is_file() or p.is_symlink():
        return None                                  # only ever serve Sift's own render cache
    return real


def _read_render(p: Path) -> Optional[bytes]:
    try:
        return p.read_bytes()
    except OSError:
        return None


async def _serve_render(request: Request, fid: int, variant: str) -> Response:
    state = _state(request)
    if not 0 < fid < MAX_ID:
        return _plain(404)
    p = await anyio.to_thread.run_sync(_render_path, state, fid, variant, limiter=_lim())
    if p is None:
        return _plain(404)
    data = await anyio.to_thread.run_sync(_read_render, p, limiter=_lim())
    if not data:
        return _plain(404)
    ctype = "image/webp" if data[:4] == b"RIFF" and data[8:12] == b"WEBP" else \
        "image/jpeg" if data[:3] == b"\xff\xd8\xff" else "image/png" if data[:8] == b"\x89PNG\r\n\x1a\n" else None
    if ctype is None:
        return _plain(404)
    body = b"" if request.method == "HEAD" else data
    return Response(body, status_code=200, media_type=ctype,
                    headers={"Cache-Control": "no-store", "Content-Security-Policy": MEDIA_CSP,
                             "X-Content-Type-Options": "nosniff", "Content-Length": str(len(data))})


def _int_param(request: Request, name: str) -> Optional[int]:
    v = request.query_params.get(name)
    if v is None or not v.isdigit() or len(v) > 10:
        return None
    return int(v)


async def thumb(request: Request) -> Response:
    s = _int_param(request, "s")
    if s not in THUMB_SIZES:
        return _plain(400)
    return await _serve_render(request, int(request.path_params["id"]), f"s{s}")


async def frame(request: Request) -> Response:
    state = _state(request)
    if not (getattr(state, "caps", None) or {}).get("frameExtraction", True):
        return _plain(404)
    t = _int_param(request, "t")
    if t is None or t > 999_999_999:
        return _plain(400)
    ms = int(round(t / 100.0)) * 100
    return await _serve_render(request, int(request.path_params["id"]), f"f{ms}")


async def page(request: Request) -> Response:
    n = int(request.path_params["n"])
    w = _int_param(request, "w")
    if w is None:
        w = 1200
    if w not in PAGE_WIDTHS or not 1 <= n <= 99999:
        return _plain(400)
    return await _serve_render(request, int(request.path_params["id"]), f"p{n}w{w}")


routes = [
    Route("/media/{id:int}", media, methods=["GET", "HEAD"]),
    Route("/thumb/{id:int}", thumb, methods=["GET", "HEAD"]),
    Route("/frame/{id:int}", frame, methods=["GET", "HEAD"]),
    Route("/page/{id:int}/{n:int}", page, methods=["GET", "HEAD"]),
]
