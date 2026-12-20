"""Real volumes and the real Trash: case-sensitive APFS conflicts, a real cross-volume move refused, the
RENAME_EXCL capability probe, and the system Trash round trip (NSFileManager trashItemAtURL + undo, G4)."""
from __future__ import annotations

import os
import uuid

import pytest

from org_helpers import Env, listing
from sift.organize import fsops, planner
from sift.organize.trash import NativeTrash


def test_capability_probes_on_the_boot_volume(tmp_path):
    assert fsops.supports_rename_excl(str(tmp_path)) is True
    assert fsops.is_case_sensitive(str(tmp_path)) is False
    assert fsops.key_func(False)("Caf\u0065\u0301.TXT") == fsops.key_func(False)("caf\u00e9.txt")


def test_quick_hash_matches_the_shared_vectors(tmp_path):
    import base64
    import json
    from org_helpers import ROOT
    vec = json.loads((ROOT / "tests/vectors/quickhash.json").read_text())["entries"]
    for e in vec:
        if "bytesB64" in e:
            data = base64.b64decode(e["bytesB64"])
        else:
            seed, n = e["gen"]["lcg"], e["gen"]["size"]
            buf, x = bytearray(n), seed
            for i in range(n):
                x = (x * 1103515245 + 12345) & 0x7FFFFFFF
                buf[i] = (x >> 16) & 0xFF
            data = bytes(buf)
        p = tmp_path / "q"
        p.write_bytes(data)
        assert fsops.quick_hash(str(p)) == e["out"] == fsops.quick_hash_bytes(data)


@pytest.mark.slow
def test_case_sensitive_volume_conflicts(tmp_path, cs_volume):
    files = cs_volume / ("cs-" + uuid.uuid4().hex[:8])
    env = Env(tmp_path, files, cs_volume / (files.name + "-Trash")).open()
    try:
        assert fsops.is_case_sensitive(env.root) is True
        env.add("misc/IMG_0001.JPG", "upper")
        env.add("misc/img_0001.jpg", "lower")              # case-variant names coexist here
        a = env.add("misc/a.jpg", "a")
        b = env.add("misc/b.jpg", "b")
        p = env.plan({"op": "rename", "items": [{"id": a, "newName": "IMG_0001.JPG"},
                                                {"id": b, "newName": "Img_0001.jpg"}]})
        assert [os.path.basename(i["dst"]) for i in p["items"]] == ["IMG_0001 (2).JPG", "Img_0001.jpg"]
        assert [i["status"] for i in p["items"]] == ["renamed", "ok"]
        bt = env.apply(p)
        assert bt["state"] == "done"
        assert listing(env.path("misc")) == ["IMG_0001 (2).JPG", "IMG_0001.JPG", "Img_0001.jpg", "img_0001.jpg"]
        c = env.add("misc/c.txt", "c")
        _, cb = env.run({"op": "rename", "items": [{"id": c, "newName": "C.txt"}]})
        assert cb["state"] == "done" and "C.txt" in os.listdir(env.path("misc"))
    finally:
        env.close()


@pytest.mark.slow
def test_real_cross_volume_move_is_refused(env, cs_volume):
    a = env.add("a.txt", "a")
    dest = cs_volume / ("dest-" + uuid.uuid4().hex[:8])
    dest.mkdir()
    p = env.plan({"op": "move", "ids": [a], "dest": {"path": str(dest)}})
    assert p["items"][0]["status"] == "skip" and p["items"][0]["reason"] == planner.R_DIFFERENT_DRIVE
    assert p["totals"]["count"] == 0


def test_system_trash_round_trip(tmp_path, monkeypatch):
    """G4 with the real NSFileManager Trash: the file lands in the Trash, the row is kept as trashed, undo puts
    it back. Uses a uniquely named temp file and always restores it."""
    monkeypatch.delenv("SIFT_FAULT", raising=False)
    t = NativeTrash()
    env = Env(tmp_path).open(trash=t)
    name = f"sift-p06-test-{uuid.uuid4().hex[:10]}.txt"
    try:
        if not t.supported(str(tmp_path)):
            pytest.skip("no Trash on the temp volume")
        a = env.add(name, "trash me")
        env.tag([a], ["keep"])
        _, b = env.run({"op": "trash", "ids": [a]})
        assert b["state"] == "done", env.ops(b["id"])
        res = env.ops(b["id"])[0]["result_path"]
        assert "/.Trash" in res and os.path.isfile(res) and not os.path.exists(env.path(name))
        assert env.row(a)["status"] == "trashed" and env.row(a)["path"] == res
        st = os.lstat(res)
        assert fsops.find_inode(t.dirs(env.path(name)), st.st_ino, st.st_size, names=(name,)) == res
        _, ub = env.run({"op": "undo", "batchId": b["id"]})
        assert ub["state"] == "done" and open(env.path(name)).read() == "trash me"
        assert env.row(a)["status"] == "ok" and env.tags(a) == ["keep"]
    finally:
        env.close()
        leftover = os.path.expanduser(f"~/.Trash/{name}")
        if os.path.exists(leftover):                     # failed half-way: put it back next to the test dir
            fsops.rename_excl(leftover, str(tmp_path / name))
