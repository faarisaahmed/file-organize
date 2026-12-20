"""sift.pipeline: scan, reconcile, watch, scheduler, workers, render, power, maintenance (owner: P02;
docs/SPEC.md §4, §6.6, §7).

`register(state)` is called by sift.app at startup in the fixed order pipeline, formats, media, search, organize.
It registers `services['scheduler']` and `services['roots']` (§6.6 service table); sift.app then calls
`roots.start()` and `scheduler.start()` after the server is up (§9.10 step 5) and `stop()` at shutdown.
"""
from __future__ import annotations

from typing import Any


def register(state: Any) -> None:
    if getattr(state, "writer", None) is None or getattr(state, "readers", None) is None:
        return None
    from sift.pipeline.roots import RootsService
    from sift.pipeline.scheduler import Scheduler
    sched = Scheduler(state)
    roots = RootsService(state, sched)
    state.services["scheduler"] = sched
    state.services["roots"] = roots
    return None
