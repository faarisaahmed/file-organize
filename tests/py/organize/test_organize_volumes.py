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


def test_volume_info_case_sensitive_uses_the_numeric_pathconf(tmp_path, monkeypatch):
    """Python 3.10 has no 'PC_CASE_SENSITIVE' in os.pathconf_names: volume_info must fall back to the macOS number
    (11) rather than swallowing ValueError, so the False here comes from the volume, not from an error."""
    from sift.shell import native
    real, calls = os.pathconf, []

    def spy(path, name):
        calls.append(name)
        return real(path, name)

    monkeypatch.setattr(native.os, "pathconf", spy)
    info = native.volume_info(str(tmp_path))
    assert info["case_sensitive"] is False
    expected = os.pathconf_names.get("PC_CASE_SENSITIVE", 11)
    assert calls == [expected]
    if "PC_CASE_SENSITIVE" not in os.pathconf_names:
        assert expected == 11 and real(str(tmp_path), 11) == 0     # answered by the volume, no ValueError


def test_resolve_conflict_uses_the_volume_key():
    cs, ci = fsops.key_func(True), fsops.key_func(False)
    # case-sensitive volume: only "Photo.jpg" exists → "Photo.jpg" is taken, "photo.jpg" is free
    taken = {cs("Photo.jpg")}
    assert fsops.resolve_conflict("Photo.jpg", taken, cs) == "Photo (2).jpg"
    assert fsops.resolve_conflict("photo.jpg", taken, cs) == "photo.jpg"
    assert fsops.resolve_conflict("Photo.jpg", taken | {cs("Photo (2).jpg")}, cs) == "Photo (3).jpg"
    assert fsops.resolve_conflict("Photo.jpg", taken | {cs("photo (2).jpg")}, cs) == "Photo (2).jpg"
    # case-insensitive volume: casefold + NFC
    taken = {ci("PHOTO.JPG"), ci("photo (2).jpg")}
    assert fsops.resolve_conflict("Photo.jpg", taken, ci) == "Photo (3).jpg"
    assert fsops.resolve_conflict("Caf\u0065\u0301", {ci("caf\u00e9")}, ci) == "Caf\u0065\u0301 (2)"
    assert fsops.resolve_conflict("README", set(), ci) == "README"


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
        from sift.shell import native
        assert native.volume_info(env.root)["case_sensitive"] is True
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
def test_case_sensitive_volume_mixed_case_conflict_alone(tmp_path, cs_volume):
    """Only a mixed-case name holds the target (no lower-case twin): the plan must suffix it, and so must the
    executor when the name appears between preview and apply. Never 'ok' with dst = an existing file."""
    files = cs_volume / ("csm-" + uuid.uuid4().hex[:8])
    env = Env(tmp_path, files, cs_volume / (files.name + "-Trash")).open()
    try:
        env.add("pics/Photo.jpg", "existing")
        a = env.add("pics/a.jpg", "a")
        b = env.add("pics/b.jpg", "b")
        p = env.plan({"op": "rename", "items": [{"id": a, "newName": "Photo.jpg"}]})
        assert p["items"][0]["status"] == "renamed" and os.path.basename(p["items"][0]["dst"]) == "Photo (2).jpg"
        bt = env.apply(p)
        assert bt["state"] == "done", env.ops(bt["id"])
        # the name appears after the preview: the executor picks the suffix with the volume's key
        p = env.plan({"op": "rename", "items": [{"id": b, "newName": "Shot.JPG"}]})
        assert p["items"][0]["status"] == "ok"
        with open(env.path("pics/Shot.JPG"), "w") as f:
            f.write("made meanwhile")
        bt = env.apply(p)
        assert bt["state"] == "done", env.ops(bt["id"])
        assert listing(env.path("pics")) == ["Photo (2).jpg", "Photo.jpg", "Shot (2).JPG", "Shot.JPG"]
        assert open(env.path("pics/Shot.JPG")).read() == "made meanwhile"
        assert open(env.path("pics/Photo.jpg")).read() == "existing"
        assert env.row(b)["path"] == env.path("pics/Shot (2).JPG")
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


@pytest.mark.slow
@pytest.mark.skipif(os.environ.get("SIFT_TEST_REAL_TRASH") != "1",
                    reason="moves a temp file through the user's real ~/.Trash; opt in with SIFT_TEST_REAL_TRASH=1")
def test_system_trash_round_trip(tmp_path, monkeypatch):
    """G4 with the real NSFileManager Trash: the file lands in the Trash, the row is kept as trashed, undo puts
    it back. Uses a uniquely named temp file and always restores it. Slow and opt-in (SIFT_TEST_REAL_TRASH=1)
    because it touches the user's real Trash."""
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
