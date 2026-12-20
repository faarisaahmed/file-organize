"""getSettings, setSettings (docs/SPEC.md §6.2, §6.10.2). Owner: P05.

Only the §6.10.2 keys are returned or accepted; internal keys (`import.pending`, `schema.fts_tokenizer_version`)
are neither. Validation and persistence live in sift.settings (unknown keys / wrong types -> E_BAD_REQUEST); the
`settings` event is published by it on change.

Side effects of keys whose value actually changed (`apply_side_effects`):
- `privacy.sensitiveDefaults` -> a full reconcile pass of every root (`roots.rescan(None)`), which re-applies the
  names-only rules at once: rows that became private lose their indexed text, rows that no longer are get read.
- `reading.videoTextAuto` false -> true -> rule 2 (`apply.enqueue_followups`) for every ok, indexed video that has
  no `video` task row yet (the stage's `applies()` reads the live setting), and video rows the stage skipped
  while the setting was off ('disabled', see sift.stages.video) are queued again; then the scheduler is woken.
- `queue.*` (pause / pausedUntil) -> `scheduler.wake()` so the change takes effect now, not at the next tick.
A failing side effect is logged; the stored settings stand.
"""
from __future__ import annotations

import time
from typing import Any

from sift import log
from sift import settings as settings_mod
from sift.errors import E_BAD_REQUEST, SiftError

_LOG = log.get("rpc.settings")
VIDEO_CHUNK = 500


def _public(values: dict) -> dict:
    return {k: values[k] for k in settings_mod.DEFAULTS if k in values}


def get_settings(ctx: Any) -> dict:
    return _public(ctx.settings.all())


def set_settings(ctx: Any, patch: dict) -> dict:
    if not isinstance(patch, dict):
        raise SiftError(E_BAD_REQUEST, "settings patch must be an object")
    settings_mod.validate(patch)
    before = dict(ctx.settings.all())
    after = ctx.settings.update(patch)
    changed = {k for k in patch if before.get(k) != after.get(k)}
    if changed:
        apply_side_effects(ctx, changed, before, after)
    return _public(after)


def apply_side_effects(ctx: Any, changed: set, before: dict, after: dict) -> None:
    services = getattr(ctx, "services", None) or {}
    sched = services.get("scheduler")
    if "privacy.sensitiveDefaults" in changed:
        roots = services.get("roots")
        if roots is not None:
            try:
                roots.rescan(None)
            except Exception as e:  # noqa: BLE001
                _LOG.warning("rescan after a privacy change failed: %s", log.exc_summary(e))
    if "reading.videoTextAuto" in changed and not before.get("reading.videoTextAuto") \
            and after.get("reading.videoTextAuto"):
        try:
            enqueue_videos(ctx, sched)
        except Exception as e:  # noqa: BLE001
            _LOG.warning("enqueueing videos failed: %s", log.exc_summary(e))
    if sched is not None and (any(k.startswith("queue.") for k in changed) or "reading.videoTextAuto" in changed):
        try:
            sched.wake()
        except Exception as e:  # noqa: BLE001
            _LOG.warning("scheduler wake failed: %s", log.exc_summary(e))


def enqueue_videos(ctx: Any, sched: Any) -> int:
    """Rows skipped as 'disabled' -> queued; then rule 2 for every ok, indexed video with no `video` task row (in
    chunks, through the writer)."""
    env = getattr(sched, "env", None)
    if env is None or "video" not in getattr(env, "stages", {}):
        return 0
    from sift.pipeline import apply as A
    now = time.time()
    total = int(ctx.write(lambda c: c.execute(
        "UPDATE tasks SET state = 0, error = NULL, attempts = 0, not_before = 0, updated_at = ? WHERE stage = 'video' "
        "AND state = 4 AND error = 'disabled'", (now,)).rowcount, urgent=False, timeout=120.0) or 0)
    last = 0
    while True:
        def job(c: Any, last: int = last) -> tuple[int, int]:
            ids = [int(r["id"]) for r in c.execute(
                "SELECT f.id FROM files f WHERE f.id > ? AND f.kind = 'video' AND f.status = 'ok' AND "
                "f.sensitivity = 0 AND NOT EXISTS (SELECT 1 FROM tasks t WHERE t.file_id = f.id AND t.stage = 'video') "
                "ORDER BY f.id LIMIT ?", (last, VIDEO_CHUNK))]
            n = 0
            for fid in ids:
                if "video" in A.enqueue_followups(c, fid, env):
                    n += 1
            return (ids[-1] if ids else 0), n
        last, n = ctx.write(job, urgent=False, timeout=120.0)
        total += n
        if not last:
            return total


METHODS = {"getSettings": get_settings, "setSettings": set_settings}
