"""browseFolder, folderFiles, suggestDestinations, createFolder (contract.js; docs/progress/V2-W4-FOLDERS-ENGINE.md).
Owner: W4-FOLDERS-ENGINE. The decisions are in sift.core.folders (vectors shared with the browser engine); a new folder goes
through the organizer's plan, journal and undo like every other change."""
from __future__ import annotations

import os
from typing import Any, Optional

from sift.core import folders, naming, plan, search_flow
from sift.core import shared as _shared
from sift.errors import E_BAD_REQUEST, E_CONFLICT, E_INTERNAL, E_NOT_FOUND, SiftError
from sift.organize import fsops

MAX_PAGE = 200
MAX_IDS = 500                    # what a few hundred files have in common is what all of them have in common
CREATE_WAIT_S = 20.0


def _q(conn: Any, stmt: tuple) -> list[dict]:
    return [dict(r) for r in conn.execute(*stmt)]


def _roots(conn: Any) -> dict[int, dict]:
    return {int(r["id"]): r for r in _q(conn, ("SELECT id, name, path FROM roots WHERE kind = 'path' AND path IS NOT NULL", ()))}


def _place(conn: Any, root_id: Any, rel: Any) -> tuple[dict, str, str]:
    if not isinstance(root_id, int) or isinstance(root_id, bool):
        raise SiftError(E_BAD_REQUEST, "rootId must be an integer")
    clean = folders.clean_rel(rel)
    if clean is None:
        raise SiftError(E_BAD_REQUEST, "rel must be a folder inside the added folder")
    root = _roots(conn).get(root_id)
    if root is None:
        raise SiftError(E_NOT_FOUND, "no such folder", {"rootId": root_id})
    return root, clean, folders.join_base(root["path"], clean)


def _projects(ctx: Any, root_id: int) -> list[dict]:
    svc = ctx.services.get("roots")
    return (svc.project_list(root_id) if svc is not None else None) or []


def browse_folder(ctx: Any, root_id: int, rel: Optional[str] = None) -> dict:
    with ctx.read() as c:
        root, clean, base = _place(c, root_id, rel)
        rows, gone = _q(c, folders.plan_folder_counts(base)), _q(c, folders.plan_folder_gone(base))
    svc = ctx.services.get("roots")
    exists = os.path.isdir(base)
    disk = [f["name"] for f in svc.list_folders(root_id, clean)] if svc is not None and exists else None
    here = {}
    for p in _projects(ctx, root_id):
        head, _, name = p["root"].rpartition("/")
        if p["root"] and naming.name_key(head) == naming.name_key(clean):
            here[name] = p["kind"]
    v = folders.folder_view(base, rows, gone, disk, here)
    for f in v["folders"]:
        f["rel"] = f"{clean}/{f['name']}" if clean else f["name"]
    return {"rootId": root_id, "rel": clean, "name": clean.rsplit("/", 1)[-1] or root["name"], "exists": exists,
            "query": folders.folder_query(base), **v}


def _num(opts: dict, key: str, default: int, lo: int, hi: int) -> int:
    v = opts.get(key, default)
    if v is None:
        return default
    if not isinstance(v, int) or isinstance(v, bool) or v < lo:
        raise SiftError(E_BAD_REQUEST, f"{key} must be an integer of at least {lo}")
    return min(v, hi)


def folder_files(ctx: Any, root_id: int, rel: Optional[str] = None, opts: Optional[dict] = None) -> dict:
    if opts is not None and not isinstance(opts, dict):
        raise SiftError(E_BAD_REQUEST, "opts must be an object")
    o = opts or {}
    sort = o.get("sort") or "name"
    if sort not in plan.ORDERS:
        raise SiftError(E_BAD_REQUEST, "sort must be 'name', 'newest' or 'largest'")
    deep = o.get("deep") is True
    limit, offset = _num(o, "limit", 100, 1, MAX_PAGE), _num(o, "offset", 0, 0, 2 ** 53)
    with ctx.read() as c:
        _, clean, base = _place(c, root_id, rel)
        total = int(_q(c, folders.plan_folder_total(base, deep))[0]["n"])
        ids = [r["id"] for r in _q(c, folders.plan_folder_files(base, sort, limit, offset, deep))]
        rows = {r["id"]: r for r in _q(c, plan.plan_files(ids))} if ids else {}
    sh = _shared.get(None)
    return {"rootId": root_id, "rel": clean, "sort": sort, "total": total, "offset": offset, "limit": limit,
            "hits": [search_flow._hit(rows[i], sh) for i in ids if i in rows]}


def suggest_destinations(ctx: Any, ids: list, opts: Optional[dict] = None) -> list:
    if not isinstance(ids, list) or not all(isinstance(i, int) and not isinstance(i, bool) for i in ids):
        raise SiftError(E_BAD_REQUEST, "ids must be a list of integers")
    if opts is not None and not isinstance(opts, dict):
        raise SiftError(E_BAD_REQUEST, "opts must be an object")
    limit = _num(opts or {}, "limit", 5, 1, 20)
    ids = list(dict.fromkeys(ids))[:MAX_IDS]
    if not ids:
        return []
    qs = ", ".join("?" * len(ids))
    with ctx.read() as c:
        rows = {r["id"]: r for r in _q(c, (f"SELECT id, root_id, name, smart_title, ext, cats, folder FROM files "
                                           f"WHERE id IN ({qs}) AND status = 'ok'", ids))}
        files = [rows[i] for i in ids if i in rows]
        if not files:
            return []
        roots = _roots(c)
        # a file can only be moved within its drive (organize planner): folders on the drive of the files
        devs = {fsops.device_of(roots[r]["path"]) for r in {f["root_id"] for f in files} if r in roots}
        near = [i for i, r in roots.items() if os.path.isdir(r["path"]) and fsops.device_of(r["path"]) in devs]
        tags: dict[int, list] = {}
        for r in _q(c, (f"SELECT ft.file_id AS id, t.name FROM file_tags ft JOIN tags t ON t.id = ft.tag_id "
                        f"WHERE ft.file_id IN ({qs}) ORDER BY t.name", ids)):
            tags.setdefault(r["id"], []).append(r["name"])
        feat = folders.similar_features(files, [tags.get(f["id"], []) for f in files])
        found = [[s, _q(c, (sql, p))] for s, sql, p in folders.plan_similar(feat, ids, near)]
        seen = list(dict.fromkeys(r["folder"] for _, rs in found for r in rs))
        totals = _q(c, folders.plan_totals(seen)) if seen else []
    projects = {i: [p["root"] for p in _projects(ctx, i)] for i in near}
    keys = {i: {naming.name_key(p) for p in v} for i, v in projects.items()}
    inside = any(folders.in_project(folders.rel_of(f["folder"], roots[f["root_id"]]["path"]) or "", keys.get(f["root_id"], set()))
                 for f in files if f["root_id"] in roots)
    out = folders.rank_destinations(feat, found, totals, {"bases": {i: roots[i]["path"] for i in near}, "projects": projects,
                                                          "from": sorted({f["folder"] for f in files}), "inProject": inside}, limit)
    for d in out:
        d["name"] = d["rel"].rsplit("/", 1)[-1] or roots[d["rootId"]]["name"]
    return [d for d in out if os.path.isdir(folders.join_base(roots[d["rootId"]]["path"], d["rel"]))]


def create_folder(ctx: Any, root_id: int, rel: Optional[str], name: str) -> dict:
    """planOrganize({op:'newFolder'}) and applyPlan in one step: there is nothing to look over in one new, empty folder. It is a
    batch of the journal like any other and can be undone."""
    org = ctx.services.get("organizer")
    if org is None:
        raise SiftError(E_INTERNAL, "organize is not available")
    p = org.plan({"op": "newFolder", "dest": {"rootId": root_id, "rel": rel}, "name": name})
    if not p["totals"]["count"]:
        raise SiftError(E_CONFLICT, "Sift can't make a folder here: " + str(p["items"][0].get("reason") or ""))
    batch_id = org.apply(p["planId"], p["planHash"])
    b = org.wait(batch_id, CREATE_WAIT_S)
    op = org.journal.ops(batch_id)[0]
    if b is None or op["state"] != "done":
        raise SiftError(E_CONFLICT, "The folder could not be made.", {"batchId": batch_id})
    made = os.path.basename(op["result_path"])
    clean = folders.clean_rel(rel) or ""
    return {"batchId": batch_id, "rootId": root_id, "rel": f"{clean}/{made}" if clean else made, "name": made}


METHODS = {"browseFolder": browse_folder, "folderFiles": folder_files, "suggestDestinations": suggest_destinations,
           "createFolder": create_folder}
