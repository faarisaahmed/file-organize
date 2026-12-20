"""SocketGuard, safe file opening and the ffmpeg wrapper (docs/SPEC.md §12, §6.6, §7.6; §14.1 P00)."""
from __future__ import annotations

import os
import socket
import threading
from unittest import mock

import pytest

from sift import ffmpeg, fsutil, net
from sift.errors import SiftError

HF = {"exact": ["huggingface.co"], "suffixes": [".hf.co", ".huggingface.co"]}


@pytest.fixture
def guard():
    events = []
    net.install(lambda host, purpose, allowed: events.append((host, purpose, allowed)))
    net.reset_counts()
    yield events
    net.uninstall()
    net.set_recorder(None)


def test_host_rule_exact_and_suffix():
    assert net.host_allowed("huggingface.co", HF)
    assert net.host_allowed("HuggingFace.co.", HF)
    assert net.host_allowed("cdn-lfs.hf.co", HF)
    assert net.host_allowed("cas-bridge.xethub.huggingface.co", HF)
    assert not net.host_allowed("hf.co", HF)                     # suffix needs a label before it
    assert not net.host_allowed("evilhf.co", HF)
    assert not net.host_allowed("huggingface.co.evil.com", HF)
    assert not net.host_allowed("", HF)


def test_loopback_is_always_allowed(guard):
    srv = socket.socket()
    srv.bind(("127.0.0.1", 0))
    srv.listen(1)
    port = srv.getsockname()[1]
    c = socket.create_connection(("127.0.0.1", port), timeout=2)
    c.close()
    srv.close()
    for h in ("localhost", "127.0.0.1", "::1", "[::1]", "127.1.2.3", None, b"127.0.0.1"):
        assert net._is_loopback_host(h), h
    for h in ("example.com", "10.0.0.1", "192.168.1.1", "::ffff:8.8.8.8"):
        assert not net._is_loopback_host(h), h
    assert net.blocked_count() == 0


def test_outbound_is_blocked_without_context(guard):
    with pytest.raises(net.NetworkBlocked):
        socket.getaddrinfo("example.com", 443)
    s = socket.socket()
    with pytest.raises(net.NetworkBlocked):
        s.connect(("93.184.216.34", 443))
    s.close()
    u = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    with pytest.raises(net.NetworkBlocked):
        u.sendto(b"x", ("8.8.8.8", 53))
    u.close()
    assert net.blocked_count() >= 3
    assert any(not allowed for _, _, allowed in guard)


def test_sendmsg_with_an_address_is_guarded(guard):
    u = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    with pytest.raises(net.NetworkBlocked):
        u.sendmsg([b"x"], [], 0, ("8.8.8.8", 53))
    assert ("8.8.8.8", "blocked", False) in guard
    srv = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)          # loopback with an address: allowed
    srv.bind(("127.0.0.1", 0))
    assert u.sendmsg([b"hi"], [], 0, srv.getsockname()) == 2
    assert srv.recv(16) == b"hi"
    u.connect(srv.getsockname())                                     # connected socket, no address: allowed
    assert u.sendmsg([b"ok"]) == 2
    assert srv.recv(16) == b"ok"
    u.close()
    srv.close()
    net.uninstall()
    assert socket.socket.sendmsg is not net._sendmsg                 # uninstall restores the original
    net.install()


def test_allow_network_is_per_thread_and_per_rule(guard):
    seen = {}

    def other_thread():
        try:
            socket.getaddrinfo("huggingface.co", 443)
            seen["other"] = "allowed"
        except net.NetworkBlocked:
            seen["other"] = "blocked"
        except OSError:
            seen["other"] = "allowed"

    fake = [(socket.AF_INET, socket.SOCK_STREAM, 6, "", ("192.0.2.10", 443))]
    with mock.patch.dict(net._orig, getaddrinfo=lambda *a, **k: fake):
        with net.allow_network("model:test", HF) as ctx:
            assert socket.getaddrinfo("cdn-lfs.hf.co", 443) == fake
            with pytest.raises(net.NetworkBlocked):
                socket.getaddrinfo("evil.example", 443)
            t = threading.Thread(target=other_thread)
            t.start()
            t.join()
        assert "cdn-lfs.hf.co" in ctx["hosts"]
    assert seen["other"] == "blocked"
    assert ("cdn-lfs.hf.co", "model:test", True) in guard


def test_install_is_idempotent(guard):
    net.install()
    net.install()
    assert net.installed()


# ------------------------------------------------------------------ fsutil
def test_open_regular_refuses_symlinks_and_specials(tmp_path):
    f = tmp_path / "a.txt"
    f.write_text("hello")
    fd = fsutil.open_regular(f)
    assert os.read(fd, 5) == b"hello"
    os.close(fd)
    link = tmp_path / "link"
    os.symlink(f, link)
    with pytest.raises(SiftError):
        fsutil.open_regular(link)
    with pytest.raises(SiftError):
        fsutil.open_regular(tmp_path)
    fifo = tmp_path / "fifo"
    os.mkfifo(fifo)
    with pytest.raises(SiftError):
        fsutil.open_regular(fifo)          # must not block on a FIFO
    with pytest.raises(SiftError):
        fsutil.open_regular(tmp_path / "missing")
    assert fsutil.read_head(f, 3) == b"hel"


def test_dataless_files_are_refused(tmp_path):
    f = tmp_path / "cloud.pdf"
    f.write_bytes(b"%PDF")
    real = os.fstat

    class St:
        def __init__(self, st):
            self._st = st
            self.st_flags = fsutil.SF_DATALESS

        def __getattr__(self, k):
            return getattr(self._st, k)

    with mock.patch("os.fstat", lambda fd: St(real(fd))), mock.patch("os.lstat", lambda p, **k: St(os.stat(p, follow_symlinks=False))):
        with pytest.raises(SiftError) as ei:
            fsutil.open_regular(f)
        assert ei.value.code == "E_DATALESS"
        with pytest.raises(SiftError):
            fsutil.lstat_ok(f)


# ------------------------------------------------------------------ ffmpeg
def test_ffmpeg_always_injects_whitelist(tmp_path):
    f = tmp_path / "in.wav"
    f.write_bytes(b"RIFF")
    cmd = ffmpeg.command_preview(["-f", "wav", "pipe:1"], input_path=str(f))
    i = cmd.index("-i")
    assert "-nostdin" in cmd
    assert cmd[cmd.index("-protocol_whitelist") + 1] == "file,pipe"
    assert cmd.index("-protocol_whitelist") < i and cmd[i + 1] == str(f)
    cc = ffmpeg.command_preview([], input_path=str(f), concat=True)
    assert cc[cc.index("-safe") + 1] == "1"


def test_ffmpeg_rejects_urls_and_drefs(tmp_path):
    f = tmp_path / "in.wav"
    f.write_bytes(b"RIFF")
    with pytest.raises(ValueError):
        ffmpeg._check_args(["-i", "http://example.com/x"])
    with pytest.raises(ValueError):
        ffmpeg._check_args(["-enable_drefs", "1"])
    with pytest.raises(ValueError):
        ffmpeg._check_input("relative.wav")
    link = tmp_path / "l.wav"
    os.symlink(f, link)
    with pytest.raises(SiftError):
        ffmpeg._check_input(str(link))


@pytest.mark.skipif(ffmpeg.find() is None, reason="ffmpeg not installed")
def test_ffmpeg_run_and_probe(tmp_path, data_dir):
    import subprocess
    exe = ffmpeg.find()[0]
    wav = tmp_path / "tone.wav"
    subprocess.run([exe, "-nostdin", "-loglevel", "error", "-f", "lavfi", "-i", "sine=duration=1", str(wav)], check=True)
    info = ffmpeg.probe(str(wav))
    assert info["streams"][0]["codec_type"] == "audio"
    cp = ffmpeg.run(["-f", "s16le", "-ac", "1", "-ar", "16000", "pipe:1"], input_path=str(wav), timeout=30)
    assert cp.returncode == 0 and len(cp.stdout) > 16000
    hls = tmp_path / "net.mp4"
    hls.write_text("#EXTM3U\n#EXTINF:10,\nhttp://127.0.0.1:9/seg.ts\n#EXT-X-ENDLIST\n")
    cp = ffmpeg.run(["-f", "null", "-"], input_path=str(hls), timeout=30)
    assert cp.returncode != 0                      # the whitelist refuses the http segment
