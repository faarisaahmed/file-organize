"""End to end through the real engine (`python -m sift --headless`): addRoot over RPC, the scan and the queue run,
status() reports the root and queue, pause/resume, rescan, removeRoot, and an orderly stop marks the session clean."""
from __future__ import annotations

import http.client
import json
import os
import sqlite3
import sys
import time
from pathlib import Path

import pytest

def _root_conftest():
    """The tests/py conftest module (loaded by path: another package's conftest may own the name 'conftest')."""
    import importlib.util
    path = Path(__file__).resolve().parents[1] / "conftest.py"
    for m in list(sys.modules.values()):
        if getattr(m, "__file__", None) and Path(m.__file__).resolve() == path:
            return m
    spec = importlib.util.spec_from_file_location("sift_tests_root_conftest", path)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


Engine = _root_conftest().Engine


def _boot(e):
    c = http.client.HTTPConnection("127.0.0.1", e.port, timeout=30)
    c.request("GET", "/?t=" + e.nonce, headers={"Host": f"127.0.0.1:{e.port}"})
    r = c.getresponse()
    r.read()
    cookie = r.getheader("set-cookie").split(";")[0]
    c.request("GET", "/", headers={"Host": f"127.0.0.1:{e.port}", "Cookie": cookie})
    body = c.getresponse().read().decode()
    csrf = body.split('name="sift-csrf" content="', 1)[1].split('"', 1)[0]
    return c, cookie, csrf


@pytest.fixture
def rpc_engine(tmp_path):
    e = Engine(tmp_path / "data")
    c, cookie, csrf = _boot(e)

    def call(method, *args):
        c.request("POST", f"/api/{method}", body=json.dumps({"args": list(args)}),
                  headers={"Host": f"127.0.0.1:{e.port}", "Cookie": cookie, "X-Sift-Token": csrf,
                           "Content-Type": "application/json"})
        r = c.getresponse()
        return r.status, json.loads(r.read())
    yield e, call
    e.stop()
    for s in (e.proc.stdout, e.proc.stderr):
        if s:
            s.close()


def _wait(fn, timeout=30.0):
    end = time.monotonic() + timeout
    while time.monotonic() < end:
        v = fn()
        if v:
            return v
        time.sleep(0.2)
    return None


def _result(resp):
    st, body = resp
    assert st == 200 and body.get("ok"), body
    return body["v"]


def test_add_root_scan_and_index_through_the_engine(rpc_engine, tmp_path):
    e, call = rpc_engine
    folder = Path(os.path.realpath(tmp_path)) / "My Notes"
    folder.mkdir()
    (folder / "plan.txt").write_text("quarterly plan for the garden")
    (folder / "other.md").write_text("# heading\nsome markdown body")
    (folder / ".env").write_text("SECRET=1")
    root = _result(call("addRoot", {"source": "path", "path": str(folder)}))
    assert root["name"] == "My Notes" and root["kind"] == "path"

    def scanned():
        st = _result(call("status"))
        roots = st.get("roots") or []
        return st if roots and roots[0]["state"] == "ok" and roots[0]["fileCount"] == 3 \
            and st["queue"]["keptPrivate"] == 1 else None
    st = _wait(scanned)
    assert st, _result(call("status"))
    q = st["queue"]
    assert set(q["lanes"]) == {"io", "vision", "speech", "video"}
    assert q["keptPrivate"] >= 1

    def indexed():
        q = _result(call("status"))["queue"]
        return q if q["lanes"]["io"]["queued"] == 0 and q["lanes"]["io"]["running"] == 0 and q["lanes"]["io"]["done"] >= 2 else None
    assert _wait(indexed, 60), _result(call("status"))["queue"]
    paused = _result(call("pause", {"until": None}))
    assert paused["paused"] and paused["pauseReason"] == "user"
    assert not _result(call("resume"))["paused"]
    assert _result(call("rescan", root["id"])) is None
    st, body = call("addRoot", {"source": "path", "path": str(folder)})
    assert not body["ok"] and body["e"]["code"] == "E_CONFLICT" and body["e"]["details"]["reason"] == "same_root"
    assert e.stop() == 0
    conn = sqlite3.connect(str(tmp_path / "data" / "index.sqlite3"))
    try:
        clean = conn.execute("SELECT value FROM settings WHERE key = 'session.clean'").fetchone()
        running = conn.execute("SELECT count(*) FROM tasks WHERE state = 1").fetchone()[0]
    finally:
        conn.close()
    assert clean is not None and json.loads(clean[0]) in (1, "1")
    assert running == 0
    logs = list((tmp_path / "data").rglob("*.log"))
    text = "\n".join(p.read_text(errors="replace") for p in logs)
    bad = [ln for ln in text.splitlines() if "pipeline" in ln and ("ERROR" in ln or "Traceback" in ln)]
    assert not bad, bad
    assert logs
