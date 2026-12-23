"""P04 test helpers (docs/SPEC.md §14.1 P04).

- A private SIFT_DATA_DIR for the whole session (ffmpeg stderr files, models dir).
- `fixtures_tree`: the shared fixture tree from tools/make_fixtures.py, built once per session in a temp dir.
- `whisper_model`: path of ggml-base.bin from $SIFT_MODELS_CACHE (`<id>/<name>` or `<name>`) or
  tests/_generated/models/whisper-base/ (gitignored); tests that need it are skipped when it is absent.
  Fetch it once with:  .venv/bin/python -m pytest tests/py/media/test_downloader.py -m live
- Marker `live`: real network (the pinned HF download); skipped unless selected with `-m live`, `--live` or SIFT_LIVE=1.
- `FakeCtx`: a StageContext (§6.7) for running stages in-process.
"""
from __future__ import annotations

import json
import os
import shutil
import sys
import time
from pathlib import Path

import pytest

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[2]
for p in (str(ROOT / "tools"), str(ROOT / "mac")):
    if p not in sys.path:
        sys.path.insert(0, p)

MODEL_ID = "whisper-base"
MODEL_NAME = "ggml-base.bin"
MODEL_BYTES = 147951465
GENERATED_MODELS = ROOT / "tests" / "_generated" / "models"


def pytest_addoption(parser):
    try:
        parser.addoption("--live", action="store_true", default=False, help="run tests that use the network (P04)")
    except ValueError:
        pass


def pytest_configure(config):
    config.addinivalue_line("markers", "live: uses the real network (pinned model download); opt-in with --live")
    # Test modules elsewhere do `from conftest import ...` meaning tests/py/conftest.py; importing this conftest
    # (rootdir "prepend" mode, no __init__.py) replaced sys.modules["conftest"]. Point it back at the root one.
    root = (ROOT / "tests" / "py" / "conftest.py").resolve()
    for plugin in config.pluginmanager.get_plugins():
        f = getattr(plugin, "__file__", None)
        if f and Path(f).resolve() == root:
            sys.modules["conftest"] = plugin
            break


def pytest_collection_modifyitems(config, items):
    live = os.environ.get("SIFT_LIVE") == "1" or "live" in str(config.getoption("-m", "") or "").replace("not live", "")
    try:
        live = live or bool(config.getoption("--live"))
    except ValueError:
        pass
    if live:
        return
    skip = pytest.mark.skip(reason="network test: run with --live (or SIFT_LIVE=1)")
    for item in items:
        if "live" in item.keywords:
            item.add_marker(skip)


@pytest.fixture(scope="session", autouse=True)
def _media_data_dir(tmp_path_factory):
    old = os.environ.get("SIFT_DATA_DIR")
    if not old:
        os.environ["SIFT_DATA_DIR"] = str(tmp_path_factory.mktemp("sift-media-data"))
    yield
    if not old:
        os.environ.pop("SIFT_DATA_DIR", None)


@pytest.fixture(scope="session")
def fixtures_tree(tmp_path_factory):
    import make_fixtures
    if sys.platform == "win32":                    # made on a Mac (its voices and fonts), downloaded by the workflow
        out = make_fixtures.ROOT / "tests" / "_generated" / "fixtures"
        return out, json.loads((out / "manifest.json").read_text("utf-8"))
    if shutil.which("ffmpeg") is None and not os.path.exists("/opt/homebrew/bin/ffmpeg"):
        pytest.skip("ffmpeg is needed to build the media fixtures")
    out = tmp_path_factory.mktemp("media-fixtures") / "fx"
    manifest = make_fixtures.Builder(out, True, 1).build()       # speech=True: `say` fixtures
    return out, manifest


def find_whisper_model() -> Path | None:
    cands = []
    cache = os.environ.get("SIFT_MODELS_CACHE")
    if cache:
        cands += [Path(cache) / MODEL_ID / MODEL_NAME, Path(cache) / MODEL_NAME]
    cands.append(GENERATED_MODELS / MODEL_ID / MODEL_NAME)
    for c in cands:
        try:
            if c.is_file() and c.stat().st_size == MODEL_BYTES:
                return c
        except OSError:
            pass
    return None


@pytest.fixture(scope="session")
def whisper_model():
    p = find_whisper_model()
    if p is None:
        pytest.skip("whisper-base model not present (SIFT_MODELS_CACHE or tests/_generated/models)")
    return str(p)


@pytest.fixture
def needs_ffmpeg():
    from sift import ffmpeg
    if ffmpeg.find(refresh=True) is None:
        pytest.skip("ffmpeg not installed")


class FakeCtx:
    """StageContext (§6.7) for in-process stage runs."""

    def __init__(self, settings=None, models=None, budget: float = 300.0, cancel_after: float | None = None):
        self.settings = dict(settings or {"reading.ocrLanguages": ["en-US"], "reading.videoTextAuto": True})
        self.tmp_dir = str(Path(os.environ.get("SIFT_DATA_DIR", "/tmp")) / "tmp")
        self.deadline = time.time() + budget
        self._models = dict(models or {})
        self._cancel_at = None if cancel_after is None else time.time() + cancel_after
        self.log = None

    def model_path(self, id):
        return self._models.get(id)

    def cancelled(self):
        return self._cancel_at is not None and time.time() >= self._cancel_at


@pytest.fixture
def fake_ctx():
    return FakeCtx


def file_row(path: str, kind: str, ext: str | None = None, **kw):
    from sift.stages.base import FileRow
    p = str(path)
    name = os.path.basename(p)
    e = ext if ext is not None else (name.rsplit(".", 1)[-1].lower() if "." in name else "")
    return FileRow(id=kw.pop("id", 1), root_id=1, rel_path=name, path=p, folder="", name=name, name_key=name.lower(),
                   ext=e, kind=kind, abspath=p, **kw)


@pytest.fixture
def row():
    return file_row
