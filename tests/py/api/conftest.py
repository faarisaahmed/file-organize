"""Fixtures for the P05 Mac API tests (docs/SPEC.md §14.1 P05, §15): a real index database file filled from
tests/vectors/corpus.json and through the repo helpers (not by the pipeline), the real Writer, ReaderPool, journal
and Settings, `sift.search.register(state)`, and an in-process app behind the Guard."""
from __future__ import annotations

import json
import sys
from pathlib import Path

import pytest

HERE = Path(__file__).resolve().parent
if str(HERE) not in sys.path:
    sys.path.insert(0, str(HERE))

from api_helpers import ApiState, Client, NOW, make_state  # noqa: E402


@pytest.fixture
def api(data_dir, monkeypatch, tmp_path) -> ApiState:
    monkeypatch.setenv("SIFT_DOWNLOADS_DIR", str(tmp_path / "Downloads"))
    st = make_state(corpus=True)
    yield st
    st.close()


@pytest.fixture
def empty_api(data_dir, monkeypatch, tmp_path) -> ApiState:
    monkeypatch.setenv("SIFT_DOWNLOADS_DIR", str(tmp_path / "Downloads"))
    st = make_state(corpus=False)
    yield st
    st.close()


@pytest.fixture
def client(api):
    c = Client(api.state)
    yield c
    c.close()
