"""Shared pytest setup (docs/SPEC.md §14). Owner: P00.

- `mac/` on sys.path so `import sift` works from the repo root; TZ fixed to Europe/Lisbon (vectors, §6.10.6).
- Fixtures: `shared` (parsed site/app/shared JSON), `db` (migrated in-memory index), `data_dir` (private temp
  data dir via SIFT_DATA_DIR), `fresh_root` (a root row in `db`), `server` (a headless engine subprocess).
- Markers: `slow` (deselect with -m "not slow").
- Names imported by test modules (Engine, MAC, NOW, ROOT) live in tests/py/engine_helper.py.
"""
from __future__ import annotations

import os
import sys
import time
from pathlib import Path

import pytest

_HERE = str(Path(__file__).resolve().parent)
if _HERE not in sys.path:
    sys.path.insert(0, _HERE)

# Test modules import these by name from `engine_helper` (never `from conftest import ...`: see engine_helper.py).
from engine_helper import MAC, NOW, ROOT, Engine  # noqa: E402,F401

if sys.platform == "win32":                         # CI sets the PC's time zone; what differs in the tests is in win_tests.py
    from win_tests import pytest_collection_modifyitems  # noqa: F401
else:
    os.environ["TZ"] = "Europe/Lisbon"
    time.tzset()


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


@pytest.fixture(scope="module")
def engine(tmp_path_factory):
    e = Engine(tmp_path_factory.mktemp("engine") / "data")
    yield e
    e.stop()
    for s in (e.proc.stdout, e.proc.stderr):
        if s:
            s.close()
