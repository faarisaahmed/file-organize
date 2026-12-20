"""Security layer for the localhost app (docs/SPEC.md §9.6). Lifted from docs/spikes/shell/sift_shell/security.py
with the §9.6 changes: no frames at all (APP_CSP frame-src/worker-src 'none', frame-ancestors 'none',
X-Frame-Options DENY), preflight OPTIONS answered 405, and the bootstrap GET /?t=<nonce> answers
303 -> / with the session cookie so the nonce never stays in history.

One pure-ASGI middleware (`Guard`) wraps the whole Starlette app; checks in order:
  1. Host == 127.0.0.1:<port>            (DNS rebinding)
  2. Origin, when present, == our origin  (cross-site fetch/XHR/forms)
  3. Sec-Fetch-Site, when present, in {same-origin, none}  (cross-site subresource probes)
  4. Session cookie sift_<port> (HttpOnly, SameSite=Strict) for everything, plus X-Sift-Token (a second
     secret templated into index.html) and Content-Type application/json for POST /api/*.
  5. Hardened response headers on everything.
Rejections carry no detail; `on_reject(reason)` receives a fixed short code (never request contents).
"""
from __future__ import annotations

import hmac
import secrets
import threading
import time
from http.cookies import SimpleCookie
from typing import Any, Callable, Optional
from urllib.parse import parse_qs

APP_CSP = (
    "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' blob: data:; "
    "media-src 'self' blob:; font-src 'self'; connect-src 'self'; frame-src 'none'; worker-src 'none'; "
    "object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'"
)
MEDIA_CSP = "sandbox; default-src 'none'; style-src 'unsafe-inline'; img-src data:; media-src 'self'"

BASE_HEADERS = [
    (b"x-content-type-options", b"nosniff"),
    (b"referrer-policy", b"no-referrer"),
    (b"cross-origin-resource-policy", b"same-origin"),
    (b"cross-origin-opener-policy", b"same-origin"),
    (b"x-frame-options", b"DENY"),
    (b"permissions-policy", b"camera=(), microphone=(), geolocation=(), usb=(), payment=()"),
]


class Secrets:
    """Per-launch secrets. Never written to disk, never logged, never in argv."""

    NONCE_TTL = 60.0

    def __init__(self) -> None:
        self.session = secrets.token_urlsafe(32)
        self.csrf = secrets.token_urlsafe(32)
        self._nonces: dict[str, float] = {}
        self._lock = threading.Lock()

    def mint_nonce(self) -> str:
        n = secrets.token_urlsafe(32)
        with self._lock:
            now = time.monotonic()
            self._nonces = {k: v for k, v in self._nonces.items() if v > now}
            self._nonces[n] = now + self.NONCE_TTL
        return n

    def redeem_nonce(self, candidate: str) -> bool:
        """One-time: a nonce that leaked anywhere is already dead after its first use."""
        with self._lock:
            now = time.monotonic()
            for k in list(self._nonces):
                if hmac.compare_digest(k.encode(), candidate.encode("utf-8", "replace")):
                    exp = self._nonces.pop(k)
                    return exp > now
        return False


def _eq(a: str, b: str) -> bool:
    return hmac.compare_digest(a.encode("utf-8", "replace"), b.encode("utf-8", "replace"))


class Guard:
    def __init__(self, app: Any, port: int, secrets: Secrets, on_reject: Optional[Callable[[str], None]] = None):
        self.app = app
        self.port = port
        self.s = secrets
        self.allowed_hosts = {f"127.0.0.1:{port}"}          # deliberately NOT "localhost"
        self.allowed_origin = f"http://127.0.0.1:{port}"
        self.cookie_name = f"sift_{port}"                    # cookies are shared across ports
        self.on_reject = on_reject
        self.rejects: dict[str, int] = {}

    async def _send_plain(self, send: Any, status: int, extra: list | None = None, body: bytes = b"") -> None:
        await send({"type": "http.response.start", "status": status,
                    "headers": [(b"content-type", b"text/plain; charset=utf-8"),
                                (b"content-length", str(len(body)).encode()),
                                (b"cache-control", b"no-store"),
                                (b"content-security-policy", b"default-src 'none'"),
                                *BASE_HEADERS, *(extra or [])]})
        await send({"type": "http.response.body", "body": body})

    async def _reject(self, scope: dict, send: Any, status: int, reason: str) -> None:
        self.rejects[reason] = self.rejects.get(reason, 0) + 1
        if self.on_reject:
            try:
                self.on_reject(reason)
            except Exception:
                pass
        if scope["type"] == "websocket":
            await send({"type": "websocket.close", "code": 1008})
            return
        await self._send_plain(send, status, body=b"forbidden\n" if status == 403 else b"")

    def _cookie_ok(self, headers: list) -> bool:
        raw = b"; ".join(v for k, v in headers if k == b"cookie").decode("latin-1")
        if not raw:
            return False
        try:
            jar = SimpleCookie()
            jar.load(raw)
        except Exception:
            return False
        m = jar.get(self.cookie_name)
        return bool(m) and _eq(m.value, self.s.session)

    async def __call__(self, scope: dict, receive: Any, send: Any) -> None:
        if scope["type"] not in ("http", "websocket"):
            return await self.app(scope, receive, send)
        if scope["type"] == "websocket":
            return await self._reject(scope, send, 403, "websocket")
        headers = scope["headers"]
        hmap: dict[bytes, list[bytes]] = {}
        for k, v in headers:
            hmap.setdefault(k, []).append(v)

        def one(name: bytes) -> Optional[str]:
            vals = hmap.get(name)
            if not vals:
                return None
            if len(vals) > 1:               # duplicated security header = smuggling attempt
                return "\x00dup"
            return vals[0].decode("latin-1")

        if one(b"host") not in self.allowed_hosts:
            return await self._reject(scope, send, 403, "host")
        origin = one(b"origin")
        if origin is not None and origin != self.allowed_origin:
            return await self._reject(scope, send, 403, "origin")
        sfs = one(b"sec-fetch-site")
        if sfs is not None and sfs not in ("same-origin", "none"):
            return await self._reject(scope, send, 403, "fetch-site")
        method = scope.get("method", "GET")
        path = scope["path"]
        if method == "OPTIONS":
            return await self._reject(scope, send, 405, "options")
        if method not in ("GET", "HEAD", "POST"):
            return await self._reject(scope, send, 405, "method")

        # bootstrap: the only request allowed without a cookie -> 303 to '/' with the cookie
        if method == "GET" and path == "/" and scope.get("query_string"):
            q = parse_qs(scope["query_string"].decode("latin-1"))
            t = q.get("t", [""])[0]
            if t and self.s.redeem_nonce(t):
                cookie = f"{self.cookie_name}={self.s.session}; Path=/; HttpOnly; SameSite=Strict".encode()
                return await self._send_plain(send, 303, [(b"location", b"/"), (b"set-cookie", cookie)])
            if not self._cookie_ok(headers):
                return await self._reject(scope, send, 403, "nonce")
            scope = dict(scope, query_string=b"")
        elif not self._cookie_ok(headers):
            return await self._reject(scope, send, 403, "cookie")

        if path.startswith("/api/") and path != "/api/events":
            if method != "POST":
                return await self._reject(scope, send, 405, "method")
            tok = one(b"x-sift-token")
            if tok is None or not _eq(tok, self.s.csrf):
                return await self._reject(scope, send, 403, "csrf")
            ctype = (one(b"content-type") or "").split(";")[0].strip().lower()
            if ctype != "application/json":         # a cross-site <form> cannot send JSON
                return await self._reject(scope, send, 415, "ctype")
        elif method == "POST":
            return await self._reject(scope, send, 405, "method")

        async def send_wrapped(message: dict) -> None:
            if message["type"] == "http.response.start":
                hdrs = [(k, v) for k, v in message.get("headers", []) if k.lower() != b"server"]
                names = {k.lower() for k, _ in hdrs}
                for k, v in BASE_HEADERS:
                    if k not in names:
                        hdrs.append((k, v))
                if b"content-security-policy" not in names:
                    hdrs.append((b"content-security-policy", APP_CSP.encode()))
                if b"cache-control" not in names:
                    hdrs.append((b"cache-control", b"no-store"))
                message = dict(message, headers=hdrs)
            await send(message)

        await self.app(scope, receive, send_wrapped)
