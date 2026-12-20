"""Security layer for a localhost app that fronts an index of private files.

One pure-ASGI middleware (`Guard`) wraps the whole Starlette app, so there is
no route that can forget to be protected. Checks, in order:

  1. Host header  == 127.0.0.1:<our port>      -> blocks DNS rebinding
  2. Origin header (when present) == our origin -> blocks cross-site fetch/XHR/forms/WebSocket
  3. Sec-Fetch-Site (when present) in {same-origin, none}
                                                -> blocks cross-site <img>/<video>/<script>/<iframe>
                                                   probes, which carry NO Origin header
  4. Session secret                             -> blocks every other local user / process / page
       - cookie  sift_<port>  (HttpOnly, SameSite=Strict)  for everything
       - PLUS header X-Sift-Token (a second, different secret) for /api/* (CSRF-proof:
         a custom header cannot be sent cross-site without a CORS preflight, and
         we never answer preflights)
       - bootstrap: GET /?t=<one-time nonce> exchanges the nonce for the cookie.
  5. Hardened response headers on everything (strict CSP, nosniff, no-referrer, CORP).

Three separate secrets, all per launch, all in memory only:
    nonce   - one-time, 60 s; the only secret that ever appears in a URL
    session - lives in the HttpOnly cookie; JS can never read it
    csrf    - templated into index.html <meta>, sent back as X-Sift-Token
"""
from __future__ import annotations

import hmac
import secrets
import threading
import time
from http.cookies import SimpleCookie
from urllib.parse import parse_qs

# Applied to the app's own pages / API. No inline script, no inline style, no eval,
# nothing remote: every fetch target must be this origin.
APP_CSP = (
    "default-src 'none'; "
    "script-src 'self'; "
    "style-src 'self'; "
    "img-src 'self' blob: data:; "
    "media-src 'self' blob:; "
    "font-src 'self'; "
    "connect-src 'self'; "
    "frame-src 'self'; "          # same-origin <iframe> for PDF preview
    "worker-src 'self'; "
    "object-src 'none'; "
    "base-uri 'none'; "
    "form-action 'none'; "
    "frame-ancestors 'self'"      # nobody else may frame us (clickjacking)
)

# Applied to USER FILES served by /media/<id>. A user's file can be hostile
# (an .html or .svg from Downloads). `sandbox` gives it an opaque origin and
# no script, so opening it directly can never act as our origin.
MEDIA_CSP = "sandbox; default-src 'none'; style-src 'unsafe-inline'; img-src data:; media-src 'self'"
# PDFs: the browser's built-in viewer will not run inside a sandboxed document.
PDF_CSP = "default-src 'none'; object-src 'self'; style-src 'unsafe-inline'; img-src data: blob:; frame-ancestors 'self'"

BASE_HEADERS = [
    (b"x-content-type-options", b"nosniff"),
    (b"referrer-policy", b"no-referrer"),
    (b"cross-origin-resource-policy", b"same-origin"),
    (b"cross-origin-opener-policy", b"same-origin"),
    (b"x-frame-options", b"SAMEORIGIN"),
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
        """One-time: a nonce that leaked into browser history is already dead."""
        with self._lock:
            now = time.monotonic()
            for k in list(self._nonces):
                if hmac.compare_digest(k.encode(), candidate.encode()):
                    exp = self._nonces.pop(k)
                    return exp > now
        return False


def _eq(a: str, b: str) -> bool:
    return hmac.compare_digest(a.encode("utf-8", "replace"), b.encode("utf-8", "replace"))


class Guard:
    def __init__(self, app, *, port: int, secrets_: Secrets, on_reject=None):
        self.app = app
        self.port = port
        self.s = secrets_
        self.allowed_hosts = {f"127.0.0.1:{port}"}          # deliberately NOT "localhost"
        self.allowed_origin = f"http://127.0.0.1:{port}"
        self.cookie_name = f"sift_{port}"                    # cookies are shared across ports
        self.on_reject = on_reject                           # callable(reason) -> None, for counters

    # ------------------------------------------------------------------ helpers
    async def _reject(self, scope, send, status: int, reason: str):
        if self.on_reject:
            self.on_reject(reason)          # reason is a fixed short code - never the offending value
        if scope["type"] == "websocket":
            await send({"type": "websocket.close", "code": 1008})
            return
        body = b"forbidden\n"               # no detail: do not tell a prober which check failed
        await send({
            "type": "http.response.start", "status": status,
            "headers": [(b"content-type", b"text/plain; charset=utf-8"),
                        (b"content-length", str(len(body)).encode()),
                        (b"cache-control", b"no-store"),
                        (b"content-security-policy", b"default-src 'none'"),
                        *BASE_HEADERS],
        })
        await send({"type": "http.response.body", "body": body})

    def _cookie_ok(self, headers) -> bool:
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

    # ------------------------------------------------------------------ ASGI
    async def __call__(self, scope, receive, send):
        if scope["type"] not in ("http", "websocket"):
            return await self.app(scope, receive, send)

        headers = scope["headers"]
        hmap: dict[bytes, list[bytes]] = {}
        for k, v in headers:
            hmap.setdefault(k, []).append(v)

        def one(name: bytes) -> str | None:
            vals = hmap.get(name)
            if not vals:
                return None
            if len(vals) > 1:               # duplicated security header = smuggling attempt
                return "\x00dup"
            return vals[0].decode("latin-1")

        # 1. Host (DNS rebinding: attacker's name resolves to 127.0.0.1, but the
        #    browser still sends Host: attacker.example:<port>)
        host = one(b"host")
        if host not in self.allowed_hosts:
            return await self._reject(scope, send, 403, "host")

        # 2. Origin (sent on all cross-origin fetch/XHR/POST/WebSocket)
        origin = one(b"origin")
        if origin is not None and origin != self.allowed_origin:
            return await self._reject(scope, send, 403, "origin")

        # 3. Fetch metadata (Chromium, Firefox, Safari/WKWebView >= 16.4)
        sfs = one(b"sec-fetch-site")
        if sfs is not None and sfs not in ("same-origin", "none"):
            return await self._reject(scope, send, 403, "fetch-site")

        method = scope.get("method", "GET")
        path = scope["path"]

        # Never answer CORS preflights -> custom-header requests can never go cross-site.
        if method == "OPTIONS":
            return await self._reject(scope, send, 403, "options")
        if method not in ("GET", "HEAD", "POST"):
            return await self._reject(scope, send, 405, "method")

        # 4a. Bootstrap: the only request allowed without a cookie.
        set_cookie = None
        if scope["type"] == "http" and method == "GET" and path == "/" and scope.get("query_string"):
            q = parse_qs(scope["query_string"].decode("latin-1"))
            t = q.get("t", [""])[0]
            if t and self.s.redeem_nonce(t):
                set_cookie = (f"{self.cookie_name}={self.s.session}; Path=/; HttpOnly; SameSite=Strict").encode()
                scope = dict(scope, query_string=b"")   # downstream never sees the nonce
            elif not self._cookie_ok(headers):
                return await self._reject(scope, send, 403, "nonce")
        elif not self._cookie_ok(headers):
            # 4b. everything else needs the session cookie
            return await self._reject(scope, send, 403, "cookie")

        # 4c. /api/* additionally needs the CSRF header (EventSource cannot set
        #     headers, so the read-only SSE stream is the single exception).
        if path.startswith("/api/") and path != "/api/events":
            tok = one(b"x-sift-token")
            if tok is None or not _eq(tok, self.s.csrf):
                return await self._reject(scope, send, 403, "csrf")
            if method == "POST":
                ctype = (one(b"content-type") or "").split(";")[0].strip().lower()
                if ctype != "application/json":         # a cross-site <form> cannot send JSON
                    return await self._reject(scope, send, 415, "ctype")
        elif method == "POST":
            return await self._reject(scope, send, 405, "method")

        # 5. response headers
        async def send_wrapped(message):
            if message["type"] == "http.response.start":
                hdrs = list(message.get("headers", []))
                names = {k.lower() for k, _ in hdrs}
                hdrs = [(k, v) for k, v in hdrs if k.lower() != b"server"]
                for k, v in BASE_HEADERS:
                    if k not in names:
                        hdrs.append((k, v))
                if b"content-security-policy" not in names:
                    hdrs.append((b"content-security-policy", APP_CSP.encode()))
                if b"cache-control" not in names:
                    hdrs.append((b"cache-control", b"no-store"))
                if set_cookie:
                    hdrs.append((b"set-cookie", set_cookie))
                message = dict(message, headers=hdrs)
            await send(message)

        await self.app(scope, receive, send_wrapped)
