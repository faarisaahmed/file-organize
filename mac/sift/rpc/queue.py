"""Queue RPCs (docs/SPEC.md §6.2, §9.3). Owner: P02. Thin wrappers over `services['scheduler']`.

prioritize, retry, pause, resume.
"""
from __future__ import annotations

from typing import Any, Optional

from sift.errors import E_BAD_REQUEST, E_READONLY_INDEX, SiftError


def _svc(ctx: Any) -> Any:
    svc = ctx.services.get("scheduler")
    if svc is None:
        if getattr(ctx.state, "readonly", False):
            raise SiftError(E_READONLY_INDEX, "This index was made by a newer version of Sift.")
        raise SiftError(E_BAD_REQUEST, "the queue is not available")
    return svc


def _opts(opts: Any) -> dict:
    if opts is None:
        return {}
    if not isinstance(opts, dict):
        raise SiftError(E_BAD_REQUEST, "opts must be an object")
    return opts


def prioritize(ctx: Any, ids: Any, opts: Optional[dict] = None) -> None:
    _svc(ctx).prioritize(ids, _opts(opts).get("include"))
    return None


def retry(ctx: Any, ids: Any = None) -> dict:
    return {"requeued": int(_svc(ctx).retry(ids))}


def pause(ctx: Any, opts: Optional[dict] = None) -> dict:
    return _svc(ctx).pause(_opts(opts).get("until"))


def resume(ctx: Any) -> dict:
    return _svc(ctx).resume()


METHODS = {"prioritize": prioritize, "retry": retry, "pause": pause, "resume": resume}
