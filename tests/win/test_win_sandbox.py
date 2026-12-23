"""What a reader process can and cannot do on real Windows (docs/WINDOWS-APP.md §3). The probes run inside a real reader."""
from __future__ import annotations

import os
import socket
import subprocess
import sys
import time

import pytest

from sift.win import launcher, sandbox, wpath

pytestmark = pytest.mark.skipif(os.environ.get("SIFT_SANDBOX_GRANT") != "1",
                                reason="needs SIFT_SANDBOX_GRANT=1: gives the container read access to this Python")

PROBE = r'''
import ctypes, json, os, socket, subprocess, sys
r = {}
def t(name, fn):
    try:
        fn(); r[name] = "allowed"
    except BaseException as e:
        r[name] = type(e).__name__
t("read_secret", lambda: open(sys.argv[1]).read())
t("list_home", lambda: os.listdir(os.path.expanduser("~")))
t("list_data", lambda: os.listdir(sys.argv[2]))
t("write_program", lambda: open(os.path.join(sys.argv[3], "sift-probe.txt"), "w"))
t("write_tmp", lambda: open(os.path.join(os.environ["SIFT_READER_TMP"], "probe.txt"), "w").write("x"))
t("loopback", lambda: socket.create_connection(("127.0.0.1", int(sys.argv[4])), 3))
t("internet", lambda: socket.create_connection(("1.1.1.1", 443), 3))
t("dns", lambda: socket.getaddrinfo("example.com", 443))
t("clipboard", lambda: ctypes.WinDLL("user32").OpenClipboard(None) or 1 / 0)
def many():
    ps = [subprocess.Popen([sys.executable, "-c", "import time; time.sleep(5)"]) for _ in range(12)]
t("twelve_processes", many)
def memory():
    b = [bytearray(1 << 29) for _ in range(16)]
t("eight_gigabytes", memory)
open(os.path.join(os.environ["SIFT_READER_TMP"], "result.json"), "w").write(json.dumps(r))
'''


@pytest.fixture
def app(data_dir, monkeypatch):
    from sift import paths
    monkeypatch.setattr(sandbox, "_ready", None)                  # a new data folder: name the container on it
    paths.data_dir()
    if not sandbox.available():
        pytest.fail(f"no sandbox: {sandbox.why}")
    return paths


def test_what_a_reader_may_do(app, tmp_path, monkeypatch):
    import json
    secret = tmp_path / "secret.txt"
    secret.write_text("secret")
    script = app.tmp_dir() / "probe.py"
    script.write_text(PROBE)
    s = socket.create_server(("127.0.0.1", 0))
    exe = getattr(sys, "_base_executable", None) or sys.executable
    monkeypatch.setattr(launcher, "_command", lambda *_a: (exe, [exe, str(script), str(secret), str(app.data_dir()), sys.base_prefix,
                                                                 str(s.getsockname()[1])]))
    p, c = launcher.start("io", 10, True)
    p.join(90)
    code = p.exitcode
    c.close()
    out = app.tmp_dir() / "result.json"
    assert out.exists(), f"the probe did not finish (exit code {code})"
    r = json.loads(out.read_text())
    print(r)
    assert r.pop("write_tmp") == "allowed"
    assert not [k for k, v in r.items() if v == "allowed"], r


def _row(path) -> dict:
    from sift.stages.base import FileRow
    from sift.win import wos
    p = wpath.internal(str(path))
    st = wos.lstat(p)
    name = wpath.basename(p)
    return FileRow(id=1, root_id=1, rel_path=name, folder=wpath.dirname(p), name_key=name.lower(), path=p, abspath=p, name=name, ext=name.rsplit(".", 1)[-1], size=st.st_size, mtime=st.st_mtime,
                   kind="document" if name.endswith("docx") else "text").to_dict()


def test_reader_gets_the_file_of_its_job(app, tmp_path):
    from sift.pipeline import workers
    f, other = tmp_path / "note.txt", tmp_path / "other.txt"
    f.write_text("the harbour opens at nine")
    other.write_text("not for you")
    w = workers.LaneWorker("io", sandbox=True)
    try:
        info = {"settings": {}, "tmp_dir": str(app.tmp_dir()), "deadline": time.time() + 60, "models": {}}
        r = w.run_stage("sift.stages.text:STAGE", _row(f), None, info, 60)
        assert w.sandboxed is True and r.error is None, r
        assert "harbour" in (r.doc or {}).get("content", ""), r
        got = w.call("sift.fsutil:read_head", wpath.internal(str(other)), 64)
        assert got[0] == "err", got
        assert w.call("sift.fsutil:read_head", wpath.internal(str(f)), 64)[0] == "err"     # and this one no longer: its job is done
    finally:
        w.close()


@pytest.mark.parametrize("lane", ["io", "vision", "speech", "video", "render"])
def test_every_lane_works_in_the_sandbox(app, lane):
    from sift.pipeline import workers
    workers.reset_decisions()
    w = workers.LaneWorker(lane)
    try:
        t0 = time.monotonic()
        w.ensure()
        print(lane, "started in", round(time.monotonic() - t0, 2), "s", w._probe_child())
        assert w.sandboxed is True and workers.sandbox_decisions()[lane] == "on"
    finally:
        w.close()


def test_reader_dies_with_the_program(app):
    code = ("import sys, time; sys.path.insert(0, sys.argv[1]); from sift.win import launcher; "
            "p, c = launcher.start('io', 10, True); print(p.pid, flush=True); time.sleep(60)")
    mac = str(app.REPO_ROOT / "mac")
    q = subprocess.Popen([sys.executable, "-c", code, mac], stdout=subprocess.PIPE, text=True, env=dict(os.environ))
    pid = int(q.stdout.readline())
    q.kill()
    q.wait(10)
    time.sleep(1.5)
    out = subprocess.run(["tasklist", "/FI", f"PID eq {pid}"], capture_output=True, text=True).stdout
    assert str(pid) not in out


def test_answers_cannot_carry_code():
    import pickle

    class Bad:
        def __reduce__(self):
            return os.system, ("echo no",)

    class Pipe:
        def recv_bytes(self):
            return pickle.dumps(("ok", Bad()))
    with pytest.raises(OSError):
        launcher.Connection(Pipe(), 0, True).recv()


def test_paths_with_a_drive_are_known():
    assert wpath.isabs(wpath.internal(sys.executable))
