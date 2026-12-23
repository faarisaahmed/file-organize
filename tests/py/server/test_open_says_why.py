"""Open: when the system opens nothing, the page gets an error with a sentence (views/preview/_common.js shows it), not an "ok"."""
from __future__ import annotations

import pytest

from sift.errors import SiftError
from sift.rpc import files


class Native:
    def __init__(self, ok):
        self.ok = ok

    def is_launch_risky(self, path, kind):
        return False

    def open_default(self, path, kind):
        return self.ok


def test_open_that_does_nothing_is_an_error(monkeypatch):
    monkeypatch.setattr(files, "_local_path", lambda ctx, i: ("/x/a.pdf", {"kind": "pdf"}))
    monkeypatch.setattr(files, "_native", lambda: Native(False))
    with pytest.raises(SiftError, match="did not open"):
        files.open_(None, 1)
    monkeypatch.setattr(files, "_native", lambda: Native(True))
    assert files.open_(None, 1) == {"opened": True, "revealed": False}
