"""Open with (docs/SPEC.md §9.7): the list for file ids, the ids of apps, the choice for a type, the questions, and that the page
can neither name an app nor reach a file Sift would not open. The system's calls are faked: nothing is started here."""
from __future__ import annotations

import json
import os
import sys

import pytest

from api_helpers import add_file, add_root
from sift import fsutil
from sift.errors import E_BAD_REQUEST, E_DATALESS, E_IO, E_NOT_FOUND, E_OFFLINE, E_READONLY_INDEX, E_UNSUPPORTED, SiftError
from sift.rpc import openwith as OW

QT, VLC, EDIT, TERM = (f"/Applications/{n}.app" for n in ("QuickTime Player", "VLC", "TextEdit", "Terminal"))
OPENS = {"mov": [QT, VLC], "mp4": [QT, VLC], "txt": [EDIT], "sh": [TERM, EDIT], "heic": [EDIT]}


def _app(path):
    name = os.path.basename(path)[:-4]
    return {"path": path, "bundle": "test." + name.replace(" ", ""), "name": name, "version": "1.0"}


class FakeShell:
    LIST = True

    def __init__(self):
        self.there = {QT, VLC, EDIT, TERM}
        self.log, self.asked = [], []
        self.dialogs, self.yes, self.picked, self.fails = True, True, VLC, False

    def describe(self, app):
        return _app(app) if app in self.there else None

    def default_app(self, path):
        a = OPENS.get(path.rsplit(".", 1)[-1])
        return a[0] if a else None

    def apps_for(self, path):
        return [_app(a) for a in OPENS.get(path.rsplit(".", 1)[-1], []) if a in self.there]

    def find(self, bundle, path):
        return path if path in self.there else None

    def icon(self, app):
        return "data:image/png;base64,AA=="

    def open_files(self, paths, app):
        if self.fails:
            raise SiftError(E_IO, "no")
        self.log.append((tuple(os.path.basename(p) for p in paths), app))

    def has_dialogs(self):
        return self.dialogs

    def pick_app(self, message):
        self.asked.append(message)
        return self.picked

    def confirm(self, title, text):
        self.asked.append(title)
        return self.yes


@pytest.fixture
def shell(monkeypatch):
    fake = FakeShell()
    monkeypatch.setattr(OW, "_shell", lambda: fake)
    monkeypatch.setattr(OW, "OFFERS", OW.Offers())
    return fake


@pytest.fixture
def lib(api, shell, tmp_path, monkeypatch):
    """Files by name -> id, with a plain Open that only takes notes."""
    from sift.rpc import files
    from sift.shell import native as real
    root = tmp_path.resolve() / "lib"
    root.mkdir()
    add_root(api, root)
    kinds = {"mov": "video", "mp4": "video", "txt": "text", "sh": "code", "zzz": "other"}
    ids = {}
    for n in ("a.mov", "b.mov", "c.mp4", "n.txt", "run.sh", "x.zzz"):
        (root / n).write_text("x")
        ids[n] = add_file(api, 10, root, n, kind=kinds[n.rsplit(".", 1)[1]])

    class Native:
        is_launch_risky = staticmethod(real.is_launch_risky)

        def open_default(self, path, kind=None):
            shell.log.append(((os.path.basename(path),), "default"))
            return True

        def reveal(self, path):
            shell.log.append(((os.path.basename(path),), "reveal"))
    n = Native()
    monkeypatch.setattr(files, "_native", lambda: n)
    ids["root"] = root
    return ids


def _err(fn, *a):
    with pytest.raises(SiftError) as ei:
        fn(*a)
    return ei.value.code


def _id(d, name):
    return next(a["id"] for a in d["apps"] if a["name"] == name)


def test_the_list_has_the_default_app_first_and_no_paths(api, lib):
    d = api.call("openWithApps", [lib["a.mov"]])
    assert [(a["name"], a["default"]) for a in d["apps"]] == [("QuickTime Player", True), ("VLC", False)]
    assert (d["other"], d["ext"], d["always"]) == (True, "mov", None)
    assert "/Applications" not in json.dumps(d) and all(len(a["id"]) >= 16 for a in d["apps"])
    assert api.call("appIcons", [d["apps"][0]["id"], "nope"]) == {d["apps"][0]["id"]: "data:image/png;base64,AA=="}
    assert api.call("openWithApps", [lib["x.zzz"]])["apps"] == []


def test_only_ids_of_a_list_made_for_these_files_are_taken(api, lib, shell):
    d = api.call("openWithApps", [lib["a.mov"]])
    for bad in (VLC, "/bin/sh", "VLC", "", "../x", None, 7, ["x"], {"path": VLC}):
        assert _err(api.call, "openWith", [lib["a.mov"]], bad) == E_NOT_FOUND
    assert _err(api.call, "openWith", [lib["n.txt"]], _id(d, "VLC")) == E_NOT_FOUND           # another file
    assert _err(api.call, "openWith", [lib["a.mov"], lib["b.mov"]], _id(d, "VLC")) == E_NOT_FOUND
    assert shell.log == []
    r = api.call("openWith", [lib["a.mov"]], _id(d, "VLC"))
    assert r == {"opened": 1, "skipped": 0, "cancelled": False, "app": "VLC", "remembered": False}
    assert shell.log == [(("a.mov",), VLC)]
    assert api.q("SELECT last_opened FROM files WHERE id = ?", (lib["a.mov"],))[0]["last_opened"] > 0
    shell.there.discard(VLC)
    assert _err(api.call, "openWith", [lib["a.mov"]], _id(d, "VLC")) == E_NOT_FOUND


def test_a_list_runs_out(api, lib, monkeypatch):
    d = api.call("openWithApps", [lib["a.mov"]])
    later = OW.time.monotonic() + OW.LIST_SEC + 1
    monkeypatch.setattr(OW.time, "monotonic", lambda: later)
    assert _err(api.call, "openWith", [lib["a.mov"]], _id(d, "VLC")) == E_NOT_FOUND


def test_files_that_may_not_be_opened(api, lib, shell, tmp_path, monkeypatch):
    movie = lib["a.mov"]
    app = _id(api.call("openWithApps", [movie, lib["b.mov"]]), "VLC")
    for bad in ("1", True, -1, 1.5, None, "/etc/passwd"):
        assert _err(api.call, "openWithApps", [bad]) == E_BAD_REQUEST
    for bad in ([], None, "x", {}, list(range(1, 102))):
        assert _err(api.call, "openWithApps", bad) == E_BAD_REQUEST
    assert _err(api.call, "openWithApps", [999999]) == E_NOT_FOUND
    offline = api.q("SELECT id FROM files WHERE root_id = 2 LIMIT 1")[0]["id"]
    assert _err(api.call, "openWithApps", [offline]) == E_OFFLINE
    # only in the cloud
    monkeypatch.setattr(fsutil, "is_dataless", lambda st: True)
    assert _err(api.call, "openWith", [movie], app) == E_DATALESS
    monkeypatch.undo()
    monkeypatch.setattr(OW, "_shell", lambda: shell)
    assert shell.log == []


@pytest.mark.skipif(sys.platform == "win32", reason="links need a permission on Windows")
def test_links_and_other_folders(api, lib, shell):
    root = lib["root"]
    outside = root.parent / "outside"
    outside.mkdir()
    (outside / "a.mov").write_text("x")
    movie = lib["a.mov"]
    app = _id(api.call("openWithApps", [movie]), "VLC")
    (root / "a.mov").unlink()
    (root / "a.mov").symlink_to(outside / "a.mov")
    assert _err(api.call, "openWith", [movie], app) == E_NOT_FOUND
    # a folder on the way was replaced by a link to somewhere else
    (root / "sub").symlink_to(outside)
    assert _err(api.call, "openWithApps", [add_file(api, 10, root, "sub/a.mov", kind="video")]) == E_NOT_FOUND
    # a row that points out of its folder
    api.write(lambda c: c.execute("UPDATE files SET path = ? WHERE id = ?", (str(outside / "a.mov"), lib["b.mov"])))
    assert _err(api.call, "openWithApps", [lib["b.mov"]]) == E_NOT_FOUND
    # the folder was taken out of Sift
    api.write(lambda c: c.execute("DELETE FROM roots WHERE id = 10"))
    assert _err(api.call, "openWithApps", [lib["c.mp4"]]) == E_NOT_FOUND
    assert shell.log == []


def test_the_choice_for_a_type(api, lib, shell):
    movie = lib["a.mov"]
    api.call("open", movie)
    assert shell.log.pop() == (("a.mov",), "default")
    r = api.call("openWith", [movie], _id(api.call("openWithApps", [movie]), "VLC"), {"always": True})
    assert r["remembered"] is True
    shell.log.clear()
    assert api.call("open", lib["b.mov"]) == {"opened": True, "revealed": False}
    assert api.call("open", lib["c.mp4"]) == {"opened": True, "revealed": False}
    assert shell.log == [(("b.mov",), VLC), (("c.mp4",), "default")]
    d = api.call("openWithApps", [movie])
    assert d["always"] == "VLC" and (d["apps"][0]["name"], d["apps"][0]["default"]) == ("VLC", True) and not d["apps"][1]["default"]
    # another app once does not change the choice
    api.call("openWith", [movie], _id(d, "QuickTime Player"))
    rules = api.call("openWithRules")
    assert rules == [{"ext": "mov", "app": "VLC", "missing": False, "icon": "data:image/png;base64,AA=="}]
    # it is not a setting: the page can neither read nor write it as one
    assert OW.KEY not in api.call("getSettings")
    assert _err(api.call, "setSettings", {OW.KEY: {"mov": {"path": "/bin/sh", "bundle": "", "name": "x"}}}) == E_BAD_REQUEST
    # the app is deleted: the default app, and its name is told
    shell.there.discard(VLC)
    shell.log.clear()
    assert api.call("open", movie) == {"opened": True, "revealed": False, "appGone": "VLC"}
    assert shell.log == [(("a.mov",), "default")] and api.call("openWithRules")[0]["missing"] is True
    api.call("forgetOpenWith", "mov")
    assert api.call("openWithRules") == [] and api.call("open", movie) == {"opened": True, "revealed": False}


def test_the_app_refuses(api, lib, shell):
    movie = lib["a.mov"]
    app = _id(api.call("openWithApps", [movie]), "VLC")
    api.call("openWith", [movie], app, {"always": True})
    shell.fails = True
    assert _err(api.call, "openWith", [movie], app) == E_IO
    assert _err(api.call, "open", movie) == E_IO
    api.call("forgetOpenWith", "mov")
    assert _err(api.call, "openWith", [movie], app, {"always": True}) == E_IO
    assert api.call("openWithRules") == []                                      # what did not open is not kept


def test_several_files(api, lib, shell):
    both = [lib["a.mov"], lib["c.mp4"]]
    d = api.call("openWithApps", both)
    assert [a["name"] for a in d["apps"]] == ["QuickTime Player", "VLC"] and d["ext"] is None
    r = api.call("openWith", both, _id(d, "VLC"), {"always": True})
    assert (r["opened"], r["remembered"]) == (2, False) and shell.log == [(("a.mov", "c.mp4"), VLC)]
    assert api.call("openWithApps", [lib["a.mov"], lib["n.txt"]])["apps"] == []           # no app opens both
    # one of them is gone meanwhile: the other one opens, and the answer says so
    (lib["root"] / "c.mp4").unlink()
    r = api.call("openWith", both, _id(d, "VLC"))
    assert (r["opened"], r["skipped"]) == (1, 1)
    # different defaults: none is marked
    api.call("openWith", [lib["a.mov"]], _id(api.call("openWithApps", [lib["a.mov"]]), "VLC"), {"always": True})
    (lib["root"] / "c.mp4").write_text("x")
    assert not any(a["default"] for a in api.call("openWithApps", both)["apps"])


def test_many_files_are_asked_about(api, lib, shell):
    root = lib["root"]
    ids = []
    for i in range(OW.ASK_FROM + 1):
        (root / f"m{i}.mov").write_text("x")
        ids.append(add_file(api, 10, root, f"m{i}.mov", kind="video"))
    app = _id(api.call("openWithApps", ids), "VLC")
    shell.yes = False
    assert api.call("openWith", ids, app)["cancelled"] is True
    assert shell.asked == ["Open 11 files with VLC?"] and shell.log == []
    api.call("openWith", ids[:-1], app)                                         # ten are not many
    assert len(shell.asked) == 1 and len(shell.log[-1][0]) == 10
    shell.dialogs = False
    assert _err(api.call, "openWith", ids, app) == E_UNSUPPORTED


def test_a_file_that_can_run_code_is_asked_about_and_never_kept(api, lib, shell):
    script = lib["run.sh"]
    assert api.call("open", script) == {"opened": False, "revealed": True}       # as before
    shell.log.clear()
    d = api.call("openWithApps", [script])
    assert d["ext"] is None and [a["name"] for a in d["apps"]] == ["Terminal", "TextEdit"]
    shell.yes = False
    assert api.call("openWith", [script], _id(d, "Terminal"), {"always": True})["cancelled"] is True and shell.log == []
    shell.yes = True
    r = api.call("openWith", [script], _id(d, "TextEdit"), {"always": True})
    assert r["opened"] == 1 and r["remembered"] is False and api.call("openWithRules") == []
    assert shell.asked == ["Open “run.sh” with Terminal?", "Open “run.sh” with TextEdit?"]
    # a choice that got into the index some other way does not run it either
    api.write(lambda c: c.execute("INSERT INTO settings(key, value) VALUES (?, ?)", (OW.KEY, json.dumps({"sh": {"bundle": "", "path": TERM, "name": "T"}}))))
    shell.log.clear()
    assert api.call("open", script) == {"opened": False, "revealed": True} and shell.log == [(("run.sh",), "reveal")]
    shell.dialogs = False
    assert _err(api.call, "openWith", [script], _id(d, "TextEdit")) == E_UNSUPPORTED


def test_other_app_through_the_dialog(api, lib, shell):
    movie = lib["a.mov"]
    shell.picked = None
    assert api.call("openWith", [movie], "other")["cancelled"] is True and shell.log == []
    shell.picked = "/usr/bin/true"                                              # not an app
    assert _err(api.call, "openWith", [movie], "other") == E_BAD_REQUEST
    shell.picked = EDIT
    r = api.call("openWith", [movie], "other", {"always": True})
    assert r["remembered"] and shell.log == [(("a.mov",), EDIT)]
    assert [a["name"] for a in api.call("openWithApps", [movie])["apps"]] == ["TextEdit", "QuickTime Player", "VLC"]
    shell.dialogs = False
    assert api.call("openWithApps", [movie])["other"] is False
    assert _err(api.call, "openWith", [movie], "other") == E_UNSUPPORTED
    assert _err(api.call, "openWith", [movie], "other", {"always": "yes"}) == E_BAD_REQUEST


def test_damaged_choices_are_ignored(api, lib, shell):
    for bad in ('"x"', "[1]", '{"mov": 7}', '{"mov": {"path": 1}}', "{"):
        api.write(lambda c: c.execute("INSERT OR REPLACE INTO settings(key, value) VALUES (?, ?)", (OW.KEY, bad)))
        assert api.call("openWithRules") == [] and api.call("open", lib["a.mov"])["opened"] is True


def test_over_http_and_in_the_log(api, client, lib, shell, caplog):
    r = client.rpc("openWithApps", [lib["a.mov"]])
    assert r.status_code == 200
    assert client.rpc("openWith", [lib["a.mov"]], VLC).status_code == 404
    with caplog.at_level("INFO", logger="sift"):
        assert client.rpc("openWith", [lib["a.mov"]], _id(r.json()["v"], "VLC")).status_code == 200
    assert "VLC" not in caplog.text and "a.mov" not in caplog.text


@pytest.mark.skipif(sys.platform != "darwin", reason="macOS' own answers")
def test_what_macos_says(tmp_path):
    """Only asked, nothing is opened."""
    from sift.shell import openwith as S
    p = tmp_path / "a.txt"
    p.write_text("x")
    apps = S.apps_for(str(p))
    edit = next(a for a in apps if a["bundle"] == "com.apple.TextEdit")
    assert edit["name"] and not edit["name"].endswith(".app") and len({a["bundle"] or a["path"] for a in apps}) == len(apps)
    assert S.default_app(str(p)).endswith(".app")
    assert S.icon(edit["path"]).startswith("data:image/png;base64,") and len(S.icon(edit["path"])) > 200
    assert S.find("com.apple.TextEdit", "/nowhere/TextEdit.app") == edit["path"]
    assert S.find("test.sift.no-such-app", "/nowhere/X.app") is None and S.describe("/usr/bin") is None
    assert S.has_dialogs() is False
