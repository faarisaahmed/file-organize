"""The scheduler service `services['scheduler']` (docs/SPEC.md §6.6, §7.2-§7.5, §7.8 step 3). Owner: P02.

One runner thread per lane (io, vision, speech, video). Each runner claims up to 20 queued tasks of its lane's
stages in one short write, runs them one at a time (in the lane's sandboxed worker process when `Stage.isolated`,
else in the runner thread), and submits each `StageResult` to the single writer (`apply.apply_result`). Idle runners
wait on a condition signalled by `wake()` (enqueue, model ready, resume, scan done).

Only the task that is about to run is a running row (`apply.claim`): the rest of a batch is reserved in memory and
stays queued in the index until its turn (`apply.start_claim`, submitted to the writer without waiting). Before a
claim runs, its task and file rows are read again: a task that was deleted or reset meanwhile, or whose file went
missing or became names-only, is skipped without reading the file; one whose model or ffmpeg went away is
re-blocked.

Pause: the user's pause (`queue.paused` / `queue.pausedUntil`) stops every lane from claiming; power policy
(`power.decide`) pauses heavy lanes or, on low disk, every lane; running tasks finish. On battery the heavy lanes
are throttled (vision worker reniced to 15, speech and video one at a time).

Orderly stop: running workers are killed, their tasks go back to queued WITHOUT attempts+1, then
`session.clean = 1`. Start: crash suspects get attempts+1 (`apply.recover_session`).
"""
from __future__ import annotations

import contextlib
import importlib
import json
import pkgutil
import shutil
import threading
import time
import uuid
from collections import deque
from typing import Any, Callable, Optional

from sift import constants, log, paths
from sift.core import plan as _plan
from sift.errors import E_BAD_REQUEST, E_CANCELLED, E_INTERNAL, SiftError
from sift.pipeline import apply as A
from sift.pipeline import power as P
from sift.pipeline import sandbox_exec
from sift.pipeline import workers as W
from sift.pipeline.maintenance import Maintenance
from sift.pipeline.notify import Notifier
from sift.pipeline.render import DEFAULT_REF, RenderService, file_row_loader
from sift.stages.base import FileRow, Stage, StageResult

_LOG = log.get("pipeline.scheduler")
LANES = ("io", "vision", "speech", "video")
HEAVY = P.HEAVY_LANES
STATS_TTL_S = 1.0
RATE_WINDOW_S = 300.0
TICK_S = 1.0
MAINT_EVERY_S = 60.0
THROTTLED_NICE = 15


def discover_stages() -> dict[str, Stage]:
    """Like sift.stages.discover(), but a stage module that fails to import is logged and skipped instead of
    taking the whole pipeline down (other packages' stages are plug-ins)."""
    import sift.stages as pkg
    out: dict[str, Stage] = {}
    for m in sorted(pkgutil.iter_modules(pkg.__path__), key=lambda m: m.name):
        if m.name in ("base",) or m.name.startswith("_"):
            continue
        try:
            mod = importlib.import_module(f"sift.stages.{m.name}")
        except Exception as e:  # noqa: BLE001
            _LOG.error("stage module %s failed to import: %s", m.name, log.exc_summary(e))
            continue
        st = getattr(mod, "STAGE", None)
        if isinstance(st, Stage) and st.name == m.name and st.lane in LANES:
            out[st.name] = st
        elif st is not None:
            _LOG.error("sift.stages.%s.STAGE is not a valid Stage", m.name)
    return out


def stage_ref(st: Stage) -> str:
    return getattr(st, "ref", None) or f"{type(st).__module__}:STAGE"


class _ThreadContext:
    """StageContext for stages with isolated=False (run in the lane's runner thread)."""

    def __init__(self, settings: dict, tmp_dir: str, deadline: float, models: dict, cancel: threading.Event) -> None:
        self.settings = settings
        self.tmp_dir = tmp_dir
        self.deadline = deadline
        self._models = models
        self._cancel = cancel
        self.log = log.get("stage")

    def model_path(self, id: str) -> Optional[str]:
        return self._models.get(id)

    def cancelled(self) -> bool:
        return self._cancel.is_set()


class _Lane:
    def __init__(self, name: str, stages: list[str]) -> None:
        self.name = name
        self.stages = stages
        self.worker: Optional[W.LaneWorker] = None
        self.thread: Optional[threading.Thread] = None
        self.batch: list[dict] = []
        self.starting: list[tuple[tuple[int, str], Any]] = []    # reserved claims whose start write is pending
        self.current: Optional[dict] = None
        self.preempt = False
        self.restart_worker = False
        self.done_at: deque[float] = deque(maxlen=20000)
        self.stage_done_at: dict[str, deque[float]] = {s: deque(maxlen=20000) for s in stages}


class Scheduler:
    def __init__(self, state: Any, *, stages: Optional[dict[str, Stage]] = None, sandbox: Optional[bool] = None,
                 power_reader: Optional[Callable[[], P.PowerFacts]] = None, render_ref: str = DEFAULT_REF,
                 clock: Callable[[], float] = time.time, notifier: Optional[Notifier] = None,
                 render_service: Optional[RenderService] = None) -> None:
        self.state = state
        self.clock = clock
        self.stages: dict[str, Stage] = stages if stages is not None else discover_stages()
        self.sandbox = sandbox
        self.env = A.Env(stages=self.stages, model_ready=self._model_ready, ffmpeg_ok=self._ffmpeg_ok, now=clock,
                         on_changed=self._on_changed)
        self.lanes: dict[str, _Lane] = {ln: _Lane(ln, [s for s, st in self.stages.items() if st.lane == ln])
                                        for ln in LANES}
        self.notifier = notifier or Notifier(getattr(state, "bus", None), self.status)
        if notifier is not None and notifier.queue_status is None:
            notifier.queue_status = self.status
        self.maintenance = Maintenance(self._write, self.env, services=getattr(state, "services", {}),
                                       settings=getattr(state, "settings", None), clock=clock)
        if render_service is None and getattr(state, "readers", None) is not None:
            render_service = RenderService(file_row_loader(state.readers), ref=render_ref,
                                           worker=W.LaneWorker("render", sandbox=sandbox, nice=10,
                                                               idle_kill_s=float(constants.get("render.idleKillSec", 300))))
        self.render_service = render_service
        self._power_reader = power_reader or (lambda: P.read_power(str(paths.data_dir())))
        self.facts = P.PowerFacts()
        self.decision = P.PowerDecision()
        self._cv = threading.Condition()
        self._stopping = False
        self._started = False
        self._cancel = threading.Event()
        self._tick_thread: Optional[threading.Thread] = None
        self._heavy_gate = threading.Lock()
        self._stats_cache: Optional[tuple[float, dict]] = None
        self._stats_lock = threading.Lock()
        self._stats_gen = 0
        self._last_power = 0.0
        self._last_maint = 0.0
        self._ffmpeg: Optional[bool] = None

    # ================================================================== plumbing
    def _write(self, fn: Callable[[Any], Any], urgent: bool = False, timeout: float = 120.0) -> Any:
        return self.state.writer.run(fn, urgent=urgent, timeout=timeout)

    def _read(self, fn: Callable[[Any], Any]) -> Any:
        with self.state.readers.read() as c:
            return fn(c)

    def _services(self) -> dict:
        return getattr(self.state, "services", None) or {}

    def _model_ready(self, model_id: str) -> bool:
        m = self._services().get("models")
        if m is None:
            return False
        try:
            return bool(m.is_ready(model_id))
        except Exception:  # noqa: BLE001
            return False

    def _ffmpeg_ok(self) -> bool:
        if self._ffmpeg is None:
            from sift import ffmpeg
            self._ffmpeg = ffmpeg.find() is not None
        return self._ffmpeg

    def _on_changed(self, file_id: int, doc_changed: bool) -> None:
        self.notifier.library(changed=1, ids=(file_id,))
        if doc_changed:
            self.maintenance.note_changes(1)

    def _settings_get(self, key: str, default: Any = None) -> Any:
        s = getattr(self.state, "settings", None)
        if s is None:
            return default
        try:
            return s.get(key)
        except Exception:  # noqa: BLE001
            return default

    def wake(self) -> None:
        with self._cv:
            self._cv.notify_all()
        self._invalidate()
        self.notifier.queue()

    def _invalidate(self) -> None:
        with self._stats_lock:
            self._stats_cache = None
            self._stats_gen += 1                # a computation already running must not cache its (older) result

    # ================================================================== lifecycle
    def start(self, threads: bool = True) -> None:
        if self._started:
            return
        self._started = True
        self._stopping = False
        self._cancel.clear()                    # a scheduler restarted after stop() must not cancel new tasks
        self.notifier.reopen()
        now = self.clock()
        max_att = int(constants.get("retry.maxAttempts", 3))
        rec = self._write(lambda c: A.recover_session(c, now, max_att), urgent=True)
        if rec.get("suspects"):
            _LOG.info("recovered %d interrupted tasks (%d failed)", rec["suspects"], rec["failed"])

        def unblock_all(c: Any) -> None:
            if self._ffmpeg_ok():
                A.unblock(c, "needs_ffmpeg", now)
            for st in self.stages.values():
                if st.needs_model and self._model_ready(st.needs_model):
                    A.unblock(c, f"needs_model:{st.needs_model}", now)
            A.reblock_missing(c, self.env, now)
        self._write(unblock_all, urgent=True)
        self._expire_pause(now)
        self._poll_power(force=True)
        if self.render_service is not None:
            self.render_service.start()
        if threads:
            for lane in self.lanes.values():
                lane.thread = threading.Thread(target=self._lane_loop, args=(lane,), name=f"sift-lane-{lane.name}",
                                               daemon=True)
                lane.thread.start()
            self._tick_thread = threading.Thread(target=self._tick_loop, name="sift-sched-tick", daemon=True)
            self._tick_thread.start()

    def stop(self, timeout: float = 4.0) -> None:
        """Orderly stop (§9.10 step 7): kill running workers, requeue running tasks without attempts+1, then
        session.clean = 1."""
        if not self._started:
            # never started (read-only index, or built with start=False): nothing to requeue, but no event may
            # read the database once the caller closes it
            self.notifier.close()
            if self.render_service is not None:
                self.render_service.stop()
            return
        self._stopping = True
        self._cancel.set()
        with self._cv:
            self._cv.notify_all()
        for lane in self.lanes.values():
            if lane.worker is not None:
                lane.worker.kill()
        deadline = time.monotonic() + timeout
        for lane in self.lanes.values():
            if lane.thread is not None:
                lane.thread.join(max(0.1, deadline - time.monotonic()))
        if self._tick_thread is not None:
            self._tick_thread.join(max(0.1, deadline - time.monotonic()))
        if self.render_service is not None:
            self.render_service.stop()
        now = self.clock()
        try:
            def fin(c: Any) -> None:
                A.requeue_running(c, now)
                A.mark_clean(c)
            self._write(fin, urgent=True, timeout=5.0)
        except Exception as e:  # noqa: BLE001
            _LOG.error("could not requeue running tasks at stop: %s", log.exc_summary(e))
        self.notifier.close()
        self._started = False

    # ================================================================== pause / power
    def _user_paused(self, now: Optional[float] = None) -> bool:
        if not self._settings_get("queue.paused", False):
            return False
        until = self._settings_get("queue.pausedUntil", None)
        return until is None or float(until) > (now or self.clock())

    def _expire_pause(self, now: float) -> None:
        until = self._settings_get("queue.pausedUntil", None)
        if self._settings_get("queue.paused", False) and until is not None and float(until) <= now:
            self.resume()

    def lane_pause_reason(self, lane: str) -> Optional[str]:
        if self._user_paused():
            return "user"
        return self.decision.lane_paused(lane)

    def _poll_power(self, force: bool = False) -> None:
        now = time.monotonic()
        every = float(constants.get("mac.battery.pollSec", 60))
        if not force and now - self._last_power < every:
            return
        self._last_power = now
        try:
            facts = self._power_reader()
        except Exception as e:  # noqa: BLE001
            _LOG.warning("power poll failed: %s", log.exc_summary(e))
            return
        self.apply_power(facts)

    def apply_power(self, facts: P.PowerFacts) -> P.PowerDecision:
        d = P.decide(facts, bool(self._settings_get("reading.pauseOnBattery", False)))
        old = self.decision
        self.facts, self.decision = facts, d
        if d.throttled and not old.throttled:
            for ln in HEAVY:
                w = self.lanes[ln].worker
                if w is not None:
                    w.renice(THROTTLED_NICE)
        elif old.throttled and not d.throttled:
            for ln in HEAVY:
                self.lanes[ln].restart_worker = True       # niceness cannot be lowered: fresh worker when idle
        if (old.heavy_pause, old.all_pause, old.throttled) != (d.heavy_pause, d.all_pause, d.throttled):
            self.notifier.queue(force=True)
            self.wake()
        return d

    def pause(self, until: Any = None) -> dict:
        if until is not None and (isinstance(until, bool) or not isinstance(until, (int, float))):
            raise SiftError(E_BAD_REQUEST, "until must be a time in seconds or null")
        self.state.settings.update({"queue.paused": True, "queue.pausedUntil": None if until is None else float(until)})
        for lane in self.lanes.values():
            lane.preempt = True
        self._invalidate()
        st = self.status()
        self.notifier.queue(force=True)
        return st

    def resume(self) -> dict:
        self.state.settings.update({"queue.paused": False, "queue.pausedUntil": None})
        self.wake()
        st = self.status()
        self.notifier.queue(force=True)
        return st

    # ================================================================== lanes
    def _wait(self, timeout: float) -> None:
        with self._cv:
            if not self._stopping:
                self._cv.wait(timeout)

    def _release(self, lane: _Lane) -> None:
        if lane.batch:
            b, lane.batch = lane.batch, []
            now = self.clock()
            try:
                self._write(lambda c: A.release(c, b, now), urgent=True)
            except Exception as e:  # noqa: BLE001
                _LOG.warning("release failed: %s", log.exc_summary(e))

    def _lane_loop(self, lane: _Lane) -> None:
        while not self._stopping:
            try:
                if not self.step(lane):
                    self._wait(1.0)
            except Exception as e:  # noqa: BLE001 - a runner never dies
                _LOG.error("lane %s error: %s", lane.name, log.exc_summary(e))
                self._wait(2.0)
        lane.batch = []

    def step(self, lane: _Lane) -> bool:
        """One scheduling step of a lane. Returns False when there was nothing to do (caller waits)."""
        if self._stopping:
            return False
        if self.lane_pause_reason(lane.name):
            if lane.batch:
                self._release(lane)
            return False
        if lane.preempt:
            lane.preempt = False
            self._release(lane)
        if not lane.batch:
            if not lane.stages:
                return False
            lane.starting = [(k, fut) for k, fut in lane.starting if not fut.done()]
            exclude = [k for k, _ in lane.starting]          # a start write still queued: the row looks queued
            claims = self._write(lambda c: A.claim(c, lane.stages, self.env, exclude=exclude), urgent=True)
            if not claims:
                self._idle(lane)
                return False
            lane.batch = claims
            self._invalidate()
            self.notifier.queue()
        claim = lane.batch.pop(0)
        self.run_claim(lane, claim)
        return True

    def _idle(self, lane: _Lane) -> None:
        w = lane.worker
        if w is None:
            return
        if lane.restart_worker:
            lane.restart_worker = False
            w.close()
        else:
            w.maybe_idle_kill()

    def _worker(self, lane: _Lane) -> W.LaneWorker:
        if lane.worker is None:
            idle = float(constants.get("mac.speechIdleKillSec", 300)) if lane.name == "speech" else None
            lane.worker = W.LaneWorker(lane.name, sandbox=self.sandbox, nice=10, idle_kill_s=idle)
        return lane.worker

    def _load_claim(self, claim: dict) -> tuple[Optional[FileRow], Optional[int], Optional[float]]:
        """The claim's file row and its task row's (state, updated_at), read together."""
        def q(c: Any) -> tuple[Optional[FileRow], Optional[int], Optional[float]]:
            r = c.execute("SELECT f.*, r.kind AS root_kind, r.settings AS _root_settings, t.state AS _t_state, t.updated_at AS _t_updated "
                          "FROM files f JOIN roots r ON r.id = f.root_id JOIN tasks t ON t.file_id = f.id "
                          "AND t.stage = ? WHERE f.id = ?", (claim["stage"], int(claim["file_id"]))).fetchone()
            if r is None:
                return None, None, None
            d = dict(r)
            ts, tu = d.pop("_t_state"), d.pop("_t_updated")
            claim["root_settings"] = d.pop("_root_settings")
            return FileRow.from_row(d), int(ts), float(tu)
        return self._read(q)

    def _begin(self, lane: _Lane, claim: dict, st: Stage) -> Optional[FileRow]:
        """Re-check a claim right before it runs (stale batches). Returns the file row when the task may run:
        a reserved claim is then turned into a running row (start write queued ahead of its result)."""
        f, t_state, t_updated = self._load_claim(claim)
        if not A.claim_is_current(claim, t_state, t_updated, f):
            return None
        reason = A.blocked_reason(st, self.env)
        if reason:
            now = self.clock()
            try:
                self._write(lambda c: A.block_claim(c, claim, reason, now), urgent=True)
            except Exception as e:  # noqa: BLE001
                _LOG.warning("could not re-block a task: %s", log.exc_summary(e))
            self._invalidate()
            return None
        if claim.get("queued_at") is not None:
            claim["claimed_at"] = self.clock()
            c = dict(claim)
            fut = self.state.writer.submit(lambda conn: A.start_claim(conn, c))
            lane.starting.append(((int(claim["file_id"]), str(claim["stage"])), fut))
            self._invalidate()
        return f

    def _models_for(self, st: Stage) -> dict:
        out = {}
        if st.needs_model:
            m = self._services().get("models")
            if m is not None:
                try:
                    if m.is_ready(st.needs_model):
                        out[st.needs_model] = str(m.path(st.needs_model))
                except Exception:  # noqa: BLE001
                    pass
        return out

    def run_claim(self, lane: _Lane, claim: dict) -> Optional[StageResult]:
        st = self.stages.get(claim["stage"])
        if st is None:
            return None
        f = self._begin(lane, claim, st)
        if f is None:
            return None
        try:
            timeout = float(st.timeout(f))
        except Exception:  # noqa: BLE001
            timeout = 30.0
        tmp = paths.ensure_private_dir(paths.tmp_dir() / f"task-{uuid.uuid4().hex[:12]}")
        settings = {}
        s = getattr(self.state, "settings", None)
        if s is not None:
            try:
                settings = s.all()
            except Exception:  # noqa: BLE001
                settings = {}
        if st.name == "text":
            try:                                    # a file the folder's `include` names is read even when generated
                settings["root.include"] = json.loads(claim.get("root_settings") or "{}").get("include") or []
            except (ValueError, AttributeError):
                settings["root.include"] = []
        deadline = time.time() + timeout
        models = self._models_for(st)
        lane.current = {"lane": lane.name, "fileId": f.id, "name": f.name}
        gate = self._heavy_gate if (self.decision.throttled and lane.name in ("speech", "video")) else None
        result: Optional[StageResult] = None
        try:
            with (gate if gate is not None else contextlib.nullcontext()):
                if self._stopping:
                    return None
                if st.isolated:
                    w = self._worker(lane)
                    if self.decision.throttled and lane.name in HEAVY and not w.alive():
                        w.ensure()
                        w.renice(THROTTLED_NICE)
                    info = {"settings": settings, "tmp_dir": str(tmp), "deadline": deadline, "models": models}
                    result = w.run_stage(stage_ref(st), f.to_dict(), claim.get("args"), info, timeout,
                                         cancelled=self._cancel.is_set)
                else:
                    ctx = _ThreadContext(settings, str(tmp), deadline, models, self._cancel)
                    try:
                        result = st.run(f, ctx, claim.get("args"))
                        if not isinstance(result, StageResult):
                            raise TypeError("stage did not return a StageResult")
                    except BaseException as e:  # noqa: BLE001
                        t = W._err(e)
                        result = StageResult(error={"code": t[1], "message": t[2], "retry": bool(t[3])})
        finally:
            lane.current = None
            shutil.rmtree(tmp, ignore_errors=True)
        if result is None:
            return None
        err = result.error or {}
        if W.is_stopped(result) or (self._stopping and err.get("code") == E_CANCELLED):
            return result                       # orderly stop: requeued without attempts+1
        fut = self.state.writer.submit(lambda c: A.apply_result(c, claim, result, self.env))
        fut.add_done_callback(lambda f: self._applied(f, claim))
        now = time.monotonic()
        lane.done_at.append(now)
        lane.stage_done_at.setdefault(st.name, deque(maxlen=20000)).append(now)
        self._invalidate()
        self.notifier.queue()
        return result

    def _applied(self, fut: Any, claim: Optional[dict] = None) -> None:
        self._invalidate()                      # committed now: stats read before this point are stale
        exc = fut.exception()
        if exc is not None:
            _LOG.error("applying a stage result failed: %s", log.exc_summary(exc))
            if claim is not None and not self._stopping:        # the file says so, instead of looking busy until the next start
                bad = StageResult(error={"code": E_INTERNAL, "message": "the result could not be stored", "retry": False})
                self.state.writer.submit(lambda c: A.apply_result(c, claim, bad, self.env)).add_done_callback(self._applied)

    # ================================================================== tick
    def _tick_loop(self) -> None:
        started = False
        while not self._stopping:
            try:
                if not started:
                    started = True
                    self.maintenance.at_start()
                    self._last_maint = time.monotonic()
                now = self.clock()
                self._expire_pause(now)
                self._poll_power()
                if time.monotonic() - self._last_maint >= MAINT_EVERY_S:
                    self._last_maint = time.monotonic()
                    idle = all(l.current is None and not l.batch for l in self.lanes.values())
                    if self.maintenance.tick(idle):
                        self._invalidate()
            except Exception as e:  # noqa: BLE001
                _LOG.error("scheduler tick failed: %s", log.exc_summary(e))
            with self._cv:
                if not self._stopping:
                    self._cv.wait(TICK_S * 5)

    # ================================================================== status
    def _db_stats(self) -> dict:
        with self._stats_lock:
            c = self._stats_cache
            if c is not None and time.monotonic() - c[0] < STATS_TTL_S:
                return c[1]
            gen = self._stats_gen

        def q(conn: Any) -> dict:
            # Pending rows (queued/running/blocked) count only for files that can be claimed (status 'ok', not
            # names-only): rows of missing/offline files stay parked and resume when the file comes back, but they
            # are not work (idle(), etaSec, the UI idle state). Finished rows always count.
            by: dict[str, dict[int, int]] = {}
            for r in conn.execute("SELECT t.stage, t.state, count(*) AS n FROM tasks t "
                                  "JOIN files f ON f.id = t.file_id "
                                  "WHERE t.state IN (2, 3, 4) OR (f.status = 'ok' AND f.sensitivity = 0) "
                                  "GROUP BY t.stage, t.state"):
                by.setdefault(r["stage"], {})[int(r["state"])] = int(r["n"])
            failed_by = {r["error"] or E_INTERNAL: int(r["n"]) for r in conn.execute(
                "SELECT error, count(DISTINCT file_id) AS n FROM tasks WHERE state = 3 GROUP BY error")}
            failed = conn.execute("SELECT count(DISTINCT file_id) AS n FROM tasks WHERE state = 3").fetchone()["n"]
            blocked_by = {r["error"] or "blocked": int(r["n"]) for r in conn.execute(
                "SELECT t.error, count(*) AS n FROM tasks t JOIN files f ON f.id = t.file_id WHERE t.state = 5 AND "
                "f.status = 'ok' AND f.sensitivity = 0 GROUP BY t.error")}
            f = conn.execute("SELECT count(*) AS n, coalesce(sum(sensitivity = 1), 0) AS priv, "
                             "coalesce(sum(error = 'E_DATALESS'), 0) AS dataless FROM files WHERE status = 'ok'").fetchone()
            return {"by": by, "failed_by": failed_by, "failed": int(failed), "blocked_by": blocked_by,
                    "files": int(f["n"]), "private": int(f["priv"]), "dataless": int(f["dataless"])}
        st = self._read(q)
        with self._stats_lock:
            if self._stats_gen == gen:
                self._stats_cache = (time.monotonic(), st)
        return st

    @staticmethod
    def _lane_status(counts: dict[int, int], times: Optional[deque]) -> dict:
        queued = counts.get(0, 0)
        out = {"queued": queued, "running": counts.get(1, 0), "done": counts.get(2, 0) + counts.get(4, 0),
               "failed": counts.get(3, 0), "blocked": counts.get(5, 0), "ratePerMin": None, "etaSec": None}
        if times:
            now = time.monotonic()
            recent = sum(1 for t in times if now - t <= RATE_WINDOW_S)
            if recent:
                span = min(RATE_WINDOW_S, max(1.0, now - min(t for t in times if now - t <= RATE_WINDOW_S)))
                rate = recent / (span / 60.0)
                out["ratePerMin"] = round(rate, 2)
                out["etaSec"] = round(queued / rate * 60.0) if queued else 0
        return out

    def status(self) -> dict:
        st = self._db_stats()
        by = st["by"]
        stages = {s: self._lane_status(by.get(s, {}), self._stage_times(s)) for s in self.stages}
        lanes = {}
        for ln, lane in self.lanes.items():
            agg: dict[int, int] = {}
            for s in lane.stages:
                for k, v in by.get(s, {}).items():
                    agg[k] = agg.get(k, 0) + v
            lanes[ln] = self._lane_status(agg, lane.done_at)
        cov = {"files": st["files"]}
        for s in ("text", "ocr", "speech", "video", "labels"):
            c = by.get(s, {})
            cov[s] = c.get(2, 0) + c.get(4, 0)
        failed_by = dict(st["failed_by"])
        failed_by.pop("E_DATALESS", None)
        if st["dataless"]:
            failed_by["E_DATALESS"] = st["dataless"]
        reason = None
        if self._user_paused():
            reason = "user"
        elif self.decision.all_pause:
            reason = self.decision.all_pause
        elif self.decision.heavy_pause:
            reason = self.decision.heavy_pause
        current = next((l.current for l in self.lanes.values() if l.current), None)
        roots = self._services().get("roots")
        scanning = roots.scanning() if roots is not None and hasattr(roots, "scanning") else []
        until = self._settings_get("queue.pausedUntil", None) if reason == "user" else None
        return {"paused": reason is not None, "pauseReason": reason, "pausedUntil": until,
                "throttled": bool(self.decision.throttled), "lanes": lanes, "stages": stages, "coverage": cov,
                "failed": st["failed"], "failedByReason": failed_by, "blockedByReason": dict(st["blocked_by"]),
                "current": dict(current) if current else None, "scanning": scanning, "keptPrivate": st["private"]}

    def _stage_times(self, s: str) -> Optional[deque]:
        for lane in self.lanes.values():
            if s in lane.stage_done_at:
                return lane.stage_done_at[s]
        return None

    def idle(self) -> bool:
        """No queued or running work in any lane (used by tests and the window close hook)."""
        self._invalidate()
        st = self.status()
        return all(l["queued"] + l["running"] == 0 for l in st["lanes"].values())

    # ================================================================== service API (§6.6)
    @staticmethod
    def _ids(ids: Any) -> list[int]:
        if not isinstance(ids, list) or not all(isinstance(i, int) and not isinstance(i, bool) for i in ids):
            raise SiftError(E_BAD_REQUEST, "ids must be a list of integers")
        if len(ids) > 100_000:
            raise SiftError(E_BAD_REQUEST, "too many ids")
        return [int(i) for i in ids]

    def prioritize(self, ids: Any, include: Any = None) -> None:
        ids = self._ids(ids)
        if include is not None and (not isinstance(include, list) or not all(isinstance(s, str) for s in include)):
            raise SiftError(E_BAD_REQUEST, "include must be a list of stage names")
        self._write(lambda c: A.prioritize(c, ids, include, self.env), urgent=True)
        for lane in self.lanes.values():
            if lane.batch:
                lane.preempt = True
        self.wake()

    def retry(self, ids: Any = None) -> int:
        if ids is not None:
            ids = self._ids(ids)
        now = self.clock()
        n = int(self._write(lambda c: A.retry(c, ids, now), urgent=True) or 0)
        self.wake()
        return n

    def enqueue(self, ids: Any, stages: dict) -> None:
        ids = self._ids(ids)
        if not isinstance(stages, dict):
            raise SiftError(E_BAD_REQUEST, "stages must map stage -> priority")

        def job(c: Any) -> None:
            for fid in ids:
                A.enqueue(c, fid, {s: int(p) for s, p in stages.items()}, self.env)
        self._write(job, urgent=True)
        self.wake()

    def pending_counts(self) -> dict:
        out = {"text": 0, "ocr": 0, "speech": 0, "video": 0}
        sql, params = _plan.plan_pending()
        for r in self._read(lambda c: list(c.execute(sql, params))):
            out[r["stage"]] = int(r["n"])
        return out

    def model_unavailable(self, model_id: str) -> int:
        """The model is no longer usable (removeModel, failed hash check): queued tasks of the stages that need it
        go back to blocked (needs_model:<id>), so they are not claimed and failed for want of a model. A claim
        already reserved is re-blocked when its turn comes (`_begin`); a running one that fails for want of its
        model is blocked by apply_result."""
        now = self.clock()
        n = int(self._write(lambda c: A.reblock_model(c, self.env, model_id, now), urgent=True) or 0)
        self.wake()
        return n

    def model_ready(self, model_id: str) -> int:
        now = self.clock()
        n = int(self._write(lambda c: A.unblock(c, f"needs_model:{model_id}", now), urgent=True) or 0)
        self.wake()
        return n

    def ffmpeg_changed(self) -> int:
        """Re-check ffmpeg (e.g. installed while Sift runs): needs_ffmpeg rows -> queued."""
        from sift import ffmpeg
        self._ffmpeg = ffmpeg.find(refresh=True) is not None
        if not self._ffmpeg:
            return 0
        now = self.clock()
        n = int(self._write(lambda c: A.unblock(c, "needs_ffmpeg", now), urgent=True) or 0)
        self.wake()
        return n

    def render(self, file_id: int, variant: str, timeout_s: Optional[float] = None) -> Any:
        if self.render_service is None:
            return None
        return self.render_service.render(int(file_id), variant, timeout_s)

    def sandbox_status(self) -> dict[str, str]:
        """Per lane: 'on' | 'off' (MacGuard.sandbox, §6.1). Lanes not started yet report what they will use."""
        dec = W.sandbox_decisions()
        planned = "on" if (self.sandbox is not False and sandbox_exec.available()) else "off"
        return {ln: dec.get(ln, planned) for ln in (*LANES, "render")}


__all__ = ["Scheduler", "discover_stages", "stage_ref", "LANES"]
