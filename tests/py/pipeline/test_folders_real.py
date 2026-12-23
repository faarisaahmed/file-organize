"""The folder methods with the real scan service instead of a stand-in (docs/progress/V2-W4-FOLDERS-ENGINE.md): a folder added and
scanned by RootsService, browsed, sorted and changed through the RPC layer and the Organizer. Owner: W4-FOLDERS-ENGINE."""
from __future__ import annotations

import os
import threading

import pytest

from pl_helpers import add_and_scan, drain, make_pipeline, q, write
from pl_helpers import pstate, lib  # noqa: F401 (fixtures)
from sift.core import shared as sh
from sift.db import connection, migrate
from sift.organize.service import Organizer
from sift.organize.trash import DirTrash
from sift.rpc import folders as rpc_folders
from sift.server import dispatch


@pytest.fixture
def org(pstate, tmp_path):
    pstate.journal = connection.open_journal(tmp_path / "journal.sqlite3")
    migrate.migrate(pstate.journal, sh.shared_dir() / "journal.sql", None)
    pstate.journal_lock = threading.Lock()
    o = pstate.services["organizer"] = Organizer(pstate, trash=DirTrash(str(tmp_path / "Trash")))
    yield o
    pstate.journal.close()


def test_folders_over_a_scanned_library(pstate, lib, org):
    write(lib / "web" / ".git" / "HEAD", "ref: refs/heads/main\n")
    write(lib / "web" / ".gitignore", "dist/\n")
    write(lib / "web" / "package.json", "{}")
    write(lib / "web" / "logo.png", "logo")
    write(lib / "web" / "dist" / "out.js", "x")
    write(lib / "web" / "node_modules" / "p" / "i.js", "x")
    write(lib / "In" / "shot.png", "shot")
    write(lib / "In" / "deep" / "note.txt", "note")
    (lib / "Empty").mkdir()
    sched, roots = make_pipeline(pstate)

    def call(method, *args):
        return dispatch.call(pstate, method, list(args), handlers=rpc_folders.METHODS)

    def run(req):
        p = org.plan(req)
        b = org.wait(org.apply(p["planId"], p["planHash"]), 30)
        pstate.writer.flush()
        return p, b

    def rels():
        return {r["rel_path"] for r in q(pstate, "SELECT rel_path FROM files WHERE status = 'ok'")}

    rid = add_and_scan(roots, lib)["id"]
    drain(sched)
    kept = rels()
    assert kept == {"web/.gitignore", "web/package.json", "web/logo.png", "In/shot.png", "In/deep/note.txt"}

    top = call("browseFolder", rid)
    assert (top["exists"], top["files"], top["total"]) == (True, 0, 5)
    seen = {f["name"]: (f["files"], f["total"], f["project"] is not None) for f in top["folders"]}
    assert seen == {"Empty": (0, 0, False), "In": (1, 2, False), "web": (3, 3, True)}
    assert [f["name"] for f in call("browseFolder", rid, "web")["folders"]] == []           # skipped folders are not offered
    assert [h["name"] for h in call("folderFiles", rid, "In", {"deep": True})["hits"]] == ["note.txt", "shot.png"]

    # the logo belongs to the code project the scan found: a rule about photos leaves it there
    rule = {"id": "r", "name": "Photos", "enabled": True, "match": {"kinds": ["photos"]}, "dest": {"rootId": rid, "rel": "Pictures"}}
    plan, batch = run({"op": "sort", "rules": [rule]})
    assert [os.path.relpath(i["src"], lib) for i in plan["items"]] == ["In/shot.png"] and batch["state"] == "done"
    assert (lib / "Pictures" / "shot.png").read_text() == "shot" and "Pictures/shot.png" in rels()
    run({"op": "undo", "batchId": batch["id"]})
    assert rels() == kept and not (lib / "Pictures").exists()

    made = call("createFolder", rid, "In", "deep")
    assert made["rel"] == "In/deep (2)" and (lib / "In" / "deep (2)").is_dir()
    assert [f["name"] for f in call("browseFolder", rid, "In")["folders"]] == ["deep", "deep (2)"]
    roots.rescan(rid)
    roots.run_pending()
    assert rels() == kept                                                                  # the next scan finds the same files
    run({"op": "undo", "batchId": made["batchId"]})
    assert not (lib / "In" / "deep (2)").exists() and (lib / "In" / "deep" / "note.txt").exists()
