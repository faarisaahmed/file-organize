"""R15 sandbox lane test (§7.3, risk R1/R15): every lane is started through the exact wrapper
(`sandbox_exec.py` -> `sandbox-exec -f sandbox.sb python`), the lane's real work runs inside it (Vision OCR,
ffmpeg with -hwaccel videotoolbox, textutil, bsdtar, hdiutil, QLThumbnailGenerator, whisper), and a TCP connect to
1.1.1.1:443 fails with EPERM. The connect goes through the raw `_socket` type, past sift.net's SocketGuard, so it
is refused by the kernel sandbox before any packet leaves the Mac.
Checks whose tool is missing on this machine are skipped (ffmpeg, pywhispercpp, a whisper model)."""
from __future__ import annotations

import os
import shutil
import subprocess
import sys
import tarfile

import pytest

from sift.pipeline import sandbox_exec
from sift.pipeline import workers as W
from pl_helpers import pstate, lib  # noqa: F401 (fixtures)

pytestmark = pytest.mark.skipif(sys.platform != "darwin" or not sandbox_exec.available(),
                                reason="sandbox-exec is macOS only")


@pytest.fixture
def lane(data_dir, tmp_path):
    made = []

    def make(name):
        w = W.LaneWorker(name, sandbox=True, tmp_root=str(tmp_path))
        made.append(w)
        return w
    yield make
    for w in made:
        w.kill()


def ok(res):
    assert res[0] == "ok", res
    return res[1]


def test_profile_is_network_deny_only():
    text = open(sandbox_exec.PROFILE).read()
    body = [ln.strip() for ln in text.splitlines() if ln.strip() and not ln.strip().startswith(";")]
    assert body == ["(version 1)", "(allow default)", "(deny network*)"]
    assert os.access(sandbox_exec.WRAPPER, os.X_OK)


@pytest.mark.parametrize("name", ["io", "vision", "speech", "video", "render"])
def test_every_lane_is_sandboxed_and_offline(lane, name):
    w = lane(name)
    # Kernel level: the raw `_socket` connect bypasses sift.net's SocketGuard (installed in the child by now, see
    # the second value), so only the sandbox profile can make it fail with EPERM.
    assert tuple(ok(w.call("pipeline_fakes:tcp_external_raw", "1.1.1.1", 443, timeout=20))) == ("EPERM", True)
    assert ok(w.call("pipeline_fakes:tcp_external", "1.1.1.1", 443, timeout=20)) == "EPERM"
    assert ok(w.call("pipeline_fakes:net_state")) == "blocked"       # loopback: SocketGuard would allow it
    assert w.sandboxed is True
    # the child really is the sandboxed python, started through the wrapper
    assert ok(w.call("pipeline_fakes:getpid")) == w.pid


def test_unsandboxed_control_can_reach_the_socket_layer(data_dir):
    w = W.LaneWorker("io", sandbox=False)
    try:
        assert ok(w.call("pipeline_fakes:net_state")) == "open"      # loopback refused, not EPERM
        # the raw probe really bypasses SocketGuard: outside the sandbox it is not refused with EPERM even though
        # the guard is installed. (192.0.2.1 is TEST-NET-1, reserved for documentation: no third party is reached.)
        outcome, guarded = ok(w.call("pipeline_fakes:tcp_external_raw", "192.0.2.1", 443, 1.0, timeout=20))
        assert guarded is True and outcome != "EPERM"
        assert ok(w.call("pipeline_fakes:tcp_external", "192.0.2.1", 443)) == "EPERM"   # SocketGuard alone
    finally:
        w.kill()


def test_auto_probe_keeps_lanes_sandboxed(data_dir):
    W.reset_decisions()
    w = W.LaneWorker("io", sandbox=None)
    try:
        w.ensure()
        assert W.sandbox_decisions().get("io") == "on" and w.sandboxed is True
    finally:
        w.kill()
        W.reset_decisions()


def _text_png(path, text="SIFT SANDBOX 42"):
    from PIL import Image, ImageDraw, ImageFont
    im = Image.new("RGB", (900, 160), "white")
    d = ImageDraw.Draw(im)
    try:
        font = ImageFont.load_default(size=72)
    except TypeError:
        font = ImageFont.load_default()
    d.text((20, 30), text, fill="black", font=font)
    im.save(path)
    return str(path)


def test_vision_ocr_in_sandbox(lane, tmp_path):
    pytest.importorskip("Vision")
    png = _text_png(tmp_path / "words.png")
    lines = ok(lane("vision").call("pipeline_fakes:vision_ocr", png, timeout=60))
    assert "SANDBOX" in " ".join(lines).upper()
    assert ok(lane("vision").call("pipeline_fakes:vision_labels", png, timeout=60)) >= 0


def test_io_tools_in_sandbox(lane, tmp_path):
    w = lane("io")
    src = tmp_path / "note.txt"
    src.write_text("hello from textutil")
    out = tmp_path / "note.html"
    assert ok(w.call("pipeline_fakes:run_tool", ["/usr/bin/textutil", "-convert", "html", "-output", str(out),
                                                 str(src)], timeout=60)) == 0
    assert "hello from textutil" in out.read_text()
    tar = tmp_path / "a.tar"
    with tarfile.open(tar, "w") as t:
        t.add(src, arcname="note.txt")
    assert ok(w.call("pipeline_fakes:run_tool", ["/usr/bin/bsdtar", "-tf", str(tar)], timeout=60)) == 0
    if not os.path.exists("/usr/bin/hdiutil"):
        pytest.skip("no hdiutil")
    folder = tmp_path / "dmgsrc"
    folder.mkdir()
    (folder / "inside.txt").write_text("x")
    dmg = tmp_path / "t.dmg"
    made = subprocess.run(["/usr/bin/hdiutil", "create", "-quiet", "-srcfolder", str(folder), "-format", "UDZO",
                           str(dmg)], capture_output=True, timeout=120)
    if made.returncode != 0:
        pytest.skip("hdiutil create unavailable here")
    assert ok(w.call("pipeline_fakes:run_tool", ["/usr/bin/hdiutil", "imageinfo", str(dmg)], timeout=120)) == 0


def test_ffmpeg_videotoolbox_in_sandbox(lane, tmp_path):
    from sift import ffmpeg
    found = ffmpeg.find(refresh=True)
    if not found:
        pytest.skip("ffmpeg not installed")
    vid = tmp_path / "clip.mp4"
    made = subprocess.run([found[0], "-hide_banner", "-loglevel", "error", "-f", "lavfi", "-i",
                           "testsrc=duration=1:size=320x240:rate=10", "-pix_fmt", "yuv420p", str(vid)],
                          capture_output=True, timeout=120)
    if made.returncode != 0:
        pytest.skip("could not make a test clip")
    out = tmp_path / "frame.png"
    assert ok(lane("video").call("pipeline_fakes:ffmpeg_videotoolbox", str(vid), str(out), timeout=120)) == 0
    assert out.exists() and out.stat().st_size > 0


def test_quicklook_thumbnail_in_sandbox(lane, tmp_path):
    pytest.importorskip("QuickLookThumbnailing")
    png = _text_png(tmp_path / "thumbme.png")
    assert ok(lane("render").call("pipeline_fakes:ql_thumbnail", png, 128, timeout=90)) is True


def test_whisper_in_sandbox(lane, tmp_path):
    pytest.importorskip("pywhispercpp")
    w = lane("speech")
    info = ok(w.call("pipeline_fakes:whisper_system_info", timeout=60))
    assert isinstance(info, str)
    model = os.environ.get("SIFT_TEST_WHISPER_MODEL")
    if not model or not os.path.exists(model):
        pytest.skip("set SIFT_TEST_WHISPER_MODEL to a ggml model to run a transcription")
    say = shutil.which("say")
    wav = tmp_path / "speech.wav"
    if not say:
        pytest.skip("no say")
    aiff = tmp_path / "speech.aiff"
    subprocess.run([say, "-o", str(aiff), "hello from the sandbox"], check=True, timeout=60)
    subprocess.run(["/usr/bin/afconvert", "-f", "WAVE", "-d", "LEI16@16000", "-c", "1", str(aiff), str(wav)],
                   check=True, timeout=60)
    text = ok(w.call("pipeline_fakes:whisper_transcribe", model, str(wav), timeout=300))
    assert "sandbox" in text.lower()


def test_scheduler_runs_isolated_stages_in_the_sandbox(pstate, lib):
    import pipeline_fakes as F
    from pl_helpers import add_and_scan, drain, make_pipeline, q1, write
    W.reset_decisions()
    write(lib / "a.txt", "a")
    sched, roots = make_pipeline(pstate, {"meta": F.ISOLATED_ECHO}, sandbox=None)
    add_and_scan(roots, lib)
    drain(sched)
    meta = q1(pstate, "SELECT meta FROM doc_text")["meta"]
    assert meta.endswith("net blocked")
    assert int(meta.split()[1]) != os.getpid()
    assert sched.sandbox_status()["io"] == "on"
    sched.stop()
    W.reset_decisions()
