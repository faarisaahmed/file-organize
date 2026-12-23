"""Code folders on the Mac (docs/progress/CODEFOLDERS-MAC.md): the scan honours ignore files, virtualenv markers and
project build folders without listing what it skips; the skip report and its counts; the large-folder question; include /
respectGitignore; partial passes and watcher events with the root's own rules; generated code is names-only."""
from __future__ import annotations

import json
import os
import shutil
import sys
import time
from pathlib import Path

import pytest

from pl_helpers import add_and_scan, drain, make_pipeline, q, q1, write
from pl_helpers import pstate, lib  # noqa: F401 (fixtures)
from sift.errors import SiftError
from sift.pipeline import roots as roots_mod
from sift.pipeline import scan, skips
from sift.pipeline.watch import DirtyDirWatcher

REPO = Path(__file__).resolve().parents[3]


def at(p) -> str:
    """A path as the engine has it (on Windows /C:/..., docs/WINDOWS-APP.md)."""
    return os.path.realpath(str(p))


def rels(st) -> set:
    return {r["rel_path"] for r in q(st, "SELECT rel_path FROM files WHERE status = 'ok'")}


def workspace(lib: Path) -> None:
    """One git project, one Python project with an oddly named venv, one personal folder with a build/."""
    write(lib / "web" / ".git" / "HEAD", "ref: refs/heads/dev\n")
    write(lib / "web" / ".git" / "config", "[core]\n")
    write(lib / "web" / ".git" / "info" / "exclude", "scratch.txt\n")
    write(lib / "web" / ".gitignore", "*.log\n!keep.log\n/data/\ndist/\n")
    write(lib / "web" / "package.json", "{}")
    write(lib / "web" / "package-lock.json", "{}")
    write(lib / "web" / "src" / "app.js", "export const x = 1;\n")
    write(lib / "web" / "src" / "lib.min.js", "x")
    write(lib / "web" / "debug.log", "x")
    write(lib / "web" / "keep.log", "x")
    write(lib / "web" / "scratch.txt", "x")
    for i in range(3):
        write(lib / "web" / "data" / f"{i}.csv", "1")
        write(lib / "web" / "node_modules" / "p" / f"{i}.js", "1")
    write(lib / "web" / "dist" / "bundle.js", "1")
    write(lib / "py" / "setup.py", "x = 1\n")
    write(lib / "py" / "mod.py", "y = 1\n")
    write(lib / "py" / "env311" / "pyvenv.cfg", "home = /usr\n")
    write(lib / "py" / "env311" / "lib" / "z.py", "z = 1\n")
    write(lib / "House" / "build" / "plan.txt", "the kitchen")
    write(lib / "notes.txt", "hello")


KEPT = {"web/.gitignore", "web/package.json", "web/package-lock.json", "web/src/app.js", "web/src/lib.min.js",
        "web/keep.log", "py/setup.py", "py/mod.py", "House/build/plan.txt", "notes.txt"}


def test_scan_keeps_source_and_never_lists_skipped_folders(pstate, lib, monkeypatch):
    workspace(lib)
    listed = []
    real = os.scandir
    monkeypatch.setattr(scan.os, "scandir", lambda p: (listed.append(os.path.relpath(p, lib)), real(p))[1])
    res = scan.walk(str(lib), scan.effective_settings(str(lib), {}), True)
    assert {e.rel for e in res.entries} == KEPT
    assert not [d for d in listed if d.startswith(("web/data", "web/node_modules", "web/dist", "web/.git"))]
    assert "py/env311" in listed and "py/env311/lib" not in listed           # the marker is seen in its listing
    assert dict(res.skip_dirs) == {"web/.git": "vcs", "web/data": "gitignore", "web/node_modules": "deps",
                                   "web/dist": "build-ambiguous", "py/env311": "venv"}
    level = {e.rel: e.names_only for e in res.entries}
    assert level["web/package-lock.json"] == level["web/src/lib.min.js"] == 2 and level["web/src/app.js"] == 0


def test_ignore_files_are_never_read_through_a_symlink(pstate, lib):
    write(lib.parent / "outside", "*\n")
    write(lib / "p" / "a.txt", "a")
    (lib / "p" / ".git").mkdir()
    (lib / "p" / ".gitignore").symlink_to(lib.parent / "outside")
    res = scan.walk(str(lib), scan.effective_settings(str(lib), {}), True)
    assert "p/a.txt" in {e.rel for e in res.entries}


def test_root_inside_a_repository(pstate, lib):
    write(lib / "repo" / ".git" / "HEAD", "ref: refs/heads/main\n")
    write(lib / "repo" / "pkg" / ".gitignore", "*.log\n")
    write(lib / "repo" / "pkg" / "a.log", "x")
    write(lib / "repo" / "pkg" / "a.txt", "x")
    root = str(lib / "repo" / "pkg")
    assert {e.rel for e in scan.walk(root, scan.effective_settings(root, {}), True).entries} == {".gitignore", "a.txt"}


def test_report_counts_projects_and_contract_shape(pstate, lib):
    workspace(lib)
    _, roots = make_pipeline(pstate, {})
    r = add_and_scan(roots, lib)
    assert rels(pstate) == KEPT
    s = roots.skip_summary(r["id"])
    assert s["skipped"] == {"files": 2, "folders": 5, "uncounted": 5}        # debug.log, scratch.txt
    assert roots.count_skipped() == 1
    s = roots.skip_summary(r["id"])
    assert set(s) == {"rootId", "scannedAt", "respectGitignore", "included", "skipped", "byReason", "topSkipped",
                      "topIncluded", "projects", "canCount"}
    assert s["canCount"] is True
    assert s["included"] == {"files": len(KEPT), "namesOnly": 2}
    assert s["skipped"]["uncounted"] == 0 and s["skipped"]["files"] == 2 + 3 + 3 + 1 + 2 + 3
    by = {x["reason"]: x for x in s["byReason"]}
    assert by["deps"] == {"reason": "deps", "files": 3, "folders": 1, "uncounted": 0}
    assert by["gitignore"]["files"] == 4 and by["git-exclude"]["files"] == 1 and by["venv"]["files"] == 2
    top = {(x["rel"], x["direct"]): x for x in s["topSkipped"]}
    data = top[("web/data", False)]
    assert (data["source"], data["line"], data["pattern"], data["include"], data["project"]) == (
        "web/.gitignore", 3, "/data/", "web/data", "web")
    assert top[("web/.git", False)]["include"] is None
    assert top[("web", True)]["include"] == "web/*"
    pr = {p["root"]: p for p in s["projects"]}
    assert pr["web"]["branch"] == "dev" and pr["web"]["kind"] == "node" and pr["web"]["langs"][0] == "javascript"
    assert pr["py"]["langs"] == ["python"] and "House" not in pr
    root = roots.list()[0]
    assert root["skipped"] == s["skipped"]
    p = roots.preview(r["id"])
    assert set(p) == {"rootId", "needsConfirm", "scannedAt", "files", "looseFiles", "threshold", "maxFiles", "skipped",
                      "folders"}
    assert p["files"] == len(KEPT) and p["looseFiles"] == 1 and p["maxFiles"] is None and not p["needsConfirm"]
    web = next(f for f in p["folders"] if f["rel"] == "web")
    assert web == {"rel": "web", "name": "web", "files": 6, "skippedFolders": 4, "exclude": "web/**", "project": "web",
                   "kind": "node"}


def test_a_special_name_does_not_decide_the_language_of_its_extension(pstate, lib):
    write(lib / "py/setup.py", "from setuptools import setup\nsetup()\n")
    write(lib / "py/CMakeLists.txt", "project(x)\n")
    write(lib / "py/requirements.txt", "flask\n")
    for i in range(6):
        write(lib / f"py/zz/n{i}.txt", f"note {i}\n")
    _, roots = make_pipeline(pstate, {})
    r = add_and_scan(roots, lib)
    langs = {p["root"]: p["langs"] for p in roots.skip_summary(r["id"])["projects"]}["py"]
    assert langs[0] == "text" and not {"pip-requirements", "cmake"} & set(langs)
    lang = skips._Langs()                                   # whatever comes first
    assert [lang(n) for n in ("requirements.txt", "a.txt", "tsconfig.json", "a.json", "Makefile", "a.py")] == [
        "text", "text", "json", "json", "makefile", "python"]


def test_report_survives_a_restart_and_goes_with_the_root(pstate, lib):
    workspace(lib)
    _, roots = make_pipeline(pstate, {})
    r = add_and_scan(roots, lib)
    roots.count_skipped()
    want = roots.skip_summary(r["id"])
    roots._reports.clear()
    assert roots.skip_summary(r["id"]) == want
    # the next pass counts only folders that are new, and writes nothing when nothing changed
    wrote = []
    real = skips.save
    skips.save = lambda *a: (wrote.append(a[1]), real(*a))
    try:
        roots.rescan(r["id"])
        roots.run_pending()
        roots.count_skipped()
        assert wrote == [] and roots.skip_summary(r["id"])["skipped"] == want["skipped"]
    finally:
        skips.save = real
    roots.remove(r["id"])
    assert not q(pstate, "SELECT key FROM settings WHERE key LIKE 'scan.%'")


def test_include_respect_gitignore_and_tags_come_back(pstate, lib):
    workspace(lib)
    _, roots = make_pipeline(pstate, {})
    r = add_and_scan(roots, lib)

    def settle(**s):
        roots.set_settings(r["id"], s)
        roots.run_pending()
        return rels(pstate)
    assert settle(include=["web/data"]) == KEPT | {f"web/data/{i}.csv" for i in range(3)}
    fid = q1(pstate, "SELECT id FROM files WHERE rel_path = 'web/data/0.csv'")["id"]
    pstate.writer.run(lambda c: c.execute("UPDATE files SET favorite = 1 WHERE id = ?", (fid,)))
    assert settle(include=[]) == KEPT                       # skipped again: the row goes, its star is kept aside
    pend = json.loads(q1(pstate, "SELECT value FROM settings WHERE key = 'import.pending'")["value"])
    assert [(p["path"], p["favorite"]) for p in pend] == [(at(lib) + "/web/data/0.csv", True)]
    off = settle(respectGitignore=False)
    assert {"web/debug.log", "web/scratch.txt", "web/data/1.csv"} <= off
    assert not any(x.startswith(("web/node_modules", "web/dist", "py/env311")) for x in off)
    assert settle(respectGitignore=True, exclude=["web/**"]) == {x for x in KEPT if not x.startswith("web/")}
    for bad in ({"respectGitignore": 1}, {"include": "x"}, {"acceptLarge": "yes"}):
        with pytest.raises(SiftError):
            roots.set_settings(r["id"], bad)


def test_large_folder_waits_for_an_answer(pstate, lib, monkeypatch):
    monkeypatch.setattr(roots_mod, "confirm_files", lambda: 5)
    workspace(lib)
    _, roots = make_pipeline(pstate, {})
    r = add_and_scan(roots, lib)
    root = roots.list()[0]
    assert root["state"] == "needs_attention" and root["attention"] == {"reason": "large_folder", "files": len(KEPT)}
    assert rels(pstate) == set() and roots.preview(r["id"])["needsConfirm"]
    # nothing slips in through the watcher, and a restart still knows the question
    roots.on_dirty(r["id"], {"House/build"})
    roots.run_pending()
    assert rels(pstate) == set()
    roots._attention.clear()
    roots._reports.clear()
    assert roots.list()[0]["attention"] == {"reason": "large_folder", "files": len(KEPT)}
    roots.rescan(r["id"], accept_missing=True)               # not an answer to this question
    roots.run_pending()
    assert rels(pstate) == set()
    # answered in one call: without web/, and yes
    roots.set_settings(r["id"], {"exclude": ["web/**"], "acceptLarge": True})
    roots.run_pending()
    root = roots.list()[0]
    assert root["state"] == "ok" and root["attention"] is None and "acceptLarge" not in root["settings"]
    assert rels(pstate) == {x for x in KEPT if not x.startswith("web/")}
    assert not roots.preview(r["id"])["needsConfirm"]
    roots.set_settings(r["id"], {"exclude": []})             # remembered: never asked again
    roots.run_pending()
    assert rels(pstate) == KEPT


def test_large_folder_accepted_by_rescan_or_made_smaller(pstate, lib, monkeypatch):
    monkeypatch.setattr(roots_mod, "confirm_files", lambda: 5)
    workspace(lib)
    _, roots = make_pipeline(pstate, {})
    r = add_and_scan(roots, lib)
    roots.set_settings(r["id"], {"exclude": ["web/**"]})
    roots.run_pending()
    assert roots.list()[0]["state"] == "ok" and len(rels(pstate)) == 4
    # an indexed folder that suddenly holds far more new files asks too; its rows stay
    roots.set_settings(r["id"], {"exclude": []})
    roots.run_pending()
    assert roots.list()[0]["attention"]["reason"] == "large_folder" and len(rels(pstate)) == 4
    roots.rescan(r["id"], accept_large=True)
    roots.run_pending()
    assert roots.list()[0]["state"] == "ok" and rels(pstate) == KEPT


def test_partial_pass_uses_the_rules_and_rule_changes_rescan(pstate, lib):
    workspace(lib)
    _, roots = make_pipeline(pstate, {})
    r = add_and_scan(roots, lib)
    write(lib / "web" / "new.log", "x")
    write(lib / "web" / "new.js", "x")
    write(lib / "web" / "data" / "9.csv", "x")
    roots.on_dirty(r["id"], {"web", "web/data", "py/env311/lib"})
    assert roots.run_pending() == 1
    assert rels(pstate) == KEPT | {"web/new.js"}
    # .gitignore edited: the partial pass of its folder queues a full one, which finds the files below
    write(lib / "web" / ".gitignore", "dist/\n")
    roots.on_dirty(r["id"], {"web"})
    assert roots.run_pending() == 2
    assert {"web/new.log", "web/data/9.csv", "web/debug.log"} <= rels(pstate)
    # a folder skipped for its pyvenv.cfg is an ordinary folder once that is gone
    (lib / "py" / "env311" / "pyvenv.cfg").unlink()
    roots.on_dirty(r["id"], {"py/env311"})
    assert roots.run_pending() == 2
    assert "py/env311/lib/z.py" in rels(pstate)


def test_watcher_follows_the_roots_rules(pstate, lib):
    workspace(lib)
    _, roots = make_pipeline(pstate, {})
    r = add_and_scan(roots, lib)
    got: dict = {}
    w = DirtyDirWatcher(lambda rid, dirs: got.setdefault(rid, set()).update(dirs), skips=roots.skips_path)

    def dirty(rel, is_dir=False, type_="modified"):
        got.clear()
        w._event(r["id"], at(lib), f"{at(lib)}/{rel}", is_dir, type_)
        w.flush_now()
        return got.get(r["id"], set())
    assert dirty("web/src/app.js") == {"web/src"}
    for rel in ("web/data/0.csv", "web/debug.log", "web/dist/bundle.js", "web/node_modules/p/0.js", "web/.git/index",
                "web/node_modules/p/.gitignore", "py/env311/lib/z.py"):
        assert dirty(rel) == set(), rel
    assert dirty("web/.git", True) == set() and dirty("web/.git", True, "deleted") == {"web"}
    assert dirty("web/.gitignore") == {"web"}
    assert dirty("py/env311/pyvenv.cfg", False, "deleted") == {"py/env311"}
    # a new tree is listed without its skipped folders
    write(lib / "clone" / "src" / "deep" / "a.js", "x")
    write(lib / "clone" / "node_modules" / "p" / "a.js", "x")
    assert dirty("clone", True, "created") == {"", "clone", "clone/src", "clone/src/deep"}
    # a folder the user included is watched although its name is on the skip list
    roots.set_settings(r["id"], {"include": ["web/node_modules"]})
    roots.run_pending()
    assert dirty("web/node_modules/p/0.js") == {"web/node_modules/p"}


def test_generated_code_is_names_only_until_included(pstate, lib):
    from sift.stages.meta import STAGE as META
    from sift.stages.text import STAGE as TEXT
    write(lib / "p" / "api.go", "// Code generated by mockgen. DO NOT EDIT.\npackage api\nfunc Zebracorn() {}\n")
    write(lib / "p" / "hand.go", "package api\nfunc Handwritten() {}\n")
    sched, roots = make_pipeline(pstate, {"meta": META, "text": TEXT})
    r = add_and_scan(roots, lib)
    drain(sched)

    def text(rel):
        return q1(pstate, "SELECT d.content, d.symbols, t.state, t.error FROM files f JOIN doc_text d ON d.file_id = f.id "
                          "JOIN tasks t ON t.file_id = f.id AND t.stage = 'text' WHERE f.rel_path = ?", (rel,))
    assert text("p/api.go") == {"content": "", "symbols": "", "state": 4, "error": "generated"}
    assert "Handwritten" in text("p/hand.go")["content"]
    roots.set_settings(r["id"], {"include": ["p/api.go"]})
    roots.run_pending()
    drain(sched)
    assert "Zebracorn" in text("p/api.go")["content"] and text("p/api.go")["state"] == 2
    # taken back: the text goes again; what is not generated is not read again
    hand = q1(pstate, "SELECT t.updated_at AS at FROM files f JOIN tasks t ON t.file_id = f.id AND t.stage = 'text' "
                      "WHERE f.rel_path = 'p/hand.go'")
    roots.set_settings(r["id"], {"include": []})
    roots.run_pending()
    drain(sched)
    assert text("p/api.go") == {"content": "", "symbols": "", "state": 4, "error": "generated"}
    assert "Handwritten" in text("p/hand.go")["content"]
    assert hand == q1(pstate, "SELECT t.updated_at AS at FROM files f JOIN tasks t ON t.file_id = f.id AND "
                              "t.stage = 'text' WHERE f.rel_path = 'p/hand.go'")
    # a file that becomes generated loses the text it had
    write(lib / "p" / "hand.go", "// Code generated by x. DO NOT EDIT.\npackage api\nfunc Handwritten() {}\n// longer\n")
    roots.rescan(r["id"])
    roots.run_pending()
    drain(sched)
    assert text("p/hand.go")["content"] == "" and text("p/hand.go")["error"] == "generated"


def test_text_indexed_before_generated_files_were_known_goes_once(pstate, lib):
    from sift.db import repo
    from sift.stages.meta import STAGE as META
    from sift.stages.text import STAGE as TEXT
    code = "// Code generated by mockgen. DO NOT EDIT.\npackage api\nfunc Zebracorn() {}\n"
    write(lib / "p" / "api.go", code)
    write(lib / "p" / "named.go", code)
    sched, roots = make_pipeline(pstate, {"meta": META, "text": TEXT})
    r = add_and_scan(roots, lib)
    roots.set_settings(r["id"], {"include": ["p/named.go"]})
    roots.run_pending()
    drain(sched)
    key = skips.sniffed_key(r["id"])

    def old(c):                                      # as an older version left it
        c.execute("UPDATE tasks SET state = 2, error = NULL WHERE stage = 'text'")
        for f in c.execute("SELECT id FROM files WHERE rel_path LIKE 'p/%.go'").fetchall():
            repo.set_doc(c, f["id"], content=code)
        c.execute("DELETE FROM settings WHERE key = ?", (key,))
    pstate.writer.run(old)

    def content():
        return {x["rel_path"]: x["content"] for x in q(
            pstate, "SELECT f.rel_path, d.content FROM files f JOIN doc_text d ON d.file_id = f.id")}
    assert content() == {"p/api.go": code, "p/named.go": code}
    roots.rescan(r["id"])
    roots.run_pending()
    drain(sched)
    assert content() == {"p/api.go": "", "p/named.go": code}
    assert q1(pstate, "SELECT 1 AS x FROM settings WHERE key = ?", (key,))
    roots.remove(r["id"])
    assert q1(pstate, "SELECT 1 AS x FROM settings WHERE key = ?", (key,)) is None


def test_a_new_time_alone_keeps_a_file_private(pstate, lib):
    from sift.stages.meta import STAGE as META
    from sift.stages.text import STAGE as TEXT
    key = "notes\n-----BEGIN RSA PRIVATE KEY-----\nabc\n-----END RSA PRIVATE KEY-----\n"
    p = write(lib / "server notes.txt", key, 1_700_000_000)
    sched, roots = make_pipeline(pstate, {"meta": META, "text": TEXT})
    r = add_and_scan(roots, lib)
    drain(sched)

    def scan_again(partial=False):
        roots.on_dirty(r["id"], {""}) if partial else roots.rescan(r["id"])
        roots.run_pending()
        return q1(pstate, "SELECT sensitivity, mtime, quick_hash FROM files")
    assert scan_again()["sensitivity"] == 1
    os.utime(p, (1_700_000_100, 1_700_000_100))
    f = scan_again()
    assert (f["sensitivity"], f["mtime"]) == (1, 1_700_000_100) and f["quick_hash"]
    os.utime(p, (1_700_000_200, 1_700_000_200))
    assert scan_again(partial=True)["sensitivity"] == 1
    # marked private before any pass had hashed it: the next full pass does
    pstate.writer.run(lambda c: c.execute("UPDATE files SET quick_hash = NULL"))
    assert scan_again()["quick_hash"] == f["quick_hash"]
    write(p, key.replace("abc", "xyz"), 1_700_000_300)           # new content is read again
    assert scan_again()["sensitivity"] == 0
    drain(sched)
    assert scan_again()["sensitivity"] == 1
    write(p, "just notes\n", 1_700_000_400)
    scan_again()
    drain(sched)
    assert scan_again()["sensitivity"] == 0


def test_lockfiles_are_not_counted_as_private(pstate, lib):
    write(lib / "p" / "yarn.lock", "x")
    write(lib / "p" / ".env", "SECRET=1")
    sched, roots = make_pipeline(pstate, {})
    r = add_and_scan(roots, lib)
    lv = {x["name"]: x["sensitivity"] for x in q(pstate, "SELECT name, sensitivity FROM files")}
    assert lv == {"yarn.lock": 2, ".env": 1}
    assert sched.status()["keptPrivate"] == 1
    roots.set_settings(r["id"], {"namesOnly": ["yarn.lock"]})
    roots.run_pending()
    assert q1(pstate, "SELECT sensitivity FROM files WHERE name = 'yarn.lock'")["sensitivity"] == 1


def test_absorbed_folder_keeps_its_choices(pstate, lib):
    workspace(lib)
    _, roots = make_pipeline(pstate, {})
    k = add_and_scan(roots, lib / "web")
    roots.set_settings(k["id"], {"include": ["data"]})
    roots.run_pending()
    r = add_and_scan(roots, lib)
    assert roots.list()[0]["settings"]["include"] == ["web/**/data"]
    assert "web/data/0.csv" in rels(pstate)
    assert not q(pstate, "SELECT key FROM settings WHERE key LIKE ?", (f"scan.%.{k['id']}",)) or k["id"] == r["id"]


def test_parent_of_an_accepted_folder_asks_again(pstate, lib, monkeypatch):
    monkeypatch.setattr(roots_mod, "confirm_files", lambda: 5)
    for i in range(8):
        write(lib / "big" / f"{i}.txt", "x")
    for i in range(20):
        write(lib / "rest" / f"{i}.txt", "x")
    _, roots = make_pipeline(pstate, {})
    k = add_and_scan(roots, lib / "big")
    roots.rescan(k["id"], accept_large=True)
    roots.run_pending()
    assert len(rels(pstate)) == 8
    ids = {x["id"] for x in q(pstate, "SELECT id FROM files")}
    r = add_and_scan(roots, lib)
    assert roots.list()[0]["attention"] == {"reason": "large_folder", "files": 28}
    assert rels(pstate) == {f"big/{i}.txt" for i in range(8)}                 # still searchable, nothing new
    assert {x["id"] for x in q(pstate, "SELECT id FROM files")} == ids
    roots.set_settings(r["id"], {"exclude": ["rest/**"]})
    roots.run_pending()
    assert roots.list()[0]["state"] == "ok"


def test_absorbed_folder_without_gitignore_does_not_change_its_siblings(pstate, lib):
    for name in ("a", "b"):
        write(lib / name / ".git" / "HEAD", "ref: refs/heads/main\n")
        write(lib / name / ".gitignore", "data/\n")
        write(lib / name / "data" / "x.txt", "x")
        write(lib / name / ".siftignore", "own.txt\n")
        write(lib / name / "own.txt", "x")
    write(lib / ".ignore", "*.log\n")
    write(lib / "a" / "x.log", "x")
    write(lib / "b" / "x.log", "x")
    _, roots = make_pipeline(pstate, {})
    k = add_and_scan(roots, lib / "a")
    roots.set_settings(k["id"], {"respectGitignore": False})
    r = add_and_scan(roots, lib)

    def kept():
        return {x for x in rels(pstate) if x.endswith((".txt", ".log"))}
    assert kept() == {"a/data/x.txt", "a/x.log"}
    root = roots.list()[0]
    assert root["settings"] == {"exclude": [], "namesOnly": [], "include": [], "respectGitignore": True}
    roots.set_settings(r["id"], root["settings"])                             # sent back unchanged: still so
    roots.on_dirty(r["id"], {"a", "a/data", "b"})
    roots.run_pending()
    assert kept() == {"a/data/x.txt", "a/x.log"}
    # a folder above absorbs it again
    r = add_and_scan(roots, lib.parent)
    pre = lib.name
    assert {x for x in kept() if x.startswith(pre)} == {f"{pre}/a/data/x.txt", f"{pre}/a/x.log"}
    # a new answer for the whole folder replaces it
    roots.set_settings(r["id"], {"respectGitignore": False})
    roots.set_settings(r["id"], {"respectGitignore": True})
    roots.run_pending()
    assert not [x for x in kept() if x.startswith(pre)]


def test_counting_never_opens_system_or_excluded_folders(pstate, lib, monkeypatch):
    monkeypatch.setenv("HOME", str(lib))
    monkeypatch.setenv("USERPROFILE", str(lib))                               # the same on Windows
    write(lib / "Library" / "Application Support" / "AddressBook" / "a.db", "x")
    write(lib / ".Trash" / "old.txt", "x")
    write(lib / ".git" / "HEAD", "ref: refs/heads/main\n")                    # dotfiles: everything else is ignored
    write(lib / ".gitignore", "/Documents/\n/other/\n")
    write(lib / "Documents" / "a.txt", "x")
    write(lib / "other" / "a.txt", "x")
    write(lib / "mine" / "a.txt", "x")
    write(lib / "notes.txt", "x")
    _, roots = make_pipeline(pstate, {})
    r = roots.add({"source": "path", "path": str(lib)})
    roots.set_settings(r["id"], {"exclude": ["mine/**"]})
    roots.run_pending()
    s = roots.skip_summary(r["id"])
    assert s["skipped"]["uncounted"] == 2                                     # .git, other
    opened = []
    real = os.scandir
    monkeypatch.setattr(skips.os, "scandir", lambda p: (opened.append(os.path.relpath(p, lib)), real(p))[1])
    roots.count_skipped()
    monkeypatch.undo()
    assert {o.split("/")[0] for o in opened} == {".git", "other"}
    s = roots.skip_summary(r["id"])
    assert s["skipped"] == {"files": 2, "folders": 6, "uncounted": 0} and s["canCount"]
    top = {x["rel"]: x for x in s["topSkipped"]}
    assert top["mine"]["files"] is None and top["mine"]["reason"] == "excluded" and top["Library"]["files"] is None


def test_what_cannot_be_counted_is_not_zero(pstate, lib):
    workspace(lib)
    _, roots = make_pipeline(pstate, {})
    r = add_and_scan(roots, lib)
    nm = lib / "web" / "node_modules"
    nm.chmod(0)
    try:
        roots.count_skipped()
        s = roots.skip_summary(r["id"])
        assert s["skipped"]["uncounted"] == 1 and s["canCount"] is False
        assert next(x for x in s["topSkipped"] if x["rel"] == "web/node_modules")["files"] is None
    finally:
        nm.chmod(0o755)
    # the next pass tries again
    roots.rescan(r["id"])
    assert roots.skip_summary(r["id"])["canCount"] is True
    roots.run_pending()
    roots.count_skipped()
    s = roots.skip_summary(r["id"])
    assert s["skipped"]["uncounted"] == 0 and s["canCount"] is True


def test_counting_stops_when_the_disk_goes_away(pstate, lib, tmp_path):
    workspace(lib)
    _, roots = make_pipeline(pstate, {})
    r = add_and_scan(roots, lib)
    away = tmp_path / "unplugged"
    lib.rename(away)
    roots.count_skipped()
    s = roots.skip_summary(r["id"])
    assert s["skipped"]["uncounted"] == 5 and s["canCount"] is False
    # after a restart with the folder still away there is nothing to count from: say so at once
    roots._tallies.clear()
    roots._reports.clear()
    roots._count_live = True
    roots.rescan(r["id"])
    roots.run_pending()
    t = time.monotonic()
    s = roots.skip_summary(r["id"], {"countMs": 5000})
    assert time.monotonic() - t < 1 and s["skipped"]["uncounted"] == 5 and s["canCount"] is False
    away.rename(lib)
    roots.rescan(r["id"])
    roots.run_pending()
    assert roots.skip_summary(r["id"])["canCount"] is True


def test_files_that_arrive_while_watched_ask_too(pstate, lib, monkeypatch):
    monkeypatch.setattr(roots_mod, "confirm_files", lambda: 5)
    write(lib / "a.txt", "a")
    write(lib / "b.txt", "b")
    _, roots = make_pipeline(pstate, {})
    r = add_and_scan(roots, lib)
    for i in range(20):
        write(lib / "copy" / f"{i}.txt", "x")
    roots.on_dirty(r["id"], {"", "copy"})
    assert roots.run_pending() == 2                                           # the partial pass handed over to a full one
    assert roots.list()[0]["attention"] == {"reason": "large_folder", "files": 22} and rels(pstate) == {"a.txt", "b.txt"}
    # a copy seen in pieces: each piece is small, all of them together are not
    roots.set_settings(r["id"], {"exclude": ["copy/**"]})
    roots.run_pending()
    assert roots.list()[0]["state"] == "ok"
    for k in range(4):
        for i in range(3):
            write(lib / f"part{k}" / f"{i}.txt", "x")
        roots.on_dirty(r["id"], {"", f"part{k}"})
        roots.run_pending()
    assert roots.list()[0]["attention"]["reason"] == "large_folder" and len(rels(pstate)) == 5
    roots.rescan(r["id"], accept_large=True)
    roots.run_pending()
    write(lib / "more" / "1.txt", "x")
    roots.on_dirty(r["id"], {"more"})
    assert roots.run_pending() == 1 and len(rels(pstate)) == 15


def test_known_files_stay_up_to_date_while_the_question_is_open(pstate, lib, monkeypatch):
    monkeypatch.setattr(roots_mod, "confirm_files", lambda: 5)
    for n in "abcd":
        write(lib / f"{n}.txt", n)
    _, roots = make_pipeline(pstate, {})
    r = add_and_scan(roots, lib)
    for i in range(20):
        write(lib / "new" / f"{i}.txt", "x")
    (lib / "a.txt").unlink()
    roots.rescan(r["id"])
    roots.run_pending()
    assert roots.list()[0]["attention"]["reason"] == "large_folder"
    assert rels(pstate) == {"b.txt", "c.txt", "d.txt"}
    (lib / "b.txt").unlink()
    (lib / "c.txt").rename(lib / "sub.txt")
    write(lib / "other.txt", "y")
    fid = q1(pstate, "SELECT id FROM files WHERE rel_path = 'c.txt'")["id"]
    roots.on_dirty(r["id"], {""})
    roots.run_pending()
    assert rels(pstate) == {"d.txt", "sub.txt"}
    assert q1(pstate, "SELECT rel_path FROM files WHERE id = ?", (fid,))["rel_path"] == "sub.txt"
    root = roots.list()[0]
    assert root["attention"]["reason"] == "large_folder" and root["fileCount"] == 2
    # the answer is visible at once, before the pass it queued
    root = roots.set_settings(r["id"], {"acceptLarge": True})
    assert (root["state"], root["attention"]) == ("scanning", None)
    assert roots.list()[0]["state"] == "scanning" and not roots.preview(r["id"])["needsConfirm"]
    roots.run_pending()
    assert roots.list()[0]["state"] == "ok" and len(rels(pstate)) == 23


def test_every_top_level_folder_can_be_unticked(pstate, lib):
    import timeit
    for i in range(30):
        write(lib / f"d{i}" / "sub" / "a.txt", "x")
    write(lib / "keep" / "x.txt", "x")
    _, roots = make_pipeline(pstate, {})
    r = add_and_scan(roots, lib)
    ex = [f"d{i}/**" for i in range(4000)] + [f"keep/n{i}" for i in range(1000)]
    roots.set_settings(r["id"], {"exclude": ex})
    roots.run_pending()
    assert rels(pstate) == {"keep/x.txt"}
    rules = roots._rules[r["id"]]
    assert timeit.timeit(lambda: rules.classify("keep/x.txt", False), number=2000) < 1.0
    with pytest.raises(SiftError):
        roots.set_settings(r["id"], {"exclude": [f"d{i}/**" for i in range(5001)]})
    with pytest.raises(SiftError):
        roots.set_settings(r["id"], {"include": [f"d{i}/x" for i in range(501)]})


def test_listing_folders_reuses_the_filter_of_an_accepted_root(pstate, lib):
    workspace(lib)
    _, roots = make_pipeline(pstate, {})
    r = add_and_scan(roots, lib)
    roots.set_settings(r["id"], {"acceptLarge": True})
    roots.run_pending()
    made = []
    real = scan.RootRules.__init__
    try:
        scan.RootRules.__init__ = lambda self, *a: (made.append(1), real(self, *a))[1]
        assert [f["name"] for f in roots.list_folders(r["id"])] == ["House", "py", "web"] and made == []
    finally:
        scan.RootRules.__init__ = real


def test_branch_and_exclude_file_changes_are_seen(pstate, lib):
    workspace(lib)
    _, roots = make_pipeline(pstate, {})
    r = add_and_scan(roots, lib)
    w = DirtyDirWatcher(roots.on_dirty, skips=roots.skips_path)

    def edit(rel, text):
        write(lib / rel, text)
        w._event(r["id"], at(lib), f"{at(lib)}/{rel}", False, "modified")
        w.flush_now()
        return roots.run_pending()

    def branch():
        return next(p for p in roots.skip_summary(r["id"])["projects"] if p["root"] == "web")["branch"]
    assert edit("web/.git/HEAD", "ref: refs/heads/feature/x\n") == 1 and branch() == "feature/x"
    assert edit("web/.git/info/exclude", "") == 2 and "web/scratch.txt" in rels(pstate)
    assert edit("web/node_modules/p/.git/HEAD", "x") == 0 and edit("web/.git/index", "x") == 0


def test_scan_progress_says_what_is_skipped(pstate, lib):
    workspace(lib)
    _, roots = make_pipeline(pstate, {})
    seen = []
    real = roots.scheduler.notifier.queue
    roots.scheduler.notifier.queue = lambda *a, **k: (seen.append(roots.scanning()), real(*a, **k))
    add_and_scan(roots, lib)
    last = [s[0] for s in seen if s and "skipped" in s[0]][-1]
    assert last["found"] == len(KEPT) and last["skipped"] == {"files": 2, "folders": 5, "uncounted": 5}
    assert last["byReason"]["venv"] == {"files": 0, "folders": 1, "uncounted": 1}
    assert roots.scanning() == []


def test_small_synthetic_workspace_matches_the_oracle(tmp_path):
    sys.path.insert(0, str(REPO / "tools"))
    import subprocess
    ws = Path(os.path.realpath(tmp_path)) / "ws"
    subprocess.run([sys.executable, str(REPO / "tools" / "make_code_workspace.py"), "generate", "--scale", "small",
                    "--out", str(ws)], check=True, capture_output=True)
    want = {}
    with open(f"{ws}.labels.tsv", encoding="utf-8") as fh:
        for line in fh:
            c = line.rstrip("\n").split("\t")
            if len(c) >= 4 and c[1] in ("index", "names_only", "skip"):
                want[c[0]] = c[1]
    res = scan.walk(str(ws), scan.effective_settings(str(ws), {}), True)
    got = {e.rel for e in res.entries}
    assert got == {r for r, v in want.items() if v != "skip"}
    assert len(res.listed) < 1000


def test_new_file_fast_path_equals_the_general_one(pstate, lib):
    """apply.add_new_file writes the tasks queue_new_file would, and falls back when the path has a row already."""
    from sift.db import repo
    from sift.pipeline import apply as A
    from pipeline_fakes import FakeMeta
    from sift.stages.hash import STAGE as HASH
    sched, roots = make_pipeline(pstate, {"meta": FakeMeta(), "hash": HASH})
    rid = add_and_scan(roots, lib)["id"]

    def rec(name, size):
        return {"root_id": rid, "rel_path": name, "path": f"{lib}/{name}", "name": name, "ext": "txt", "kind": "text",
                "mime": None, "lang": None, "size": size, "mtime": 1.7e9, "ctime": None, "inode": 1, "sensitivity": 0,
                "status": "ok", "first_seen": 5.0, "error": None}

    def tasks(add):
        def job(c):
            for i, size in enumerate((0, 7, 7, 7, 9)):
                add(c, rec(f"f{i}.txt", size))
            rows = [dict(r) for r in c.execute("SELECT f.name, t.stage, t.state, t.priority, t.version, t.cost, t.sort_key, "
                                               "t.args, t.error, t.attempts, t.not_before FROM tasks t JOIN files f ON "
                                               "f.id = t.file_id ORDER BY f.name, t.stage")]
            c.execute("DELETE FROM files")
            return rows
        return pstate.writer.run(job)
    slow = tasks(lambda c, r: A.queue_new_file(c, repo.upsert_file(c, r), sched.env))
    fast = tasks(lambda c, r: A.add_new_file(c, r, sched.env, True))
    assert slow == fast and sum(t["stage"] == "hash" for t in fast) == 3

    def again(c):
        a = A.add_new_file(c, rec("x.txt", 3), sched.env, True)
        c.execute("UPDATE files SET status = 'trashed' WHERE id = ?", (a,))
        return a, A.add_new_file(c, rec("x.txt", 4), sched.env, True)
    a, b = pstate.writer.run(again)
    assert a == b and q1(pstate, "SELECT status, size FROM files WHERE id = ?", (a,)) == {"status": "ok", "size": 4}


def test_projects_that_come_and_go_while_watched(pstate, lib):
    workspace(lib)
    _, roots = make_pipeline(pstate, {})
    r = add_and_scan(roots, lib)

    def projects():
        return {p["root"]: p["files"] for p in roots.skip_summary(r["id"])["projects"]}
    assert set(projects()) == {"web", "py"}
    write(lib / "clone" / ".git" / "HEAD", "ref: refs/heads/main\n")
    write(lib / "clone" / "src" / "a.js", "x")
    write(lib / "clone" / "b.js", "x")
    roots.on_dirty(r["id"], {"", "clone", "clone/src"})
    assert roots.run_pending() == 2 and projects()["clone"] == 2
    write(lib / "clone" / "c.js", "x")
    roots.on_dirty(r["id"], {"clone"})
    assert roots.run_pending() == 1                             # known now: no more full passes for it
    shutil.rmtree(lib / "clone")
    roots.on_dirty(r["id"], {"", "clone", "clone/src"})
    assert roots.run_pending() == 2 and "clone" not in projects()


def test_an_ignore_file_answers_the_large_folder_question(pstate, lib, monkeypatch):
    monkeypatch.setattr(roots_mod, "confirm_files", lambda: 10)
    for i in range(20):
        write(lib / "assets" / f"{i}.bin", "x")
    write(lib / "a.txt", "a")
    _, roots = make_pipeline(pstate, {})
    r = add_and_scan(roots, lib)
    assert roots.preview(r["id"])["needsConfirm"] and rels(pstate) == set()
    write(lib / "b.txt", "b")
    roots.on_dirty(r["id"], {""})
    assert roots.run_pending() == 1 and rels(pstate) == set()   # not a rule: the question stays
    write(lib / ".siftignore", "assets/\n")
    roots.on_dirty(r["id"], {""})
    assert roots.run_pending() == 2
    assert not roots.preview(r["id"])["needsConfirm"] and roots.list()[0]["state"] == "ok"
    assert rels(pstate) == {"a.txt", "b.txt", ".siftignore"}


def walked(root: Path, settings: dict | None = None) -> set:
    return {e.rel for e in scan.walk(str(root), scan.effective_settings(str(root), settings or {}), True).entries}


def test_ignore_files_above_the_root_count_as_in_the_whole_repository(pstate, lib):
    repo = lib / "repo"
    write(repo / ".git" / "HEAD", "ref: refs/heads/main\n")
    write(repo / ".git" / "config", "[core]\n\tignorecase = true\n")
    write(repo / ".git" / "info" / "exclude", "mine.txt\n")
    write(repo / ".gitignore", "*.log\ngenerated/\n/packages/one/tmp\n/only-here\nsecret\n")
    write(repo / ".ignore", "*.big\n")
    write(repo / "packages" / ".gitignore", "!keep.log\nlower.TXT\n")
    pkg = repo / "packages" / "one"
    for rel in ("a.log", "keep.log", "generated/x.txt", "tmp/t.txt", "only-here/y.txt", "mine.txt", "lower.txt", "x.big",
                "src/main.go", "bin/d.sh", "go.mod", "LOUD.LOG"):
        write(pkg / rel, "x")
    write(pkg / "nested" / ".git" / "HEAD", "ref: refs/heads/main\n")
    write(pkg / "nested" / "n.log", "x")
    write(pkg / "nested" / "n.big", "x")
    kept = {"keep.log", "only-here/y.txt", "src/main.go", "bin/d.sh", "go.mod", "nested/n.log"}
    assert walked(pkg) == kept
    # the same answer as for the whole repository
    assert {x[len("packages/one/"):] for x in walked(repo) if x.startswith("packages/one/")} == kept
    assert "a.log" in walked(pkg, {"respectGitignore": False})
    assert "generated/x.txt" in walked(pkg, {"include": ["generated/x.txt"]}) | walked(pkg, {"include": ["generated"]})
    # stronger files below the root still win over weaker ones above it
    write(pkg / ".siftignore", "!*.big\n!a.log\n")
    assert walked(pkg) == kept | {".siftignore", "x.big", "nested/n.big", "a.log"}
    (pkg / ".siftignore").unlink()
    _, roots = make_pipeline(pstate, {})
    r = add_and_scan(roots, pkg)
    top = {x["rel"]: x for x in roots.skip_summary(r["id"])["topSkipped"]}
    assert (top["generated"]["source"], top["generated"]["line"]) == ("../../.gitignore", 2)


def test_a_git_ignored_folder_added_on_purpose_is_indexed(pstate, lib):
    repo = lib / "repo"
    write(repo / ".git" / "HEAD", "ref: refs/heads/main\n")
    write(repo / ".gitignore", "/data/\n/notes/*\n*.log\n")
    for rel in ("data/a.txt", "data/deep/b.txt", "notes/n.txt", "notes/n.log"):
        write(repo / rel, "x")
    assert walked(repo / "data") == {"a.txt", "deep/b.txt"} and walked(repo / "data" / "deep") == {"b.txt"}
    assert walked(repo / "notes") == {"n.txt", "n.log"}
    # dotfiles kept in a repository over the home folder: everything else in it is ignored
    write(repo / ".gitignore", "*\n")
    assert walked(repo / "notes") == {"n.txt", "n.log"}
    # a repository that only allows some files does say something about the folder
    write(repo / ".gitignore", "*\n!*/\n!*.txt\n")
    assert walked(repo / "notes") == {"n.txt"}


def test_worktrees_and_submodules_report_their_branch(pstate, lib):
    main = lib / "main"
    write(main / ".git" / "HEAD", "ref: refs/heads/main\n")
    write(main / ".git" / "info" / "exclude", "scratch.txt\n")
    write(main / ".git" / "worktrees" / "wt" / "HEAD", "ref: refs/heads/feature\n")
    write(main / ".git" / "worktrees" / "wt" / "commondir", "../..\n")
    write(main / ".git" / "modules" / "sub" / "HEAD", "0123456789abcdef0123456789abcdef01234567\n")
    write(main / "sub" / ".git", "gitdir: ../.git/modules/sub\n")
    write(main / "sub" / "s.c", "x")
    write(lib / "wt" / ".git", f"gitdir: {main}/.git/worktrees/wt\n")
    write(lib / "wt" / "w.c", "x")
    write(lib / "wt" / "scratch.txt", "x")
    # a git folder outside what was added is not opened
    write(lib.parent / "away" / "HEAD", "ref: refs/heads/away\n")
    write(lib / "far" / ".git", f"gitdir: {lib.parent}/away\n")
    write(lib / "far" / "f.c", "x")
    _, roots = make_pipeline(pstate, {})
    r = add_and_scan(roots, lib)
    assert {p["root"]: p["branch"] for p in roots.skip_summary(r["id"])["projects"]} == {
        "main": "main", "wt": "feature", "main/sub": "0123456", "far": None}
    assert rels(pstate) == {"main/sub/s.c", "wt/w.c", "far/f.c"}


def test_moving_a_file_into_an_ignored_folder_is_known_beforehand(pstate, lib):
    from sift.organize.planner import is_indexed_dest
    from sift.organize.service import Organizer
    workspace(lib)
    _, roots = make_pipeline(pstate, {})
    add_and_scan(roots, lib)
    org = Organizer.__new__(Organizer)
    org.state = pstate
    rows = org.roots()

    def ok(rel):
        return is_indexed_dest(f"{at(lib)}/{rel}", rows, True, org.scan_skips) is not None
    assert ok("web/src/new.js") and ok("House/build/new.txt")
    assert not ok("web/data/new.csv") and not ok("web/dist/new.js") and not ok("web/new.log")
    assert is_indexed_dest(at(lib) + "/web/data/new.csv", rows, True) is not None       # what the names alone say


def test_old_rows_the_rules_drop_do_not_hide_the_question(pstate, lib, monkeypatch):
    monkeypatch.setattr(roots_mod, "confirm_files", lambda: 20)
    write(lib / "app" / "package.json", "{}")
    for i in range(60):
        write(lib / "app" / "stuff" / f"b{i}.js", "x")
    _, roots = make_pipeline(pstate, {})
    r = roots.add({"source": "path", "path": str(lib)})
    roots.set_settings(r["id"], {"acceptLarge": True})
    roots.run_pending()
    assert len(rels(pstate)) == 61
    roots.set_settings(r["id"], {"acceptLarge": False})             # as an index from before the question
    roots.run_pending()
    assert not roots.preview(r["id"])["needsConfirm"]               # it has them all
    os.rename(lib / "app" / "stuff", lib / "app" / "src")           # moved: not new either, the rows follow
    ids = {x["id"] for x in q(pstate, "SELECT id FROM files")}
    roots.rescan(r["id"])
    roots.run_pending()
    assert not roots.preview(r["id"])["needsConfirm"] and ids == {x["id"] for x in q(pstate, "SELECT id FROM files")}
    os.rename(lib / "app" / "src", lib / "app" / "dist")            # 60 old rows go, 21 new files come
    for i in range(21):
        write(lib / "app" / "code" / f"s{i}.ts", "x")
    roots.rescan(r["id"])
    roots.run_pending()
    assert roots.preview(r["id"])["needsConfirm"] and roots.preview(r["id"])["files"] == 22
    roots.rescan(r["id"], accept_large=True)
    roots.run_pending()
    assert len(rels(pstate)) == 22


def test_globs_keep_the_spaces_of_folder_names(pstate, lib):
    for rel in (" lead/a.txt", " lead/b.md", "lead/a.txt", "lead/b.md", "x/y /c.txt", "x/y/c.txt", "end /d.txt", "end/d.txt"):
        write(lib / rel, "x")
    _, roots = make_pipeline(pstate, {})
    r = add_and_scan(roots, lib)
    every = rels(pstate)

    def without(globs):
        roots.set_settings(r["id"], {"exclude": globs})
        roots.run_pending()
        return every - rels(pstate)
    assert without([skips.exclude_glob(d) for d in (" lead", "x/y ", "end ")]) == {
        " lead/a.txt", " lead/b.md", "x/y /c.txt", "end /d.txt"}
    assert without([" lead/*.txt", "end "]) == {" lead/a.txt", "end /d.txt"}
    assert without(["lead/**", "x/y", "end"]) == {"lead/a.txt", "lead/b.md", "x/y/c.txt", "end/d.txt"}
    roots.set_settings(r["id"], {"exclude": [], "namesOnly": [" lead/**"]})
    roots.run_pending()
    assert {x["rel_path"] for x in q(pstate, "SELECT rel_path FROM files WHERE sensitivity = 1")} == {
        " lead/a.txt", " lead/b.md"}


# ------------------------------------------------------------------------------------------- review findings (CF-R*)
def test_the_globs_of_the_review_are_accepted_and_name_one_folder(pstate, lib):
    deep = "/".join(["a folder with quite a long name " + str(i) for i in range(12)])
    for d in ("", "p1/", "p2/", f"{deep}/"):
        write(lib / f"{d}.gitignore", "/data/\n*.log\n")
        write(lib / f"{d}.git/HEAD", "x")
        write(lib / f"{d}data/{d.count('/')}.csv", "1")
        write(lib / f"{d}src/a.log", "1")
        write(lib / f"{d}src/a.txt", "1")
    _, roots = make_pipeline(pstate, {})
    r = add_and_scan(roots, lib)
    s = roots.skip_summary(r["id"])
    inc = {x["rel"]: x["include"] for x in s["topSkipped"] if x["include"]}
    assert len(inc) == 8 and inc["data"] == "/data" and inc["p1/data"] == "p1/data" and max(map(len, inc.values())) > 300
    roots.set_settings(r["id"], {"include": ["/data"]})
    roots.run_pending()
    assert {x for x in rels(pstate) if x.endswith(".csv")} == {"data/0.csv"}
    out = [x["exclude"] for x in s["topIncluded"]] + [x["exclude"] for x in roots.preview(r["id"])["folders"]]
    got = roots.set_settings(r["id"], {"include": list(inc.values()), "exclude": out})["settings"]
    assert got["include"] == list(inc.values()) and set(got["exclude"]) == set(out)
    with pytest.raises(SiftError):
        roots.set_settings(r["id"], {"include": ["x" * 5000]})


def test_absorbing_keeps_an_anchored_include_anchored(pstate, lib):
    for d in ("", "in/"):
        write(lib / f"kid/{d}data/x.csv", "1")
    write(lib / "kid" / ".gitignore", "data/\n")
    write(lib / "kid" / ".git" / "HEAD", "x")
    _, roots = make_pipeline(pstate, {})
    k = add_and_scan(roots, lib / "kid")
    roots.set_settings(k["id"], {"include": ["/data"]})
    roots.run_pending()
    assert rels(pstate) == {".gitignore", "data/x.csv"}
    add_and_scan(roots, lib)
    assert roots.list()[0]["settings"]["include"] == ["kid/data"]
    assert rels(pstate) == {"kid/.gitignore", "kid/data/x.csv"}


def test_gitignore_off_on_the_mac_reads_the_files_for_what_git_keeps(pstate, lib):
    write(lib / "repo" / ".git" / "HEAD", "x")
    write(lib / "repo" / ".gitignore", "*.log\n")
    write(lib / "repo" / "svc" / "go.mod", "module x")
    write(lib / "repo" / "svc" / "bin" / "deploy.sh", "x")
    write(lib / "repo" / "svc" / "a.log", "x")
    for root, pre in ((lib / "repo" / "svc", ""), (lib / "repo", "svc/")):
        assert f"{pre}bin/deploy.sh" in walked(root) and f"{pre}a.log" not in walked(root)
        off = walked(root, {"respectGitignore": False})
        assert {f"{pre}bin/deploy.sh", f"{pre}a.log"} <= off
    assert {"repo/svc/bin/deploy.sh", "repo/svc/a.log"} <= walked(lib, {"gitignoreOff": ["repo/svc"]})
    assert "repo/svc/a.log" not in walked(lib)


def test_a_project_that_becomes_its_own_virtualenv_is_judged_again(pstate, lib):
    write(lib / "app" / "main.py", "x = 1")
    write(lib / "app" / "lib" / "x.py", "x = 1")
    _, roots = make_pipeline(pstate, {})
    r = add_and_scan(roots, lib)
    assert rels(pstate) == {"app/main.py", "app/lib/x.py"}
    write(lib / "app" / "pyvenv.cfg", "home = /usr")
    roots.on_dirty(r["id"], {"app"})
    roots.run_pending()
    assert rels(pstate) == {"app/main.py", "app/pyvenv.cfg"}


def _old_index(st, lib, n):
    """An index from before ignore files counted: n of its files are git-ignored now."""
    for i in range(n):
        write(lib / "notes" / f"{i}.txt", "x")
        write(lib / "src" / f"{i}.txt", "x")
    write(lib / "sub" / ".git" / "HEAD", "x")
    _, roots = make_pipeline(st, {})
    r = add_and_scan(roots, lib)
    q1(st, "SELECT 1")
    st.writer.run(lambda c: c.execute("DELETE FROM settings WHERE key LIKE 'scan.settled.%'"))
    write(lib / ".gitignore", "notes/\n")
    return roots, r["id"]


@pytest.mark.parametrize("answer", ["remove", "keep"])
def test_ignore_files_that_would_drop_much_of_an_index_ask_first(pstate, lib, answer):
    roots, rid = _old_index(pstate, lib, 60)
    write(lib / "src" / "new.txt", "x")
    roots.on_dirty(rid, {"", "notes"})                                      # a partial pass drops none of them either
    roots.run_pending()
    roots.rescan(rid)
    roots.run_pending()
    root = roots.list()[0]
    assert root["state"] == "needs_attention" and root["attention"] == {"reason": "many_ignored", "files": 60}
    assert len(rels(pstate)) == 122 and "src/new.txt" in rels(pstate)      # the rest goes on
    if answer == "remove":
        roots.rescan(rid, accept_missing=True)
    else:
        roots.set_settings(rid, {"respectGitignore": False})
    roots.run_pending()
    root = roots.list()[0]
    assert (root["state"], root["attention"]) == ("ok", None)
    assert len(rels(pstate)) == (62 if answer == "remove" else 122)
    if answer == "remove":                                                  # asked once: rules that change later just count
        write(lib / ".gitignore", "notes/\nsrc/\n")
        roots.rescan(rid)
        roots.run_pending()
        assert rels(pstate) == {".gitignore"} and roots.list()[0]["state"] == "ok"
    roots.remove(rid)
    assert not q(pstate, "SELECT key FROM settings WHERE key LIKE 'scan.settled.%'")


def test_the_answer_about_ignored_files_does_not_answer_the_one_about_vanished_files(pstate, lib):
    roots, rid = _old_index(pstate, lib, 60)
    roots.rescan(rid)
    roots.run_pending()
    assert roots.list()[0]["attention"]["reason"] == "many_ignored"
    shutil.rmtree(lib / "src")
    roots.rescan(rid, accept_missing=True)
    roots.run_pending()
    assert roots.list()[0]["attention"] == {"vanished": 60, "reason": "many_vanished"}
    assert not q(pstate, "SELECT 1 FROM files WHERE status = 'missing' OR rel_path LIKE 'notes/%'")


def test_few_ignored_files_just_go(pstate, lib):
    roots, rid = _old_index(pstate, lib, 20)
    roots.rescan(rid)
    roots.run_pending()
    assert roots.list()[0]["state"] == "ok" and not [r for r in rels(pstate) if r.startswith("notes/")]


def test_a_large_folder_question_keeps_the_ignored_files_too(pstate, lib, monkeypatch):
    roots, rid = _old_index(pstate, lib, 60)
    monkeypatch.setattr(roots_mod, "confirm_files", lambda: 100)
    for i in range(120):
        write(lib / "more" / f"{i}.txt", "x")
    roots.rescan(rid)
    roots.run_pending()
    assert roots.list()[0]["attention"]["reason"] == "large_folder" and len(rels(pstate)) == 120
    roots.rescan(rid, accept_large=True)
    roots.run_pending()
    assert roots.list()[0]["attention"] == {"reason": "many_ignored", "files": 60}
