"""Helpers for the P02 pipeline tests: fake settings/models/native/volumes, a pipeline built on a real index
database, and functions that run scans and lanes synchronously."""
from __future__ import annotations

import os
import time
from pathlib import Path
from typing import Any, Optional

import pytest

from sift import settings as settings_mod
from sift.core import shared as sh
from sift.db import connection, migrate
from sift.db.writer import Writer
from sift.events import EventBus


class FakeSettings:
    def __init__(self, **over: Any) -> None:
        self.values = dict(settings_mod.DEFAULTS)
        self.values.update(over)
        self.updates: list[dict] = []

    def get(self, key: str) -> Any:
        return self.values[key]

    def all(self) -> dict:
        return dict(self.values)

    def update(self, patch: dict) -> dict:
        settings_mod.validate(patch)
        self.values.update(patch)
        self.updates.append(dict(patch))
        return self.all()


class FakeModels:
    def __init__(self, ready: tuple = ()) -> None:
        self.ready = set(ready)

    def is_ready(self, id: str) -> bool:
        return id in self.ready

    def path(self, id: str) -> Path:
        return Path("/nonexistent/models") / id


class FakeNative:
    def __init__(self) -> None:
        from sift.shell import native as real
        self._real = real
        self.picked: list[str] = []
        self.opened: list[str] = []

    def probe_access(self, folder: str) -> dict:
        return self._real.probe_access(folder)

    def pick_folders(self) -> list[str]:
        return list(self.picked)

    def pick_destination(self) -> Optional[str]:
        return self.picked[0] if self.picked else None

    def open_privacy_settings(self, kind: str = "files") -> None:
        self.opened.append(kind)


class FakeVolumes:
    """volume_info stand-in: every path is on VOL-1 unless a prefix says otherwise."""

    def __init__(self) -> None:
        self.by_prefix: dict[str, str] = {}

    def __call__(self, path: str) -> dict:
        uuid = "VOL-1"
        for pre, u in sorted(self.by_prefix.items(), key=lambda kv: -len(kv[0])):
            if path == pre or path.startswith(pre.rstrip("/") + "/"):
                uuid = u
                break
        return {"uuid": uuid, "name": "Macintosh HD", "removable": False, "case_sensitive": False, "local": True}


class FakeState:
    def __init__(self, writer: Writer, readers: Any, settings: FakeSettings, bus: EventBus) -> None:
        self.writer = writer
        self.readers = readers
        self.settings = settings
        self.bus = bus
        self.services: dict = {}
        self.take_dropped = None
        self.readonly = False
        self.notices: dict = {}


def write(p: Path, data: bytes | str = b"x", mtime: Optional[float] = None) -> Path:
    p.parent.mkdir(parents=True, exist_ok=True)
    p.write_bytes(data.encode() if isinstance(data, str) else data)
    if mtime is not None:
        os.utime(p, (mtime, mtime))
    return p


def make_pipeline(st: FakeState, stages: Optional[dict] = None, *, render_service: Any = None,
                  power: Any = None, volumes: Optional[FakeVolumes] = None, sandbox: Optional[bool] = False,
                  models: Optional[FakeModels] = None, start: bool = True):
    from sift.pipeline.power import PowerFacts
    from sift.pipeline.roots import RootsService
    from sift.pipeline.scheduler import Scheduler
    if stages is None:
        from sift.stages.hash import STAGE as HASH
        stages = {"hash": HASH}
    sched = Scheduler(st, stages=stages, sandbox=sandbox, power_reader=power or (lambda: PowerFacts(free_bytes=10**12)),
                      render_service=render_service if render_service is not None else _NoRender())
    roots = RootsService(st, sched, native=FakeNative(), volume_info=volumes or FakeVolumes(), watch=False)
    st.services["scheduler"] = sched
    st.services["roots"] = roots
    if models is not None:
        st.services["models"] = models
    if start:
        sched.start(threads=False)
    return sched, roots


class _NoRender:
    def start(self):
        pass

    def stop(self):
        pass

    def render(self, *a, **k):
        return None


def drain(sched: Any, max_steps: int = 5000) -> int:
    """Run every lane synchronously until nothing is claimable; returns the number of tasks run."""
    n = 0
    idle_rounds = 0
    while n < max_steps and idle_rounds < 2:
        progressed = False
        for lane in sched.lanes.values():
            if sched.step(lane):
                progressed = True
                n += 1
        sched.state.writer.flush()
        idle_rounds = 0 if progressed else idle_rounds + 1
    return n


def q(st: FakeState, sql: str, params: tuple = ()) -> list[dict]:
    st.writer.flush()
    with st.readers.read() as c:
        return [dict(r) for r in c.execute(sql, params)]


def q1(st: FakeState, sql: str, params: tuple = ()) -> Optional[dict]:
    rows = q(st, sql, params)
    return rows[0] if rows else None


def add_and_scan(roots: Any, path: Path) -> dict:
    r = roots.add({"source": "path", "path": str(path)})
    roots.run_pending()
    return r


def wait_until(fn, timeout: float = 10.0, every: float = 0.05) -> bool:
    end = time.monotonic() + timeout
    while time.monotonic() < end:
        if fn():
            return True
        time.sleep(every)
    return False


__all__ = ["write", "make_pipeline", "drain", "q", "q1", "add_and_scan", "wait_until", "FakeSettings", "FakeModels",
           "FakeVolumes", "FakeState", "new_state"]


def new_state(data_dir: Path) -> FakeState:
    db_path = Path(data_dir) / "index.sqlite3"
    conn = connection.open_writer(db_path)
    migrate.migrate(conn, sh.shared_dir() / "schema.sql", sh.shared_dir() / "migrations")
    w = Writer(conn, batch_ms=5)
    w.start()
    readers = connection.ReaderPool(db_path, 2)
    st = FakeState(w, readers, FakeSettings(), EventBus())
    st.conn = conn
    return st


def close_state(st: FakeState) -> None:
    for svc in ("roots", "scheduler"):
        s = st.services.get(svc)
        if s is not None:
            try:
                s.stop()
            except Exception:
                pass
    st.writer.stop()
    st.readers.close()
    st.conn.close()


# ------------------------------------------------------------------------------------------------ fixtures
# (Not in a conftest.py: every conftest.py is imported as the top-level module `conftest`, so a second one here
# would shadow the others. Test modules import these fixtures by name.)

@pytest.fixture
def pstate(data_dir):
    st = new_state(data_dir)
    yield st
    close_state(st)


@pytest.fixture
def lib(tmp_path):
    """A real folder to index (realpath: /private/var/... on macOS)."""
    d = tmp_path / "Library Folder"
    d.mkdir()
    return Path(os.path.realpath(d))
