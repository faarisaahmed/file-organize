"""Stored titles are worked out again, once, after an update that changed the title rules (sift.core.smarttitle).
Twin: site/app/engine/web/retitle.js. Owner: TITLES (docs/V2-PLAN.md §11.1, docs/progress/V2-TITLES.md).

Why: the first release could take a password from a photo as the file's title. The rule is fixed, but a stored title is
only derived again when its file is. This goes over the whole index once per TITLE_RULES and replaces what changed.

- Only stored text is used (`repo.set_flags`, the writer's own derive code): no file is opened, nothing is read again, so
  files on offline volumes and in folders without permission are done too. User data is not an input or an output.
- Copies of a title: files.smart_title and doc_text.title (set_flags), both FTS tables (triggers on doc_text), and the
  title's meaning vector: deleted here at once; set_flags queues the file's embed task again to make the new one.
- One writer job per batch, short (BATCH_S) and not urgent, with a pause after each. The place reached is stored in the
  same transaction (settings row KEY), so a quit in the middle continues there at the next start.
- An index without files gets the finished mark at once: whatever is added later is titled by the current rules.
- Nothing here logs or returns a title or any text.
"""
from __future__ import annotations

import sqlite3
import threading
import time
from concurrent.futures import TimeoutError as FutureTimeout
from typing import Any, Optional

from sift import log
from sift.db import repo
from sift.db.writer import WriterStopped

_LOG = log.get("pipeline.retitle")
# Version of the title rules. Raise it, here and in retitle.js, with every change of core/smarttitle that must reach
# stored titles.
TITLE_RULES = 2
KEY = "titles.refresh"           # settings row: {rules, after, upTo, done}; ids <= after are done
BATCH_S = 0.03                   # work per batch
PAUSE_S = 0.03                   # rest between batches (the lanes and the server share the interpreter)
PAGE = 200                       # most files per batch
START_S = 2.0


def _is_id(v: Any) -> bool:
    return isinstance(v, int) and not isinstance(v, bool) and v >= 0


def pending(conn) -> Optional[dict]:
    """What is left to do: {rules, after, upTo}, or None. Files added after the first look (id > upTo) have current titles."""
    s = repo.get_setting(conn, KEY)
    if isinstance(s, dict) and _is_id(s.get("rules")) and s["rules"] >= TITLE_RULES:
        if s.get("done"):
            return None
        if _is_id(s.get("after")) and _is_id(s.get("upTo")):
            return {k: s[k] for k in ("rules", "after", "upTo")}
    top = conn.execute("SELECT max(id) AS id FROM files").fetchone()["id"]
    return {"rules": TITLE_RULES, "after": 0, "upTo": int(top or 0)}


def _retitle(conn, file_id: int, private: bool) -> bool:
    """Derive one file again. Returns whether anything shown or searched changed."""
    written = repo.set_flags(conn, file_id)
    if "title" in written and not private:
        if conn.execute("DELETE FROM embeddings WHERE file_id = ? AND col = 'title'", (file_id,)).rowcount:
            repo.note_vectors((file_id,))
    return bool(written)


def batch(conn, left: dict, budget_s: float) -> dict:
    """One batch, inside a writer job. Returns {files, changed (ids), skipped, done}."""
    t0 = time.monotonic()
    rows = conn.execute("SELECT id, sensitivity FROM files WHERE id > ? AND id <= ? ORDER BY id LIMIT ?",
                        (left["after"], left["upTo"], PAGE)).fetchall()
    changed: list[int] = []
    n = skipped = 0
    after = left["after"]
    for r in rows:
        after = int(r["id"])
        conn.execute("SAVEPOINT retitle")
        try:
            if _retitle(conn, after, bool(r["sensitivity"])):
                changed.append(after)
        except sqlite3.Error:
            raise                                    # the database (full, closed): the whole batch is tried again next time
        except Exception as e:  # noqa: BLE001 - one file the rules cannot handle must not stop the others
            conn.execute("ROLLBACK TO retitle")
            skipped += 1
            _LOG.warning("title of a file not refreshed: %s #%d", type(e).__name__, after)
        conn.execute("RELEASE retitle")
        n += 1
        if time.monotonic() - t0 >= budget_s:
            break
    done = n == len(rows) and len(rows) < PAGE
    repo.set_setting(conn, KEY, {"rules": left["rules"], "done": True} if done else {**left, "after": after})
    return {"files": n, "changed": changed, "skipped": skipped, "done": done, "s": time.monotonic() - t0}


def run(state: Any, left: dict, *, start_s: float = START_S) -> dict:
    """Every batch, one after another, on the calling thread. Ends when the writer stops. Returns counts only."""
    total = {"files": 0, "changed": 0, "skipped": 0, "batches": 0, "longest_s": 0.0, "done": False}
    sched = (getattr(state, "services", None) or {}).get("scheduler")
    if left["upTo"] > 0:
        time.sleep(start_s)                          # the first screen comes first
    try:
        while not total["done"]:
            def job(conn: Any) -> Optional[dict]:
                now = pending(conn)
                return batch(conn, now, BATCH_S) if now else None
            r = state.writer.submit(job).result()
            if r is None:
                break
            total["files"] += r["files"]
            total["changed"] += len(r["changed"])
            total["skipped"] += r["skipped"]
            total["batches"] += 1
            total["longest_s"] = max(total["longest_s"], r["s"])
            total["done"] = r["done"]
            if r["changed"] and sched is not None:
                sched.notifier.library(changed=len(r["changed"]), ids=r["changed"])
                sched.maintenance.note_changes(len(r["changed"]))
            if not r["done"]:
                time.sleep(PAUSE_S)
    except WriterStopped:
        return total                                 # quitting: the next start goes on from the stored place
    except sqlite3.Error as e:
        _LOG.warning("titles not refreshed to the end: %s", type(e).__name__)
        return total
    if total["changed"] and sched is not None:
        sched.wake()                                 # the embed tasks queued again
    if total["files"]:
        _LOG.info("titles refreshed: %d files, %d changed, %d skipped", total["files"], total["changed"], total["skipped"])
    return total


def start(state: Any) -> Optional[threading.Thread]:
    """Start-up call of sift.app. None when there is nothing to do (or the index is read-only)."""
    if getattr(state, "readonly", False) or state.writer is None:
        return None
    try:
        # looked up now: files added from here on are not old
        left = state.writer.run(pending)
        if left is None:
            return None
        if left["upTo"] == 0:
            state.writer.run(lambda c: batch(c, left, BATCH_S))   # a fresh index: only the mark
            return None
    except (sqlite3.Error, WriterStopped, FutureTimeout) as e:
        _LOG.warning("titles not refreshed: %s", type(e).__name__)
        return None                                  # never in the way of the start; the next one tries again
    t = threading.Thread(target=run, args=(state, left), name="sift-retitle", daemon=True)
    t.start()
    return t
