"""Shared pytest setup (docs/SPEC.md §14). Owner: P00.

- `mac/` on sys.path so `import sift` works from the repo root; TZ fixed to Europe/Lisbon (vectors, §6.10.6).
- Fixtures: `shared` (parsed site/app/shared JSON), `db` (migrated in-memory index), `data_dir` (private temp
  data dir via SIFT_DATA_DIR), `fresh_root` (a root row in `db`), `server` (a headless engine subprocess).
- Markers: `slow` (deselect with -m "not slow").
"""
from __future__ import annotations

import os
import subprocess
import sys
import time
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[2]
MAC = ROOT / "mac"
if str(MAC) not in sys.path:
    sys.path.insert(0, str(MAC))
os.environ["TZ"] = "Europe/Lisbon"
time.tzset()

NOW = 1797700000.0


def pytest_configure(config):
    config.addinivalue_line("markers", "slow: slow test (deselect with -m 'not slow')")


@pytest.fixture(scope="session")
def shared():
    from sift.core import shared as sh
    return sh.load()


@pytest.fixture
def db():
    from sift.core import shared as sh
    from sift.db import connection, migrate
    conn = connection.open_writer(":memory:")
    migrate.migrate(conn, sh.shared_dir() / "schema.sql", sh.shared_dir() / "migrations")
    yield conn
    conn.close()


@pytest.fixture
def fresh_root(db):
    db.execute("INSERT INTO roots(id, kind, path, name, added_at) VALUES (1, 'path', '/Users/u', 'u', 0)")
    return 1


@pytest.fixture
def data_dir(tmp_path, monkeypatch):
    d = tmp_path / "sift-data"
    monkeypatch.setenv("SIFT_DATA_DIR", str(d))
    return d


class Engine:
    """A headless `python -m sift` subprocess with its bootstrap URL."""

    def __init__(self, data_dir: Path, extra: tuple = ()):
        env = dict(os.environ, PYTHONUNBUFFERED="1")
        self.data_dir = data_dir
        self.proc = subprocess.Popen([sys.executable, "-m", "sift", "--headless", "--data-dir", str(data_dir), *extra],
                                     cwd=str(MAC), stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, env=env)
        line = self.proc.stdout.readline().strip()
        if not line.startswith("http://127.0.0.1:"):
            err = self.proc.stderr.read() if self.proc.poll() is not None else ""
            self.stop()
            raise RuntimeError(f"engine did not start: {line!r} {err}")
        self.url = line
        hostport = line.split("//", 1)[1].split("/", 1)[0]
        self.port = int(hostport.split(":")[1])
        self.nonce = line.split("?t=", 1)[1]

    def stop(self, sig: int = 15, timeout: float = 15) -> int:
        if self.proc.poll() is None:
            self.proc.send_signal(sig)
            try:
                self.proc.wait(timeout)
            except subprocess.TimeoutExpired:
                self.proc.kill()
                self.proc.wait(5)
        return self.proc.returncode


@pytest.fixture(scope="module")
def engine(tmp_path_factory):
    e = Engine(tmp_path_factory.mktemp("engine") / "data")
    yield e
    e.stop()
    for s in (e.proc.stdout, e.proc.stderr):
        if s:
            s.close()
