"""Saved searches: listSaved, saveSearch, renameSaved, deleteSaved (docs/SPEC.md §6.2, §11.1). Owner: P05.

Saved searches store the raw query (re-parsed on every run). Every change schedules the user-data snapshot.
"""
from __future__ import annotations

from typing import Any

from sift.db import repo
from sift.errors import E_BAD_REQUEST, SiftError
from sift.search import get_userdata
from sift.search.service import check_id


def _changed(ctx: Any) -> None:
    get_userdata(ctx.state).schedule()


def list_saved(ctx: Any) -> list:
    with ctx.read() as c:
        return repo.saved_list(c)


def save_search(ctx: Any, name: str, query: str) -> dict:
    if not isinstance(name, str) or not isinstance(query, str):
        raise SiftError(E_BAD_REQUEST, "name and query must be strings")
    sid = ctx.write(lambda c: repo.saved_create(c, name, query))
    _changed(ctx)
    return {"id": int(sid)}


def rename_saved(ctx: Any, id: int, name: str) -> None:
    sid = check_id(id)
    if not isinstance(name, str):
        raise SiftError(E_BAD_REQUEST, "name must be a string")
    ctx.write(lambda c: repo.saved_rename(c, sid, name))
    _changed(ctx)
    return None


def delete_saved(ctx: Any, id: int) -> None:
    sid = check_id(id)
    ctx.write(lambda c: repo.saved_delete(c, sid))
    _changed(ctx)
    return None


METHODS = {"listSaved": list_saved, "saveSearch": save_search, "renameSaved": rename_saved,
           "deleteSaved": delete_saved}
