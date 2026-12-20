"""SSE formatting/snapshot and engine startup edge cases (docs/SPEC.md §9.4, §5.4, §9.10)."""
from __future__ import annotations

import http.client
import json
import sqlite3

from engine_helper import Engine
from sift.server import sse


def test_format_event_is_one_sse_frame():
    b = sse.format_event("library", {"files": 3, "s": "é\n"})
    assert b.startswith(b"event: library\ndata: ") and b.endswith(b"\n\n")
    assert b.count(b"\n") == 3
    assert json.loads(b.split(b"data: ", 1)[1]) == {"files": 3, "s": "é\n"}


def test_snapshot_without_services_is_empty():
    class S:
        services = {}
    assert sse.snapshot(S()) == [] or all(t in ("queue", "roots", "models") for t, _ in sse.snapshot(S()))


def _boot(e):
    c = http.client.HTTPConnection("127.0.0.1", e.port, timeout=10)
    c.request("GET", "/?t=" + e.nonce, headers={"Host": f"127.0.0.1:{e.port}"})
    r = c.getresponse()
    r.read()
    cookie = r.getheader("set-cookie").split(";")[0]
    c.request("GET", "/", headers={"Host": f"127.0.0.1:{e.port}", "Cookie": cookie})
    body = c.getresponse().read().decode()
    csrf = body.split('name="sift-csrf" content="', 1)[1].split('"', 1)[0]
    return c, cookie, csrf


def _rpc(e, c, cookie, csrf, method, *args):
    c.request("POST", f"/api/{method}", body=json.dumps({"args": list(args)}),
              headers={"Host": f"127.0.0.1:{e.port}", "Cookie": cookie, "X-Sift-Token": csrf,
                       "Content-Type": "application/json"})
    r = c.getresponse()
    return r.status, json.loads(r.read())


def test_newer_index_starts_read_only_with_notice(tmp_path):
    d = tmp_path / "data"
    e = Engine(d)
    assert e.stop() == 0
    conn = sqlite3.connect(d / "index.sqlite3")
    conn.execute("PRAGMA user_version = 99")
    conn.close()
    e = Engine(d)
    try:
        c, cookie, csrf = _boot(e)
        st, v = _rpc(e, c, cookie, csrf, "status")
        assert st == 200 and v["ok"]
        notices = v["v"].get("notices", [])
        assert any(n.get("code") == "E_READONLY_INDEX" for n in notices), v
        st, v = _rpc(e, c, cookie, csrf, "dismissNotice", "index_newer")
        assert st == 200
    finally:
        e.stop()


def test_corrupt_index_is_moved_aside_and_rebuilt(tmp_path):
    d = tmp_path / "data"
    d.mkdir(mode=0o700)
    (d / "index.sqlite3").write_bytes(b"this is not a database" * 100)
    (d / "index.sqlite3").chmod(0o600)
    e = Engine(d)
    try:
        c, cookie, csrf = _boot(e)
        st, v = _rpc(e, c, cookie, csrf, "status")
        assert any(n.get("code") == "index_rebuilt" for n in v["v"].get("notices", [])), v
        assert list(d.glob("index.sqlite3.broken-*"))
    finally:
        e.stop()
