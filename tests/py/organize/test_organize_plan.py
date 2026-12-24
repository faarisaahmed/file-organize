"""Planning (§11.6): conflicts, suffixes, case-only, hash/expiry/stale, volumes, Trash support, warnings."""
from __future__ import annotations

import os
import unicodedata

import pytest

from engine_helper import WINDOWS
from org_helpers import Env, listing
from sift.db import repo
from sift.words import say
from sift.errors import SiftError
from sift.organize import fsops, planner
from sift.organize.trash import DirTrash


def test_rename_conflict_is_case_insensitive(env):
    a = env.add("a.txt", "a")
    env.add("b.txt", "b")
    p = env.plan({"op": "rename", "items": [{"id": a, "newName": "B.txt"}]})
    it = p["items"][0]
    assert it["status"] == "renamed" and it["dst"] == env.path("B (2).txt")
    assert p["title"] == "Rename 1 file" and p["totals"] == {"count": 1, "bytes": 1, "skipped": 0}
    assert it["displaySrc"] == f"{os.path.basename(env.root)}/a.txt"


def test_rename_conflict_nfc_nfd(env):
    nfd = unicodedata.normalize("NFD", "caf\u00e9.txt")
    with open(env.path(nfd), "w") as f:
        f.write("existing")
    a = env.add("x.txt", "x")
    p = env.plan({"op": "rename", "items": [{"id": a, "newName": unicodedata.normalize("NFC", "caf\u00e9.txt")}]})
    assert p["items"][0]["status"] == "renamed"
    assert os.path.basename(p["items"][0]["dst"]) == "caf\u00e9 (2).txt"


def test_conflicts_inside_one_plan_get_increasing_suffixes(env):
    ids = [env.add(f"d{i}/report.pdf", str(i)) for i in range(3)]
    os.makedirs(env.path("dest"))
    with open(env.path("dest/report.pdf"), "w") as f:
        f.write("already")
    p = env.plan({"op": "move", "ids": ids, "dest": {"rootId": 1, "rel": "dest"}})
    names = [os.path.basename(i["dst"]) for i in p["items"]]
    assert names == ["report (2).pdf", "report (3).pdf", "report (4).pdf"]
    assert all(i["status"] == "renamed" for i in p["items"])


def test_rename_onto_a_taken_name_previews_the_name_it_gets(env):
    """The file's own name is not free: "report (2).pdf" -> "report.pdf" (taken) is "(3)", never its own old name."""
    env.add("report.pdf", "A")
    b = env.add("report (2).pdf", "B")
    p, batch = env.run({"op": "rename", "items": [{"id": b, "newName": "report.pdf"}]})
    assert (p["items"][0]["status"], os.path.basename(p["items"][0]["dst"])) == ("renamed", "report (3).pdf")
    assert batch["state"] == "done" and listing(env.root) == ["report (3).pdf", "report.pdf"]
    assert env.row(b)["name"] == "report (3).pdf"


def test_index_names_count_as_taken(env):
    """A file the index still lists but the disk does not (deleted or moved a moment ago): its name is not taken over
    before the next scan has settled where it went."""
    a = env.add("a.txt", "a")
    env.add("ghost.txt", "g")
    os.unlink(env.path("ghost.txt"))
    p = env.plan({"op": "rename", "items": [{"id": a, "newName": "ghost.txt"}]})
    assert os.path.basename(p["items"][0]["dst"]) == "ghost (2).txt"


def test_the_name_of_a_file_known_to_be_gone_is_free(env):
    a = env.add("a.txt", "a")
    ghost = env.add("Ghost.txt", "g")
    os.unlink(env.path("Ghost.txt"))
    env.state.writer.run(lambda c: repo.mark_missing(c, [ghost], 1.0))
    p = env.plan({"op": "rename", "items": [{"id": a, "newName": "Ghost.txt"}]})
    assert (p["items"][0]["status"], p["items"][0]["dst"]) == ("ok", env.path("Ghost.txt"))


def test_case_only_rename_is_not_a_conflict(env):
    a = env.add("photo.jpg", "p")
    p = env.plan({"op": "rename", "items": [{"id": a, "newName": "Photo.jpg"}]})
    assert p["items"][0]["status"] == "ok" and p["items"][0]["dst"] == env.path("Photo.jpg")


def test_same_name_and_same_folder_skip(env):
    a = env.add("sub/a.txt", "a")
    p = env.plan({"op": "rename", "items": [{"id": a, "newName": "a.txt"}]})
    assert p["items"][0]["status"] == "skip" and p["totals"]["count"] == 0
    p = env.plan({"op": "move", "ids": [a], "dest": {"rootId": 1, "rel": "sub"}})
    assert p["items"][0]["reason"] == "already there"


def test_rename_sanitizes_and_skips_empty(env):
    a = env.add("a.txt", "a")
    b = env.add("b.txt", "b")
    p = env.plan({"op": "rename", "items": [{"id": a, "newName": "x/y:z.txt"}, {"id": b, "newName": " .. "}]})
    assert os.path.basename(p["items"][0]["dst"]) == "xyz.txt"
    assert p["items"][1]["status"] == "skip" and p["items"][1]["reason"] == "empty name"


def test_missing_and_unknown_rows_are_skipped(env):
    a = env.add("a.txt", "a")
    env.state.writer.run(lambda c: c.execute("UPDATE files SET status = 'offline' WHERE id = ?", (a,)))
    p = env.plan({"op": "trash", "ids": [a, 9999]})
    assert [i["reason"] for i in p["items"]] == ["offline", "not found"]
    assert p["totals"] == {"count": 0, "bytes": 0, "skipped": 2}


def test_plan_hash_is_canonical_sha256(env):
    a = env.add("a.txt", "a")
    p = env.plan({"op": "trash", "ids": [a]})
    rec = env.org._plans[p["planId"]]
    body = {"op": "trash", "items": [o.hash_item() for o in rec.ops if o.runs]}
    import hashlib
    assert p["planHash"] == hashlib.sha256(planner.canonical_json(body).encode()).hexdigest()
    pre = body["items"][0]["pre"]
    assert set(pre) == {"size", "mtime", "inode", "volumeUuid", "quickHash"}
    assert pre["quickHash"] == fsops.quick_hash_bytes(b"a")
    assert planner.canonical_json({"b": 1.0, "a": [2.5, None]}) == '{"a":[2.5,null],"b":1}'


def test_apply_refuses_stale_unknown_and_expired_plans(tmp_path):
    t = [1_800_000_000.0]
    e = Env(tmp_path).open(clock=lambda: t[0])
    try:
        a = e.add("a.txt", "a")
        p = e.plan({"op": "trash", "ids": [a]})
        assert p["expiresAt"] == t[0] + 1800
        for pid, h in ((p["planId"], "0" * 64), ("01NOPE", p["planHash"])):
            with pytest.raises(SiftError) as ei:
                e.org.apply(pid, h)
            assert ei.value.code == "E_PLAN_STALE"
        t[0] += 1801
        with pytest.raises(SiftError) as ei:
            e.org.apply(p["planId"], p["planHash"])
        assert ei.value.code == "E_PLAN_STALE"
        assert os.path.exists(e.path("a.txt"))
        p2 = e.plan({"op": "trash", "ids": [a]})
        e.apply(p2)
        with pytest.raises(SiftError) as ei:             # a plan is used once
            e.org.apply(p2["planId"], p2["planHash"])
        assert ei.value.code == "E_PLAN_STALE"
    finally:
        e.close()


def test_plan_too_big(env):
    with pytest.raises(SiftError) as ei:
        env.plan({"op": "trash", "ids": list(range(1, 5003))})
    assert ei.value.code == "E_PLAN_TOO_BIG"


def test_bad_requests(env):
    for req in ({"op": "nope"}, {"op": "trash", "ids": "1"}, {"op": "move", "ids": [1]},
                {"op": "move", "ids": [1], "dest": {"path": "relative"}},
                {"op": "move", "ids": [1], "dest": {"rootId": 1, "rel": "../x"}},
                {"op": "move", "ids": [1], "dest": {"rootId": 1}, "template": "{evil}"},
                {"op": "rename", "items": "x"}, {"op": "dedupe"}, {"op": "undo"}, "x"):
        with pytest.raises(SiftError) as ei:
            env.plan(req)
        assert ei.value.code == "E_BAD_REQUEST", req


def test_cross_volume_destination_is_skipped(env, monkeypatch):
    a = env.add("a.txt", "a")
    other = os.path.join(os.path.dirname(env.root), "elsewhere")
    os.makedirs(other)
    real = fsops.device_of
    monkeypatch.setattr(fsops, "device_of", lambda p: 999 if p.startswith(other) else real(p))
    p = env.plan({"op": "move", "ids": [a], "dest": {"path": other}})
    assert p["items"][0]["status"] == "skip" and p["items"][0]["reason"] == planner.R_DIFFERENT_DRIVE


def test_volume_without_rename_excl_is_refused(env, monkeypatch):
    a = env.add("a.txt", "a")
    monkeypatch.setattr(fsops, "supports_rename_excl", lambda p: False)
    p = env.plan({"op": "rename", "items": [{"id": a, "newName": "b.txt"}]})
    assert p["items"][0]["status"] == "skip"


def test_no_trash_volume_items_skipped_with_warning(tmp_path):
    e = Env(tmp_path)
    e.open(trash=DirTrash(str(tmp_path / "T"), unsupported=(os.path.realpath(e.files),)))
    try:
        a, b = e.add("a.txt", "a"), e.add("b.txt", "b")
        p = e.plan({"op": "trash", "ids": [a, b]})
        assert [i["status"] for i in p["items"]] == ["skip", "skip"]
        assert {"code": "no_trash", "message": planner.MSG["no_trash"], "count": 2} in p["warnings"]
    finally:
        e.close()


def test_warnings_outside_root_names_only_in_cloud(env):
    a = env.add("a.txt", "a", sensitivity=1)
    outside = os.path.join(os.path.dirname(env.root), *(("OneDrive", "x") if WINDOWS else ("Library", "Mobile Documents", "x")))
    os.makedirs(outside)
    p = env.plan({"op": "move", "ids": [a], "dest": {"path": outside}})
    codes = {w["code"] for w in p["warnings"]}
    assert codes == {"outside_root", "names_only", "in_cloud"}


def test_excluded_destination_counts_as_outside_root(env):
    env.state.writer.run(lambda c: c.execute("UPDATE roots SET settings = ? WHERE id = 1",
                                             ('{"exclude": ["Private"]}',)))
    a = env.add("a.txt", "a")
    os.makedirs(env.path("Private"))
    p = env.plan({"op": "move", "ids": [a], "dest": {"rootId": 1, "rel": "Private"}})
    assert [w["code"] for w in p["warnings"]] == ["outside_root"]


def test_template_creates_mkdir_ops_not_shown_as_items(env):
    a = env.add("a.jpg", "a", kind="image", taken_at=1709460000.0)   # 2024-03-03
    p = env.plan({"op": "move", "ids": [a], "dest": {"rootId": 1, "rel": "Sorted"}, "template": "{yyyy}/{mm}"})
    assert [i["kind"] for i in p["items"]] == ["move"]
    assert p["items"][0]["dst"] == env.path("Sorted/2024/03/a.jpg")
    rec = env.org._plans[p["planId"]]
    assert [(o.kind, o.src) for o in rec.ops if o.kind == "mkdir"] == [
        ("mkdir", env.path("Sorted")), ("mkdir", env.path("Sorted/2024")), ("mkdir", env.path("Sorted/2024/03"))]
    assert [o.seq for o in rec.ops] == [1, 2, 3, 4]


def test_symlinks_and_folders_are_not_organized(env):
    os.symlink(__file__ if WINDOWS else "/etc/hosts", env.path("link"))
    lid = env.add("plain.txt", "p")
    env.state.writer.run(lambda c: c.execute("UPDATE files SET path = ?, rel_path = 'link', name = 'link' "
                                             "WHERE id = ?", (env.path("link"), lid)))
    p = env.plan({"op": "trash", "ids": [lid]})
    assert p["items"][0]["status"] == "skip"


def test_dataless_source_is_skipped(env, monkeypatch):
    a = env.add("a.txt", "a")
    from sift import fsutil
    monkeypatch.setattr(fsutil, "is_dataless", lambda st: True)
    p = env.plan({"op": "trash", "ids": [a]})
    assert p["items"][0]["reason"] == say("in iCloud, not downloaded")


def test_move_dest_rel_through_a_symlinked_folder_is_refused(env, tmp_path):
    """dest {rootId, rel} naming a symlinked folder inside the root: renamex_np would follow the link and the file
    would land outside the root while the index row kept the lexical path. Refused at plan time."""
    a = env.add("a.txt", "a")
    outside = tmp_path / "elsewhere"
    outside.mkdir()
    os.symlink(outside, env.path("Linked"))
    os.makedirs(env.path("real"))
    os.symlink(outside, env.path("real/inner"))
    for rel in ("Linked", "Linked/deeper", "real/inner", "real/inner/x"):
        with pytest.raises(SiftError) as ei:
            env.plan({"op": "move", "ids": [a], "dest": {"rootId": 1, "rel": rel}})
        assert ei.value.code == "E_BAD_REQUEST", rel
        assert "link" in ei.value.message, rel
    assert os.listdir(outside) == [] and os.path.isfile(env.path("a.txt"))
    # an ordinary (or not yet existing) folder under the root still plans normally
    p = env.plan({"op": "move", "ids": [a], "dest": {"rootId": 1, "rel": "real/new"}})
    assert p["items"][0]["dst"] == env.path("real/new/a.txt") and p["items"][0]["status"] == "ok"


def test_move_template_subfolder_that_is_a_symlink_is_skipped(env, tmp_path):
    a = env.add("a.jpg", "a", kind="image", taken_at=1709460000.0)   # 2024-03-03
    outside = tmp_path / "elsewhere"
    outside.mkdir()
    os.makedirs(env.path("Sorted"))
    os.symlink(outside, env.path("Sorted/2024"))
    p = env.plan({"op": "move", "ids": [a], "dest": {"rootId": 1, "rel": "Sorted"}, "template": "{yyyy}/{mm}"})
    assert [(i["status"], i["reason"]) for i in p["items"]] == [("skip", "that folder is a link")]
