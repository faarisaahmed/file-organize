"""Fixtures for the P02 pipeline tests (helpers live in pl_helpers.py)."""
from __future__ import annotations

import os
from pathlib import Path

import pytest

from pl_helpers import close_state, new_state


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
