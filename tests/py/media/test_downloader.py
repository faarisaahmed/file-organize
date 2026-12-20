"""Model downloader (sift.media.downloader; docs/SPEC.md §6.10.5, §12 G5, §14.1 P04): resume, size + hash
verification, HF suffix host rule, > 3 redirects refused, cancel. The fake-connection tests never touch the
network; `test_live_*` (marker `live`, opt-in) fetches the real pinned model."""
from __future__ import annotations

import hashlib
import http.server
import json
import os
import threading
from pathlib import Path

import pytest

from sift import net
from sift.errors import SiftError
from sift.media import downloader as D

HF_RULE = {"exact": ["huggingface.co"], "suffixes": [".hf.co", ".huggingface.co"], "maxRedirects": 3, "https": True}
URL = "https://huggingface.co/ggerganov/whisper.cpp/resolve/abc/ggml-base.bin"
BODY = bytes(range(256)) * 4096                     # 1 MiB
SHA = hashlib.sha256(BODY).hexdigest()


class FakeResp:
    def __init__(self, status, headers=None, body=b""):
        self.status = status
        self._headers = {k.lower(): v for k, v in (headers or {}).items()}
        self._body = body
        self._pos = 0

    def getheader(self, k, default=None):
        return self._headers.get(k.lower(), default)

    def read(self, n=-1):
        if n is None or n < 0:
            n = len(self._body) - self._pos
        out = self._body[self._pos:self._pos + n]
        self._pos += len(out)
        return out


class FakeNet:
    """Routes (host, path) -> handler(headers) -> FakeResp, and records every request."""

    def __init__(self, routes):
        self.routes = routes
        self.requests = []

    def connect(self, p, timeout):
        net_ = self

        class Conn:
            def request(self, method, path, headers=None):
                self._key = (p.scheme, p.hostname, path.split("?")[0])
                self._headers = dict(headers or {})
                net_.requests.append((p.scheme, p.hostname, path, dict(headers or {})))

            def getresponse(self):
                h = net_.routes.get(self._key)
                if h is None:
                    return FakeResp(404)
                return h(self._headers)

            def close(self):
                pass
        return Conn()


def serve(body):
    def h(headers):
        rng = headers.get("Range")
        if rng:
            start = int(rng.split("=")[1].rstrip("-"))
            return FakeResp(206, {"Content-Range": f"bytes {start}-{len(body) - 1}/{len(body)}"}, body[start:])
        return FakeResp(200, {"Content-Length": str(len(body))}, body)
    return h


def redirect(to):
    return lambda headers: FakeResp(302, {"Location": to})


def test_redirect_to_hf_cdn_is_followed(tmp_path):
    cdn = "https://us.aws.cdn.hf.co/xet-bridge-us/abc"
    fn = FakeNet({("https", "huggingface.co", "/ggerganov/whisper.cpp/resolve/abc/ggml-base.bin"): redirect(cdn),
                  ("https", "us.aws.cdn.hf.co", "/xet-bridge-us/abc"): serve(BODY)})
    final = D.download_file(URL, tmp_path / "ggml-base.bin", expected_bytes=len(BODY), sha256=SHA, rule=HF_RULE,
                            connect=fn.connect)
    assert final.read_bytes() == BODY
    assert not D.part_path(final).exists()
    assert oct(final.stat().st_mode & 0o777) == "0o600"
    hosts = [r[1] for r in fn.requests]
    assert hosts == ["huggingface.co", "us.aws.cdn.hf.co"]
    for *_, headers in fn.requests:
        assert headers["User-Agent"] == "sift-model-downloader"
        assert not any(k.lower() in ("cookie", "authorization") for k in headers)


@pytest.mark.parametrize("target", ["https://evil.example.com/x", "https://hf.co.evil.com/x", "http://us.aws.cdn.hf.co/x",
                                    "https://user:pw@us.aws.cdn.hf.co/x", "https://us.aws.cdn.hf.co:8443/x",
                                    "https://huggingface.co/other/path"])
def test_redirect_outside_the_rule_is_refused(tmp_path, target):
    fn = FakeNet({("https", "huggingface.co", "/ggerganov/whisper.cpp/resolve/abc/ggml-base.bin"): redirect(target)})
    with pytest.raises(SiftError) as ei:
        D.download_file(URL, tmp_path / "m.bin", expected_bytes=len(BODY), sha256=SHA, rule=HF_RULE, connect=fn.connect)
    assert ei.value.code == "E_DOWNLOAD"
    assert len(fn.requests) == 1                        # the refused host was never contacted


def test_first_request_must_go_to_an_exact_host(tmp_path):
    with pytest.raises(SiftError) as ei:
        D.download_file("https://cdn.hf.co/file", tmp_path / "m.bin", expected_bytes=1, sha256=SHA, rule=HF_RULE,
                        connect=FakeNet({}).connect)
    assert ei.value.code == "E_DOWNLOAD"


def test_more_than_three_redirects_refused(tmp_path):
    hops = ["https://a.hf.co/1", "https://b.hf.co/2", "https://c.hf.co/3", "https://d.hf.co/4"]
    routes = {("https", "huggingface.co", "/ggerganov/whisper.cpp/resolve/abc/ggml-base.bin"): redirect(hops[0])}
    for i, h in enumerate(hops):
        host = h.split("/")[2]
        nxt = hops[i + 1] if i + 1 < len(hops) else None
        routes[("https", host, "/" + h.split("/", 3)[3])] = redirect(nxt) if nxt else serve(BODY)
    fn = FakeNet(routes)
    with pytest.raises(SiftError, match="too many redirects"):
        D.download_file(URL, tmp_path / "m.bin", expected_bytes=len(BODY), sha256=SHA, rule=HF_RULE, connect=fn.connect)
    assert len(fn.requests) == 4                        # the 4th redirect target is never requested
    # exactly three hops are fine
    routes[("https", "c.hf.co", "/3")] = serve(BODY)
    final = D.download_file(URL, tmp_path / "m.bin", expected_bytes=len(BODY), sha256=SHA, rule=HF_RULE,
                            connect=FakeNet(routes).connect)
    assert final.read_bytes() == BODY


def test_resume_sends_range_and_appends(tmp_path):
    final = tmp_path / "m.bin"
    D.part_path(final).write_bytes(BODY[:300_000])
    fn = FakeNet({("https", "huggingface.co", "/ggerganov/whisper.cpp/resolve/abc/ggml-base.bin"): serve(BODY)})
    D.download_file(URL, final, expected_bytes=len(BODY), sha256=SHA, rule=HF_RULE, connect=fn.connect)
    assert fn.requests[0][3]["Range"] == "bytes=300000-"
    assert final.read_bytes() == BODY


def test_server_ignoring_range_restarts(tmp_path):
    final = tmp_path / "m.bin"
    D.part_path(final).write_bytes(b"x" * 1000)
    fn = FakeNet({("https", "huggingface.co", "/ggerganov/whisper.cpp/resolve/abc/ggml-base.bin"):
                  lambda h: FakeResp(200, {}, BODY)})
    D.download_file(URL, final, expected_bytes=len(BODY), sha256=SHA, rule=HF_RULE, connect=fn.connect)
    assert final.read_bytes() == BODY


def test_hash_mismatch_deletes(tmp_path):
    bad = bytearray(BODY)
    bad[12345] ^= 0xFF
    fn = FakeNet({("https", "huggingface.co", "/ggerganov/whisper.cpp/resolve/abc/ggml-base.bin"): serve(bytes(bad))})
    final = tmp_path / "m.bin"
    with pytest.raises(SiftError) as ei:
        D.download_file(URL, final, expected_bytes=len(BODY), sha256=SHA, rule=HF_RULE, connect=fn.connect)
    assert ei.value.code == "E_HASH_MISMATCH"
    assert not final.exists() and not D.part_path(final).exists()


def test_size_mismatch_deletes(tmp_path):
    final = tmp_path / "m.bin"
    short = FakeNet({("https", "huggingface.co", "/ggerganov/whisper.cpp/resolve/abc/ggml-base.bin"): serve(BODY[:-10])})
    with pytest.raises(SiftError) as ei:
        D.download_file(URL, final, expected_bytes=len(BODY), sha256=SHA, rule=HF_RULE, connect=short.connect)
    assert ei.value.code == "E_HASH_MISMATCH" and not D.part_path(final).exists()
    long = FakeNet({("https", "huggingface.co", "/ggerganov/whisper.cpp/resolve/abc/ggml-base.bin"): serve(BODY + b"!" * 10)})
    with pytest.raises(SiftError) as ei:
        D.download_file(URL, final, expected_bytes=len(BODY), sha256=SHA, rule=HF_RULE, connect=long.connect)
    assert ei.value.code == "E_HASH_MISMATCH" and not D.part_path(final).exists()


def test_cancel_keeps_part_for_resume(tmp_path):
    final = tmp_path / "m.bin"
    fn = FakeNet({("https", "huggingface.co", "/ggerganov/whisper.cpp/resolve/abc/ggml-base.bin"): serve(BODY)})
    seen = []

    def cancelled():
        return len(seen) >= 2

    with pytest.raises(SiftError) as ei:
        D.download_file(URL, final, expected_bytes=len(BODY), sha256=SHA, rule=HF_RULE, connect=fn.connect,
                        on_progress=lambda have, tot: seen.append(have), cancelled=cancelled)
    assert ei.value.code == "E_CANCELLED"
    part = D.part_path(final)
    assert part.exists() and 0 < part.stat().st_size < len(BODY)
    D.download_file(URL, final, expected_bytes=len(BODY), sha256=SHA, rule=HF_RULE, connect=fn.connect)
    assert final.read_bytes() == BODY


def test_http_errors_and_network_failures(tmp_path):
    fn = FakeNet({("https", "huggingface.co", "/ggerganov/whisper.cpp/resolve/abc/ggml-base.bin"):
                  lambda h: FakeResp(503)})
    with pytest.raises(SiftError) as ei:
        D.download_file(URL, tmp_path / "m.bin", expected_bytes=10, sha256=SHA, rule=HF_RULE, connect=fn.connect)
    assert ei.value.code == "E_DOWNLOAD" and ei.value.details["status"] == 503

    def boom(p, timeout):
        raise ConnectionResetError("reset")
    with pytest.raises(SiftError) as ei:
        D.download_file(URL, tmp_path / "m.bin", expected_bytes=10, sha256=SHA, rule=HF_RULE, connect=boom)
    assert ei.value.code == "E_DOWNLOAD" and ei.value.details["received"] == 0


def test_no_space(tmp_path, monkeypatch):
    import shutil as sh
    monkeypatch.setattr(sh, "disk_usage", lambda p: type("U", (), {"free": 10})())
    with pytest.raises(SiftError) as ei:
        D.download_file(URL, tmp_path / "m.bin", expected_bytes=len(BODY), sha256=SHA, rule=HF_RULE,
                        connect=FakeNet({}).connect)
    assert ei.value.code == "E_NO_SPACE"


def test_check_url_rules():
    D.check_url("https://huggingface.co/x", HF_RULE, first=True)
    D.check_url("https://us.aws.cdn.hf.co/x", HF_RULE, first=False)
    D.check_url("https://cdn-lfs.huggingface.co/x", HF_RULE, first=False)
    # §6.10.5: redirect targets must END in a suffix; the exact host is only for the first request
    for bad, first in (("https://hf.co/x", False), ("https://xhf.co/x", False), ("http://huggingface.co/x", True),
                       ("ftp://huggingface.co/x", True), ("https://us.aws.cdn.hf.co/x", True),
                       ("https://huggingface.co/x", False), ("https://HuggingFace.co./x", False)):
        with pytest.raises(SiftError):
            D.check_url(bad, HF_RULE, first=first)


def test_socketguard_blocks_other_hosts_inside_allow_network():
    """Defence in depth: inside allow_network only the rule's hosts resolve (SocketGuard, §12 G1)."""
    was = net.installed()
    net.install()
    try:
        import socket
        with net.allow_network("model download", HF_RULE):
            with pytest.raises(net.NetworkBlocked):
                socket.getaddrinfo("example.com", 443)
    finally:
        if not was:
            net.uninstall()


# ------------------------------------------------------------------------------------- real local HTTP server
class _Handler(http.server.BaseHTTPRequestHandler):
    body = BODY
    log: list = []

    def log_message(self, *a):
        pass

    def do_GET(self):
        _Handler.log.append((self.path, dict(self.headers)))
        if self.path == "/redirect":
            self.send_response(302)
            self.send_header("Location", "/file")
            self.end_headers()
            return
        rng = self.headers.get("Range")
        start = int(rng.split("=")[1].rstrip("-")) if rng else 0
        data = self.body[start:]
        self.send_response(206 if rng else 200)
        if rng:
            self.send_header("Content-Range", f"bytes {start}-{len(self.body) - 1}/{len(self.body)}")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)


def test_end_to_end_against_a_local_server(tmp_path):
    srv = http.server.ThreadingHTTPServer(("127.0.0.1", 0), _Handler)
    port = srv.server_address[1]
    th = threading.Thread(target=srv.serve_forever, daemon=True)
    th.start()
    try:
        # redirect targets must end in a suffix (the exact host is only for the first hop): ".0.0.1" lets the
        # local server's own /redirect -> /file hop through
        rule = {"exact": ["127.0.0.1"], "suffixes": [".0.0.1"], "maxRedirects": 3, "https": False, "ports": [port]}
        final = tmp_path / "m.bin"
        D.part_path(final).write_bytes(BODY[:4096])
        _Handler.log.clear()
        got = D.download_file(f"http://127.0.0.1:{port}/redirect", final, expected_bytes=len(BODY), sha256=SHA,
                              rule=rule)
        assert got.read_bytes() == BODY
        assert [p for p, _ in _Handler.log] == ["/redirect", "/file"]
        assert _Handler.log[1][1].get("Range") == "bytes=4096-"
        # the HTTPS-only rule refuses the same plain-HTTP URL
        with pytest.raises(SiftError):
            D.download_file(f"http://127.0.0.1:{port}/file", tmp_path / "n.bin", expected_bytes=len(BODY), sha256=SHA,
                            rule={**rule, "https": True})
    finally:
        srv.shutdown()
        srv.server_close()


# ------------------------------------------------------------------------------------- live (opt-in)
@pytest.mark.live
def test_live_pinned_whisper_download(tmp_path):
    """The real pinned download (148 MB) through SocketGuard, every host recorded and inside the HF rule. Leaves a
    copy in tests/_generated/models/ (gitignored) for the speech tests."""
    import shutil
    from sift import paths
    gen = Path(__file__).resolve().parents[2] / "_generated" / "models"
    doc = json.loads((paths.shared_dir() / "models-mac.json").read_text())
    spec = next(m for m in doc["models"] if m["id"] == "whisper-base")
    f = spec["files"][0]
    hosts = []
    was = net.installed()
    net.install()
    net.set_recorder(lambda h, p, a: hosts.append((h, p, a)))
    try:
        got = D.download_file(f["url"], tmp_path / f["name"], expected_bytes=f["bytes"], sha256=f["sha256"],
                              rule=doc["allowedHosts"])
    finally:
        net.set_recorder(None)
        if not was:
            net.uninstall()
    assert got.stat().st_size == f["bytes"]
    assert hosts and hosts[0][0] == "huggingface.co"
    assert all(a and p == "model download" and (h == "huggingface.co" or h.endswith((".hf.co", ".huggingface.co")))
               for h, p, a in hosts)
    dest = gen / spec["id"] / f["name"]
    if not dest.is_file():
        dest.parent.mkdir(parents=True, exist_ok=True)
        shutil.move(str(got), dest)
    _ = os
