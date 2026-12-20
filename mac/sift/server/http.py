"""The Starlette app (docs/SPEC.md §9.1–§9.2). `create_app(state)` returns the app already wrapped in Guard.

Routes: GET / and static files of site/app (except vendor/, models/, boot.js, sw.js), index.html templated
with <meta name="sift-csrf">; GET /engine.json; POST /api/<method>; GET /api/events; plus the routes of
sift.server.media (P05) when importable.
"""
from __future__ import annotations

import json
import mimetypes
import os
from pathlib import Path
from typing import Any

import anyio
from starlette.applications import Starlette
from starlette.requests import Request
from starlette.responses import FileResponse, JSONResponse, Response
from starlette.routing import Route

from sift import __version__, log, paths
from sift.errors import E_BAD_REQUEST, E_INTERNAL, E_NOT_FOUND, E_TOO_LARGE, SiftError, http_status
from sift.server import dispatch, sse
from sift.server.security import Guard, Secrets

_LOG = log.get("http")
BLOCKED_PREFIXES = ("vendor/", "models/")
BLOCKED_FILES = ("boot.js", "sw.js")
MAX_BODY = 1024 * 1024
MAX_BODY_IMPORT = 10 * 1024 * 1024
BIG_BODY_METHODS = ("importUserData",)
TYPES = {".js": "text/javascript; charset=utf-8", ".mjs": "text/javascript; charset=utf-8",
         ".css": "text/css; charset=utf-8", ".html": "text/html; charset=utf-8", ".json": "application/json",
         ".svg": "image/svg+xml", ".webmanifest": "application/manifest+json", ".png": "image/png",
         ".woff2": "font/woff2", ".wasm": "application/wasm", ".txt": "text/plain; charset=utf-8",
         ".ico": "image/x-icon", ".webp": "image/webp"}
CSRF_META = '<meta name="sift-csrf" content="">'


def _error(code: str, message: str, details: dict | None = None) -> JSONResponse:
    return JSONResponse({"ok": False, "e": {"code": code, "message": message, "details": details or {}}},
                        status_code=http_status(code), headers={"Cache-Control": "no-store"})


def _static_file(rel: str) -> Path | None:
    rel = rel.lstrip("/")
    if not rel:
        rel = "index.html"
    if "\x00" in rel or "\\" in rel:
        return None
    parts = rel.split("/")
    if any(p in ("", ".", "..") or p.startswith(".") for p in parts):
        return None
    if rel.startswith(BLOCKED_PREFIXES) or rel in BLOCKED_FILES:
        return None
    root = paths.static_dir().resolve()
    p = (root / rel)
    try:
        real = p.resolve(strict=True)
    except (OSError, RuntimeError):
        return None
    if root not in real.parents or not real.is_file() or p.is_symlink():
        return None
    return real


def create_app(state: Any) -> Any:
    limiter = anyio.CapacityLimiter(8)
    if getattr(state, "handlers", None) is None:
        state.handlers = dispatch.discover()

    def index_html() -> Response:
        p = paths.static_dir() / "index.html"
        html = p.read_text("utf-8")
        html = html.replace(CSRF_META, f'<meta name="sift-csrf" content="{state.secrets.csrf}">', 1)
        return Response(html, media_type="text/html; charset=utf-8", headers={"Cache-Control": "no-store"})

    async def home(request: Request) -> Response:
        return index_html()

    async def engine_json(request: Request) -> Response:
        return JSONResponse({"engine": "mac", "version": __version__, "api": 1}, headers={"Cache-Control": "no-store"})

    async def api(request: Request) -> Response:
        method = request.path_params["method"]
        limit = MAX_BODY_IMPORT if method in BIG_BODY_METHODS else MAX_BODY
        clen = request.headers.get("content-length")
        if clen is not None and not clen.isdigit():
            return _error(E_BAD_REQUEST, "bad Content-Length")
        if clen is not None and int(clen) > limit:
            return _error(E_TOO_LARGE, "request too large")
        body = b""
        async for chunk in request.stream():
            body += chunk
            if len(body) > limit:
                return _error(E_TOO_LARGE, "request too large")
        try:
            doc = json.loads(body or b"{}")
        except ValueError:
            return _error(E_BAD_REQUEST, "invalid JSON")
        args = doc.get("args", []) if isinstance(doc, dict) else None
        if not isinstance(args, list):
            return _error(E_BAD_REQUEST, "args must be a list")
        if method not in state.handlers:
            return _error(E_NOT_FOUND, f"unknown method {method}", {"method": method})
        try:
            v = await anyio.to_thread.run_sync(lambda: dispatch.call(state, method, args, state.handlers),
                                               limiter=limiter)
        except SiftError as e:
            return _error(e.code, e.message, e.details)
        except Exception as e:  # noqa: BLE001
            _LOG.error("rpc %s failed: %s", method, log.exc_summary(e))
            return _error(E_INTERNAL, "Something went wrong.")
        try:
            payload = json.dumps({"ok": True, "v": v}, separators=(",", ":"), default=_json_default)
        except (TypeError, ValueError) as e:
            _LOG.error("rpc %s returned unserialisable data: %s", method, log.exc_summary(e))
            return _error(E_INTERNAL, "Something went wrong.")
        return Response(payload, media_type="application/json", headers={"Cache-Control": "no-store"})

    async def static(request: Request) -> Response:
        rel = request.path_params.get("path", "")
        if rel in ("", "index.html"):
            return index_html()
        p = _static_file(rel)
        if p is None:
            return Response("not found\n", status_code=404, media_type="text/plain; charset=utf-8")
        ctype = TYPES.get(p.suffix.lower()) or mimetypes.guess_type(p.name)[0] or "application/octet-stream"
        return FileResponse(p, media_type=ctype, headers={"Cache-Control": "no-store"})

    routes: list = [
        Route("/", home, methods=["GET", "HEAD"]),
        Route("/engine.json", engine_json, methods=["GET", "HEAD"]),
        Route("/api/events", sse.events_endpoint, methods=["GET"]),
        Route("/api/{method:str}", api, methods=["POST"]),
    ]
    try:
        from sift.server import media  # type: ignore  # P05
        routes.extend(getattr(media, "routes", []) or [])
    except ImportError:
        pass
    routes.append(Route("/{path:path}", static, methods=["GET", "HEAD"]))
    app = Starlette(routes=routes)
    app.state.sift = state
    return Guard(app, port=state.port, secrets=state.secrets, on_reject=getattr(state, "on_reject", None))


def _json_default(o: Any) -> Any:
    if isinstance(o, (set, frozenset)):
        return sorted(o)
    if isinstance(o, Path):
        return str(o)
    if hasattr(o, "to_dict"):
        return o.to_dict()
    raise TypeError(type(o).__name__)
