"""RPC surface (§9.3 rpc/organize.py): handlers through sift.server.dispatch, suggestNames (§11.5), register(),
and the startup recovery notice through a real headless engine (§9.10 step 3)."""
from __future__ import annotations

import json
import os
import subprocess
import sys

import pytest

from org_helpers import Env, State
from sift.errors import SiftError
from sift.rpc import organize as rpc_org
from sift.server import dispatch

HERE = os.path.dirname(os.path.abspath(__file__))


def _call(env, method, *args):
    return dispatch.call(env.state, method, list(args), handlers=rpc_org.METHODS)


def test_methods_match_the_owner_map():
    assert set(rpc_org.METHODS) == {"suggestNames", "planOrganize", "applyPlan", "listBatches", "recoverBatch"}
    from sift.organize import register
    st = State()
    register(st)
    assert "organizer" not in st.services            # no journal (e.g. tests without one): nothing registered


def test_register_creates_the_organizer(env):
    from sift.organize import register
    from sift.organize.service import Organizer
    from sift.organize.trash import NativeTrash
    st = env.state
    st.services.clear()
    register(st)
    assert isinstance(st.services["organizer"], Organizer)
    assert isinstance(st.services["organizer"].trash, NativeTrash)


def test_plan_apply_list_via_dispatch(env):
    a = env.add("a.txt", "a")
    plan = _call(env, "planOrganize", {"op": "rename", "items": [{"id": a, "newName": "b.txt"}]})
    assert set(plan) == {"planId", "planHash", "op", "title", "items", "totals", "warnings", "expiresAt"}
    assert set(plan["items"][0]) == {"seq", "id", "kind", "src", "dst", "displaySrc", "displayDst", "status"}
    out = _call(env, "applyPlan", plan["planId"], plan["planHash"])
    assert set(out) == {"batchId"}
    env.org.wait(out["batchId"])
    batches = _call(env, "listBatches", {"limit": 5})
    assert batches[0]["id"] == out["batchId"] and batches[0]["state"] == "done"
    assert _call(env, "listBatches") == batches
    undo = _call(env, "recoverBatch", out["batchId"], "undo")
    assert undo["op"] == "undo"
    with pytest.raises(SiftError) as ei:
        _call(env, "listBatches", {"limit": 0})
    assert ei.value.code == "E_BAD_REQUEST"
    with pytest.raises(SiftError) as ei:
        _call(env, "applyPlan", "x")                  # wrong arg count
    assert ei.value.code == "E_BAD_REQUEST"
    with pytest.raises(SiftError) as ei:
        _call(env, "planOrganize", {"op": "move", "ids": [a], "dest": {"rootId": 77, "rel": ""}})
    assert ei.value.code == "E_NOT_FOUND"


def test_missing_service_is_an_internal_error(env):
    env.state.services.clear()
    with pytest.raises(SiftError) as ei:
        _call(env, "listBatches")
    assert ei.value.code == "E_INTERNAL"


def test_suggest_names(env):
    junk = env.add("IMG_4821.jpg", "x", kind="image", taken_at=1709460720.0, camera="Apple iPhone 13")
    good = env.add("Tax return 2023.pdf", "x", kind="pdf")
    doc = env.add("Untitled 3.txt", "x", kind="text")
    env.state.writer.run(lambda c: c.execute("UPDATE doc_text SET content = 'Quarterly kestrel budget review\nmore' "
                                             "WHERE file_id = ?", (doc,)))
    env.state.writer.run(lambda c: __import__("sift.db.repo", fromlist=["x"]).set_flags(c, doc))
    out = {r["id"]: r for r in _call(env, "suggestNames", [junk, good, doc, 4242])}
    assert out[junk]["current"] == "IMG_4821.jpg"
    assert out[junk]["suggested"] == "2024-03-03 Photo 10.12 Apple iPhone 13.jpg"
    assert out[junk]["reason"] == "From the date and camera"
    assert out[good]["suggested"] is None and out[good]["reason"] == "The name already describes the file"
    import re
    assert re.fullmatch(r"\d{4}-\d{2}-\d{2} Quarterly kestrel budget review\.txt", out[doc]["suggested"])
    assert out[doc]["reason"] == "From the first line of text"
    assert out[4242] == {"id": 4242, "current": "", "suggested": None, "reason": "File not found"}  # §6.2: string
    with pytest.raises(SiftError):
        _call(env, "suggestNames", "1")


def test_userdata_change_schedules_the_debounced_snapshot(env):
    """§11.1: tag/star changes (the dedupe union) schedule the 5 s debounced userdata snapshot; no snapshot is
    written synchronously on the organize thread."""
    calls = []

    class FakeUserdata:
        def schedule(self, delay=None):
            calls.append("schedule")

        def snapshot(self):
            calls.append("snapshot")
    env.state.services["userdata"] = FakeUserdata()
    keep = env.add("a/same.bin", "same bytes", content_hash="e" * 64, mtime=1_700_000_000)
    dup = env.add("b/same.bin", "same bytes", content_hash="e" * 64, mtime=1_700_000_001)
    env.tag([dup], ["work"])
    _, b = env.run({"op": "dedupe", "keepId": keep})
    assert b["state"] == "done" and env.tags(keep) == ["work"]
    assert calls == ["schedule"]


def _boot(port, nonce):
    import http.client
    c = http.client.HTTPConnection("127.0.0.1", port, timeout=20)
    c.request("GET", "/?t=" + nonce, headers={"Host": f"127.0.0.1:{port}"})
    r = c.getresponse()
    r.read()
    cookie = r.getheader("set-cookie").split(";")[0]
    c.request("GET", "/", headers={"Host": f"127.0.0.1:{port}", "Cookie": cookie})
    body = c.getresponse().read().decode()
    csrf = body.split('name="sift-csrf" content="', 1)[1].split('"', 1)[0]

    def rpc(method, *args):
        c.request("POST", f"/api/{method}", body=json.dumps({"args": list(args)}),
                  headers={"Host": f"127.0.0.1:{port}", "Cookie": cookie, "X-Sift-Token": csrf,
                           "Content-Type": "application/json"})
        resp = c.getresponse()
        return resp.status, json.loads(resp.read())
    return rpc


def test_headless_engine_raises_the_recovery_notice(tmp_path, monkeypatch):
    """A batch killed mid-way shows up as an organize_interrupted notice after the next start, and the HTTP
    error mapping of the organize methods holds (E_PLAN_STALE 409, E_BAD_REQUEST 400)."""
    monkeypatch.delenv("SIFT_FAULT", raising=False)
    base = tmp_path / "run"
    env = Env(base).open()
    ids = [env.add(f"{n}.txt", n) for n in "abc"]
    env.close()
    spec = tmp_path / "spec.json"
    spec.write_text(json.dumps({"base": str(base), "files": str(env.files), "trash": str(env.trash_dir),
                                "req": {"op": "rename", "items": [{"id": i, "newName": f"n{i}.txt"} for i in ids]}}))
    r = subprocess.run([sys.executable, os.path.join(HERE, "crash_child.py"), str(spec)], capture_output=True,
                       env=dict(os.environ, SIFT_FAULT="2:after_intent"), timeout=120)
    assert r.returncode == 137
    proc = subprocess.Popen([sys.executable, "-m", "sift", "--headless", "--data-dir", str(base / "data")],
                            cwd=os.path.join(HERE, "..", "..", "..", "mac"), stdout=subprocess.PIPE,
                            stderr=subprocess.PIPE, text=True, env=dict(os.environ, PYTHONUNBUFFERED="1"))
    try:
        line = proc.stdout.readline().strip()
        assert line.startswith("http://127.0.0.1:"), (line, proc.poll())
        port = int(line.split("//", 1)[1].split("/", 1)[0].split(":")[1])
        rpc = _boot(port, line.split("?t=", 1)[1])
        st, v = rpc("status")
        assert st == 200, v
        notes = [n for n in v["v"]["notices"] if n.get("code") == "organize_interrupted"]
        assert len(notes) == 1 and notes[0]["data"]["done"] == 1 and notes[0]["data"]["total"] == 3
        bid = notes[0]["data"]["batchId"]
        st, v = rpc("applyPlan", "01NOPE", "00")
        assert st == 409 and v["e"]["code"] == "E_PLAN_STALE"
        st, v = rpc("planOrganize", {"op": "explode"})
        assert st == 400 and v["e"]["code"] == "E_BAD_REQUEST"
        st, v = rpc("recoverBatch", bid, "leave")
        assert st == 200 and v["v"] is None
        st, v = rpc("listBatches", {"limit": 5})
        assert v["v"][0]["id"] == bid and v["v"][0]["state"] == "partial" and v["v"][0]["canUndo"]
        st, v = rpc("status")
        assert not [n for n in v["v"]["notices"] if n.get("code") == "organize_interrupted"]
    finally:
        proc.terminate()
        try:
            proc.wait(15)
        except subprocess.TimeoutExpired:
            proc.kill()
            proc.wait(5)
        for f in (proc.stdout, proc.stderr):
            f.close()
