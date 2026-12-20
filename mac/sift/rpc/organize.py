"""suggestNames, planOrganize, applyPlan, listBatches, recoverBatch (docs/SPEC.md §6.2, §9.3, §11; owner P06).
Thin wrappers over `services['organizer']` (sift.organize.service)."""
from __future__ import annotations

from typing import Any, Optional

from sift.errors import E_BAD_REQUEST, E_INTERNAL, SiftError


def _org(ctx: Any) -> Any:
    svc = ctx.services.get("organizer")
    if svc is None:
        raise SiftError(E_INTERNAL, "organize is not available")
    return svc


def suggest_names(ctx: Any, ids: list) -> list:
    return _org(ctx).suggest_names(ids)


def plan_organize(ctx: Any, req: dict) -> dict:
    return _org(ctx).plan(req)


def apply_plan(ctx: Any, plan_id: str, plan_hash: str) -> dict:
    return {"batchId": _org(ctx).apply(plan_id, plan_hash)}


def list_batches(ctx: Any, opts: Optional[dict] = None) -> list:
    if opts is not None and not isinstance(opts, dict):
        raise SiftError(E_BAD_REQUEST, "opts must be an object")
    limit = (opts or {}).get("limit", 50)
    if not isinstance(limit, int) or isinstance(limit, bool) or limit < 1:
        raise SiftError(E_BAD_REQUEST, "limit must be a positive integer")
    return _org(ctx).batches(limit)


def recover_batch(ctx: Any, batch_id: str, action: str) -> Optional[dict]:
    return _org(ctx).recover(batch_id, action)


METHODS = {"suggestNames": suggest_names, "planOrganize": plan_organize, "applyPlan": apply_plan,
           "listBatches": list_batches, "recoverBatch": recover_batch}
