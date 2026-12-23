"""P05 privacy and file RPCs (docs/SPEC.md §5.5, §6.2, §9.3, §9.7, §12, §14.1 P05): privacyReport, exportIndex,
wipeAll (everything §5.5 lists is removed except app/ and launch-target, after an orderly shutdown with
`bye {reason:'wipe'}`), open/reveal/quickLook/markOpened through sift.shell.native, and the P05 method table."""
from __future__ import annotations

import json
import os
import sqlite3
import time
from pathlib import Path

import pytest

from api_helpers import NOW, add_file, add_root, wait_until
from sift import net, paths
from sift.errors import E_BAD_REQUEST, E_NOT_FOUND, E_OFFLINE, SiftError

P05_METHODS = {"search", "facets", "home", "matches", "getFile", "getText", "open", "reveal", "quickLook", "markOpened",
               "listTags", "tagFiles", "untagFiles", "renameTag", "deleteTag", "setFavorite", "dismissLabel",
               "listSaved", "saveSearch", "renameSaved", "deleteSaved", "getSettings", "setSettings",
               "privacyReport", "exportUserData", "importUserData", "exportIndex", "wipeAll"}


def _err(fn, *a):
    with pytest.raises(SiftError) as ei:
        fn(*a)
    return ei.value.code


def test_p05_method_table():
    import importlib
    got = {}
    for mod in ("search", "files", "tags", "saved", "settings_rpc", "privacy"):
        m = importlib.import_module(f"sift.rpc.{mod}")
        for name in m.METHODS:
            assert name not in got, name
            got[name] = mod
    assert set(got) == P05_METHODS
    contract = (paths.static_dir() / "engine" / "contract.js").read_text("utf-8")
    for name in P05_METHODS:
        assert f"'{name}'" in contract, name                # every one is an RPC method of the contract


# ---------------------------------------------------------------------------------------------- privacy report

def test_privacy_report(api):
    class Sched:
        def sandbox_status(self):
            return {"light": "on", "heavy": "on", "render": "off"}
    api.state.services["scheduler"] = Sched()
    with api.state.journal_lock:
        api.state.journal.execute("INSERT INTO net_log(at, host, purpose, allowed) VALUES (?, 'huggingface.co', "
                                  "'model:whisper-base', 1), (?, 'evil.example', 'blocked', 0)", (NOW, NOW + 1))
    (paths.data_dir() / "models").mkdir(exist_ok=True)
    (paths.data_dir() / "models" / "m.bin").write_bytes(b"\0" * 1000)
    rep = api.call("privacyReport")
    labels = [l["label"] for l in rep["locations"]]
    assert labels[0] == "Search index" and len(labels) == 5
    assert all(isinstance(l["bytes"], int) and l["bytes"] >= 0 for l in rep["locations"])
    assert rep["locations"][0]["bytes"] > 0
    assert any(l["label"].startswith("Helpers") and l["bytes"] >= 1000 for l in rep["locations"])
    assert rep["network"]["allowedHosts"] == ["huggingface.co", "*.hf.co", "*.huggingface.co"]
    assert rep["network"]["log"][0] == {"at": NOW + 1, "host": "evil.example", "purpose": "blocked", "allowed": False}
    assert rep["network"]["log"][1]["allowed"] is True
    g = rep["guard"]
    assert g == {"engine": "mac", "sandbox": {"light": "on", "heavy": "on", "render": "off"},
                 "socketGuard": net.installed(), "blocked": net.blocked_count(), "ffmpegWhitelist": True}
    json.dumps(rep)


def test_export_index(api, tmp_path):
    r1 = api.call("exportIndex")
    r2 = api.call("exportIndex")
    assert r1["path"].startswith(str(tmp_path / "Downloads" / "Sift index ")) and r1["path"].endswith(".sqlite3")
    assert r2["path"].endswith(" (2).sqlite3")
    assert oct(os.stat(r1["path"]).st_mode & 0o777) == oct(0o600)
    c = sqlite3.connect(r1["path"])
    try:
        n = c.execute("SELECT count(*) FROM files").fetchone()[0]
        assert n == api.q("SELECT count(*) AS n FROM files")[0]["n"] and n > 0
        assert c.execute("PRAGMA integrity_check").fetchone()[0] == "ok"
    finally:
        c.close()


# ---------------------------------------------------------------------------------------------- wipe

def test_wipe_needs_typed_confirmation(api):
    for bad in ("delete", "", None, "DELETE ", 1):
        assert _err(api.call, "wipeAll", bad) == E_BAD_REQUEST
    assert getattr(api.state, "wipe_thread", None) is None


def test_wipe_all(api, data_dir, tmp_path):
    data = paths.data_dir()
    (data / "app").mkdir()
    (data / "app" / "keep.txt").write_text("installed release")
    (data / "launch-target").write_text("/path/to/run.sh\n")
    (data / "models" / "whisper").mkdir(parents=True)
    (data / "models" / "whisper" / "w.bin").write_bytes(b"model")
    paths.settings_json().write_text("{}")
    api.userdata.snapshot()
    (paths.cache_dir() / "thumbs" / "01").mkdir(parents=True)
    (paths.cache_dir() / "thumbs" / "01" / "1-s96.webp").write_bytes(b"RIFF")
    (paths.log_dir() / "sift.log").write_text("log line")
    user_folder = tmp_path / "Documents"
    user_folder.mkdir()
    (user_folder / "mine.txt").write_text("the user's own file")
    add_root(api, user_folder)
    add_file(api, 10, user_folder, "mine.txt")
    sub = api.state.bus.subscribe()
    assert api.call("wipeAll", "DELETE") is None
    api.state.wipe_thread.join(15)
    assert not api.state.wipe_thread.is_alive()
    assert api.byes == ["wipe"]
    events = []
    while (ev := sub.get(0.2)) is not None:
        events.append(ev)
    assert ("bye", {"reason": "wipe"}) in events
    assert sorted(os.listdir(data)) == ["app", "launch-target"]
    assert (data / "app" / "keep.txt").read_text() == "installed release"
    assert not (data / "cache").exists() and not (data / "logs").exists()
    assert (user_folder / "mine.txt").read_text() == "the user's own file"       # never touched
    # a second request while the first runs/ran is a no-op
    assert api.call("wipeAll", "DELETE") is None


def test_wipe_freezes_settings_and_stops_snapshots(api, monkeypatch):
    from sift.rpc import privacy
    from sift import constants
    monkeypatch.setitem(constants.C["userdata"], "snapshotDebounceSec", 0.2)
    api.call("tagFiles", [1], ["pending-snapshot"])          # a snapshot is scheduled ...
    privacy.wipe_now(api.state)                              # ... and must not run after the wipe
    time.sleep(0.5)
    assert not (paths.data_dir() / "userdata").exists() or not any((paths.data_dir() / "userdata").iterdir())
    s = api.state.settings
    assert s.update({"ui.window": {"w": 1, "h": 1, "x": 0, "y": 0}})["ui.sort"] in ("relevance", "newest")
    assert not paths.settings_json().exists()


# ---------------------------------------------------------------------------------------------- open / reveal / quick look

class FakeNative:
    def __init__(self):
        from sift.shell import native as real
        self.real = real
        self.log = []

    def is_launch_risky(self, path, kind=None):
        return self.real.is_launch_risky(path, kind)

    def open_default(self, path, kind=None):
        self.log.append(("open", path))
        return True

    def reveal(self, path):
        self.log.append(("reveal", path))

    def quick_look(self, paths_):
        self.log.append(("ql", tuple(paths_)))


@pytest.fixture
def native(monkeypatch):
    fake = FakeNative()
    from sift.rpc import files
    monkeypatch.setattr(files, "_native", lambda: fake)
    return fake


def test_open_reveal_quicklook(api, native, tmp_path):
    root = tmp_path / "lib"
    root.mkdir()
    for n in ("doc.pdf", "run.sh", "script.py"):
        (root / n).write_text("x")
    add_root(api, root)
    doc = add_file(api, 10, root, "doc.pdf", kind="pdf")
    sh_ = add_file(api, 10, root, "run.sh", kind="code")
    py = add_file(api, 10, root, "script.py", kind="code")
    assert api.call("open", doc) == {"opened": True, "revealed": False}
    assert native.log[-1] == ("open", str(root / "doc.pdf"))
    for risky in (sh_, py):                                 # risky types are revealed, never run
        assert api.call("open", risky) == {"opened": False, "revealed": True}
        assert native.log[-1][0] == "reveal"
    api.call("reveal", doc)
    assert native.log[-1] == ("reveal", str(root / "doc.pdf"))
    api.call("quickLook", doc)
    assert native.log[-1] == ("ql", (str(root / "doc.pdf"),))
    os.unlink(root / "doc.pdf")
    n = len(native.log)
    assert _err(api.call, "open", doc) == E_NOT_FOUND
    assert _err(api.call, "reveal", doc) == E_NOT_FOUND
    assert len(native.log) == n
    assert _err(api.call, "open", 999999) == E_NOT_FOUND
    offline = api.q("SELECT id FROM files WHERE root_id = 2 LIMIT 1")[0]["id"]
    assert _err(api.call, "open", offline) == E_OFFLINE
    api.write(lambda c: c.execute("UPDATE files SET status = 'trashed' WHERE id = ?", (py,)))
    assert _err(api.call, "quickLook", py) == E_NOT_FOUND


def test_reveal_takes_a_folder_inside_an_added_one_only(api, native, tmp_path):
    root, away = tmp_path / "lib", tmp_path / "away"
    (root / "Trips" / "2026").mkdir(parents=True)
    away.mkdir()
    (root / "link").symlink_to(away)
    (root / "note.txt").write_text("x")
    add_root(api, root)
    for rel, want in (("", root), (None, root), ("Trips/2026", root / "Trips" / "2026")):
        api.call("reveal", {"rootId": 10, "rel": rel})
        assert (native.log[-1][0], Path(native.log[-1][1])) == ("reveal", want)      # Windows takes both kinds of slash
    n = len(native.log)
    for place, code in (({"rootId": 10, "rel": "../away"}, E_BAD_REQUEST), ({"rootId": 10, "rel": "link"}, E_NOT_FOUND),
                        ({"rootId": 10, "rel": "note.txt"}, E_NOT_FOUND), ({"rootId": 10, "rel": "Gone"}, E_NOT_FOUND),
                        ({"rootId": 77, "rel": ""}, E_NOT_FOUND), ({"path": str(away)}, E_BAD_REQUEST), ({}, E_BAD_REQUEST)):
        assert _err(api.call, "reveal", place) == code, place
    api.write(lambda c: c.execute("UPDATE roots SET state = 'offline' WHERE id = 10"))
    assert _err(api.call, "reveal", {"rootId": 10, "rel": ""}) == E_OFFLINE
    assert len(native.log) == n


def test_places_are_told_without_opening_them(tmp_path, monkeypatch):
    """The sidebar lists Desktop, Documents … before they are added: on the Mac, opening one would make macOS ask."""
    from sift.rpc import system
    home = tmp_path / "home"
    moved = tmp_path / "Disk" / "Movies"
    for d in (home / "Documents", moved):
        d.mkdir(parents=True)
    (home / "Movies").symlink_to(moved)
    monkeypatch.setenv("HOME", str(home))
    opened = []
    for name in ("listdir", "scandir", "open"):
        monkeypatch.setattr(os, name, lambda *a, _n=name, **k: opened.append((_n, a)))
    got = system.places()
    monkeypatch.undo()
    assert opened == []
    assert [p["id"] for p in got] == ["desktop", "documents", "downloads", "pictures", "movies", "music"]
    paths = {p["name"]: p["path"] for p in got}
    assert paths["Documents"] == str(home.resolve() / "Documents")
    assert paths["Music"] == str(home.resolve() / "Music")           # listed without asking whether it is there
    assert paths["Movies"] == str(moved)


def test_mark_opened(api):
    t0 = time.time()
    api.call("markOpened", 1)
    assert api.q("SELECT last_opened FROM files WHERE id = 1")[0]["last_opened"] >= t0
    assert _err(api.call, "markOpened", 999999) == E_NOT_FOUND
    assert _err(api.call, "markOpened", "1") == E_BAD_REQUEST


# ---------------------------------------------------------------------------------------------- over HTTP

def test_rpcs_over_http(api, client):
    r = client.rpc("tagFiles", [1, 2], ["over-http"])
    assert r.status_code == 200 and r.json() == {"ok": True, "v": None}
    r = client.rpc("search", 'tag:"over-http"', {"mode": "submit"})
    body = r.json()
    assert body["ok"] and {h["id"] for h in body["v"]["hits"]} == {1, 2}
    r = client.rpc("tagFiles", [1], ["#bad"])
    assert r.status_code == 400 and r.json()["e"]["code"] == "E_BAD_REQUEST"
    r = client.rpc("getFile", 999999)
    assert r.status_code == 404 and r.json()["e"]["code"] == "E_NOT_FOUND"
    r = client.rpc("saveSearch", "Big videos", "x")
    assert r.status_code == 409 and r.json()["e"]["code"] == "E_CONFLICT"
    doc = client.rpc("exportUserData").json()["v"]
    r = client.rpc("importUserData", doc)
    assert r.status_code == 200 and r.json()["v"]["matched"] == len([e for e in doc["files"] if "origin" not in e])
