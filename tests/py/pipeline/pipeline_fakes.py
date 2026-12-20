"""Fakes for the P02 pipeline tests (importable by spawned worker children: this directory is on sys.path under
pytest, and spawn passes sys.path to the child)."""
from __future__ import annotations

import os
import socket
import time

from sift.stages.base import FileRow, Stage, StageResult

CALLS: list[tuple[str, int]] = []      # in-process stages record (stage, file_id)


class FakeMeta(Stage):
    name = "meta"
    lane = "io"
    priority = 1
    isolated = False

    def applies(self, f: FileRow) -> bool:
        return True

    def run(self, f, ctx, args):
        CALLS.append(("meta", f.id))
        return StageResult(files={"mime": "text/plain"}, producer="fake-meta")


class FakeText(Stage):
    name = "text"
    lane = "io"
    priority = 1
    requires = ("meta",)
    isolated = False
    texts: dict = {}

    def applies(self, f: FileRow) -> bool:
        return f.kind in ("text", "document", "pdf", "code")

    def run(self, f, ctx, args):
        CALLS.append(("text", f.id))
        from sift import fsutil
        fd = fsutil.open_regular(f.abspath)
        try:
            data = os.read(fd, 1 << 16).decode("utf-8", "replace")
        finally:
            os.close(fd)
        res = StageResult(doc={"content": data}, producer="fake-text")
        if "SCANNED" in data:
            res.enqueue = {"ocr": 2}
            res.enqueue_args = {"ocr": {"pages": [3, 4, 9]}}
        return res


class FakeOcr(Stage):
    name = "ocr"
    lane = "vision"
    priority = 4
    requires = ("meta",)
    isolated = False

    def applies(self, f: FileRow) -> bool:
        return f.kind == "image"

    def priority_for(self, f: FileRow) -> int:
        return 2 if (f.name or "").lower().startswith("screenshot") else 4

    def run(self, f, ctx, args):
        CALLS.append(("ocr", f.id))
        return StageResult(doc={"ocr": "hello from ocr"}, producer="fake-ocr")


class FakeSpeech(Stage):
    name = "speech"
    lane = "speech"
    priority = 5
    requires = ("meta",)
    needs_model = "whisper-base"
    isolated = False

    def applies(self, f: FileRow) -> bool:
        return f.kind == "audio"

    def timeout(self, f: FileRow) -> float:
        from sift.stages.base import media_timeout
        return media_timeout(f.duration, 1.0)

    def run(self, f, ctx, args):
        CALLS.append(("speech", f.id))
        return StageResult(doc={"transcript": "spoken words"}, producer="fake-whisper")


class FakeVideo(Stage):
    name = "video"
    lane = "video"
    priority = 6
    requires = ("meta",)
    needs_ffmpeg = True
    isolated = False

    def applies(self, f: FileRow) -> bool:
        return f.kind == "video"

    def run(self, f, ctx, args):
        CALLS.append(("video", f.id))
        return StageResult(doc={"ocr": "frame text"}, producer="fake-video")


class FlakyStage(Stage):
    """Fails with a retryable error (used for backoff / poison tests)."""
    name = "meta"
    lane = "io"
    priority = 1
    isolated = False

    def applies(self, f):
        return True

    def run(self, f, ctx, args):
        CALLS.append(("flaky", f.id))
        return StageResult(error={"code": "E_CORRUPT", "message": "boom", "retry": True})


class IsolatedEcho(Stage):
    """Runs in the lane worker process: returns its pid and whether the network is blocked there."""
    name = "meta"
    lane = "io"
    priority = 1
    isolated = True
    ref = "pipeline_fakes:ISOLATED_ECHO"

    def applies(self, f):
        return True

    def timeout(self, f):
        return 20.0

    def run(self, f, ctx, args):
        return StageResult(doc={"meta": f"pid {os.getpid()} net {net_state()}"}, producer="echo")


class IsolatedSlow(Stage):
    name = "meta"
    lane = "io"
    priority = 1
    isolated = True
    ref = "pipeline_fakes:ISOLATED_SLOW"

    def applies(self, f):
        return True

    def timeout(self, f):
        return 1.0

    def run(self, f, ctx, args):
        if "hang" in f.name:
            while True:
                time.sleep(0.1)
        return StageResult(producer="slow-ok")


class IsolatedCrash(Stage):
    name = "meta"
    lane = "io"
    priority = 1
    isolated = True
    ref = "pipeline_fakes:ISOLATED_CRASH"

    def applies(self, f):
        return True

    def run(self, f, ctx, args):
        if "poison" in f.name:
            os._exit(139)                      # like a segfault in a native parser
        return StageResult(producer="crash-ok")


ISOLATED_ECHO = IsolatedEcho()
ISOLATED_SLOW = IsolatedSlow()
ISOLATED_CRASH = IsolatedCrash()


def net_state() -> str:
    s = socket.socket()
    s.settimeout(1.0)
    try:
        s.connect(("127.0.0.1", 9))
        return "open"
    except PermissionError:
        return "blocked"
    except ConnectionRefusedError:
        return "open"
    except OSError as e:
        return f"errno{e.errno}"
    finally:
        s.close()


def echo(x):
    return x


def getpid():
    return os.getpid()


def sleep_forever():
    while True:
        time.sleep(0.1)


def fake_render(path, row, variant):
    """Render stand-in: a real webp of the right size via Pillow; 'nothumb' files produce nothing; 'slow'
    files take 2 s."""
    import io
    from PIL import Image
    name = os.path.basename(path)
    if "nothumb" in name:
        return None
    if "slow" in name:
        time.sleep(2.0)
    size = int(variant[1:]) if variant.startswith("s") else 64
    im = Image.new("RGB", (size, max(1, size // 2)), (200, 30, 30))
    buf = io.BytesIO()
    im.save(buf, "PNG")
    return ("image/png", buf.getvalue())


# ------------------------------------------------------------------------------- sandbox checks (test_sandbox.py)

def tcp_external(host: str = "1.1.1.1", port: int = 443) -> str:
    s = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    s.settimeout(3.0)
    try:
        s.connect((host, port))
        return "connected"
    except PermissionError:
        return "EPERM"
    except OSError as e:
        import errno
        return errno.errorcode.get(e.errno or 0, str(e))
    finally:
        s.close()


def tcp_external_raw(host: str = "1.1.1.1", port: int = 443, timeout: float = 3.0) -> tuple[str, bool]:
    """Connect through the C-level `_socket` type, which sift.net's SocketGuard does not patch, so only the
    kernel sandbox can refuse it. Returns (outcome, whether SocketGuard is installed in this process)."""
    import _socket
    import errno
    from sift import net
    s = _socket.socket(_socket.AF_INET, _socket.SOCK_STREAM)
    s.settimeout(timeout)
    try:
        s.connect((host, port))
        return "connected", net.installed()
    except PermissionError:
        return "EPERM", net.installed()
    except TimeoutError:
        return "timeout", net.installed()
    except OSError as e:
        return errno.errorcode.get(e.errno or 0, str(e)), net.installed()
    finally:
        s.close()


def vision_ocr(png_path: str) -> list[str]:
    import Vision
    from Foundation import NSURL
    req = Vision.VNRecognizeTextRequest.alloc().init()
    req.setRecognitionLevel_(0)        # accurate
    handler = Vision.VNImageRequestHandler.alloc().initWithURL_options_(NSURL.fileURLWithPath_(png_path), None)
    ok, err = handler.performRequests_error_([req], None)
    if not ok:
        raise RuntimeError(f"vision failed: {err}")
    return [str(o.topCandidates_(1)[0].string()) for o in (req.results() or [])]


def vision_labels(png_path: str) -> int:
    import Vision
    from Foundation import NSURL
    req = Vision.VNClassifyImageRequest.alloc().init()
    handler = Vision.VNImageRequestHandler.alloc().initWithURL_options_(NSURL.fileURLWithPath_(png_path), None)
    ok, err = handler.performRequests_error_([req], None)
    if not ok:
        raise RuntimeError(f"classify failed: {err}")
    return len(req.results() or [])


def ffmpeg_videotoolbox(video_path: str, out_png: str) -> int:
    from sift import ffmpeg
    cp = ffmpeg.run(["-frames:v", "1", "-y", out_png], input_path=video_path, timeout=60,
                    pre_input=["-hwaccel", "videotoolbox"])
    return cp.returncode


def run_tool(argv: list[str]) -> int:
    import subprocess
    return subprocess.run(argv, capture_output=True, timeout=120, stdin=subprocess.DEVNULL).returncode


def ql_thumbnail(path: str, size: int = 128) -> bool:
    import threading
    import QuickLookThumbnailing as QLT
    from Foundation import NSURL
    done = threading.Event()
    out = {}

    def handler(rep, err):
        out["ok"] = rep is not None and err is None
        done.set()

    req = QLT.QLThumbnailGenerationRequest.alloc().initWithFileAtURL_size_scale_representationTypes_(
        NSURL.fileURLWithPath_(path), (size, size), 1.0, QLT.QLThumbnailGenerationRequestRepresentationTypeThumbnail)
    QLT.QLThumbnailGenerator.sharedGenerator().generateBestRepresentationForRequest_completionHandler_(req, handler)
    done.wait(60)
    return bool(out.get("ok"))


def whisper_system_info() -> str:
    import _pywhispercpp as pw
    return str(pw.whisper_print_system_info())


def whisper_transcribe(model_path: str, wav_path: str) -> str:
    from pywhispercpp.model import Model
    m = Model(model_path, n_threads=2, print_realtime=False, print_progress=False)
    segs = m.transcribe(wav_path)
    return " ".join(s.text for s in segs)
