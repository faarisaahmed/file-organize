"""Helpers for the P05 API tests: an AppState on a real index file (corpus.json + repo helpers), RPC calls through
the real dispatcher, and an in-process HTTP client that passes the Guard (bootstrap nonce -> cookie, CSRF token)."""
from __future__ import annotations

import json
import os
import threading
import time
from pathlib import Path
from typing import Any, Optional

ROOT = Path(__file__).resolve().parents[3]
CORPUS = ROOT / "tests" / "vectors" / "corpus.json"
VEC = ROOT / "tests" / "vectors"
NOW = 1797700000.0
PORT = 48123


def norm(o: Any) -> Any:
    def default(x: Any) -> Any:
        if isinstance(x, (set, frozenset)):
            return sorted(x)
        raise TypeError(type(x).__name__)
    return json.loads(json.dumps(o, default=default))


def vectors(name: str) -> list[dict]:
    return json.loads((VEC / name).read_text(encoding="utf-8"))["entries"]


def load_corpus_into(conn: Any) -> None:
    corpus = json.loads(CORPUS.read_text(encoding="utf-8"))
    conn.execute("BEGIN")
    for t in corpus["tables"]:
        if t["name"] == "settings":
            conn.execute("DELETE FROM settings")
        conn.executemany(f"INSERT INTO {t['name']}({', '.join(t['columns'])}) "
                         f"VALUES ({', '.join('?' * len(t['columns']))})", t["rows"])
    for sql, params in corpus["after"]:
        conn.execute(sql, params)
    conn.execute("COMMIT")


_TEMPLATE: Optional[Path] = None


def _corpus_template() -> Path:
    """corpus.json loaded once per test session into a database file that each test copies."""
    global _TEMPLATE
    if _TEMPLATE is None:
        import sqlite3
        import tempfile
        from sift.core import shared as sh
        from sift.db import migrate
        p = Path(tempfile.mkdtemp(prefix="sift-api-corpus-")) / "index.sqlite3"
        conn = sqlite3.connect(str(p), isolation_level=None)
        migrate.migrate(conn, sh.shared_dir() / "schema.sql", sh.shared_dir() / "migrations")
        load_corpus_into(conn)
        conn.close()
        _TEMPLATE = p
    return _TEMPLATE


class ApiState:
    def __init__(self, state: Any, index_conn: Any) -> None:
        from sift.server import dispatch
        self.state = state
        self.index_conn = index_conn
        self.handlers = dispatch.discover()
        state.handlers = self.handlers
        self.closed = False
        self.byes: list[str] = []

    def call(self, method: str, *args: Any) -> Any:
        from sift.server import dispatch
        return dispatch.call(self.state, method, list(args), self.handlers)

    def q(self, sql: str, params: tuple = ()) -> list[dict]:
        with self.state.readers.read() as c:
            return c.execute(sql, params).fetchall()

    def write(self, fn: Any) -> Any:
        return self.state.writer.submit(fn, urgent=True).result(30)

    @property
    def search(self) -> Any:
        return self.state.services["search"]

    @property
    def userdata(self) -> Any:
        return self.state.services["userdata"]

    def shutdown(self, reason: str = "quit") -> None:
        """Test stand-in for AppState.shutdown (the real one arms an os._exit watchdog)."""
        if self.closed:
            return
        self.closed = True
        st = self.state
        if st.bus is not None:
            st.bus.publish("bye", {"reason": reason})
        self.byes.append(reason)
        ud = st.services.get("userdata")
        if ud is not None:
            ud.cancel()
        try:
            st.writer.flush(timeout=5)
        except Exception:
            pass
        st.writer.stop(timeout=5)
        st.readers.close()
        try:
            self.index_conn.close()
        except Exception:
            pass
        with st.journal_lock:
            st.journal.close()
        st.stop_event.set()

    def close(self) -> None:
        t = getattr(self.state, "wipe_thread", None)
        if t is not None:
            t.join(10)
        self.shutdown()


def make_state(corpus: bool = True, readonly: bool = False) -> ApiState:
    from sift import paths, settings as settings_mod
    from sift.app import AppState
    from sift.capabilities import MAC_STATIC, CAPABILITY_FLAGS
    from sift.db import connection, migrate, repo
    from sift.db.writer import Writer
    from sift.events import EventBus
    from sift.server.security import Secrets
    import sift.search as search_pkg

    paths.ensure_private_dir(paths.data_dir())
    journal = connection.open_journal(paths.journal_db())
    migrate.migrate(journal, paths.shared_dir() / "journal.sql", None)
    if corpus and not paths.index_db().exists():
        import shutil
        shutil.copyfile(_corpus_template(), paths.index_db())
    conn = connection.open_writer(paths.index_db())
    migrate.migrate(conn, paths.shared_dir() / "schema.sql", paths.shared_dir() / "migrations")
    repo.set_timezone("Europe/Lisbon")
    bus = EventBus()
    writer = Writer(conn)
    writer.start()
    settings = settings_mod.Settings(bus=bus)
    rows = writer.run(lambda c: repo.all_settings(c))
    settings.attach_db(rows, lambda patch: writer.submit(
        lambda c: [repo.set_setting(c, k, v) for k, v in patch.items()], urgent=True).result(10))
    readers = connection.ReaderPool(paths.index_db(), 4)
    caps = {k: bool(MAC_STATIC.get(k, True)) for k in CAPABILITY_FLAGS}
    state = AppState(settings=settings, writer=writer, readers=readers, journal=journal, bus=bus, caps=caps,
                     port=PORT, secrets=Secrets())
    state.index_conn = conn
    state.readonly = readonly
    api = ApiState(state, conn)
    state.shutdown = api.shutdown                    # type: ignore[method-assign]
    search_pkg.register(state)
    state.services["search"].clock = lambda: NOW
    return api


def add_root(api: ApiState, path: Path, rid: int = 10, name: Optional[str] = None, state: str = "ok") -> int:
    def job(c: Any) -> None:
        c.execute("INSERT INTO roots(id, kind, path, name, added_at, state) VALUES (?, 'path', ?, ?, ?, ?)",
                  (rid, str(path), name or path.name, NOW, state))
    api.write(job)
    return rid


def add_file(api: ApiState, rid: int, root_path: Path, rel: str, **cols: Any) -> int:
    from sift.db import repo
    rec = {"root_id": rid, "rel_path": rel, "path": str(root_path / rel), "name": rel.rsplit("/", 1)[-1],
           "kind": cols.pop("kind", "document"), "mtime": cols.pop("mtime", NOW - 3600), "size": cols.pop("size", 0)}
    rec["ext"] = rec["name"].rsplit(".", 1)[-1].lower() if "." in rec["name"] else ""
    rec.update(cols)
    return int(api.write(lambda c: repo.upsert_file(c, rec)))


class Client:
    """starlette TestClient on create_app(state), already through the bootstrap (cookie) with the CSRF token."""

    def __init__(self, state: Any) -> None:
        import warnings
        with warnings.catch_warnings():
            warnings.simplefilter("ignore")             # starlette 1.7 suggests httpx2; httpx 0.28.1 is the pin
            from starlette.testclient import TestClient
        from sift.server import http
        self.state = state
        self.app = http.create_app(state)
        self.base = f"http://127.0.0.1:{state.port}"
        self.tc = TestClient(self.app, base_url=self.base, raise_server_exceptions=True)
        r = self.tc.get(f"/?t={state.secrets.mint_nonce()}", follow_redirects=False)
        assert r.status_code == 303, r.status_code
        cookie = r.headers["set-cookie"].split(";", 1)[0]
        self.cookie = cookie
        self.tc.headers["Cookie"] = cookie

    def get(self, path: str, **kw: Any) -> Any:
        return self.tc.get(path, **kw)

    def head(self, path: str, **kw: Any) -> Any:
        return self.tc.head(path, **kw)

    def rpc(self, method: str, *args: Any) -> Any:
        r = self.tc.post(f"/api/{method}", content=json.dumps({"args": list(args)}),
                         headers={"Content-Type": "application/json", "X-Sift-Token": self.state.secrets.csrf})
        return r

    def close(self) -> None:
        self.tc.close()


def wait_until(pred: Any, timeout: float = 5.0, step: float = 0.02) -> bool:
    t0 = time.monotonic()
    while time.monotonic() - t0 < timeout:
        if pred():
            return True
        time.sleep(step)
    return pred()


def run_in_thread(fn: Any) -> tuple[threading.Thread, dict]:
    box: dict = {}

    def go() -> None:
        try:
            box["result"] = fn()
        except BaseException as e:  # noqa: BLE001
            box["error"] = e
    t = threading.Thread(target=go, daemon=True)
    t.start()
    return t, box


def render_in_child(out_path: str, variant: str, label: str) -> int:
    """Stand-in for the render worker's job (runs in a separate spawned process): writes a small webp and returns
    the pid that did the decoding work."""
    from PIL import Image
    im = Image.new("RGB", (60, 80), (len(label) * 40 % 255, 120, 200))
    tmp = out_path + ".tmp"
    im.save(tmp, "WEBP")
    os.replace(tmp, out_path)
    return os.getpid()


class FakeScheduler:
    """`services['scheduler']` stand-in: render(file_id, variant, timeout_s) -> Path | None (§6.6). By default it
    renders in a spawned child process (never in the server process); `barrier` makes concurrent calls meet."""

    def __init__(self, *, barrier: Optional[threading.Barrier] = None, result: Any = "render") -> None:
        from concurrent.futures import ProcessPoolExecutor
        import multiprocessing
        self.calls: list[tuple[int, str, float]] = []
        self.pids: list[int] = []
        self.barrier = barrier
        self.result = result
        self._pool: Optional[ProcessPoolExecutor] = None
        self._mp = multiprocessing.get_context("spawn")
        self._lock = threading.Lock()

    def render(self, file_id: int, variant: str, timeout_s: float) -> Any:
        from sift import paths
        with self._lock:
            self.calls.append((file_id, variant, timeout_s))
        if self.barrier is not None:
            self.barrier.wait(30)
        if self.result != "render":
            return self.result
        from concurrent.futures import ProcessPoolExecutor
        with self._lock:
            if self._pool is None:
                self._pool = ProcessPoolExecutor(max_workers=2, mp_context=self._mp)
        out = paths.thumb_path(file_id, variant)
        pid = self._pool.submit(render_in_child, str(out), variant, f"{file_id}:{variant}").result(60)
        with self._lock:
            self.pids.append(pid)
        return out

    def close(self) -> None:
        if self._pool is not None:
            self._pool.shutdown(wait=True)
