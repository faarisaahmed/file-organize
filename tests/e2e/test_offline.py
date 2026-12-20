"""No network after the opt-in download (docs/SPEC.md §12 G1/G5, §12.2; P13).

1. The app is started normally and the speech model is installed through the opt-in path
   (`downloadModels(['bundle'])`, pinned URL, size + SHA-256; or the SIFT_MODELS_CACHE copy). This is the only
   moment the app may use the network, and every host it contacts is written to the journal's net_log.
2. The app is restarted on the same data directory inside `sandbox-exec` with a profile that makes the kernel
   refuse every outbound connection except loopback and Unix sockets, for the whole process tree (Python,
   ffmpeg, whisper.cpp, onnxruntime, Vision). The fixture library is added and fully indexed - OCR, video text
   and speech transcription included - and every Mac manifest query must still pass.
3. Proof that nothing tried: SocketGuard (strict: any non-loopback connect raises) counted zero blocked
   attempts, net_log gained no row after the download, and no stage failed except the corrupt fixtures.
A negative control shows the profile really denies outbound connections (EPERM) while loopback works.
"""
from __future__ import annotations

import subprocess
import sys
import time
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "py"))
from e2e_mac_helper import (NO_NETWORK_PROFILE, PY, MacApp, check_entry, ensure_fixtures,  # noqa: E402
                            journal_net_log, make_library)

SANDBOX_EXEC = "/usr/bin/sandbox-exec"
pytestmark = pytest.mark.skipif(sys.platform != "darwin" or not Path(SANDBOX_EXEC).exists(),
                                reason="macOS sandbox-exec")
EXPECTED_UNREADABLE = 3      # photos/IMG_7731.jpg, docs/Annual report 2023.pdf, docs/Contract final.docx


@pytest.fixture(scope="module")
def profile(tmp_path_factory) -> Path:
    p = tmp_path_factory.mktemp("sb") / "no-network.sb"
    p.write_text(NO_NETWORK_PROFILE)
    return p


def test_profile_denies_outbound_but_not_loopback(profile):
    code = ("import socket\n"
            "s = socket.socket(); s.bind(('127.0.0.1', 0)); s.listen(1)\n"
            "socket.create_connection(s.getsockname(), timeout=3).close()\n"
            "for addr in (('1.1.1.1', 443), ('17.253.144.10', 80)):\n"
            "    try:\n"
            "        socket.create_connection(addr, timeout=3); print('CONNECTED')\n"
            "    except OSError as e:\n"
            "        print('errno', e.errno)\n")
    r = subprocess.run([SANDBOX_EXEC, "-f", str(profile), PY, "-I", "-c", code], capture_output=True, text=True,
                       timeout=60)
    assert r.returncode == 0, r.stderr
    assert r.stdout.split() == ["errno", "1", "errno", "1"], r.stdout          # EPERM from the kernel, no attempt


def test_full_indexing_without_network_after_the_opt_in_download(tmp_path, profile):
    manifest = ensure_fixtures()
    lib = make_library(tmp_path / "Library")
    data = tmp_path / "data"

    # 1. the opt-in download, network allowed
    app = MacApp(data)
    try:
        models = app.download_models(["bundle"])
    finally:
        app.stop()
    speech_ready = all(m["state"] == "ready" for m in models)
    before = journal_net_log(data)
    downloaded_at = max((r["at"] for r in before), default=0.0)
    assert all(r["allowed"] == 1 and r["purpose"] == "model download" for r in before), before

    # 2. everything else with the network denied by the kernel
    t0 = time.time()
    app = MacApp(data, prefix=(SANDBOX_EXEC, "-f", str(profile)))
    failures = []
    try:
        listed = app.rpc("listModels")
        assert all(m["state"] == ("ready" if speech_ready else m["state"]) for m in listed), listed
        app.add_root(lib)
        st = app.wait_idle(timeout=900)
        q = st["queue"]
        assert not q["blockedByReason"] or not speech_ready, q["blockedByReason"]
        assert q["failed"] == EXPECTED_UNREADABLE, q["failedByReason"]
        assert q["coverage"]["speech"] >= (4 if speech_ready else 0), q["coverage"]
        assert q["coverage"]["ocr"] >= 6 and q["coverage"]["video"] >= 2, q["coverage"]
        for e in manifest["entries"]:
            if "mac" not in e["engines"]:
                continue
            if e.get("needs") == "speech" and not speech_ready:
                continue
            ok, msg, info = check_entry(app, e)
            if not ok:
                failures.append(f"{e['query']!r} -> {e['file']}: {msg} {info}")
        report = app.rpc("privacyReport")
        guard = report["guard"]
        assert guard["socketGuard"] is True
        assert guard["blocked"] == 0, guard          # no Python code even tried to reach the network
        # inside the outer sandbox the lanes can't apply their own (nested sandbox_apply is refused), so they run
        # unsandboxed - under the outer no-network profile
        assert set(guard["sandbox"].values()) <= {"on", "off"}, guard["sandbox"]
    finally:
        app.stop()
    assert not failures, "\n".join(failures)

    after = journal_net_log(data)
    assert [r for r in after if r["at"] > max(downloaded_at, t0 - 1)] == [], after
    assert len(after) == len(before)
    if not speech_ready:
        pytest.skip(f"speech model not installed ({models}); everything else was indexed offline")
