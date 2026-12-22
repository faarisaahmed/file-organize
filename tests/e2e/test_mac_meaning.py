"""Mac end-to-end, meaning search (docs/V2-PLAN.md §8, W3-MAC): a paraphrase finds the file through the real app.

The real engine runs headless in a temporary data folder and is driven through its HTTP API, like test_mac_e2e.py. The
meaning helper (potion-base-8M, 30 MB) is installed through the app's own opt-in download, from the pinned URL or from
SIFT_MODELS_CACHE (then the first part, before the click, still runs without it: a cached model is ready at once). Nothing is
fetched before the click, and no host outside the pinned rule is ever contacted.
Skipped when the model can't be installed (no network and no cache); with SIFT_REQUIRE_MODELS=1 (CI) that is a failure.
SIFT_KEEP_MODEL=<folder>: leaves a copy of the installed, verified model there for the next step of the CI job.

Run: .venv/bin/python -m pytest tests/e2e/test_mac_meaning.py -q
"""
from __future__ import annotations

import json
import os
import shutil
import sys
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "py"))
from e2e_mac_helper import ROOT, MacApp, journal_net_log  # noqa: E402

pytestmark = pytest.mark.skipif(sys.platform != "darwin", reason="Mac engine")

MODEL_ID = "potion-base-8M"
REQUIRED = os.environ.get("SIFT_REQUIRE_MODELS") == "1"
FILES = {
    "scan0031.txt": "Residential tenancy agreement between the landlord and the tenant. The tenant pays the monthly rent for "
                    "the flat on the first of each month and returns the keys at the end of the term.",
    "scan0032.txt": "Layer the pasta sheets with tomato sauce and cheese, then bake in the oven for forty minutes.",
    "scan0033.txt": "The orchestra rehearses the second symphony on Thursday evening in the town hall.",
    "scan0034.txt": "Change the engine oil and rotate the tyres every ten thousand kilometres.",
}
# (query, the file it must find): no word of the query is in the file
PARAPHRASES = [("apartment lease contract", "scan0031.txt"), ("lasagna recipe", "scan0032.txt")]


@pytest.fixture(scope="module")
def run(tmp_path_factory):
    base = tmp_path_factory.mktemp("mac-meaning")
    lib = base / "Library"
    lib.mkdir()
    for name, text in FILES.items():
        (lib / name).write_text(text + "\n", encoding="utf-8")
    cache = os.environ.get("SIFT_MODELS_CACHE") or None
    app = MacApp(base / "data", env={"SIFT_MODELS_CACHE": None})
    try:
        app.add_root(lib)
        app.wait_idle(timeout=120)
        out = {"data": base / "data"}
        out["before"] = {q: [h["name"] for h in app.search(q)["hits"]] for q, _ in PARAPHRASES}
        out["capsBefore"] = app.rpc("engineInfo")["capabilities"]
        out["netBefore"] = journal_net_log(base / "data")
        if cache:
            app.stop()
            app = MacApp(base / "data", env={"SIFT_MODELS_CACHE": cache})
        out["app"] = app
        for _ in range(3 if REQUIRED else 1):              # a dropped connection is not what this tests
            models = app.download_models([MODEL_ID])
            if next(m for m in models if m["id"] == MODEL_ID)["state"] == "ready":
                break
        out["model"] = next(m for m in models if m["id"] == MODEL_ID)
        out["status"] = app.wait_idle(timeout=300)
        keep, installed = os.environ.get("SIFT_KEEP_MODEL"), base / "data" / "models" / MODEL_ID
        if keep and out["model"]["state"] == "ready" and installed.is_dir():
            shutil.copytree(installed, keep, dirs_exist_ok=True)
        yield out
    finally:
        app.stop()


def _ready(run):
    # no network is a reason to skip; a URL that Sift's own host rule refuses is a broken manifest
    assert all(row["allowed"] for row in journal_net_log(run["data"])), journal_net_log(run["data"])
    if run["model"]["state"] != "ready":
        assert not REQUIRED, f"meaning model not installed: {run['model'].get('error')}"
        pytest.skip(f"meaning model not installed: {run['model'].get('error')}")


def test_nothing_is_downloaded_before_the_click(run):
    assert run["netBefore"] == []
    assert run["capsBefore"]["semanticSearch"] is False
    assert all(names == [] for names in run["before"].values()), run["before"]      # the words are not in the files


@pytest.mark.parametrize("query,name", PARAPHRASES)
def test_a_paraphrase_finds_the_file(run, query, name):
    _ready(run)
    hits = run["app"].search(query)["hits"]
    assert hits and hits[0]["name"] == name, [(h["name"], h["reason"]) for h in hits]
    assert hits[0]["reason"]["kind"] == "meaning", hits[0]["reason"]


def test_capability_and_network_policy(run):
    _ready(run)
    caps = run["app"].rpc("engineInfo")["capabilities"]
    assert caps["semanticSearch"] is True and caps["imageSearch"] is False
    assert not run["status"]["queue"]["blockedByReason"].get(f"needs_model:{MODEL_ID}")
    spec = json.loads((ROOT / "site" / "app" / "shared" / "models-mac.json").read_text())
    rule = next(m for m in spec["models"] if m["id"] == MODEL_ID).get("allowedHosts") or spec["allowedHosts"]
    log = journal_net_log(run["data"])
    assert log or os.environ.get("SIFT_MODELS_CACHE")
    for row in log:
        assert row["allowed"] and (row["host"] in rule["exact"] or any(row["host"].endswith(s) for s in rule["suffixes"])), row
