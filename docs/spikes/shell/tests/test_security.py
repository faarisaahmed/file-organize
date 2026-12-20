#!/usr/bin/env python3
"""Security test for the Sift shell. Starts the REAL server as a subprocess and
attacks it over a real socket with hand-built requests (http.client lets us
forge Host/Origin exactly like a hostile page or a DNS-rebinding attacker would).

    .venv/bin/python tests/test_security.py -v

stdlib only (unittest + http.client), so it can run in CI without extras.
"""
from __future__ import annotations

import http.client
import json
import os
import shutil
import signal
import socket
import stat
import subprocess
import sys
import time
import unittest
from pathlib import Path

HERE = Path(__file__).resolve().parent.parent
PY = sys.executable
SAMPLE = HERE / "work" / "sample"
DATA = HERE / "work" / "test-appdata"


def start_server(extra=()):
    p = subprocess.Popen(
        [PY, str(HERE / "run_demo.py"), "--no-window", "--print-bootstrap",
         "--data-dir", str(DATA), "--index", str(SAMPLE), *extra],
        stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
    line = p.stdout.readline()
    if not line:
        raise RuntimeError("server did not start: " + p.stderr.read())
    return p, json.loads(line)


class Client:
    """Raw client: nothing is added automatically except what we pass."""

    def __init__(self, port):
        self.port = port
        self.good_host = f"127.0.0.1:{port}"
        self.good_origin = f"http://127.0.0.1:{port}"
        self.cookie = None
        self.csrf = None

    def req(self, method, path, *, host=None, headers=None, body=None, auth=True, csrf=True, raw_path=True):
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


class SecurityTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        shutil.rmtree(DATA, ignore_errors=True)
        cls.proc, boot = start_server()
        cls.port, cls.nonce = boot["port"], boot["nonce"]
        cls.c = Client(cls.port)
        # --- things that must hold BEFORE we ever authenticate -------------
        cls.pre = {
            "root": cls.c.req("GET", "/"),
            "api": cls.c.req("GET", "/api/status"),
            "media": cls.c.req("GET", "/media/1"),
            "static": cls.c.req("GET", "/static/app.js"),
            "events": cls.c.req("GET", "/api/events"),
            "bad_nonce": cls.c.req("GET", "/?t=" + "A" * 43),
            "nonce_foreign_host": cls.c.req("GET", "/?t=" + cls.nonce, host=f"evil.example:{cls.port}"),
        }
        # --- legitimate bootstrap -----------------------------------------
        st, h, body = cls.c.req("GET", "/?t=" + cls.nonce)
        cls.boot = (st, h, body)
        sc = h.get("set-cookie", "")
        cls.set_cookie = sc
        cls.c.cookie = sc.split(";")[0]
        marker = b'name="sift-csrf" content="'
        i = body.find(marker)
        cls.c.csrf = body[i + len(marker):body.find(b'"', i + len(marker))].decode() if i >= 0 else None
        time.sleep(0.5)  # let the demo indexer finish the 7 sample files
        st, _, data = cls.c.req("GET", "/api/files")
        cls.files = {f["name"]: f for f in json.loads(data)} if st == 200 else {}

    @classmethod
    def tearDownClass(cls):
        if cls.proc.poll() is None:
            cls.proc.send_signal(signal.SIGTERM)
            cls.proc.wait(10)
        cls.proc.stdout.close()
        cls.proc.stderr.close()

    # ------------------------------------------------------------ 1. token
    def test_01_no_token_rejected_everywhere(self):
        for name in ("root", "api", "media", "static", "events", "bad_nonce"):
            st, h, body = self.pre[name]
            self.assertEqual(st, 403, name)
            self.assertEqual(body, b"forbidden\n", name)      # no hint about which check failed
            self.assertNotIn("set-cookie", h, name)

    def test_02_bootstrap_sets_hardened_cookie(self):
        st, h, body = self.boot
        self.assertEqual(st, 200)
        self.assertIn("HttpOnly", self.set_cookie)
        self.assertIn("SameSite=Strict", self.set_cookie)
        self.assertIn("Path=/", self.set_cookie)
        self.assertTrue(self.set_cookie.startswith(f"sift_{self.port}="))
        self.assertIsNotNone(self.c.csrf)
        # the cookie secret must not be readable from the page source
        self.assertNotIn(self.c.cookie.split("=", 1)[1].encode(), body)

    def test_03_nonce_is_one_time(self):
        st, h, _ = self.c.req("GET", "/?t=" + self.nonce, auth=False)
        self.assertEqual(st, 403)
        self.assertNotIn("set-cookie", h)

    def test_04_nonce_not_accepted_from_foreign_host(self):
        self.assertEqual(self.pre["nonce_foreign_host"][0], 403)

    def test_05_wrong_cookie_rejected(self):
        st, _, _ = self.c.req("GET", "/", auth=False, headers={"Cookie": f"sift_{self.port}=" + "x" * 43})
        self.assertEqual(st, 403)
        st, _, _ = self.c.req("GET", "/", auth=False, headers={"Cookie": "sift_1=" + self.c.cookie.split("=", 1)[1]})
        self.assertEqual(st, 403)       # right secret under the wrong cookie name

    def test_06_api_needs_csrf_header_as_well_as_cookie(self):
        self.assertEqual(self.c.req("GET", "/api/status")[0], 200)
        self.assertEqual(self.c.req("GET", "/api/status", csrf=False)[0], 403)
        self.assertEqual(self.c.req("GET", "/api/status", csrf=False, headers={"X-Sift-Token": "nope"})[0], 403)
        # header alone (no cookie) is not enough either
        self.assertEqual(self.c.req("GET", "/api/status", auth=False, headers={"X-Sift-Token": self.c.csrf})[0], 403)
        # token in the query string is NOT an accepted transport
        self.assertEqual(self.c.req("GET", "/api/status?t=" + self.c.csrf, auth=False, csrf=False)[0], 403)

    # ------------------------------------------------------------ 2. Host / Origin
    def test_10_foreign_host_rejected_even_with_valid_credentials(self):
        for host in (f"evil.example:{self.port}", "evil.example", f"localhost:{self.port}", "127.0.0.1",
                     f"127.0.0.1:{self.port + 1}", f"127.0.0.1.evil.example:{self.port}",
                     f"[::1]:{self.port}", f"0.0.0.0:{self.port}", ""):
            for path in ("/", "/api/status", "/media/1", "/static/app.js"):
                st, _, body = self.c.req("GET", path, host=host)
                self.assertEqual(st, 403, f"Host={host!r} {path}")
                self.assertEqual(body, b"forbidden\n")

    def test_11_missing_and_duplicate_host(self):
        s = socket.create_connection(("127.0.0.1", self.port), timeout=5)
        s.sendall(b"GET / HTTP/1.1\r\nCookie: " + self.c.cookie.encode() + b"\r\nConnection: close\r\n\r\n")
        self.assertIn(s.recv(200).split(b" ")[1], (b"400", b"403"))
        s.close()
        s = socket.create_connection(("127.0.0.1", self.port), timeout=5)
        s.sendall(b"GET / HTTP/1.1\r\nHost: " + self.c.good_host.encode() + b"\r\nHost: evil.example\r\nCookie: "
                  + self.c.cookie.encode() + b"\r\nConnection: close\r\n\r\n")
        self.assertIn(s.recv(200).split(b" ")[1], (b"400", b"403"))
        s.close()

    def test_12_foreign_origin_rejected_even_with_valid_credentials(self):
        for origin in ("http://evil.example", "https://evil.example", "null", f"http://localhost:{self.port}",
                       f"http://127.0.0.1:{self.port + 1}", f"https://127.0.0.1:{self.port}",
                       f"http://127.0.0.1:{self.port}.evil.example", "file://", ""):
            for method, path in (("GET", "/api/status"), ("POST", "/api/quit"), ("GET", "/media/1"), ("GET", "/")):
                st, h, _ = self.c.req(method, path, headers={"Origin": origin, "Content-Type": "application/json"},
                                      body=b"{}" if method == "POST" else None)
                self.assertEqual(st, 403, f"Origin={origin!r} {method} {path}")
        self.assertTrue(self.proc.poll() is None, "POST /api/quit from a foreign origin must not stop the app")
        st, _, _ = self.c.req("GET", "/api/status", headers={"Origin": self.c.good_origin})
        self.assertEqual(st, 200)

    def test_13_cross_site_subresource_probe_rejected(self):
        # <img src="http://127.0.0.1:PORT/media/1"> on evil.example sends NO Origin
        # header; fetch metadata (and SameSite=Strict in a real browser) stops it.
        for sfs in ("cross-site", "same-site"):
            st, _, _ = self.c.req("GET", "/media/1", headers={"Sec-Fetch-Site": sfs, "Sec-Fetch-Dest": "image"})
            self.assertEqual(st, 403, sfs)
        for sfs in ("same-origin", "none"):
            st, _, _ = self.c.req("GET", "/api/status", headers={"Sec-Fetch-Site": sfs})
            self.assertEqual(st, 200, sfs)

    def test_14_no_cors_ever(self):
        st, h, _ = self.c.req("OPTIONS", "/api/status", headers={
            "Origin": "http://evil.example", "Access-Control-Request-Method": "POST",
            "Access-Control-Request-Headers": "x-sift-token,content-type"})
        self.assertEqual(st, 403)
        st2, h2, _ = self.c.req("OPTIONS", "/api/status", headers={"Origin": self.c.good_origin})
        self.assertEqual(st2, 403)
        for hdrs in (h, h2, self.c.req("GET", "/api/status")[1], self.c.req("GET", "/media/1")[1]):
            self.assertFalse([k for k in hdrs if k.startswith("access-control-")])

    def test_15_csrf_shapes_rejected(self):
        # classic cross-site <form> POST: cookie would ride along, but no custom header / not JSON
        st, _, _ = self.c.req("POST", "/api/quit", csrf=False, body=b"a=1",
                              headers={"Content-Type": "application/x-www-form-urlencoded"})
        self.assertEqual(st, 403)
        st, _, _ = self.c.req("POST", "/api/quit", body=b"{}", headers={"Content-Type": "text/plain"})
        self.assertEqual(st, 415)
        for m in ("PUT", "DELETE", "PATCH", "TRACE", "CONNECT"):
            st, _, _ = self.c.req(m, "/api/status")
            self.assertIn(st, (403, 405), m)
        self.assertEqual(self.c.req("POST", "/media/1", body=b"{}", headers={"Content-Type": "application/json"})[0], 405)
        self.assertTrue(self.proc.poll() is None)

    def test_16_websocket_upgrade_not_available(self):
        st, _, _ = self.c.req("GET", "/api/events", headers={
            "Upgrade": "websocket", "Connection": "Upgrade", "Sec-WebSocket-Version": "13",
            "Sec-WebSocket-Key": "dGhlIHNhbXBsZSBub25jZQ==", "Origin": "http://evil.example"})
        self.assertNotEqual(st, 101)

    # ------------------------------------------------------------ 3. headers
    def test_20_csp_and_hardening_headers(self):
        st, h, body = self.c.req("GET", "/")
        self.assertEqual(st, 200)
        csp = h["content-security-policy"]
        for needle in ("default-src 'none'", "script-src 'self'", "style-src 'self'", "connect-src 'self'",
                       "object-src 'none'", "base-uri 'none'", "form-action 'none'", "frame-ancestors 'self'"):
            self.assertIn(needle, csp)
        for bad in ("unsafe-inline", "unsafe-eval", "http:", "https:", "*"):
            self.assertNotIn(bad, csp)
        self.assertEqual(h["x-content-type-options"], "nosniff")
        self.assertEqual(h["referrer-policy"], "no-referrer")
        self.assertEqual(h["cross-origin-resource-policy"], "same-origin")
        self.assertEqual(h["cache-control"], "no-store")
        self.assertNotIn("server", h)
        # the shipped page has no inline script/style and no remote URL
        self.assertNotIn(b"<script>", body)
        self.assertNotIn(b"<style", body)
        self.assertNotIn(b"https://", body)
        self.assertNotIn(b"http://", body)

    def test_21_no_remote_urls_in_static_assets(self):
        for f in (HERE / "static").iterdir():
            txt = f.read_text("utf-8")
            self.assertNotIn("https://", txt, f.name)
            self.assertNotIn("//cdn", txt, f.name)

    # ------------------------------------------------------------ 4. media endpoint
    def test_30_only_indexed_files_are_served(self):
        self.assertEqual(set(self.files), {"clip.mp4", "picture.png", "speech.m4a", "doc.pdf", "evil.html",
                                           "evil.svg", "note.txt"})   # junk dirs/files were skipped
        self.assertEqual(self.c.req("GET", "/media/999999")[0], 404)
        self.assertEqual(self.c.req("GET", "/media/0")[0], 404)

    def test_31_no_directory_traversal(self):
        secret = (HERE / "sift_shell" / "security.py").read_bytes()[:60]
        attempts = [
            "/media/../../../../etc/passwd", "/media/..%2f..%2f..%2f..%2fetc%2fpasswd",
            "/media/%2e%2e/%2e%2e/%2e%2e/etc/passwd", "/media/1/../../../etc/passwd", "/media//etc/passwd",
            "/media/%2Fetc%2Fpasswd", "/media/etc/passwd", "/media/1%00.png", "/media/-1", "/media/1e3",
            "/media/0x1", "/media/1;x", "/media/..", "/media/", "/media",
            "/static/../sift_shell/security.py", "/static/%2e%2e/sift_shell/security.py",
            "/static/..%2fsift_shell%2fsecurity.py", "/static/%2e%2e%2f%2e%2e%2frun_demo.py",
            "/static//etc/passwd", "/static/....//....//etc/passwd", "/static/%252e%252e/run_demo.py",
            "/static/..\\sift_shell\\security.py", "/..%2f..%2fetc/passwd", "//etc/passwd",
            "/static/index.html/../../run_demo.py",
        ]
        for a in attempts:
            st, h, body = self.c.req("GET", a)
            self.assertIn(st, (400, 403, 404, 405), a)
            self.assertNotIn(b"root:", body, a)
            self.assertNotIn(secret, body, a)
            self.assertNotIn(b"argparse", body, a)

    def test_32_symlink_swap_is_not_followed(self):
        # an indexed path later replaced by a symlink to something outside must not be served
        victim = SAMPLE / "sub" / "note.txt"
        fid = self.files["note.txt"]["id"]
        self.assertEqual(self.c.req("GET", f"/media/{fid}")[0], 200)
        backup = victim.read_bytes()
        victim.unlink()
        os.symlink("/etc/passwd", victim)
        try:
            st, _, body = self.c.req("GET", f"/media/{fid}")
            self.assertEqual(st, 404)
            self.assertNotIn(b"root:", body)
        finally:
            victim.unlink()
            victim.write_bytes(backup)

    def test_33_range_requests(self):
        path = SAMPLE / "clip.mp4"
        data = path.read_bytes()
        fid = self.files["clip.mp4"]["id"]
        url = f"/media/{fid}"
        st, h, body = self.c.req("GET", url)
        self.assertEqual((st, len(body)), (200, len(data)))
        self.assertEqual(h["accept-ranges"], "bytes")
        self.assertEqual(h["content-type"], "video/mp4")
        etag, lm = h["etag"], h["last-modified"]

        st, h, body = self.c.req("GET", url, headers={"Range": "bytes=0-99"})
        self.assertEqual(st, 206)
        self.assertEqual(h["content-range"], f"bytes 0-99/{len(data)}")
        self.assertEqual(body, data[:100])

        st, h, body = self.c.req("GET", url, headers={"Range": "bytes=1000-"})       # what <video> sends when seeking
        self.assertEqual((st, body), (206, data[1000:]))
        self.assertEqual(h["content-range"], f"bytes 1000-{len(data) - 1}/{len(data)}")

        st, h, body = self.c.req("GET", url, headers={"Range": "bytes=-500"})         # suffix (mp4 moov at end)
        self.assertEqual((st, body), (206, data[-500:]))

        st, h, body = self.c.req("GET", url, headers={"Range": f"bytes={len(data) - 10}-{len(data) + 999}"})
        self.assertEqual((st, body), (206, data[-10:]))                               # end clamped

        st, h, _ = self.c.req("GET", url, headers={"Range": f"bytes={len(data)}-"})
        self.assertEqual(st, 416)
        self.assertEqual(h["content-range"], f"bytes */{len(data)}")

        st, h, body = self.c.req("GET", url, headers={"Range": "bytes=0-9,20-29"})
        self.assertEqual(st, 206)
        self.assertTrue(h["content-type"].startswith("multipart/byteranges"))
        self.assertIn(data[20:30], body)

        st, _, body = self.c.req("GET", url, headers={"Range": "bytes=0-9", "If-Range": etag})
        self.assertEqual((st, len(body)), (206, 10))
        st, _, body = self.c.req("GET", url, headers={"Range": "bytes=0-9", "If-Range": '"stale"'})
        self.assertEqual((st, len(body)), (200, len(data)))                            # file changed -> whole file

        st, _, _ = self.c.req("GET", url, headers={"Range": "lines=0-9"})
        self.assertEqual(st, 400)
        st, h, body = self.c.req("HEAD", url)
        self.assertEqual((st, body, int(h["content-length"])), (200, b"", len(data)))

    def test_34_hostile_user_files_are_inert(self):
        st, h, body = self.c.req("GET", f"/media/{self.files['evil.html']['id']}")
        self.assertEqual(st, 200)
        self.assertEqual(h["content-type"], "application/octet-stream")   # never text/html
        self.assertIn("attachment", h["content-disposition"])
        self.assertTrue(h["content-security-policy"].startswith("sandbox;"))
        self.assertEqual(h["x-content-type-options"], "nosniff")
        st, h, _ = self.c.req("GET", f"/media/{self.files['evil.svg']['id']}")
        self.assertEqual(h["content-type"], "image/svg+xml")               # usable in <img>; inert if navigated:
        self.assertTrue(h["content-security-policy"].startswith("sandbox;"))
        self.assertEqual(h["cache-control"], "no-store")                   # keep user bytes out of WebKit's disk cache
        st, h, _ = self.c.req("GET", f"/media/{self.files['doc.pdf']['id']}")
        self.assertEqual(h["content-type"], "application/pdf")
        self.assertNotIn("sandbox", h["content-security-policy"])

    # ------------------------------------------------------------ 5. SSE
    def test_40_sse_stream(self):
        c = http.client.HTTPConnection("127.0.0.1", self.port, timeout=5)
        c.request("GET", "/api/events", headers={"Cookie": self.c.cookie, "Accept": "text/event-stream"})
        r = c.getresponse()
        self.assertEqual(r.status, 200)
        self.assertTrue(r.getheader("content-type").startswith("text/event-stream"))
        chunk = r.read1(4096) + r.read1(4096)
        self.assertIn(b"event: hello", chunk)
        c.close()

    # ------------------------------------------------------------ 6. on-disk + process hygiene
    def test_50_file_permissions(self):
        self.assertEqual(stat.S_IMODE(DATA.stat().st_mode), 0o700)
        seen = []
        for p in DATA.rglob("*"):
            mode = stat.S_IMODE(p.stat().st_mode)
            seen.append((p.name, oct(mode)))
            self.assertEqual(mode, 0o700 if p.is_dir() else 0o600, p)
        names = {n for n, _ in seen}
        self.assertIn("index.sqlite3", names)
        self.assertIn("index.sqlite3-wal", names)      # WAL sidecars inherit 0600
        self.assertIn("instance.lock", names)

    def test_51_listens_on_loopback_only(self):
        out = subprocess.run(["lsof", "-nP", "-iTCP", "-sTCP:LISTEN", "-a", "-p", str(self.proc.pid)],
                             capture_output=True, text=True).stdout
        listening = [l.split()[-2] for l in out.splitlines()[1:]]
        self.assertEqual(listening, [f"127.0.0.1:{self.port}"], out)
        # and the LAN address of this machine refuses the port
        lan = None
        try:
            s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
            s.connect(("192.0.2.1", 9))          # no packet is sent; just picks the outbound interface
            lan = s.getsockname()[0]
            s.close()
        except OSError:
            pass
        if lan and not lan.startswith("127."):
            with self.assertRaises(OSError):
                socket.create_connection((lan, self.port), timeout=1).close()
        with self.assertRaises(OSError):
            socket.create_connection(("::1", self.port), timeout=1).close()

    def test_52_secrets_not_in_argv(self):
        argv = subprocess.run(["ps", "-o", "command=", "-p", str(self.proc.pid)], capture_output=True, text=True).stdout
        for secret in (self.nonce, self.c.csrf, self.c.cookie.split("=", 1)[1]):
            self.assertNotIn(secret, argv)

    def test_60_single_instance(self):
        p2 = subprocess.run([PY, str(HERE / "run_demo.py"), "--no-window", "--data-dir", str(DATA)],
                            capture_output=True, text=True, timeout=20)
        self.assertEqual(p2.returncode, 3)
        self.assertIn("already running", p2.stderr)
        self.assertTrue(self.proc.poll() is None)

    # ------------------------------------------------------------ 7. last: shutdown + log hygiene
    def test_99_clean_shutdown_and_nothing_secret_logged(self):
        # hold an SSE stream and a half-read video open: they must not block quit
        sse = http.client.HTTPConnection("127.0.0.1", self.port, timeout=5)
        sse.request("GET", "/api/events", headers={"Cookie": self.c.cookie})
        sse.getresponse().read1(100)
        cookie_secret = self.c.cookie.split("=", 1)[1]
        t0 = time.perf_counter()
        self.proc.send_signal(signal.SIGTERM)
        rc = self.proc.wait(15)
        dt = time.perf_counter() - t0
        err = self.proc.stderr.read()
        sse.close()
        print(f"\n    shutdown with an open SSE stream: {dt * 1000:.0f} ms, exit code {rc}", file=sys.stderr)
        self.assertEqual(rc, 0)
        self.assertLess(dt, 5)
        self.assertIn("clean shutdown", err)
        self.assertIn("threads left: []", err)
        for secret in (self.nonce, self.c.csrf, cookie_secret):
            self.assertNotIn(secret, err)
        self.assertNotIn("?t=", err)
        self.assertNotIn(str(SAMPLE), err)                 # no indexed paths in the log
        wal = DATA / "index.sqlite3-wal"
        self.assertTrue(not wal.exists() or wal.stat().st_size == 0)   # checkpointed + closed
        # lock is free again
        p3, boot = start_server()
        self.assertNotEqual(boot["port"], 0)
        p3.send_signal(signal.SIGTERM)
        self.assertEqual(p3.wait(10), 0)
        p3.stdout.close()
        p3.stderr.close()


if __name__ == "__main__":
    unittest.main(verbosity=2)
