"""Folder RPCs (docs/SPEC.md §6.2, §9.3). Owner: P02. Thin wrappers over `services['roots']`.

pickFolders, droppedPaths, addRoot, removeRoot, reconnectRoot, rescan, setRootSettings, listFolders, pickDestination,
rootSkipSummary, scanPreview (docs/progress/CODEFOLDERS-MAC.md).
"""
from __future__ import annotations

from typing import Any, Optional

from sift.errors import E_BAD_REQUEST, E_READONLY_INDEX, SiftError


def _svc(ctx: Any) -> Any:
    svc = ctx.services.get("roots")
    if svc is None:
        if getattr(ctx.state, "readonly", False):
            raise SiftError(E_READONLY_INDEX, "This index was made by a newer version of Sift.")
        raise SiftError(E_BAD_REQUEST, "folders are not available")
    return svc


def _int(v: Any, what: str = "rootId") -> int:
    if not isinstance(v, int) or isinstance(v, bool):
        raise SiftError(E_BAD_REQUEST, f"{what} must be an integer")
    return v


def pick_folders(ctx: Any) -> list:
    return _svc(ctx).pick()


def dropped_paths(ctx: Any) -> list:
    return _svc(ctx).dropped()


def add_root(ctx: Any, src: Any) -> dict:
    return _svc(ctx).add(src)


def remove_root(ctx: Any, root_id: Any) -> None:
    _svc(ctx).remove(_int(root_id))
    return None


def reconnect_root(ctx: Any, root_id: Any, src: Any = None) -> dict:
    return _svc(ctx).reconnect(_int(root_id), src)


def rescan(ctx: Any, root_id: Any = None, opts: Optional[dict] = None) -> None:
    if root_id is not None:
        _int(root_id)
    if opts is not None and not isinstance(opts, dict):
        raise SiftError(E_BAD_REQUEST, "opts must be an object")
    _svc(ctx).rescan(root_id, accept_missing=bool((opts or {}).get("acceptMissing")),
                     accept_large=bool((opts or {}).get("acceptLarge")))
    return None


def set_root_settings(ctx: Any, root_id: Any, s: Any) -> dict:
    return _svc(ctx).set_settings(_int(root_id), s)


def list_folders(ctx: Any, root_id: Any, rel: Any = None) -> list:
    return _svc(ctx).list_folders(_int(root_id), rel)


def root_skip_summary(ctx: Any, root_id: Any, opts: Optional[dict] = None) -> dict:
    return _svc(ctx).skip_summary(_int(root_id), opts)


def scan_preview(ctx: Any, root_id: Any) -> dict:
    return _svc(ctx).preview(_int(root_id))


def pick_destination(ctx: Any) -> Optional[dict]:
    from sift.shell import native
    p = native.pick_destination()
    return {"path": p} if p else None


METHODS = {"pickFolders": pick_folders, "droppedPaths": dropped_paths, "addRoot": add_root,
           "removeRoot": remove_root, "reconnectRoot": reconnect_root, "rescan": rescan,
           "setRootSettings": set_root_settings, "listFolders": list_folders, "pickDestination": pick_destination,
           "rootSkipSummary": root_skip_summary, "scanPreview": scan_preview}
