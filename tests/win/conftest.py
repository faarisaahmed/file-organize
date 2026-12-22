"""Tests that need real Windows (docs/WINDOWS-APP.md §6). Run by .github/workflows/windows-app.yml."""
from __future__ import annotations

import sys
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[2]
for p in (ROOT / "mac", ROOT / "tests" / "py"):
    if str(p) not in sys.path:
        sys.path.insert(0, str(p))
collect_ignore_glob = [] if sys.platform == "win32" else ["test_*.py"]


@pytest.fixture
def data_dir(tmp_path, monkeypatch):
    d = tmp_path / "sift-data"
    monkeypatch.setenv("SIFT_DATA_DIR", str(d))
    return d
