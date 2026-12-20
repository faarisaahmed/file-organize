"""The `hash` stage (§7.1): streaming SHA-256, quick_hash filled, 10 s/GB budget, changed files refused."""
from __future__ import annotations

import hashlib
import os
import threading
import time

from pl_helpers import write
from sift.stages.base import FileRow
from sift.stages.hash import STAGE


class Ctx:
    def __init__(self, deadline=None, cancel=False):
        self.settings = {}
        self.tmp_dir = "/tmp"
        self.deadline = deadline or time.time() + 60
        self._cancel = cancel
        self.log = None

    def model_path(self, id):
        return None

    def cancelled(self):
        return self._cancel


def row(p, **over):
    st = os.stat(p)
    d = {"id": 1, "root_id": 1, "rel_path": p.name, "path": str(p), "name": p.name, "folder": "",
         "name_key": p.name, "ext": p.suffix[1:], "kind": "other", "size": st.st_size, "mtime": st.st_mtime}
    d.update(over)
    return FileRow.from_row(d)


def test_hash_stage_contract(tmp_path):
    assert STAGE.name == "hash" and STAGE.lane == "io" and STAGE.isolated is False
    assert STAGE.applies(row(write(tmp_path / "a", b"x"))) is False
    assert STAGE.timeout(row(write(tmp_path / "b", b"x"))) >= 10
    big = row(write(tmp_path / "c", b"x"), size=5_000_000_000)
    assert STAGE.timeout(big) == 50


def test_hash_stage_runs(tmp_path):
    data = os.urandom(1_000_000)
    p = write(tmp_path / "data.bin", data)
    res = STAGE.run(row(p), Ctx(), None)
    res.validate() if hasattr(res, "validate") else None
    assert res.error is None
    assert res.files["content_hash"] == hashlib.sha256(data).hexdigest()
    assert len(res.files["quick_hash"]) == 32


def test_hash_stage_refuses_changed_or_cancelled(tmp_path):
    p = write(tmp_path / "data.bin", b"abc" * 1000)
    r = row(p, size=1)
    res = STAGE.run(r, Ctx(), None)
    assert res.error and res.error["code"].startswith("E_")
    res = STAGE.run(row(p), Ctx(cancel=True), None)
    assert res.error["code"] == "E_CANCELLED"
    res = STAGE.run(row(p), Ctx(deadline=time.time() - 1), None)
    assert res.error["code"] == "E_TIMEOUT" and res.error["retry"] is True
    assert threading.active_count() >= 1
