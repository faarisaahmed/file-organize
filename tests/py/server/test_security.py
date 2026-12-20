"""The localhost security layer end to end (docs/SPEC.md §9.6, §14.1 P00). Lifted from
docs/spikes/shell/tests/test_security.py and adapted to the v1 engine: bootstrap 303, CSRF on POST /api/* only,
no frames at all, OPTIONS 405, RPC envelope. Media-route checks live with P05 (tests/py/api/). Static-file blocklist, traversal and symlink
escapes at unit level: test_static.py."""
from __future__ import annotations

import http.client
import json
import os
import re
import signal
import socket
import stat
import subprocess
import sys
import time

import pytest

from engine_helper import MAC, Engine


class Client:
    """Raw client: nothing is added automatically except what we pass."""

    def __init__(self, port):
        self.port = port
        self.good_host = f"127.0.0.1:{port}"
        self.good_origin = f"http://127.0.0.1:{port}"
        self.cookie = None
        self.csrf = None

    def req(self, method, path, *, host=None, headers=None, body=None, auth=True, csrf=True):
        c = http.client.HTTPConnection("127.0.0.1", self.port, timeout=10)
        h = {}
        if auth and self.cookie:
            h["Cookie"] = self.cookie
        if csrf and self.csrf and path.startswith("/api/"):
            h["X-Sift-Token"] = self.csrf
        h.update(headers or {})
        c.putrequest(method, path, skip_host=True, skip_accept_encoding=True)
        c.putheader("Host", host if host is not None else self.good_host)
        for k, v in h.items():
            c.putheader(k, v)
        if body is not None:
            c.putheader("Content-Length", str(len(body)))
        c.endheaders(body)
        r = c.getresponse()
        data = r.read()
        hdrs = {k.lower(): v for k, v in r.getheaders()}
        c.close()
        return r.status, hdrs, data

    def rpc(self, method, *args, **kw):
        headers = {"Content-Type": "application/json", **kw.pop("headers", {})}
        return self.req("POST", f"/api/{method}", headers=headers, body=json.dumps({"args": list(args)}).encode(), **kw)


@pytest.fixture(scope="module")
def S(engine):
    c = Client(engine.port)
    pre = {
        "root": c.req("GET", "/"),
        "api": c.rpc("status"),
        "static": c.req("GET", "/app.js"),
        "events": c.req("GET", "/api/events"),
        "engine": c.req("GET", "/engine.json"),
        "bad_nonce": c.req("GET", "/?t=" + "A" * 43),
        "nonce_foreign_host": c.req("GET", "/?t=" + engine.nonce, host=f"evil.example:{engine.port}"),
    }
    boot = c.req("GET", "/?t=" + engine.nonce)
    set_cookie = boot[1].get("set-cookie", "")
    c.cookie = set_cookie.split(";")[0]
    st, h, body = c.req("GET", "/")
    m = re.search(rb'name="sift-csrf" content="([^"]+)"', body)
    c.csrf = m.group(1).decode() if m else None

    class NS:
        pass
    ns = NS()
    ns.c, ns.pre, ns.boot, ns.set_cookie, ns.index, ns.engine = c, pre, boot, set_cookie, (st, h, body), engine
    return ns


# ------------------------------------------------------------------ 1. token
def test_01_no_token_rejected_everywhere(S):
    for name in ("root", "api", "static", "events", "engine", "bad_nonce"):
        st, h, body = S.pre[name]
        assert st == 403, name
        assert body == b"forbidden\n", name
        assert "set-cookie" not in h, name


def test_02_bootstrap_redirects_with_hardened_cookie(S):
    st, h, body = S.boot
    assert st == 303 and h["location"] == "/"
    for part in ("HttpOnly", "SameSite=Strict", "Path=/"):
        assert part in S.set_cookie
    assert S.set_cookie.startswith(f"sift_{S.engine.port}=")
    assert S.c.csrf and len(S.c.csrf) >= 32
    assert S.c.cookie.split("=", 1)[1].encode() not in S.index[2]   # cookie secret never in the page


def test_03_nonce_is_one_time(S):
    st, h, _ = S.c.req("GET", "/?t=" + S.engine.nonce, auth=False)
    assert st == 403 and "set-cookie" not in h


def test_04_nonce_not_accepted_from_foreign_host(S):
    assert S.pre["nonce_foreign_host"][0] == 403


def test_05_wrong_cookie_rejected(S):
    p = S.engine.port
    assert S.c.req("GET", "/", auth=False, headers={"Cookie": f"sift_{p}=" + "x" * 43})[0] == 403
    assert S.c.req("GET", "/", auth=False, headers={"Cookie": "sift_1=" + S.c.cookie.split("=", 1)[1]})[0] == 403


def test_06_api_needs_csrf_header_as_well_as_cookie(S):
    assert S.c.rpc("status")[0] == 200
    assert S.c.rpc("status", csrf=False)[0] == 403
    assert S.c.rpc("status", csrf=False, headers={"X-Sift-Token": "nope"})[0] == 403
    assert S.c.rpc("status", auth=False, headers={"X-Sift-Token": S.c.csrf})[0] == 403
    assert S.c.req("POST", "/api/status?t=" + S.c.csrf, auth=False, csrf=False,
                   headers={"Content-Type": "application/json"}, body=b'{"args":[]}')[0] == 403
    assert S.c.req("GET", "/api/status")[0] == 405                   # RPC is POST only


# ------------------------------------------------------------------ 2. Host / Origin
def test_10_foreign_host_rejected_even_with_valid_credentials(S):
    p = S.engine.port
    for host in (f"evil.example:{p}", "evil.example", f"localhost:{p}", "127.0.0.1", f"127.0.0.1:{p + 1}",
                 f"127.0.0.1.evil.example:{p}", f"[::1]:{p}", f"0.0.0.0:{p}", ""):
        for path in ("/", "/app.js", "/engine.json"):
            st, _, body = S.c.req("GET", path, host=host)
            assert st == 403 and body == b"forbidden\n", (host, path)
        assert S.c.rpc("status", host=host)[0] == 403


def test_11_missing_and_duplicate_host(S):
    port = S.engine.port
    for raw in (b"GET / HTTP/1.1\r\nCookie: " + S.c.cookie.encode() + b"\r\nConnection: close\r\n\r\n",
                b"GET / HTTP/1.1\r\nHost: " + S.c.good_host.encode() + b"\r\nHost: evil.example\r\nCookie: "
                + S.c.cookie.encode() + b"\r\nConnection: close\r\n\r\n"):
        s = socket.create_connection(("127.0.0.1", port), timeout=5)
        s.sendall(raw)
        assert s.recv(200).split(b" ")[1] in (b"400", b"403")
        s.close()


def test_12_foreign_origin_rejected_even_with_valid_credentials(S):
    p = S.engine.port
    for origin in ("http://evil.example", "https://evil.example", "null", f"http://localhost:{p}",
                   f"http://127.0.0.1:{p + 1}", f"https://127.0.0.1:{p}", f"http://127.0.0.1:{p}.evil.example",
                   "file://", ""):
        assert S.c.rpc("status", headers={"Origin": origin})[0] == 403, origin
        assert S.c.rpc("dismissNotice", "x", headers={"Origin": origin})[0] == 403, origin
        assert S.c.req("GET", "/", headers={"Origin": origin})[0] == 403, origin
    assert S.engine.proc.poll() is None
    assert S.c.rpc("status", headers={"Origin": S.c.good_origin})[0] == 200


def test_13_cross_site_subresource_probe_rejected(S):
    for sfs in ("cross-site", "same-site"):
        assert S.c.req("GET", "/app.js", headers={"Sec-Fetch-Site": sfs, "Sec-Fetch-Dest": "script"})[0] == 403
        assert S.c.req("GET", "/api/events", headers={"Sec-Fetch-Site": sfs})[0] == 403
    for sfs in ("same-origin", "none"):
        assert S.c.rpc("status", headers={"Sec-Fetch-Site": sfs})[0] == 200


def test_14_no_cors_ever(S):
    st, h, _ = S.c.req("OPTIONS", "/api/status", headers={
        "Origin": "http://evil.example", "Access-Control-Request-Method": "POST",
        "Access-Control-Request-Headers": "x-sift-token,content-type"})
    assert st == 403
    st2, h2, _ = S.c.req("OPTIONS", "/api/status", headers={"Origin": S.c.good_origin})
    assert st2 == 405
    for hdrs in (h, h2, S.c.rpc("status")[1], S.c.req("GET", "/")[1]):
        assert not [k for k in hdrs if k.startswith("access-control-")]


def test_15_csrf_shapes_rejected(S):
    st, _, _ = S.c.req("POST", "/api/status", csrf=False, body=b"a=1",
                       headers={"Content-Type": "application/x-www-form-urlencoded"})
    assert st == 403
    assert S.c.req("POST", "/api/status", body=b'{"args":[]}', headers={"Content-Type": "text/plain"})[0] == 415
    for m in ("PUT", "DELETE", "PATCH", "TRACE", "CONNECT"):
        assert S.c.req(m, "/api/status")[0] in (403, 405), m
    assert S.c.req("POST", "/", body=b"{}", headers={"Content-Type": "application/json"})[0] == 405
    assert S.engine.proc.poll() is None


def test_16_websocket_upgrade_not_available(S):
    st, _, _ = S.c.req("GET", "/api/events", headers={
        "Upgrade": "websocket", "Connection": "Upgrade", "Sec-WebSocket-Version": "13",
        "Sec-WebSocket-Key": "dGhlIHNhbXBsZSBub25jZQ==", "Origin": "http://evil.example"})
    assert st != 101


# ------------------------------------------------------------------ 3. headers and routes
def test_20_csp_and_hardening_headers(S):
    st, h, body = S.c.req("GET", "/")
    assert st == 200
    csp = h["content-security-policy"]
    for needle in ("default-src 'none'", "script-src 'self'", "style-src 'self'", "connect-src 'self'",
                   "object-src 'none'", "base-uri 'none'", "form-action 'none'", "frame-ancestors 'none'",
                   "frame-src 'none'", "worker-src 'none'"):
        assert needle in csp
    for bad in ("unsafe-inline", "unsafe-eval", "http:", "https:", "*"):
        assert bad not in csp
    assert h["x-content-type-options"] == "nosniff"
    assert h["referrer-policy"] == "no-referrer"
    assert h["cross-origin-resource-policy"] == "same-origin"
    assert h["x-frame-options"] == "DENY"
    assert h["cache-control"] == "no-store"
    assert "server" not in h
    assert b"<style" not in body and b"https://" not in body and b"http://" not in body
    assert re.search(rb"<script(?![^>]*\bsrc=)[^>]*>", body) is None       # no inline script


def test_21_route_inventory(S):
    assert json.loads(S.c.req("GET", "/engine.json")[2]) == {"engine": "mac", "version": "0.1.0", "api": 1}
    for p in ("/boot.js", "/sw.js", "/vendor/sqlite/sqlite3.mjs", "/models/x/y", "/.git/config", "/../../etc/passwd",
              "/%2e%2e/%2e%2e/etc/passwd", "/ui/..%2f..%2fapp.py", "//etc/passwd", "/shared/../../mac/sift/app.py",
              # case-insensitive APFS: other spellings resolve to the same files and must be refused too (§9.1)
              "/VENDOR/manifest.json", "/Vendor/sqlite/sqlite3.mjs", "/SW.JS", "/Boot.js", "/MODELS/x/y",
              "/%56endor/manifest.json", "/model%C5%BF/x/y"):
        st, _, body = S.c.req("GET", p)
        assert st in (400, 403, 404), p
        assert b"root:" not in body and b"import" not in body, p
    assert S.c.req("GET", "/shared/constants.json")[0] == 200
    assert S.c.req("GET", "/ui/app.js")[1]["content-type"].startswith("text/javascript")


def test_22_rpc_envelope_and_errors(S):
    st, _, body = S.c.rpc("engineInfo")
    v = json.loads(body)
    assert st == 200 and v["ok"] is True and v["v"]["engine"] == "mac"
    st, _, body = S.c.rpc("noSuchMethod")
    e = json.loads(body)
    assert st == 404 and e == {"ok": False, "e": {"code": "E_NOT_FOUND", "message": "unknown method noSuchMethod",
                                                   "details": {"method": "noSuchMethod"}}}
    st, _, body = S.c.rpc("engineInfo", 1, 2, 3)
    assert st == 400 and json.loads(body)["e"]["code"] == "E_BAD_REQUEST"
    st, _, body = S.c.req("POST", "/api/status", headers={"Content-Type": "application/json"}, body=b"{not json")
    assert st == 400 and json.loads(body)["e"]["code"] == "E_BAD_REQUEST"
    st, _, body = S.c.req("POST", "/api/status", headers={"Content-Type": "application/json"}, body=b'{"args": {}}')
    assert st == 400
    big = b'{"args":["' + b"x" * (1024 * 1024 + 10) + b'"]}'
    st, _, _ = S.c.req("POST", "/api/dismissNotice", headers={"Content-Type": "application/json"}, body=big)
    assert st == 413


# ------------------------------------------------------------------ 4. SSE
def test_40_sse_stream(S):
    c = http.client.HTTPConnection("127.0.0.1", S.engine.port, timeout=5)
    c.request("GET", "/api/events", headers={"Cookie": S.c.cookie, "Accept": "text/event-stream",
                                              "Host": S.c.good_host})
    r = c.getresponse()
    assert r.status == 200
    assert r.getheader("content-type").startswith("text/event-stream")
    assert r.getheader("cache-control") == "no-store"
    chunk = r.read1(4096)
    assert chunk.startswith(b": hello") or b"event:" in chunk
    c.close()


# ------------------------------------------------------------------ 5. process hygiene
def test_50_file_permissions(S):
    d = S.engine.data_dir
    assert stat.S_IMODE(d.stat().st_mode) == 0o700
    names = set()
    for p in d.rglob("*"):
        if p.is_symlink() or p.is_socket():
            continue
        mode = stat.S_IMODE(p.stat().st_mode)
        names.add(p.name)
        assert mode == (0o700 if p.is_dir() else 0o600), (p, oct(mode))
    assert {"index.sqlite3", "journal.sqlite3", "sift.lock"} <= names


def test_51_listens_on_loopback_only(S):
    out = subprocess.run(["lsof", "-nP", "-iTCP", "-sTCP:LISTEN", "-a", "-p", str(S.engine.proc.pid)],
                         capture_output=True, text=True).stdout
    listening = [line.split()[-2] for line in out.splitlines()[1:]]
    assert listening == [f"127.0.0.1:{S.engine.port}"], out
    with pytest.raises(OSError):
        socket.create_connection(("::1", S.engine.port), timeout=1).close()


def test_52_secrets_not_in_argv(S):
    argv = subprocess.run(["ps", "-o", "command=", "-p", str(S.engine.proc.pid)], capture_output=True, text=True).stdout
    for secret in (S.engine.nonce, S.c.csrf, S.c.cookie.split("=", 1)[1]):
        assert secret not in argv


def test_60_single_instance(S):
    p2 = subprocess.run([sys.executable, "-m", "sift", "--headless", "--data-dir", str(S.engine.data_dir)],
                        cwd=str(MAC), capture_output=True, text=True, timeout=30)
    assert p2.returncode == 0
    assert "already running" in p2.stderr
    assert "http://" not in p2.stdout
    assert S.engine.proc.poll() is None


def test_99_clean_shutdown_and_nothing_secret_logged(S):
    sse = http.client.HTTPConnection("127.0.0.1", S.engine.port, timeout=5)
    sse.request("GET", "/api/events", headers={"Cookie": S.c.cookie, "Host": S.c.good_host})
    sse.getresponse().read1(100)
    t0 = time.perf_counter()
    rc = S.engine.stop(signal.SIGTERM, timeout=15)
    dt = time.perf_counter() - t0
    err = S.engine.proc.stderr.read()
    sse.close()
    assert rc == 0, err
    assert dt < 6
    logs = "".join(p.read_text(errors="replace") for p in (S.engine.data_dir / "logs").glob("*.log"))
    for secret in (S.engine.nonce, S.c.csrf, S.c.cookie.split("=", 1)[1]):
        assert secret not in err and secret not in logs
    assert "?t=" not in logs
    wal = S.engine.data_dir / "index.sqlite3-wal"
    assert not wal.exists() or wal.stat().st_size == 0
    assert not (S.engine.data_dir / "sift.sock").exists()
    # lock is free again
    e2 = Engine(S.engine.data_dir)
    assert e2.port
    assert e2.stop() == 0
