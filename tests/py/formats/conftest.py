"""P03 test fixtures: the sample corpus (formats_samples.py) and the shared fixture tree (tools/make_fixtures.py),
each built once per session in a temp dir; a private SIFT_DATA_DIR for render/ffmpeg temp files."""
from __future__ import annotations

import json
import os
import sys
from pathlib import Path

import pytest

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[2]
for p in (str(HERE), str(ROOT / "tools")):
    if p not in sys.path:
        sys.path.insert(0, p)


@pytest.fixture(scope="session", autouse=True)
def _formats_data_dir(tmp_path_factory):
    old = os.environ.get("SIFT_DATA_DIR")
    if not old:
        os.environ["SIFT_DATA_DIR"] = str(tmp_path_factory.mktemp("sift-data"))
    yield
    if not old:
        os.environ.pop("SIFT_DATA_DIR", None)


@pytest.fixture(scope="session")
def corpus(tmp_path_factory):
    import formats_samples
    out = tmp_path_factory.mktemp("samples")
    return out, formats_samples.build(out)


@pytest.fixture(scope="session")
def fixtures_tree(tmp_path_factory):
    import make_fixtures
    if sys.platform == "win32":                    # made on a Mac (its voices and fonts), downloaded by the workflow
        out = make_fixtures.ROOT / "tests" / "_generated" / "fixtures"
        return out, json.loads((out / "manifest.json").read_text("utf-8"))
    out = tmp_path_factory.mktemp("fixtures") / "fx"
    manifest = make_fixtures.Builder(out, False, 1).build()
    return out, manifest
