"""Recovery by identity and fault injection (§11.8, §14.5).

Each case kills a real child process (os._exit(137)) at one phase of one op, restarts (reopens the same data
dir), runs recovery, then applies 'finish' and 'undo' in turn. Invariants: no file lost (the multiset of SHA-256
over root + Trash never changes), nothing overwritten, no unrelated file moved (after finish the tree equals an
uncrashed reference run; after undo it equals the starting tree), no op left in 'intent', index rows agree with
the disk. Runs on the temp dir's volume (APFS) and, marked slow, on a case-sensitive APFS disk image."""
from __future__ import annotations

import json
import os
import subprocess
import sys

import pytest

from org_helpers import Env, listing, tree_hashes

HERE = os.path.dirname(os.path.abspath(__file__))
PHASES = ("before_intent", "after_intent", "after_op", "after_done")


# ------------------------------------------------------------------ scenarios: populate env, return (req, between)
def sc_rename(env):
    ids = [env.add(f"{n}.txt", f"content {n}") for n in "abc"]
    return {"op": "rename", "items": [{"id": i, "newName": f"renamed {k}.txt"} for k, i in enumerate(ids)]}, []


def sc_move(env):
    ids = [env.add(f"in/{n}.txt", f"content {n}") for n in "abc"]
    return {"op": "move", "ids": ids, "dest": {"rootId": 1, "rel": "out/deeper"}}, []


def sc_trash(env):
    ids = [env.add(f"{n}.txt", f"content {n}") for n in "abc"]
    env.tag(ids, ["keepme"])
    return {"op": "trash", "ids": ids}, []


def sc_dedupe(env):
    ids = [env.add(f"d{n}/same.bin", "identical bytes", content_hash="f" * 64, mtime=1_700_000_000 + k)
           for k, n in enumerate("abcd")]
    env.tag([ids[2]], ["work"])
    return {"op": "dedupe", "keepId": ids[0]}, []


def sc_case_only(env):
    ids = [env.add(f"{n}.txt", f"content {n}") for n in ("alpha", "beta", "gamma")]
    return {"op": "rename", "items": [{"id": i, "newName": n.upper() + ".txt"} for i, n in
                                      zip(ids, ("alpha", "beta", "gamma"))]}, []


def sc_suffix_at_execution(env):
    # mixed-case names: on a case-sensitive volume the conflict key is NFC only (no casefold), so the suffix
    # must be chosen with the volume's key, not core.naming.name_key
    ids = [env.add(f"{n}.txt", f"content {n}") for n in "abc"]
    return ({"op": "rename", "items": [{"id": i, "newName": f"{n}.txt"} for i, n in zip(ids, "XYZ")]},
            [["Y.txt", "created between preview and apply"]])


def sc_undo_restore(env):
    ids = [env.add(f"{n}.txt", f"content {n}") for n in "abc"]
    env.tag(ids, ["t"])
    _, b = env.run({"op": "trash", "ids": ids})
    return {"op": "undo", "batchId": b["id"]}, []


def sc_new_folder(env):
    env.add("in/a.txt", "content a")
    return {"op": "newFolder", "dest": {"rootId": 1, "rel": "in"}, "name": "Trips"}, []


def sc_undo_new_folder(env):
    env.add("a.txt", "content a")
    _, b = env.run({"op": "newFolder", "dest": {"rootId": 1, "rel": ""}, "name": "Trips"})
    return {"op": "undo", "batchId": b["id"]}, []


def sc_sort(env):
    for n in "abc":
        env.add(f"in/{n}.jpg", f"content {n}", kind="image", best_date=1_700_000_000)
    env.projects = []
    return {"op": "sort", "rules": [{"id": "r", "name": "", "enabled": True, "match": {"kinds": ["photos"]},
                                     "dest": {"rootId": 1, "rel": "Pictures"}, "template": "{yyyy}"}]}, []


SCENARIOS = {"new_folder": sc_new_folder, "undo_new_folder": sc_undo_new_folder, "sort": sc_sort, "rename": sc_rename, "move": sc_move, "trash": sc_trash, "dedupe": sc_dedupe, "case_only": sc_case_only,
             "suffix_at_execution": sc_suffix_at_execution, "undo_restore": sc_undo_restore}


# ------------------------------------------------------------------ volumes
def _dirs(tmp_path, volume, name):
    if volume is None:
        return tmp_path / name / "files", tmp_path / name / "Trash"
    import hashlib
    base = volume / (hashlib.sha1(str(tmp_path).encode()).hexdigest()[:12] + "-" + name)
    return base / "files", base / "Trash"


def _layout(env):
    return listing(env.root), listing(str(env.trash_dir))


def _dirs_of(env):
    """Every folder under the root (catches a leftover '.<name>.sift-<seq>' temp folder or a folder that an undo
    removed although Sift did not create it)."""
    out = []
    for dp, dn, _ in os.walk(env.root):
        out += [os.path.relpath(os.path.join(dp, n), env.root) for n in dn]
    return sorted(out)


def _check_index(env):
    """Every ok row points at an existing file; every trashed row at a file in the Trash."""
    rows = env.state.writer.run(lambda c: c.execute("SELECT id, path, status FROM files").fetchall())
    for r in rows:
        if r["status"] in ("ok", "trashed"):
            assert os.path.isfile(r["path"]), (r, listing(env.root))
        if r["status"] == "trashed":
            assert r["path"].startswith(str(env.trash_dir))


_REF: dict = {}


def _reference(tmp_path, volume, scenario):
    """Layout of an uncrashed run of the scenario (the same for every phase on one kind of volume, so it is cached
    per (scenario, volume kind): a case-sensitive APFS volume may lay files out differently from the boot volume)."""
    key = (scenario, "boot" if volume is None else "cs_apfs")
    if key not in _REF:
        _REF[key] = _reference_run(tmp_path, volume, scenario)
    return _REF[key]


def _reference_run(tmp_path, volume, scenario):
    files, trash = _dirs(tmp_path, volume, "ref")
    env = Env(tmp_path / "ref", files, trash).open()
    try:
        req, between = SCENARIOS[scenario](env)
        p = env.plan(req)
        for rel, content in between:
            with open(env.path(rel), "w") as f:
                f.write(content)
        env.apply(p)
        return _layout(env), _dirs_of(env)
    finally:
        env.close()


def _crash_case(tmp_path, volume, scenario, seq, phase, before_restart=None):
    ref_layout, ref_dirs = _reference(tmp_path, volume, scenario)
    files, trash = _dirs(tmp_path, volume, "run")
    base = tmp_path / "run"
    env = Env(base, files, trash).open()
    req, between = SCENARIOS[scenario](env)
    start_layout, start_dirs = _layout(env), _dirs_of(env)
    env.close()
    spec = tmp_path / "spec.json"
    spec.write_text(json.dumps({"base": str(base), "files": str(files), "trash": str(trash), "req": req,
                                "between": between}))
    envv = dict(os.environ, SIFT_FAULT=f"{seq}:{phase}", PYTHONPATH="")
    r = subprocess.run([sys.executable, os.path.join(HERE, "crash_child.py"), str(spec)], capture_output=True,
                       text=True, env=envv, timeout=120)
    assert r.returncode == 137, (r.returncode, r.stdout, r.stderr[-2000:])
    if before_restart is not None:
        # something the user does while Sift is not running; returns the folders the user made (they survive undo)
        start_dirs = sorted(set(start_dirs) | set(before_restart(files)))

    env = Env(base, files, trash).open()
    try:
        hashes = tree_hashes(env.root, str(env.trash_dir))
        notices = env.org.pending_recovery()
        assert len(notices) == 1, notices
        n = notices[0]
        bid = n["data"]["batchId"]
        assert n["code"] == "organize_interrupted" and n["id"] == f"organize_interrupted:{bid}"
        assert [a["args"] for a in n["actions"]] == [[bid, "undo"], [bid, "finish"], [bid, "leave"]]
        assert all(o["state"] != "intent" for o in env.ops(bid))
        assert env.org.journal.batch(bid)["state"] == "applying"
        assert tree_hashes(env.root, str(env.trash_dir)) == hashes          # recovery itself moved nothing lost
        _check_index(env)
        done_after_crash = n["data"]["done"]
        # finish the remaining ops
        fin = env.org.recover(bid, "finish")
        assert fin["op"] == req["op"]
        fb = env.apply(fin)
        assert fb["id"] == bid and fb["state"] == "done", env.ops(bid)
        assert _layout(env) == ref_layout
        assert _dirs_of(env) == ref_dirs
        assert tree_hashes(env.root, str(env.trash_dir)) == hashes
        _check_index(env)
        assert env.org.pending_recovery() == []
        # undo the whole batch
        u = env.org.plan({"op": "undo", "batchId": bid})
        ub = env.apply(u)
        assert ub["state"] in ("done", "partial")
        assert tree_hashes(env.root, str(env.trash_dir)) == hashes
        root_files, trash_files = _layout(env)
        expect_root = sorted(set(start_layout[0]) | {rel for rel, _ in between})
        if scenario == "undo_restore":
            # undoing the undo puts the files back into the Trash
            assert root_files == sorted(rel for rel, _ in between) and len(trash_files) == 3
        else:
            assert root_files == expect_root, (root_files, expect_root)
            assert trash_files == start_layout[1]
        assert _dirs_of(env) == start_dirs, (_dirs_of(env), start_dirs)
        _check_index(env)
        return done_after_crash
    finally:
        env.close()


@pytest.mark.parametrize("phase", PHASES)
@pytest.mark.parametrize("scenario", ["rename", "move", "trash", "dedupe", "case_only", "undo_restore"])
def test_fault_injection(tmp_path, scenario, phase, monkeypatch):
    monkeypatch.delenv("SIFT_FAULT", raising=False)
    seq = 3 if scenario == "move" else 2          # move: seq 1-2 are mkdir ops (out, out/deeper)
    _crash_case(tmp_path, None, scenario, seq, phase)


@pytest.mark.parametrize("seq", [1, 2])
@pytest.mark.parametrize("phase", PHASES)
def test_fault_injection_mkdir_ops(tmp_path, seq, phase, monkeypatch):
    """Kill during a journaled mkdir op (move: seq 1 = out, seq 2 = out/deeper)."""
    monkeypatch.delenv("SIFT_FAULT", raising=False)
    _crash_case(tmp_path, None, "move", seq, phase)


@pytest.mark.parametrize("phase", PHASES)
@pytest.mark.parametrize("scenario", ["new_folder", "undo_new_folder", "sort"])
def test_fault_injection_folders(tmp_path, scenario, phase, monkeypatch):
    """A new folder, its undo, and an auto-sort run (seq 3: the first move, after two mkdirs)."""
    monkeypatch.delenv("SIFT_FAULT", raising=False)
    _crash_case(tmp_path, None, scenario, 3 if scenario == "sort" else 1, phase)


@pytest.mark.parametrize("phase", ["after_intent", "after_op"])
def test_folder_made_by_the_user_during_a_crash_is_not_removed_by_undo(tmp_path, phase, monkeypatch):
    """Crash during mkdir of 'out'. If Sift had not made it yet (after_intent), the user makes 'out' before the
    relaunch: recovery must record created=false, so the undo after finish leaves the user's folder alone."""
    monkeypatch.delenv("SIFT_FAULT", raising=False)

    def user_makes_out(files):
        if not os.path.isdir(os.path.join(files, "out")):
            os.mkdir(os.path.join(files, "out"))
            return ["out"]
        return []
    _crash_case(tmp_path, None, "move", 1, phase, before_restart=user_makes_out)


@pytest.mark.parametrize("phase", PHASES)
def test_suffix_chosen_at_execution_survives_a_crash(tmp_path, phase, monkeypatch):
    monkeypatch.delenv("SIFT_FAULT", raising=False)
    done = _crash_case(tmp_path, None, "suffix_at_execution", 2, phase)
    if phase == "after_op":
        assert done == 2                           # op 2 (→ "Y (2).txt") was found by identity and counted done


def test_crash_between_trash_and_record_finds_the_item_by_inode(tmp_path, monkeypatch):
    monkeypatch.delenv("SIFT_FAULT", raising=False)
    base = tmp_path / "run"
    env = Env(base).open()
    req, _ = sc_trash(env)
    env.close()
    spec = tmp_path / "spec.json"
    spec.write_text(json.dumps({"base": str(base), "files": str(env.files), "trash": str(env.trash_dir), "req": req}))
    r = subprocess.run([sys.executable, os.path.join(HERE, "crash_child.py"), str(spec)], capture_output=True,
                       env=dict(os.environ, SIFT_FAULT="2:after_op"), timeout=120)
    assert r.returncode == 137
    env = Env(base, env.files, env.trash_dir).open()
    try:
        bid = env.org.journal.applying()[0]["id"]
        op2 = env.ops(bid)[1]
        assert op2["state"] == "intent" and op2["result_path"] is None
        env.org.pending_recovery()
        op2 = env.ops(bid)[1]
        assert op2["state"] == "done" and op2["result_path"] == os.path.join(str(env.trash_dir), "b.txt")
        assert op2["post"]["inode"] == op2["pre"]["inode"]
        assert env.row(op2["file_id"])["status"] == "trashed"
    finally:
        env.close()


def test_trash_item_not_found_needs_the_user(tmp_path, monkeypatch):
    monkeypatch.delenv("SIFT_FAULT", raising=False)
    base = tmp_path / "run"
    env = Env(base).open()
    req, _ = sc_trash(env)
    env.close()
    spec = tmp_path / "spec.json"
    spec.write_text(json.dumps({"base": str(base), "files": str(env.files), "trash": str(env.trash_dir), "req": req}))
    r = subprocess.run([sys.executable, os.path.join(HERE, "crash_child.py"), str(spec)], capture_output=True,
                       env=dict(os.environ, SIFT_FAULT="2:after_op"), timeout=120)
    assert r.returncode == 137
    moved = tmp_path / "user-moved-it"
    os.rename(os.path.join(str(env.trash_dir), "b.txt"), moved)      # the user dragged it out of the Trash
    env = Env(base, env.files, env.trash_dir).open()
    try:
        n = env.org.pending_recovery()[0]
        assert n["data"]["failed"] == 1 and len(n["data"]["needsAttention"]) == 1
        assert "Nothing was lost" not in n["message"] and "1 could not be found" in n["message"]
        bid = n["data"]["batchId"]
        assert env.ops(bid)[1]["state"] == "failed"
        assert env.org.recover(bid, "leave") is None
        assert env.org.journal.batch(bid)["state"] == "partial"
        assert [o["state"] for o in env.ops(bid)] == ["done", "failed", "skipped"]
    finally:
        env.close()


def test_recover_undo_of_an_interrupted_batch(tmp_path, monkeypatch):
    monkeypatch.delenv("SIFT_FAULT", raising=False)
    base = tmp_path / "run"
    env = Env(base).open()
    req, _ = sc_rename(env)
    start = _layout(env)
    env.close()
    spec = tmp_path / "spec.json"
    spec.write_text(json.dumps({"base": str(base), "files": str(env.files), "trash": str(env.trash_dir), "req": req}))
    r = subprocess.run([sys.executable, os.path.join(HERE, "crash_child.py"), str(spec)], capture_output=True,
                       env=dict(os.environ, SIFT_FAULT="3:before_intent"), timeout=120)
    assert r.returncode == 137
    env = Env(base, env.files, env.trash_dir).open()
    try:
        env.state.notices.update({n["id"]: n for n in env.org.pending_recovery()})
        bid = env.org.journal.applying()[0]["id"]
        plan = env.org.recover(bid, "undo")
        assert plan["totals"]["count"] == 2
        env.apply(plan)
        assert _layout(env) == start
        assert env.org.journal.batch(bid)["state"] == "undone"
        assert [o["state"] for o in env.ops(bid)] == ["undone", "undone", "skipped"]
        assert env.state.notices == {}
    finally:
        env.close()


def test_recover_undo_with_nothing_done_settles_the_batch(tmp_path, monkeypatch):
    """Crash before the first file op (only the mkdir ops ran): recoverBatch undo has 0 items, but applying it
    still settles the original batch (no notice at the next launch) and removes the folders Sift made."""
    monkeypatch.delenv("SIFT_FAULT", raising=False)
    base = tmp_path / "run"
    env = Env(base).open()
    req, _ = sc_move(env)
    start, start_dirs = _layout(env), _dirs_of(env)
    env.close()
    spec = tmp_path / "spec.json"
    spec.write_text(json.dumps({"base": str(base), "files": str(env.files), "trash": str(env.trash_dir), "req": req}))
    r = subprocess.run([sys.executable, os.path.join(HERE, "crash_child.py"), str(spec)], capture_output=True,
                       env=dict(os.environ, SIFT_FAULT="3:before_intent"), timeout=120)
    assert r.returncode == 137
    env = Env(base, env.files, env.trash_dir).open()
    try:
        env.state.notices.update({n["id"]: n for n in env.org.pending_recovery()})
        bid = env.org.journal.applying()[0]["id"]
        assert env.state.notices[f"organize_interrupted:{bid}"]["data"]["done"] == 0
        assert "out/deeper" in _dirs_of(env)
        plan = env.org.recover(bid, "undo")
        assert plan["totals"]["count"] == 0
        ub = env.apply(plan)
        assert ub["state"] == "done"
        assert env.org.journal.batch(bid)["state"] == "undone"
        assert [o["state"] for o in env.ops(bid) if o["kind"] != "mkdir"] == ["skipped"] * 3
        assert env.state.notices == {}
        assert env.org.pending_recovery() == []        # the next launch does not ask again
        assert _layout(env) == start and _dirs_of(env) == start_dirs
    finally:
        env.close()


@pytest.mark.slow
@pytest.mark.parametrize("scenario", ["rename", "move", "trash", "dedupe", "case_only", "undo_restore",
                                      "suffix_at_execution", "mkdir"])
def test_fault_injection_case_sensitive_apfs(tmp_path, cs_volume, scenario, monkeypatch):
    monkeypatch.delenv("SIFT_FAULT", raising=False)
    seqs = {"move": [3], "mkdir": [1, 2]}.get(scenario, [2])
    for seq in seqs:
        for phase in PHASES:
            sub = tmp_path / f"{seq}-{phase}"
            sub.mkdir()
            _crash_case(sub, cs_volume, "move" if scenario == "mkdir" else scenario, seq, phase)


# ------------------------------------------------------------------ _resolve_op unit cases (every intent state)
def _intent(env, kind, src, res=None, tmp=None):
    st = os.lstat(src) if os.path.lexists(src) else None
    pre = {"size": st.st_size, "mtime": st.st_mtime, "inode": st.st_ino, "volumeUuid": None} if st else {}
    return {"kind": kind, "src": src, "result_path": res, "temp_path": tmp, "pre": pre}


def test_resolve_intent_states(env):
    from sift.organize import recovery
    org = env.org
    p = env.path
    for n in ("a", "b", "c", "d", "e"):
        with open(p(n + ".txt"), "w") as f:
            f.write(n * 3)
    # not executed yet → pending
    op = _intent(env, "rename", p("a.txt"), p("a2.txt"))
    assert recovery._resolve_op(org, op)[0] == "pending"
    # executed → done with post
    op = _intent(env, "move", p("b.txt"), p("b2.txt"))
    os.rename(p("b.txt"), p("b2.txt"))
    state, extra = recovery._resolve_op(org, op)
    assert state == "done" and extra["post"]["inode"] == op["pre"]["inode"]
    # case-only: the first step happened (file at the temp name) → finished to the final name
    op = _intent(env, "rename", p("c.txt"), p("C.txt"), p(".c.txt.sift-0003"))
    os.rename(p("c.txt"), p(".c.txt.sift-0003"))
    state, extra = recovery._resolve_op(org, op)
    assert state == "done" and extra["result_path"] == p("C.txt") and "C.txt" in os.listdir(env.root)
    # case-only fully done: both names resolve to the same file on this volume, the listing decides → done
    op = _intent(env, "rename", p("d.txt"), p("D.txt"), p(".d.txt.sift-0004"))
    os.rename(p("d.txt"), p("D.txt"))
    assert recovery._resolve_op(org, op)[0] == "done"
    # case-only not started → pending
    op = _intent(env, "rename", p("e.txt"), p("E.txt"), p(".e.txt.sift-0005"))
    assert recovery._resolve_op(org, op)[0] == "pending"
    # a different file at result_path, src gone → failed (never "done" by existence alone)
    op = _intent(env, "rename", p("a.txt"), p("zz.txt"))
    os.rename(p("a.txt"), p("moved-away.txt"))
    with open(p("zz.txt"), "w") as f:
        f.write("aaa")
    assert recovery._resolve_op(org, op)[0] == "failed"
    # mkdir: nothing made yet → pending
    def mk(name, inode=None):
        return {"kind": "mkdir", "src": p(name), "result_path": p(name), "temp_path": p(f".{name}.sift-0001"),
                "pre": {}, "post": {"inode": inode} if inode is not None else None}
    assert recovery._resolve_op(org, mk("newdir"))[0] == "pending"
    # somebody else made the folder (no temp folder, inode unknown or different) → done, created false
    os.mkdir(p("newdir"))
    assert recovery._resolve_op(org, mk("newdir")) == ("done", {"result_path": p("newdir"),
                                                                "post": {"created": False}})
    assert recovery._resolve_op(org, mk("newdir", os.lstat(p("newdir")).st_ino + 1))[1]["post"] == {"created": False}
    # the folder carries the journaled inode → Sift made it
    ino = os.lstat(p("newdir")).st_ino
    assert recovery._resolve_op(org, mk("newdir", ino))[1]["post"] == {"created": True, "inode": ino}
    # Sift's temp folder is still there → renamed into place, created true
    os.mkdir(p(".made.sift-0001"))
    ino = os.lstat(p(".made.sift-0001")).st_ino
    state, extra = recovery._resolve_op(org, mk("made", ino))
    assert state == "done" and extra["post"] == {"created": True, "inode": ino}
    assert os.path.isdir(p("made")) and not os.path.exists(p(".made.sift-0001"))
    # temp folder there, but somebody else's folder took the name meanwhile → temp removed, created false
    os.mkdir(p(".theirs.sift-0001"))
    os.mkdir(p("theirs"))
    assert recovery._resolve_op(org, mk("theirs"))[1]["post"] == {"created": False}
    assert not os.path.exists(p(".theirs.sift-0001")) and os.path.isdir(p("theirs"))
