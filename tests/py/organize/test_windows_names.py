"""New names on Windows (organize/winnames.py): the cases and the words of tests/web/organize/windows.spec.mjs. Runs on every system."""
from __future__ import annotations

import os

import pytest

from engine_helper import WINDOWS
from sift.errors import SiftError
from sift.organize import planner


@pytest.fixture(autouse=True)
def windows(monkeypatch):
    monkeypatch.setattr(planner, "WINDOWS", True, raising=False)


def test_rename_says_why_the_name_is_another_one(env):
    names = {"a.txt": "What is this?.txt", "b.txt": "con.txt", "c.txt": "Ends with a dot.", "d.txt": "Plain name.txt", "e.txt": "???.txt", "f.txt": "tab\there.txt"}
    ids = {n: env.add(n, n) for n in names}
    env.add("con_.txt", "there")
    p = env.plan({"op": "rename", "items": [{"id": ids[n], "newName": new} for n, new in names.items()]})
    got = [(i["dst"] and os.path.basename(i["dst"]), i["status"], i.get("note") or i.get("reason")) for i in p["items"]]
    assert got[:5] == [
        ("What is this.txt", "ok", "Changed for Windows: names can\u2019t contain ?."),
        ("con_ (2).txt", "renamed", "Changed for Windows: \u201ccon.txt\u201d is a name Windows keeps for itself."),
        ("Ends with a dot", "ok", None), ("Plain name.txt", "ok", None), (None, "skip", "empty name")]
    assert [bool(i.get("changedForWindows")) for i in p["items"]][:5] == [True, True, False, False, False]
    w = next(w for w in p["warnings"] if w["code"] == "windows_names")
    assert w["message"] == "Some names were changed because Windows does not allow them. Each one says why."


def test_folders_and_moves(env):
    a, inc = env.add("a.txt", "a"), env.add("b.txt", "b")
    os.makedirs(env.path("Taxes"))
    p = env.plan({"op": "move", "ids": [a], "dest": {"rootId": 1, "rel": "Taxes/aux/What?"}})
    assert p["items"][0]["dst"] == env.path("Taxes/aux_/What/a.txt") and p["items"][0]["changedForWindows"]
    p = env.plan({"op": "move", "ids": [inc], "dest": {"rootId": 1, "rel": "Acme Inc."}})
    assert p["items"][0]["dst"] == env.path("Acme Inc/b.txt")
    assert p["items"][0]["note"] == "Changed for Windows: names can\u2019t start with a space or end with a dot or space."
    p = env.plan({"op": "newFolder", "dest": {"rootId": 1, "rel": ""}, "name": "Acme Inc."})
    assert p["items"][0]["dst"] == env.path("Acme Inc") and "end with a dot" in p["items"][0]["note"]
    with pytest.raises(SiftError):
        env.plan({"op": "newFolder", "dest": {"rootId": 1, "rel": ""}, "name": "???"})


@pytest.mark.skipif(WINDOWS, reason="os.makedirs of the test would drop the dot itself")
def test_what_is_there_keeps_its_name(env):
    a = env.add("a.txt", "a")
    os.makedirs(env.path("Acme Inc."))
    p = env.plan({"op": "move", "ids": [a], "dest": {"rootId": 1, "rel": "Acme Inc."}})
    assert p["items"][0]["dst"] == env.path("Acme Inc./a.txt") and "note" not in p["items"][0]
    odd = env.add("Old Inc./report.pdf", "x")
    p = env.plan({"op": "trash", "ids": [odd]})
    assert p["items"][0]["status"] == "skip" and "Recycle Bin" in p["items"][0]["reason"]


def test_suggested_names(env):
    a = env.add("IMG_0001.txt", "a")
    env.state.writer.run(lambda c: c.execute("UPDATE files SET junk_name = 1, smart_title = ? WHERE id = ?", ('Is "this" it? <draft>', a)))
    s = env.org.suggest_names([a])[0]["suggested"]
    assert s.split(" ", 1)[1] == "Is this it draft.txt"
