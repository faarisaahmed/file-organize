"""Tags, favorites and tag suggestions: listTags, tagFiles, untagFiles, renameTag, deleteTag, setFavorite,
dismissLabel (docs/SPEC.md §6.2, §11.1). Owner: P05.

Tags are virtual (never touch files): `file_tags` + the derived `doc_text.tags` column, written by the repo tag
helpers in the writer. A tag with 0 files is deleted. Every change schedules the user-data snapshot (5 s debounce).
"""
from __future__ import annotations

from typing import Any

from sift.db import repo
from sift.errors import E_BAD_REQUEST, SiftError
from sift.search import get_userdata
from sift.search.service import check_id, check_ids, check_names


def _changed(ctx: Any) -> None:
    get_userdata(ctx.state).schedule()


def _tag_name(v: Any) -> str:
    if not isinstance(v, str):
        raise SiftError(E_BAD_REQUEST, "tag names must be strings")
    return v


def list_tags(ctx: Any) -> list:
    with ctx.read() as c:
        return repo.list_tags(c)


def tag_files(ctx: Any, ids: list, names: list) -> None:
    ids, names = check_ids(ids), check_names(names)
    clean = [repo.validate_tag(n) for n in names]           # E_BAD_REQUEST before anything is written
    if ids and clean:
        ctx.write(lambda c: repo.tag_files(c, ids, clean))
        _changed(ctx)
    return None


def untag_files(ctx: Any, ids: list, names: list) -> None:
    ids, names = check_ids(ids), check_names(names)
    if ids and names:
        ctx.write(lambda c: repo.untag_files(c, ids, names))
        _changed(ctx)
    return None


def rename_tag(ctx: Any, old_name: str, new_name: str) -> None:
    old, new = _tag_name(old_name), repo.validate_tag(_tag_name(new_name))
    ctx.write(lambda c: repo.rename_tag(c, old, new))
    _changed(ctx)
    return None


def delete_tag(ctx: Any, name: str) -> None:
    n = _tag_name(name)
    ctx.write(lambda c: repo.delete_tag(c, n))
    _changed(ctx)
    return None


def set_favorite(ctx: Any, ids: list, on: bool) -> None:
    ids = check_ids(ids)
    if not isinstance(on, bool):
        raise SiftError(E_BAD_REQUEST, "on must be true or false")
    if ids:
        ctx.write(lambda c: repo.set_favorite(c, ids, on))
        _changed(ctx)
    return None


def dismiss_label(ctx: Any, id: int, label: str) -> None:
    fid = check_id(id)
    if not isinstance(label, str) or not 0 < len(label.strip()) <= 100:
        raise SiftError(E_BAD_REQUEST, "label must be a short string")
    lab = label.strip()

    def job(c: Any) -> None:
        repo.file_row(c, fid)                                # E_NOT_FOUND for an unknown id
        repo.dismiss_label(c, fid, lab)
    ctx.write(job)
    _changed(ctx)
    return None


METHODS = {"listTags": list_tags, "tagFiles": tag_files, "untagFiles": untag_files, "renameTag": rename_tag,
           "deleteTag": delete_tag, "setFavorite": set_favorite, "dismissLabel": dismiss_label}
