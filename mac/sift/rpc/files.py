"""getFile, getText, open, reveal, quickLook, markOpened (docs/SPEC.md §6.2, §9.3, §9.7). Owner: P05.

getFile/getText read through `services['search']` (core.search_flow.run_get_text: raw text, never HTML, with
code-point `marks`). open/reveal/quickLook act on the path stored in the index for an integer id (never a path
from the page; reveal also takes {rootId, rel}, a folder of an added folder) through sift.shell.native; risky types are
revealed in Finder instead of opened (§9.7).
"""
from __future__ import annotations

import os
import stat
import time
from typing import Any

from sift.errors import E_IO, E_NOT_FOUND, E_OFFLINE, SiftError
from sift.search import get_search
from sift.search.service import check_id


def _native() -> Any:
    from sift.shell import native
    return native


def get_file(ctx: Any, id: int) -> dict:
    return get_search(ctx.state).get_file(id)


def get_text(ctx: Any, id: int, opts: dict | None = None) -> dict:
    return get_search(ctx.state).get_text(id, opts)


def _local_path(ctx: Any, id: Any) -> tuple[str, dict]:
    """The indexed path of a file that is there right now (E_NOT_FOUND / E_OFFLINE otherwise)."""
    fid = check_id(id)
    with ctx.read() as c:
        r = c.execute("SELECT f.path, f.kind, f.ext, f.status, r.state AS root_state, r.volume_name FROM files f "
                      "JOIN roots r ON r.id = f.root_id WHERE f.id = ?", (fid,)).fetchone()
    if r is None:
        raise SiftError(E_NOT_FOUND, "no such file", {"id": fid})
    if r["status"] == "offline" or r["root_state"] == "offline":
        raise SiftError(E_OFFLINE, "The disk with this file is not connected.", {"volume": r["volume_name"]})
    if r["status"] != "ok":
        raise SiftError(E_NOT_FOUND, "This file was moved or deleted.", {"id": fid})
    try:
        st = os.lstat(r["path"])
    except OSError:
        raise SiftError(E_NOT_FOUND, "This file was moved or deleted.", {"id": fid}) from None
    if stat.S_ISLNK(st.st_mode):
        raise SiftError(E_NOT_FOUND, "This file was replaced by a link.", {"id": fid})
    return r["path"], dict(r)


def open_(ctx: Any, id: int) -> dict:
    path, row = _local_path(ctx, id)
    native = _native()
    if native.is_launch_risky(path, row.get("kind")):
        native.reveal(path)
        return {"opened": False, "revealed": True}
    from sift.rpc import openwith                                # the app the user chose in Sift for this type (§9.7)
    app = openwith.rule_for(ctx, row.get("ext"))
    if app and app["path"]:
        try:
            openwith._shell().open_files([path], app["path"])
        except SiftError:
            raise SiftError(E_IO, f"{app['name']} could not open this file.") from None
        return {"opened": True, "revealed": False}
    if not native.open_default(path, row.get("kind")):
        raise SiftError(E_IO, "This file did not open. There may be no app for it on this computer.")
    return {"opened": True, "revealed": False, **({"appGone": app["name"]} if app else {})}


def _local_folder(ctx: Any, place: dict) -> str:
    """The path of {rootId, rel}: an added folder, or one inside it that is there right now."""
    from sift.rpc.folders import _place
    with ctx.read() as c:
        root, rel, path = _place(c, place.get("rootId"), place.get("rel"))
        r = c.execute("SELECT state, volume_name FROM roots WHERE id = ?", (root["id"],)).fetchone()
    if r["state"] == "offline":
        raise SiftError(E_OFFLINE, "The disk with this folder is not connected.", {"volume": r["volume_name"]})
    base, real = os.path.realpath(root["path"]), os.path.realpath(path)
    if not os.path.isdir(real) or (rel and not real.startswith(base.rstrip("/") + "/")):
        raise SiftError(E_NOT_FOUND, "This folder was moved or deleted.")
    return path


def reveal(ctx: Any, id: Any) -> None:
    """id: a file, or {rootId, rel} for a folder."""
    path = _local_folder(ctx, id) if isinstance(id, dict) else _local_path(ctx, id)[0]
    _native().reveal(path)
    return None


def quick_look(ctx: Any, id: int) -> None:
    path, _ = _local_path(ctx, id)
    _native().quick_look([path])
    return None


def mark_opened(ctx: Any, id: int) -> None:
    fid = check_id(id)
    now = time.time()

    def job(c: Any) -> None:
        if c.execute("UPDATE files SET last_opened = ? WHERE id = ?", (now, fid)).rowcount == 0:
            raise SiftError(E_NOT_FOUND, "no such file", {"id": fid})
    ctx.write(job)
    return None


METHODS = {"getFile": get_file, "getText": get_text, "open": open_, "reveal": reveal, "quickLook": quick_look,
           "markOpened": mark_opened}
