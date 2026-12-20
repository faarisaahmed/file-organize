"""listModels, downloadModels, cancelDownload, removeModel (docs/SPEC.md §6.2, §9.3). Owner: P04.

Thin wrappers over `services['models']` (sift.media.models.ModelsService). Downloads start in the background and
report through `models` events (§6.3); `downloadModels` returns at once.
"""
from __future__ import annotations

from typing import Any

from sift.errors import E_BAD_REQUEST, E_INTERNAL, SiftError


def _svc(ctx: Any) -> Any:
    svc = ctx.services.get("models")
    if svc is None:
        raise SiftError(E_INTERNAL, "The model service is not running")
    return svc


def _id(id: Any) -> str:
    if not isinstance(id, str) or not id or len(id) > 100:
        raise SiftError(E_BAD_REQUEST, "id must be a model id")
    return id


def list_models(ctx: Any) -> list:
    return _svc(ctx).list()


def download_models(ctx: Any, ids: Any) -> None:
    _svc(ctx).download(ids)
    return None


def cancel_download(ctx: Any, id: Any) -> None:
    _svc(ctx).cancel(_id(id))
    return None


def remove_model(ctx: Any, id: Any) -> None:
    _svc(ctx).remove(_id(id))
    return None


METHODS = {"listModels": list_models, "downloadModels": download_models, "cancelDownload": cancel_download,
           "removeModel": remove_model}
