"""Index maintenance (docs/SPEC.md §7.8 step 4, §7.2). Owner: P02.

- once per start: re-queue done tasks produced by an older stage version (P7), purge long-missing rows, prune
  activity;
- vocab rebuild (did-you-mean, §8.3) after >= `vocab.rebuildAfterChanges` (2,000) changed documents, or once
  documents stopped changing for 10 minutes;
- `INSERT INTO fts_docs(fts_docs) VALUES('optimize')` when idle after large batches, at most once a day;
- daily: purge rows missing for `missing.purgeDays` (30), prune `activity` to 2,000 rows, prune organize history
  (`services['organizer'].prune`, `history.keepDays`), and the daily user-data snapshot
  (`services['userdata'].snapshot()`).
"""
from __future__ import annotations

import threading
import time
from typing import Any, Callable, Optional

from sift import constants, log
from sift.core import plan as _plan
from sift.db import repo
from sift.pipeline import apply as A

_LOG = log.get("pipeline.maintenance")
IDLE_REBUILD_S = 600.0
DAY_S = 86400.0


class Maintenance:
    def __init__(self, write: Callable[[Callable[[Any], Any]], Any], env: A.Env, *,
                 services: Optional[dict] = None, settings: Any = None, clock: Callable[[], float] = time.time) -> None:
        self._write = write
        self.env = env
        self.services = services if services is not None else {}
        self.settings = settings
        self.clock = clock
        self._lock = threading.Lock()
        self.changed_docs = 0
        self.changed_since_optimize = 0
        self.last_change = 0.0
        self.last_vocab = 0.0
        self.last_optimize = 0.0
        self.last_daily = 0.0
        self.vocab_rebuilds = 0

    def note_changes(self, n: int = 1) -> None:
        with self._lock:
            self.changed_docs += n
            self.changed_since_optimize += n
            self.last_change = self.clock()

    # ------------------------------------------------------------------ jobs
    def at_start(self) -> dict:
        now = self.clock()
        n = self._write(lambda c: A.requeue_versions(c, self.env, now))
        out = {"requeued_versions": n}
        out.update(self.daily(now))
        return out

    def rebuild_vocab(self) -> None:
        min_len = int(constants.get("vocab.minLen", 3))
        min_docs = int(constants.get("vocab.minDocs", 2))

        def job(c: Any) -> None:
            for sql, params in _plan.plan_vocab(min_len, min_docs):
                c.execute(sql, params)
        self._write(job)
        with self._lock:
            self.changed_docs = 0
            self.last_vocab = self.clock()
            self.vocab_rebuilds += 1

    def optimize(self) -> None:
        self._write(lambda c: c.execute("INSERT INTO fts_docs(fts_docs) VALUES ('optimize')"))
        with self._lock:
            self.changed_since_optimize = 0
            self.last_optimize = self.clock()

    def purge_missing(self, now: float) -> int:
        days = float(constants.get("missing.purgeDays", 30))

        def job(c: Any) -> int:
            ids = [int(r["id"]) for r in c.execute("SELECT id FROM files WHERE status = 'missing' AND missing_since "
                                                   "IS NOT NULL AND missing_since < ?", (now - days * DAY_S,))]
            A.delete_files(c, ids)                 # rows and their cached renders
            return len(ids)
        return int(self._write(job) or 0)

    def daily(self, now: float) -> dict:
        out = {"purged": self.purge_missing(now)}
        self._write(lambda c: repo.prune_activity(c, 2000))
        keep_days = 90
        try:
            keep_days = int(self.settings.get("history.keepDays")) if self.settings is not None else 90
        except Exception:  # noqa: BLE001
            pass
        org = self.services.get("organizer")
        if org is not None and hasattr(org, "prune"):
            try:
                org.prune(now - keep_days * DAY_S)
            except Exception as e:  # noqa: BLE001
                _LOG.warning("organizer.prune failed: %s", log.exc_summary(e))
        ud = self.services.get("userdata")
        if ud is not None and hasattr(ud, "snapshot"):
            try:
                ud.snapshot()
            except Exception as e:  # noqa: BLE001
                _LOG.warning("userdata.snapshot failed: %s", log.exc_summary(e))
        self.last_daily = now
        return out

    def tick(self, idle: bool) -> list[str]:
        """Called about once a minute by the scheduler. `idle` = no lane is working. Returns what ran."""
        ran = []
        now = self.clock()
        with self._lock:
            changed, last_change, since_opt = self.changed_docs, self.last_change, self.changed_since_optimize
        every = int(constants.get("vocab.rebuildAfterChanges", 2000))
        if changed >= every or (changed > 0 and now - last_change >= IDLE_REBUILD_S):
            try:
                self.rebuild_vocab()
                ran.append("vocab")
            except Exception as e:  # noqa: BLE001
                _LOG.warning("vocab rebuild failed: %s", log.exc_summary(e))
        if idle and since_opt >= every and now - self.last_optimize >= DAY_S:
            try:
                self.optimize()
                ran.append("optimize")
            except Exception as e:  # noqa: BLE001
                _LOG.warning("optimize failed: %s", log.exc_summary(e))
        if now - self.last_daily >= DAY_S:
            try:
                self.daily(now)
                ran.append("daily")
            except Exception as e:  # noqa: BLE001
                _LOG.warning("daily maintenance failed: %s", log.exc_summary(e))
        return ran
