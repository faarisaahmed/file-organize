"""G1 (docs/SPEC.md §14.1 P03, §13): files that reference remote resources never cause a network request.

tools/make_fixtures.write_net_fixtures(dir, port) writes net/clip.mp4 (an HLS playlist), net/list.ffconcat,
net/remote.svg and net/remote.pptx, all pointing at a local listener. meta, text and render (every variant that
applies, plus the same files forced through the video / image / Quick Look paths) must cause zero listener hits.
"""
from __future__ import annotations

import socket
import threading
import time

import make_fixtures
import pytest

from formats_helpers import file_row, run_stages
from sift import ffmpeg
from sift.formats import media_meta, render


class Listener:
    def __init__(self):
        self.sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        self.sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        self.sock.bind(("127.0.0.1", 0))
        self.sock.listen(16)
        self.sock.settimeout(0.2)
        self.port = self.sock.getsockname()[1]
        self.hits: list[bytes] = []
        self._stop = False
        self.t = threading.Thread(target=self._run, daemon=True)
        self.t.start()

    def _run(self):
        while not self._stop:
            try:
                conn, _ = self.sock.accept()
            except (socket.timeout, OSError):
                continue
            try:
                conn.settimeout(1)
                self.hits.append(conn.recv(4096) or b"<connect>")
                conn.sendall(b"HTTP/1.0 404 Not Found\r\nContent-Length: 0\r\n\r\n")
            except OSError:
                self.hits.append(b"<connect>")
            finally:
                conn.close()

    def close(self):
        self._stop = True
        self.t.join(2)
        self.sock.close()


@pytest.fixture
def net(tmp_path):
    lst = Listener()
    d = tmp_path / "net"
    rels = make_fixtures.write_net_fixtures(d, lst.port)
    base = f"http://127.0.0.1:{lst.port}"
    (d / "remote.html").write_text(f'<html><head><title>Remote</title><link rel="stylesheet" href="{base}/s.css">'
                                   f'<script src="{base}/a.js"></script></head><body><img src="{base}/i.png">'
                                   f'<iframe src="{base}/f.html"></iframe>remote page</body></html>')
    (d / "remote.eml").write_text(f"From: a@example.com\nSubject: remote\nMIME-Version: 1.0\nContent-Type: text/html\n\n"
                                  f'<html><body><img src="{base}/pixel.gif">hello</body></html>\n')
    (d / "remote.m3u8").write_text((d / "clip.mp4").read_text())
    yield d, lst, [r.split("/", 1)[1] for r in rels] + ["remote.html", "remote.eml", "remote.m3u8"]
    lst.close()


def _check_listener_works(lst):
    """The listener itself answers (so zero hits means nothing tried)."""
    s = socket.create_connection(("127.0.0.1", lst.port), timeout=2)
    s.sendall(b"GET /probe HTTP/1.0\r\n\r\n")
    s.recv(100)
    s.close()
    deadline = time.time() + 2
    while not lst.hits and time.time() < deadline:
        time.sleep(0.05)
    assert lst.hits
    lst.hits.clear()


def test_no_fetch(net):
    d, lst, names = net
    _check_listener_works(lst)
    for name in names:
        p = d / name
        m, t, kind = run_stages(p)
        row = file_row(p, kind=kind)
        for variant in ("s96", "s256", "s1024", "f1000", "p1w800"):
            try:
                render.render(str(p), row, variant)
            except Exception:
                pass
        # the same bytes forced through every renderer, as if detection had believed the extension
        for forced in ("video", "image", "presentation", "document", "pdf", "audio"):
            try:
                render.thumbnail(str(p), forced, p.suffix[1:], None, 256)
            except Exception:
                pass
    if ffmpeg.find() is not None:
        for name in ("clip.mp4", "list.ffconcat", "remote.m3u8"):
            p = str(d / name)
            for fn in (lambda: media_meta.video_meta(p, timeout=10),
                       lambda: render.video_frame(p, 1.0, 256, timeout=10),
                       lambda: media_meta.embedded_subtitles(p, {"subtitle_streams": [{"index": 0, "text": True}]}, 10)):
                try:
                    fn()
                except Exception:
                    pass
    time.sleep(0.5)
    assert lst.hits == [], lst.hits


def test_office_external_refs_skip_quicklook(net):
    d, _lst, _ = net
    assert render.office_has_external_refs(str(d / "remote.pptx"))


def test_svg_sanitized(net):
    d, _lst, _ = net
    clean = render.sanitize_svg((d / "remote.svg").read_text())
    assert "127.0.0.1" not in clean and "@import" not in clean
    assert "remote svg" in clean
