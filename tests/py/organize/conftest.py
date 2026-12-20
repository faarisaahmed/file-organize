"""P06 fixtures: `env` = an opened org_helpers.Env in a temp dir (closed afterwards); `cs_volume` = a mounted
case-sensitive APFS disk image (hdiutil; skipped where unavailable)."""
from __future__ import annotations

import os
import shutil
import subprocess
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


@pytest.fixture(scope="session")
def cs_volume(tmp_path_factory):
    if shutil.which("hdiutil") is None:
        pytest.skip("hdiutil not available")
    d = tmp_path_factory.mktemp("csvol")
    img, mnt = d / "cs.dmg", d / "mnt"
    mnt.mkdir()
    r = subprocess.run(["hdiutil", "create", "-fs", "Case-sensitive APFS", "-size", "64m", "-volname", "SiftCS",
                        str(img), "-quiet"], capture_output=True)
    if r.returncode != 0:
        pytest.skip("hdiutil create failed")
    r = subprocess.run(["hdiutil", "attach", "-nobrowse", "-mountpoint", str(mnt), str(img)], capture_output=True)
    if r.returncode != 0:
        pytest.skip("hdiutil attach failed")
    yield mnt
    subprocess.run(["hdiutil", "detach", str(mnt), "-force", "-quiet"], capture_output=True)
