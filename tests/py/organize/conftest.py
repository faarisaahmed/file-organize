"""P06 fixtures: `env` = an opened org_helpers.Env in a temp dir (closed afterwards)."""
from __future__ import annotations

import os
import sys

import pytest

sys.path.insert(0, os.path.dirname(__file__))

from org_helpers import Env  # noqa: E402


@pytest.fixture
def env(tmp_path, monkeypatch):
    monkeypatch.delenv("SIFT_FAULT", raising=False)
    e = Env(tmp_path).open()
    yield e
    e.close()
