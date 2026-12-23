"""Writer-side task logic (docs/SPEC.md §6.7 "Who enqueues what", §7.2, §7.4). Owner: P02.

Every function here takes the writer connection and runs inside a writer job (`sift.db.writer.Writer.submit`),
so each one is a single short transaction slice. Nothing here reads user files.

- `apply_result`: applies one `StageResult` (files whitelist, segments, labels, then the doc columns together with
  every derived value in ONE doc_text write: `repo.set_flags(conn, id, doc)`), moves the task to done / skipped /
  failed / back-off, then enqueues follow-up stages (rule 2) and the result's overrides (rule 3). A result with `skip='private'` (the text stage found a private-key header and blanked the
  doc) or a doc that still holds such a header makes the file names-only (§7.7). A `labels` list, even an empty
  one, replaces the labels of every source it covers ('vision' at least), so stale labels never survive a rerun.
- Follow-ups of a file the user prioritized (a P0 task that is pending or finished within PRIORITIZE_WINDOW_S)
  are enqueued at P0 too (§7.4: files the user previewed are P0).
- Cached renders (`paths.remove_thumbs`) are dropped when a file's content changes or it becomes names-only.
- Meaning vectors (V2-PLAN §7.4): a result with `embeddings` / `embedding_model` (sift.stages.embed) replaces the
  file's vectors of that model. `repo.set_flags` re-queues the `embed` task when text, name or title change; a file
  whose text could not be read gets one here (its name still says something), and `requeue_versions` queues it once
  for files indexed before the stage existed.
- `hash_rule`: the `hash` stage is enqueued by the writer for size collisions, never by `applies()`.
- `claim`, `start_claim`, `requeue_running`, `recover_session`, `prioritize`, `retry`, `unblock`: the task state
  machine. Only a task that has started is a running row (a crash suspect); the rest of a claimed batch stays
  queued until its turn.
"""
from __future__ import annotations

import json
import re
import sqlite3
import time
from dataclasses import dataclass, field
from typing import Callable, Iterable, Optional

from sift import constants, log, paths
from sift.core import exclusions, midi
from sift.db import repo
from sift.errors import E_CORRUPT, E_DATALESS, E_INTERNAL
from sift.stages.base import FILES_WHITELIST, FileRow, Stage, StageResult

_LOG = log.get("pipeline.apply")
QUEUED, RUNNING, DONE, FAILED, SKIPPED, BLOCKED = 0, 1, 2, 3, 4, 5
FINAL_OK = (DONE, SKIPPED)
CLAIM_LIMIT = 20
# "-----BEGIN" + "PRIVATE KEY-----" (built by concatenation so no literal key header sits in the repo)
_PRIVATE_KEY = re.compile("-----BEGIN [A-Z0-9 ]*" + "PRIVATE KEY-----")
# tasks.error on the done row of the stage whose text held a private key: marks the file as private by content
# (not by a path rule), so a later pass keeps it names-only while its content is unchanged.
PRIVATE_BY_CONTENT = "private_key"
_DOC_CLEAR = {"symbols": "", "meta": "", "content": "", "ocr": "", "transcript": ""}
# StageResult.skip of the text stage when the extracted text held a private-key header (sift.stages.text)
PRIVATE_SKIP = "private"
# a label source the Mac labels stage owns; an empty labels list from any stage clears it
OWN_LABEL_SOURCE = "vision"
# rule-2 follow-ups of a file with a P0 task pending or finished this recently are enqueued at P0 as well
PRIORITIZE_WINDOW_S = 600.0


@dataclass
class Env:
    """What the writer-side rules need to know about the world (no I/O beyond these callables)."""
    stages: dict[str, Stage]
    model_ready: Callable[[str], bool] = lambda _id: False
    ffmpeg_ok: Callable[[], bool] = lambda: False
    now: Callable[[], float] = time.time
    on_changed: Optional[Callable[[int, bool], None]] = None    # (file_id, doc_changed) after a result applied
    max_attempts: int = field(default_factory=lambda: int(constants.get("retry.maxAttempts", 3)))
    backoff_base: float = field(default_factory=lambda: float(constants.get("retry.backoffBaseSec", 30)))
    backoff_factor: float = field(default_factory=lambda: float(constants.get("retry.backoffFactor", 4)))


def blocked_reason(stage: Stage, env: Env) -> Optional[str]:
    if stage.needs_model and not env.model_ready(stage.needs_model):
        return f"needs_model:{stage.needs_model}"
    if stage.needs_ffmpeg and not env.ffmpeg_ok():
        return "needs_ffmpeg"
    return None


def _file_row(conn, file_id: int) -> Optional[FileRow]:
    r = conn.execute("SELECT f.*, r.kind AS root_kind FROM files f JOIN roots r ON r.id = f.root_id WHERE f.id = ?",
                     (file_id,)).fetchone()
    return FileRow.from_row(dict(r)) if r else None


def enqueue(conn, file_id: int, prios: dict[str, int], env: Env, args: Optional[dict[str, dict]] = None,
            reset: bool = False, f: Optional[FileRow] = None) -> None:
    """repo.enqueue with the blocked reasons of §7.2 and the scheduling keys of §7.4: `cost` from Stage.cost, and
    `sort_key` = -best_date (newest first) except the speech lane, which runs shortest duration first."""
    prios = {s: int(p) for s, p in prios.items() if s in env.stages}
    if not prios:
        return
    blocked = {}
    for s in prios:
        r = blocked_reason(env.stages[s], env)
        if r:
            blocked[s] = r
    repo.enqueue(conn, file_id, prios, args, reset=reset, blocked=blocked)
    f = f or _file_row(conn, file_id)
    if f is None:
        return
    for s in prios:
        st = env.stages[s]
        try:
            cost = float(st.cost(f))
        except Exception:  # noqa: BLE001 - a plug-in bug must not break the writer
            cost = 1.0
        sort_key = float(f.duration or 0.0) if st.lane == "speech" else -float(f.best_date or 0.0)
        conn.execute("UPDATE tasks SET cost = ?, sort_key = ? WHERE file_id = ? AND stage = ?",
                     (cost, sort_key, file_id, s))


def hash_rule(conn, file_id: int, env: Env, f: Optional[dict] = None) -> int:
    """§6.7: after an upsert that sets `size`, enqueue `hash` for the file and every same-size row that has no done
    hash task. Names-only rows are never read, so they are never hashed. Returns the number of rows enqueued.

    Linear, not quadratic, in the size of a same-size group: once a group has a peer that is hashed or has a
    queued/running/done hash task, every earlier member was enqueued when the group formed, so only this file is
    enqueued (one indexed probe). Only the file that forms the group enqueues its peers (one set-based query)."""
    st = env.stages.get("hash")
    if st is None:
        return 0
    f = f or conn.execute("SELECT size, sensitivity, status FROM files WHERE id = ?", (file_id,)).fetchone()
    if f is None or int(f["size"] or 0) <= 0 or f["sensitivity"] or f["status"] != "ok":
        return 0
    size = int(f["size"])
    handled_peer = conn.execute(
        "SELECT 1 FROM files o WHERE o.size = ? AND o.id <> ? AND o.status = 'ok' AND o.sensitivity = 0 AND "
        "(o.content_hash IS NOT NULL OR EXISTS (SELECT 1 FROM tasks t WHERE t.file_id = o.id AND t.stage = 'hash' "
        "AND t.state IN (0, 1, 2))) LIMIT 1", (size, file_id)).fetchone() is not None
    peers: list[int] = []
    if not handled_peer:
        peers = [int(r["id"]) for r in conn.execute(
            "SELECT o.id FROM files o WHERE o.size = ? AND o.id <> ? AND o.status = 'ok' AND o.sensitivity = 0 AND "
            "o.content_hash IS NULL ORDER BY o.id", (size, file_id))]
        if not peers:
            return 0
    n = 0
    for fid in [file_id] + peers:
        row = conn.execute("SELECT state FROM tasks WHERE file_id = ? AND stage = 'hash'", (fid,)).fetchone()
        if row is not None and row["state"] in (DONE, QUEUED, RUNNING):
            continue
        enqueue(conn, fid, {"hash": st.priority}, env, reset=row is not None)
        n += 1
    return n


def _required_ok(name: str, rows: dict[str, int], f: FileRow, env: Env) -> bool:
    if name in rows:
        return rows[name] in FINAL_OK
    req = env.stages.get(name)
    if req is None:
        return True
    try:
        return not req.applies(f)          # a required stage that never applies to this file is satisfied
    except Exception:  # noqa: BLE001
        return True


def _user_prioritized(conn, file_id: int, env: Env) -> bool:
    """True while the file has a P0 task (set by `prioritize`) that is pending, or finished within the window."""
    p0 = int(constants.get("priorities.user", 0))
    since = env.now() - PRIORITIZE_WINDOW_S
    return conn.execute("SELECT 1 FROM tasks WHERE file_id = ? AND priority <= ? AND (state IN (0, 1, 5) OR "
                        "updated_at >= ?) LIMIT 1", (file_id, p0, since)).fetchone() is not None


def enqueue_followups(conn, file_id: int, env: Env, f: Optional[FileRow] = None) -> list[str]:
    """Rule 2: every discovered stage with no task row for this file whose `requires` are all done/skipped and
    whose `applies(f)` is true gets a task at `priority_for(f)` (blocked when its model/ffmpeg is missing), or at
    P0 while the user has the file prioritized."""
    f = f or _file_row(conn, file_id)
    if f is None or f.sensitivity or f.status != "ok":
        return []
    rows = {r["stage"]: int(r["state"]) for r in conn.execute("SELECT stage, state FROM tasks WHERE file_id = ?",
                                                             (file_id,))}
    boost: Optional[bool] = None
    added = []
    for name, st in env.stages.items():
        if name == "hash" or name in rows:
            continue
        if not all(_required_ok(r, rows, f, env) for r in st.requires):
            continue
        try:
            if not st.applies(f):
                continue
            prio = int(st.priority_for(f))
        except Exception as e:  # noqa: BLE001
            _LOG.warning("stage %s applies() failed: %s", name, log.exc_summary(e, file_id=file_id))
            continue
        if boost is None:
            boost = _user_prioritized(conn, file_id, env)
        if boost:
            prio = min(prio, int(constants.get("priorities.user", 0)))
        enqueue(conn, file_id, {name: prio}, env, f=f)
        added.append(name)
    return added


def drop_thumbs(ids: Iterable[int]) -> None:
    """Delete the cached renders of these file ids (best effort; never raises)."""
    try:
        paths.remove_thumbs_of(ids)
    except Exception as e:  # noqa: BLE001 - a cache cleanup must never break a writer job
        _LOG.warning("could not drop thumbnails: %s", log.exc_summary(e))


def delete_files(conn, ids: Iterable[int]) -> None:
    """repo.delete_files + their cached renders (ids are reused: a stale thumbnail must not outlive its row)."""
    ids = [int(i) for i in ids]
    repo.delete_files(conn, ids)
    drop_thumbs(ids)


def _make_private(conn, file_id: int, keep_stage: str = "") -> None:
    """§7.7: names-only (a path rule now matches, or extracted text held a private-key header). Pending task rows
    are dropped, except `keep_stage` (the running task that found the key; it is marked PRIVATE_BY_CONTENT).
    Cached renders are deleted: names-only files are never rendered."""
    conn.execute("UPDATE files SET sensitivity = 1 WHERE id = ?", (file_id,))
    conn.execute("DELETE FROM segments WHERE file_id = ?", (file_id,))
    conn.execute("DELETE FROM file_labels WHERE file_id = ? AND dismissed = 0", (file_id,))
    conn.execute("DELETE FROM tasks WHERE file_id = ? AND state IN (0, 1, 5) AND stage <> ?", (file_id, keep_stage))
    repo.set_flags(conn, file_id, _DOC_CLEAR)
    drop_thumbs([file_id])


def reread_included(conn, root_id: int, root_settings: dict, env: Env) -> int:
    """Files the text stage left out as generated (or one long line) that an `include` glob names now: read them."""
    ids = [int(r["id"]) for r in conn.execute(
        "SELECT f.id, f.rel_path FROM tasks t JOIN files f ON f.id = t.file_id WHERE f.root_id = ? AND t.stage = 'text' "
        "AND t.state = 4 AND t.error IN ('generated', 'longline')", (root_id,)).fetchall()
        if exclusions.is_included(r["rel_path"], root_settings)]
    for fid in ids:
        enqueue(conn, fid, {"text": env.stages["text"].priority}, env, reset=True)
    return len(ids)


def generated_with_text(conn, root_id: int, root_settings: dict, after: int = 0, limit: int = 2000) -> tuple[list, int]:
    """The other way round: files that have their text although they are generated (the stored text says so) and no
    `include` glob names them. Looks at `limit` files with an id above `after` -> (ids, last id looked at, 0 = that was
    all). Read only: a big folder takes a while."""
    rows = conn.execute(
        "SELECT f.id, f.rel_path, f.name, t.state, substr(d.content, 1, 65536) AS head FROM files f "
        "JOIN tasks t ON t.file_id = f.id AND t.stage = 'text' JOIN doc_text d ON d.file_id = f.id "
        "WHERE f.root_id = ? AND f.id > ? AND f.sensitivity = 0 AND f.status = 'ok' AND f.kind IN ('code', 'text', "
        "'data') AND t.state IN (1, 2) ORDER BY f.id LIMIT ?", (root_id, after, limit))
    ids, n, last = [], 0, 0
    for r in rows:
        n, last = n + 1, int(r["id"])
        # a running text task may have been started with the old settings: its result must not count
        if (r["state"] == RUNNING or exclusions.sniff_generated(r["name"], r["head"])) and \
                not exclusions.is_included(r["rel_path"], root_settings):
            ids.append(last)
    return ids, last if n == limit else 0


def reread_text(conn, ids: Iterable[int], env: Env) -> None:
    for fid in ids:
        if conn.execute("SELECT 1 FROM files WHERE id = ? AND sensitivity = 0", (fid,)).fetchone() is not None:
            enqueue(conn, fid, {"text": env.stages["text"].priority}, env, reset=True)


def _has_private_key(doc: Optional[dict]) -> bool:
    return bool(doc) and any(isinstance(v, str) and _PRIVATE_KEY.search(v) for v in doc.values())


def _clear_file_error(conn, file_id: int) -> None:
    if conn.execute("SELECT 1 FROM tasks WHERE file_id = ? AND state = 3 LIMIT 1", (file_id,)).fetchone() is None:
        conn.execute("UPDATE files SET error = NULL WHERE id = ? AND error IS NOT NULL", (file_id,))


def apply_result(conn, claim: dict, result: StageResult, env: Env) -> dict:
    """Apply one finished task. `claim` = {file_id, stage, claimed_at} from `claim()`. A result whose task row was
    deleted or reset while it ran (file changed, root removed, orderly stop) is discarded."""
    fid, stage_name = int(claim["file_id"]), str(claim["stage"])
    row = conn.execute("SELECT state, attempts, updated_at FROM tasks WHERE file_id = ? AND stage = ?",
                       (fid, stage_name)).fetchone()
    if row is None or row["state"] != RUNNING or abs(float(row["updated_at"]) - float(claim["claimed_at"])) > 1e-9:
        return {"applied": False, "state": None}
    st = env.stages.get(stage_name)
    now = env.now()
    version = int(st.version) if st else 1
    if result.error:
        return _apply_error(conn, fid, stage_name, int(row["attempts"]), result, env, now)
    try:
        result.validate()
    except ValueError as e:
        _LOG.error("stage %s returned an invalid result: %s", stage_name, log.exc_summary(e, file_id=fid))
        bad = StageResult(error={"code": E_INTERNAL, "message": "invalid stage result", "retry": False})
        return _apply_error(conn, fid, stage_name, int(row["attempts"]), bad, env, now)
    doc_changed = False
    if result.skip == PRIVATE_SKIP or (not result.skip and _has_private_key(result.doc)):
        # §7.7: the text held a private-key header -> names-only. The done row keeps the PRIVATE_BY_CONTENT marker
        # so reconcile leaves the file names-only while its content is unchanged.
        _make_private(conn, fid, keep_stage=stage_name)
        conn.execute("UPDATE tasks SET state = 2, error = ?, producer = ?, version = ?, updated_at = ? "
                     "WHERE file_id = ? AND stage = ?", (PRIVATE_BY_CONTENT, result.producer, version, now, fid,
                                                         stage_name))
        repo.add_activity(conn, "kept_private", fid, {"stage": stage_name}, at=now)
        if env.on_changed:
            env.on_changed(fid, True)
        return {"applied": True, "state": DONE, "private": True}
    if result.skip:
        conn.execute("UPDATE tasks SET state = 4, error = ?, producer = ?, version = ?, updated_at = ? "
                     "WHERE file_id = ? AND stage = ?", (str(result.skip)[:64], result.producer, version, now, fid,
                                                         stage_name))
        if result.doc:                              # the text stage found a generated file: what it held before goes
            for col, segs in (result.segments or {}).items():
                repo.set_segments(conn, fid, col, segs or [], flags=False)
            doc_changed = bool(repo.set_flags(conn, fid, repo.clean_doc(result.doc)))
            _clear_file_error(conn, fid)
    else:
        upd = {k: v for k, v in (result.files or {}).items() if k in FILES_WHITELIST}
        if upd:
            conn.execute(f"UPDATE files SET {', '.join(f'{k} = ?' for k in upd)} WHERE id = ?",
                         list(upd.values()) + [fid])
        for col, segs in (result.segments or {}).items():
            repo.set_segments(conn, fid, col, segs or [], flags=False)
        if result.labels is not None:
            # A list (even an empty one) is the stage's complete answer: every source it covers is replaced, so
            # labels of an older result never survive. 'vision' (owned by the labels stage) is always covered
            # when the list is empty or comes from the labels stage; dismissed rows are kept by set_labels.
            by_src: dict[str, list] = {}
            for lab in result.labels:
                by_src.setdefault(str(lab.get("source") or OWN_LABEL_SOURCE), []).append(lab)
            if not result.labels or stage_name == "labels":
                by_src.setdefault(OWN_LABEL_SOURCE, [])
            for src, labs in by_src.items():
                repo.set_labels(conn, fid, labs, src, flags=False)
        model = getattr(result, "embedding_model", None)
        if model:
            repo.set_embeddings(conn, fid, getattr(result, "embeddings", None) or [], str(model))
        conn.execute("UPDATE tasks SET state = 2, error = NULL, producer = ?, version = ?, updated_at = ? "
                     "WHERE file_id = ? AND stage = ?", (result.producer, version, now, fid, stage_name))
        if stage_name == "text":
            conn.execute("UPDATE files SET indexed_at = ? WHERE id = ?", (now, fid))
        # last, so it sees the new segments, labels and task states: one derive, at most one doc_text write
        doc_changed = bool(repo.set_flags(conn, fid, repo.clean_doc(result.doc or {})))
        _clear_file_error(conn, fid)
    f = _file_row(conn, fid)
    enqueue_followups(conn, fid, env, f)
    if result.skip and stage_name == "text":
        _embed_without_text(conn, fid, env)
    if result.enqueue:
        overrides = {s: p for s, p in result.enqueue.items() if s in env.stages}
        if overrides and f is not None and not f.sensitivity:
            enqueue(conn, fid, overrides, env, args=result.enqueue_args or None, f=f)
    if env.on_changed:
        env.on_changed(fid, doc_changed)
    return {"applied": True, "state": SKIPPED if result.skip else DONE}


def _embed_without_text(conn, fid: int, env: Env) -> None:
    """The text stage failed or was skipped, so indexed_at stays empty and rule 2 does not queue `embed` (its applies()
    waits for the text): queue it here, the words of the file's name and title still have a meaning."""
    st = env.stages.get(repo.EMBED_STAGE)
    f = _file_row(conn, fid) if st is not None else None
    if f is not None and f.status == "ok" and not f.sensitivity:
        enqueue(conn, fid, {st.name: int(st.priority)}, env, f=f)


def _apply_error(conn, fid: int, stage_name: str, attempts: int, result: StageResult, env: Env, now: float) -> dict:
    err = result.error or {}
    code = str(err.get("code") or E_INTERNAL)[:64]
    if code == E_DATALESS:
        # §7.2: skipped, previous results kept, files.error = E_DATALESS; never counted as failed
        conn.execute("UPDATE tasks SET state = 4, error = ?, updated_at = ? WHERE file_id = ? AND stage = ?",
                     (code, now, fid, stage_name))
        conn.execute("UPDATE files SET error = ? WHERE id = ?", (code, fid))
        return {"applied": True, "state": SKIPPED}
    st = env.stages.get(stage_name)
    reason = blocked_reason(st, env) if st is not None else None
    if reason:
        # the stage's model (or ffmpeg) went away before or while it ran (removeModel, a failed hash check): the
        # task is not at fault. Park it as blocked without attempts+1; model_ready()/ffmpeg_changed() requeue it.
        conn.execute("UPDATE tasks SET state = 5, error = ?, updated_at = ? WHERE file_id = ? AND stage = ?",
                     (reason, now, fid, stage_name))
        return {"applied": True, "state": BLOCKED}
    attempts += 1
    if err.get("retry") and attempts < env.max_attempts:
        delay = env.backoff_base * (env.backoff_factor ** attempts)      # §7.2: 30 × 4^attempts -> 120 s, 480 s
        conn.execute("UPDATE tasks SET state = 0, attempts = ?, not_before = ?, error = ?, updated_at = ? "
                     "WHERE file_id = ? AND stage = ?", (attempts, now + delay, code, now, fid, stage_name))
        return {"applied": True, "state": QUEUED, "retry_at": now + delay}
    conn.execute("UPDATE tasks SET state = 3, attempts = ?, error = ?, updated_at = ? WHERE file_id = ? AND stage = ?",
                 (attempts, code, now, fid, stage_name))
    conn.execute("UPDATE files SET error = ? WHERE id = ?", (code, fid))
    repo.add_activity(conn, "stage_failed", fid, {"stage": stage_name, "code": code}, at=now)
    if stage_name == "text":
        _embed_without_text(conn, fid, env)
    if env.on_changed:
        env.on_changed(fid, False)
    return {"applied": True, "state": FAILED}


# --------------------------------------------------------------------------------------------------- state machine

def _requires_clause(env: Env, stages: Iterable[str]) -> tuple[str, list]:
    parts, params = [], []
    for s in stages:
        req = [r for r in env.stages[s].requires if r in env.stages] if s in env.stages else []
        if req:
            parts.append(f"(t.stage = ? AND NOT EXISTS (SELECT 1 FROM tasks r WHERE r.file_id = t.file_id AND "
                         f"r.stage IN ({', '.join('?' * len(req))}) AND r.state NOT IN (2, 4)))")
            params += [s, *req]
        else:
            parts.append("t.stage = ?")
            params.append(s)
    return " OR ".join(parts), params


def claim(conn, stages: list[str], env: Env, limit: int = CLAIM_LIMIT,
          exclude: Iterable[tuple[int, str]] = ()) -> list[dict]:
    """§7.2: claim up to `limit` queued rows of these stages in one short write. Order: priority, then sort_key.
    Skips rows in back-off, rows of files that are not 'ok' or names-only, rows whose required stages are not
    done/skipped yet, and `exclude` ((file_id, stage) pairs the lane is still starting). Queued rows of a stage
    whose model or ffmpeg is missing are re-blocked here instead of being claimed.

    A lane runs its batch one task at a time, so only the FIRST row becomes running here (state=1,
    updated_at=now; its claim has `claimed_at` = now and `queued_at` None). The others are reserved in the lane's
    memory only and stay queued in the index (`claimed_at` None, `queued_at` = their updated_at): a crash while
    the first one runs must not make them crash suspects (`recover_session`), and status() must not report them
    as running. `start_claim` turns a reserved row into a running one just before its task starts, and refuses a
    row that changed meanwhile (deleted, reset, re-blocked, its file names-only or gone)."""
    stages = [s for s in stages if s in env.stages]
    if not stages:
        return []
    now = env.now()
    skip = {(int(f), str(s)) for f, s in exclude}
    cand: list[dict] = []
    for s in stages:
        reason = blocked_reason(env.stages[s], env)
        if reason:
            conn.execute("UPDATE tasks SET state = 5, error = ?, updated_at = ? WHERE stage = ? AND state = 0",
                         (reason, now, s))
            continue
        req_sql, req_params = _requires_clause(env, [s])
        cand += [dict(r) for r in conn.execute(
            "SELECT t.file_id, t.stage, t.args, t.priority, t.sort_key, t.attempts, t.updated_at FROM tasks t "
            "JOIN files f ON f.id = t.file_id "
            f"WHERE t.state = 0 AND t.stage = ? AND t.not_before <= ? AND f.status = 'ok' AND f.sensitivity = 0 "
            f"AND ({req_sql}) ORDER BY t.priority, t.sort_key LIMIT ?", [s, now, *req_params, limit + len(skip)])]
    cand = [r for r in cand if (int(r["file_id"]), r["stage"]) not in skip]
    cand.sort(key=lambda r: (r["priority"], r["sort_key"], r["file_id"]))
    out = []
    for r in cand[:limit]:
        args = None
        if r["args"]:
            try:
                args = json.loads(r["args"])
            except ValueError:
                args = None
        c = {"file_id": int(r["file_id"]), "stage": r["stage"], "args": args, "priority": r["priority"],
             "attempts": int(r["attempts"]), "claimed_at": None, "queued_at": float(r["updated_at"])}
        if not out:
            cur = conn.execute("UPDATE tasks SET state = 1, updated_at = ? WHERE file_id = ? AND stage = ? AND "
                               "state = 0", (now, r["file_id"], r["stage"]))
            if not cur.rowcount:
                continue
            c["claimed_at"], c["queued_at"] = now, None
        out.append(c)
    return out


def claim_is_current(claim: dict, task_state: Optional[int], task_updated_at: Optional[float],
                     f: Optional[FileRow]) -> bool:
    """True if the claim may still run: its file is present ('ok') and not names-only, and its task row is the
    one claimed (running since claimed_at, or still queued exactly as reserved)."""
    if f is None or task_state is None or f.status != "ok" or f.sensitivity:
        return False
    if claim.get("queued_at") is None:
        at = claim.get("claimed_at")
        return int(task_state) == RUNNING and at is not None and abs(float(task_updated_at) - float(at)) <= 1e-9
    return int(task_state) == QUEUED and abs(float(task_updated_at) - float(claim["queued_at"])) <= 1e-9


def start_claim(conn, claim: dict) -> bool:
    """Turn a reserved claim (see `claim`) into a running row: state=1, updated_at=claim['claimed_at'] (the start
    time, set by the caller), only if the row is still queued exactly as reserved and its file is 'ok' and not
    names-only. A claim that is already running is only checked. Returns whether the task may run; a result of
    a refused claim is discarded by apply_result."""
    fid, stage = int(claim["file_id"]), str(claim["stage"])
    if claim.get("queued_at") is None:
        r = conn.execute("SELECT t.state, t.updated_at, f.status, f.sensitivity FROM tasks t JOIN files f ON "
                         "f.id = t.file_id WHERE t.file_id = ? AND t.stage = ?", (fid, stage)).fetchone()
        return bool(r is not None and r["state"] == RUNNING and r["status"] == "ok" and not r["sensitivity"]
                    and claim.get("claimed_at") is not None
                    and abs(float(r["updated_at"]) - float(claim["claimed_at"])) <= 1e-9)
    return conn.execute(
        "UPDATE tasks SET state = 1, updated_at = ? WHERE file_id = ? AND stage = ? AND state = 0 AND "
        "abs(updated_at - ?) <= 1e-9 AND EXISTS (SELECT 1 FROM files f WHERE f.id = tasks.file_id AND "
        "f.status = 'ok' AND f.sensitivity = 0)",
        (float(claim["claimed_at"]), fid, stage, float(claim["queued_at"]))).rowcount > 0


def block_claim(conn, claim: dict, reason: str, now: float) -> int:
    """A claim whose stage lost its model/ffmpeg before it ran -> blocked with the reason (no attempts+1)."""
    fid, stage = int(claim["file_id"]), str(claim["stage"])
    if claim.get("queued_at") is not None:
        return conn.execute("UPDATE tasks SET state = 5, error = ?, updated_at = ? WHERE file_id = ? AND stage = ? "
                            "AND state = 0 AND abs(updated_at - ?) <= 1e-9",
                            (reason, now, fid, stage, float(claim["queued_at"]))).rowcount
    return conn.execute("UPDATE tasks SET state = 5, error = ?, updated_at = ? WHERE file_id = ? AND stage = ? AND "
                        "state = 1 AND abs(updated_at - ?) <= 1e-9",
                        (reason, now, fid, stage, float(claim["claimed_at"]))).rowcount


def release(conn, claims: Iterable[dict], now: float) -> int:
    """Give claimed-but-not-started tasks back (no attempts+1): preemption by prioritize/pause, orderly stop.
    Reserved claims (never marked running) need nothing."""
    n = 0
    for c in claims:
        if c.get("queued_at") is not None or c.get("claimed_at") is None:
            continue
        n += conn.execute("UPDATE tasks SET state = 0, updated_at = ? WHERE file_id = ? AND stage = ? AND state = 1 "
                          "AND updated_at = ?", (now, c["file_id"], c["stage"], c["claimed_at"])).rowcount
    return n


def requeue_running(conn, now: float) -> int:
    """Orderly stop (§7.2): every running row goes back to queued WITHOUT attempts+1."""
    return conn.execute("UPDATE tasks SET state = 0, updated_at = ? WHERE state = 1", (now,)).rowcount


def recover_session(conn, now: float, max_attempts: int) -> dict:
    """Start (§7.2): if the last session did not end cleanly, every running row is a crash suspect: attempts+1 and
    back to queued, or failed once it reached `max_attempts` (a poison file fails after 3 crashes without
    blocking the queue). Then session.clean = 0 for the new session. Only tasks that had started are running
    rows: the rest of a lane's claimed batch stays queued (`claim`), so it is never penalized."""
    clean = repo.get_setting(conn, "session.clean", None)
    out = {"suspects": 0, "failed": 0, "clean": clean == 1}
    rows = [dict(r) for r in conn.execute("SELECT file_id, stage, attempts FROM tasks WHERE state = 1")]
    for r in rows:
        if clean == 1:
            conn.execute("UPDATE tasks SET state = 0, updated_at = ? WHERE file_id = ? AND stage = ?",
                         (now, r["file_id"], r["stage"]))
            continue
        out["suspects"] += 1
        a = int(r["attempts"]) + 1
        if a >= max_attempts:
            out["failed"] += 1
            conn.execute("UPDATE tasks SET state = 3, attempts = ?, error = ?, updated_at = ? WHERE file_id = ? AND "
                         "stage = ?", (a, E_CORRUPT, now, r["file_id"], r["stage"]))
            conn.execute("UPDATE files SET error = ? WHERE id = ?", (E_CORRUPT, r["file_id"]))
            repo.add_activity(conn, "stage_failed", r["file_id"], {"stage": r["stage"], "code": E_CORRUPT,
                                                                   "crash": True}, at=now)
        else:
            conn.execute("UPDATE tasks SET state = 0, attempts = ?, updated_at = ? WHERE file_id = ? AND stage = ?",
                         (a, now, r["file_id"], r["stage"]))
    repo.set_setting(conn, "session.clean", 0)
    return out


def mark_clean(conn) -> None:
    repo.set_setting(conn, "session.clean", 1)


def _ids_clause(ids: Optional[Iterable[int]]) -> tuple[str, list]:
    if ids is None:
        return "", []
    ids = [int(i) for i in ids]
    return f" AND file_id IN ({', '.join('?' * len(ids))})", ids


def prioritize(conn, ids: list[int], include: Optional[list[str]], env: Env) -> int:
    """P0 for every pending (queued/blocked) stage of these files; `include` stages are also enqueued at P0 with
    args {'forced': True} (they ignore the duration limits of §7.1), resetting a failed/skipped row."""
    if not ids:
        return 0
    where, params = _ids_clause(ids)
    n = conn.execute(f"UPDATE tasks SET priority = 0, not_before = 0 WHERE state IN (0, 5){where}", params).rowcount
    for s in include or []:
        if s not in env.stages or s == "hash":
            continue
        for fid in ids:
            f = _file_row(conn, fid)
            if f is None or f.sensitivity or f.status != "ok":
                continue
            row = conn.execute("SELECT state FROM tasks WHERE file_id = ? AND stage = ?", (fid, s)).fetchone()
            if row is not None and row["state"] in (DONE, RUNNING) or s == "speech" and midi.is_midi(f):
                continue
            enqueue(conn, fid, {s: 0}, env, args={s: {"forced": True}},
                    reset=row is not None and row["state"] in (FAILED, SKIPPED), f=f)
            n += 1
    return n


def retry(conn, ids: Optional[list[int]], now: float) -> int:
    """Failed rows (and E_DATALESS skips: the file may be downloaded now) -> queued with a fresh attempt count."""
    where, params = _ids_clause(ids)
    return conn.execute(
        "UPDATE tasks SET state = 0, attempts = 0, not_before = 0, error = NULL, updated_at = ? "
        f"WHERE (state = 3 OR (state = 4 AND error = 'E_DATALESS')){where}", [now, *params]).rowcount


def unblock(conn, reason: str, now: float) -> int:
    """Blocked rows with this reason ('needs_model:<id>', 'needs_ffmpeg', 'needs_redrop') -> queued (one UPDATE)."""
    return conn.execute("UPDATE tasks SET state = 0, error = NULL, updated_at = ? WHERE state = 5 AND error = ?",
                        (now, reason)).rowcount


def reblock_missing(conn, env: Env, now: float) -> int:
    """Queued rows of stages whose model/ffmpeg is (no longer) available -> blocked with the reason."""
    n = 0
    for name, st in env.stages.items():
        r = blocked_reason(st, env)
        if r:
            n += conn.execute("UPDATE tasks SET state = 5, error = ?, updated_at = ? WHERE stage = ? AND state = 0",
                              (r, now, name)).rowcount
    return n


def reblock_model(conn, env: Env, model_id: str, now: float) -> int:
    """The model went away (removeModel, failed hash check): queued rows of stages that need it and whose model
    is not ready -> blocked (needs_model:<id>)."""
    n = 0
    for name, st in env.stages.items():
        if st.needs_model != model_id:
            continue
        r = blocked_reason(st, env)
        if r:
            n += conn.execute("UPDATE tasks SET state = 5, error = ?, updated_at = ? WHERE stage = ? AND state = 0",
                              (r, now, name)).rowcount
    return n


def requeue_versions(conn, env: Env, now: float) -> int:
    """Stage version bump: done rows produced by an older version are re-queued at P7 (one pass per start).
    Names-only files are left alone: they are never claimed, and a content-private file keeps its marker row.
    A version that changed the result for some types of file only (constants.json `stageChanges`) reads just those again."""
    prio = int(constants.get("priorities.polish", 7))
    n = 0
    for name, st in env.stages.items():
        _settle_changes(conn, name, int(st.version))
        n += conn.execute("UPDATE tasks SET state = 0, priority = ?, attempts = 0, not_before = 0, updated_at = ? "
                          "WHERE stage = ? AND state = 2 AND version < ? AND file_id IN (SELECT id FROM files WHERE sensitivity = 0)",
                          (prio, now, name, int(st.version))).rowcount
    return n + backfill_embed(conn, env, now)


def _settle_changes(conn, stage: str, version: int) -> None:
    """`stageChanges.<stage>.<version>` = {mimes, exts, drop}: that version differs from the one before only for files of
    these types. They keep their old number (so they are read again) and lose the task rows of the `drop` stages, which no
    longer apply to them; every other done row is as good as new and gets the new number. Twin: writer.js requeueVersions."""
    for v in range(2, version + 1):
        c = constants.get(f"stageChanges.{stage}.{v}")
        if not c:
            continue
        mimes, exts = list(c.get("mimes") or []), list(c.get("exts") or [])
        these = (f"SELECT id FROM files WHERE mime IN ({', '.join('?' * len(mimes))}) "
                 f"OR (mime IS NULL AND ext IN ({', '.join('?' * len(exts))}))")
        old = "stage = ? AND state = 2 AND version = ?"
        conn.execute(f"UPDATE tasks SET version = ? WHERE {old} AND file_id NOT IN ({these})",
                     (v, stage, v - 1, *mimes, *exts))
        for r in conn.execute(f"SELECT file_id FROM tasks WHERE {old} AND file_id IN ({these})",
                              (stage, v - 1, *mimes, *exts)).fetchall():
            for s in c.get("drop") or []:
                conn.execute("DELETE FROM tasks WHERE file_id = ? AND stage = ?", (r["file_id"], s))
            _clear_file_error(conn, r["file_id"])


def backfill_embed(conn, env: Env, now: float) -> int:
    """Files indexed before the `embed` stage existed (rule 2 only adds a stage when another one finishes): one task
    for every readable file that has none and whose meta and text stages are over."""
    st = env.stages.get(repo.EMBED_STAGE)
    if st is None:
        return 0
    reason = blocked_reason(st, env)
    return conn.execute(
        "INSERT INTO tasks(file_id, stage, state, priority, version, cost, sort_key, error, updated_at) "
        "SELECT f.id, ?, ?, ?, ?, 0.01, -coalesce(f.best_date, 0), ?, ? FROM files f "
        "WHERE f.status = 'ok' AND f.sensitivity = 0 "
        "AND NOT EXISTS (SELECT 1 FROM tasks t WHERE t.file_id = f.id AND t.stage = ?) "
        "AND EXISTS (SELECT 1 FROM tasks t WHERE t.file_id = f.id AND t.stage = 'meta' AND t.state IN (2, 4)) "
        "AND NOT EXISTS (SELECT 1 FROM tasks t WHERE t.file_id = f.id AND t.stage = 'text' AND t.state IN (0, 1, 5))",
        (st.name, BLOCKED if reason else QUEUED, int(st.priority), int(st.version), reason, now, st.name)).rowcount


def content_changed(conn, file_id: int, env: Env) -> None:
    """§7.2/§7.6: the file's content changed. The old text stays searchable until the new result replaces it;
    `meta` is reset to queued at P1 and every other task row is dropped so rule 2 re-adds the applicable stages
    (text at P1, deep stages at their own priority) once meta is done. content_hash is no longer valid, and the
    cached renders are deleted."""
    conn.execute("UPDATE files SET content_hash = NULL WHERE id = ?", (file_id,))
    conn.execute("DELETE FROM tasks WHERE file_id = ? AND stage <> 'meta'", (file_id,))
    drop_thumbs([file_id])                     # renders of the old content (the new file may carry an older mtime)
    if "meta" in env.stages:
        enqueue(conn, file_id, {"meta": env.stages["meta"].priority}, env, reset=True)
    hash_rule(conn, file_id, env)


def add_new_file(conn, rec: dict, env: Env, read: bool) -> int:
    """A file the scan found for the first time: its row, and (when `read`: a plain file that is not names-only) the
    `meta` task and the hash rule. The same result as repo.upsert_file + queue_new_file, in a few statements."""
    try:
        fid, f = repo.insert_file(conn, rec)
    except sqlite3.IntegrityError:                  # the path has a row the scan did not load (trashed ...)
        fid = repo.upsert_file(conn, rec)
        if read:
            queue_new_file(conn, fid, env)
        return fid
    if not read:
        return fid
    st = env.stages.get("meta")
    if st is not None:
        why = blocked_reason(st, env)
        try:
            cost = float(st.cost(FileRow.from_row({"id": fid, **f})))
        except Exception:  # noqa: BLE001 - a plug-in bug must not break the writer
            cost = 1.0
        conn.execute("INSERT INTO tasks(file_id, stage, state, priority, version, cost, sort_key, error, updated_at) "
                     "VALUES (?, 'meta', ?, ?, ?, ?, ?, ?, ?)",
                     (fid, BLOCKED if why else QUEUED, int(st.priority), int(constants.get("stageVersions.meta", 1)), cost,
                      -float(f["best_date"] or 0), why, time.time()))
    hash_rule(conn, fid, env, f)
    return fid


def add_failed_file(conn, rec: dict, now: float) -> int:
    """A new file whose row could not be made: it is listed by its name, with an error, instead of not at all."""
    f = {k: rec.get(k) for k in ("root_id", "path", "name", "ext", "kind", "size", "mtime", "inode", "sensitivity", "first_seen")}
    fid = repo.insert_plain(conn, {**f, "rel_path": rec["rel_path"]})
    note_failed(conn, fid, now)
    return fid


def note_failed(conn, file_id: int, now: float) -> None:
    """Sift could not write what it knows about this file: say so, the same way as for a file that cannot be read."""
    conn.execute("INSERT INTO tasks(file_id, stage, state, priority, error, updated_at) VALUES (?, 'meta', ?, 0, ?, ?) "
                 "ON CONFLICT(file_id, stage) DO UPDATE SET state = excluded.state, error = excluded.error, "
                 "updated_at = excluded.updated_at", (file_id, FAILED, E_INTERNAL, now))
    conn.execute("UPDATE files SET error = ? WHERE id = ?", (E_INTERNAL, file_id))
    repo.add_activity(conn, "stage_failed", file_id, {"stage": "meta", "code": E_INTERNAL}, at=now)


def queue_new_file(conn, file_id: int, env: Env) -> None:
    """The scan inserts rows and enqueues `meta` only (plus the hash rule); everything after follows rule 2."""
    f = conn.execute("SELECT sensitivity, status FROM files WHERE id = ?", (file_id,)).fetchone()
    if f is None or f["sensitivity"] or f["status"] != "ok":
        return
    if "meta" in env.stages:
        enqueue(conn, file_id, {"meta": env.stages["meta"].priority}, env)
    hash_rule(conn, file_id, env)
