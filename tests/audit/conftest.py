"""pytest setup for tests/audit (docs/SPEC.md §12, §14.6). Owner: P15.

Puts tests/py on sys.path and imports its engine_helper (which puts mac/ on sys.path), so `import sift` works for
`pytest tests/audit` alone and for `pytest tests/py tests/audit`. Never `from conftest import ...` (see
tests/py/engine_helper.py: two conftest modules would shadow each other).
"""
from __future__ import annotations

import sys
from pathlib import Path

_PY = str(Path(__file__).resolve().parent.parent / "py")
if _PY not in sys.path:
    sys.path.insert(0, _PY)

import engine_helper  # noqa: E402,F401  (side effect: mac/ on sys.path)


def pytest_configure(config):
    config.addinivalue_line("markers", "slow: slow test (deselect with -m 'not slow')")
