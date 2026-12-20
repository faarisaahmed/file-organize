"""The `models` service and RPCs (sift.media.models, sift.rpc.models; docs/SPEC.md §6.2, §6.6, §6.10.5,
§14.1 P04): states, events, bundle, cancel/resume, remove, verification, SIFT_MODELS_CACHE, and
`scheduler.model_ready` called when a model becomes ready."""
from __future__ import annotations

import functools
import hashlib
import json
import os
import threading
import time
from pathlib import Path
from types import SimpleNamespace

import pytest

from sift.errors import SiftError
from sift.media import downloader as D
from sift.media.models import ModelsService, load_manifest

BODY = os.urandom(300_000)
SHA = hashlib.sha256(BODY).hexdigest()
URL = "https://huggingface.co/org/repo/resolve/0123/small.bin"
RULE = {"exact": ["huggingface.co"], "suffixes": [".hf.co"], "maxRedirects": 3, "https": True}


def manifest(extra=()):
    models = [{"id": "small", "label": "Small model", "purpose": "tests", "bundle": True, "host": "huggingface.co",
               "licence": "MIT", "files": [{"name": "small.bin", "url": URL, "bytes": len(BODY), "sha256": SHA}]}]
    models += list(extra)
    return {"schema": 1, "allowedHosts": RULE, "models": models}


class Sched:
    def __init__(self):
        self.ready = []

    def model_ready(self, id):
        self.ready.append(id)


class FakeDownload:
    """Stands in for downloader.download_file: writes the body (optionally slowly / wrongly)."""

    def __init__(self, body=BODY, chunk=50_000, delay=0.0, gate=None):
        self.body, self.chunk, self.delay, self.gate = body, chunk, delay, gate
        self.calls = []

    def __call__(self, url, final, *, expected_bytes, sha256, rule, on_progress=None, on_verify=None, cancelled=None,
                 **kw):
        self.calls.append((url, Path(final), rule))
        final = Path(final)
        final.parent.mkdir(parents=True, exist_ok=True)
        part = D.part_path(final)
        have = part.stat().st_size if part.exists() else 0
        with open(part, "ab") as fh:
            while have < len(self.body):
                if self.gate is not None:
                    self.gate.wait(5)
                if cancelled and cancelled():
                    raise SiftError("E_CANCELLED", "cancelled")
                piece = self.body[have:have + self.chunk]
                fh.write(piece)
                fh.flush()
                have += len(piece)
                if on_progress:
                    on_progress(have, expected_bytes)
                time.sleep(self.delay)
        if on_verify:
            on_verify()
        if have != expected_bytes or hashlib.sha256(part.read_bytes()).hexdigest() != sha256:
            part.unlink()
            raise SiftError("E_HASH_MISMATCH", "mismatch")
        os.replace(part, final)
        return final


def make(tmp_path, dl=None, sched=None, **kw):
    events = []
    state = SimpleNamespace(services={"scheduler": sched or Sched()}, bus=None)
    svc = ModelsService(state, manifest=kw.pop("man", None) or manifest(), models_root=tmp_path / "models",
                        cache_dir=kw.pop("cache_dir", ""), publish=lambda t, d: events.append((t, dict(d))),
                        download_file=dl or FakeDownload(), **kw)
    return svc, events, state


def states(events, id="small"):
    out = []
    for t, d in events:
        assert t == "models"
        if d["id"] == id and (not out or out[-1] != d["state"]):
            out.append(d["state"])
    return out


def test_real_manifest_is_well_formed():
    m = load_manifest()
    assert m["schema"] == 1 and m["allowedHosts"]["maxRedirects"] == 3 and m["allowedHosts"]["https"] is True
    wb = next(x for x in m["models"] if x["id"] == "whisper-base")
    f = wb["files"][0]
    assert wb["bundle"] is True and f["url"].startswith("https://huggingface.co/")
    assert "/resolve/" in f["url"] and "/main/" not in f["url"]        # pinned to a commit
    assert len(f["sha256"]) == 64 and f["bytes"] == 147951465
    D.check_url(f["url"], m["allowedHosts"], first=True)


def test_list_shape_absent(tmp_path):
    svc, _, _ = make(tmp_path)
    (st,) = svc.list()
    assert st == {"id": "small", "label": "Small model", "purpose": "tests", "bytes": len(BODY),
                  "downloadBytes": len(BODY), "host": "huggingface.co", "licence": "MIT", "bundle": True,
                  "state": "absent"}
    assert not svc.is_ready("small")
    with pytest.raises(SiftError) as ei:
        svc.path("small")
    assert ei.value.code == "E_NOT_FOUND"


def test_download_to_ready_notifies_scheduler(tmp_path):
    sched = Sched()
    svc, events, _ = make(tmp_path, FakeDownload(delay=0.01), sched=sched)
    svc.download(["small"])
    assert svc.wait_idle(10)
    assert states(events) == ["downloading", "verifying", "ready"]
    assert svc.is_ready("small")
    p = svc.path("small")
    assert p == tmp_path / "models" / "small" / "small.bin" and p.read_bytes() == BODY
    assert sched.ready == ["small"]
    last = [d for _, d in events][-1]
    assert last["state"] == "ready" and last["downloadBytes"] == 0
    rec = [d["received"] for _, d in events if d["state"] == "downloading" and "received" in d]
    assert rec == sorted(rec)
    svc.download(["small"])                               # already ready: nothing happens
    assert svc.wait_idle(5) and sched.ready == ["small"]


def test_progress_events_are_throttled(tmp_path):
    svc, events, _ = make(tmp_path, FakeDownload(chunk=1000, delay=0.002))  # 300 progress callbacks over ~0.6 s+
    svc.download(["small"])
    assert svc.wait_idle(20)
    n = sum(1 for _, d in events if d["state"] == "downloading")
    elapsed_q = max(1, len(BODY) // 1000) * 0.002 / 0.25
    assert n <= elapsed_q + 6                             # <= 4/s plus the state-change events


def test_bundle_expansion_and_bad_ids(tmp_path):
    extra = {"id": "other", "label": "Other", "purpose": "x", "bundle": False, "host": "huggingface.co", "licence": "",
             "files": [{"name": "o.bin", "url": URL, "bytes": len(BODY), "sha256": SHA}]}
    svc, _, _ = make(tmp_path, man=manifest([extra]))
    assert svc.resolve_ids(["bundle"]) == ["small"]
    assert svc.resolve_ids(["other", "bundle", "small"]) == ["other", "small"]
    for bad in ([], "small", [1], ["nope"], None):
        with pytest.raises(SiftError) as ei:
            svc.resolve_ids(bad)
        assert ei.value.code == "E_BAD_REQUEST"


def test_hash_mismatch_fails(tmp_path):
    bad = bytearray(BODY)
    bad[7] ^= 1
    svc, events, state = make(tmp_path, FakeDownload(body=bytes(bad)))
    svc.download(["small"])
    assert svc.wait_idle(10)
    (st,) = svc.list()
    assert st["state"] == "failed" and st["error"] == "E_HASH_MISMATCH"
    assert state.services["scheduler"].ready == []
    assert not (tmp_path / "models" / "small" / "small.bin").exists()
    svc.download(["small"])                               # failed -> may retry
    assert svc.wait_idle(10)


def test_cancel_then_resume(tmp_path):
    gate = threading.Event()
    dl = FakeDownload(chunk=10_000, delay=0.005, gate=gate)
    svc, events, state = make(tmp_path, dl)
    svc.download(["small"])
    gate.set()
    deadline = time.time() + 5
    part = D.part_path(tmp_path / "models" / "small" / "small.bin")
    while time.time() < deadline and (not part.exists() or part.stat().st_size < 50_000):
        time.sleep(0.005)
    svc.cancel("small")
    assert svc.wait_idle(5)
    (st,) = svc.list()
    assert st["state"] == "absent"
    kept = part.stat().st_size
    assert 0 < kept < len(BODY)
    assert st["downloadBytes"] == len(BODY) - kept        # the partial file counts as received
    svc.download(["small"])
    assert svc.wait_idle(10)
    assert svc.is_ready("small") and svc.path("small").read_bytes() == BODY
    assert state.services["scheduler"].ready == ["small"]


def test_remove_deletes_own_files(tmp_path):
    svc, events, _ = make(tmp_path)
    svc.download(["bundle"])
    assert svc.wait_idle(10) and svc.is_ready("small")
    d = tmp_path / "models" / "small"
    assert (d / ".verified").exists()
    svc.remove("small")
    assert not d.exists()
    assert svc.list()[0]["state"] == "absent" and states(events)[-1] == "absent"
    with pytest.raises(SiftError):
        svc.remove("nope")


def test_installed_at_startup_and_verification(tmp_path):
    d = tmp_path / "models" / "small"
    d.mkdir(parents=True)
    (d / "small.bin").write_bytes(BODY)
    svc, events, _ = make(tmp_path)
    assert svc.is_ready("small")
    svc.start()
    assert svc.wait_idle(10)
    assert svc.is_ready("small")
    marker = json.loads((d / ".verified").read_text())
    assert marker["small.bin"]["sha256"] == SHA
    # same size, different content: caught by the startup verification (marker no longer matches mtime/ino)
    (d / "small.bin").unlink()
    bad = bytearray(BODY)
    bad[0] ^= 1
    (d / "small.bin").write_bytes(bytes(bad))
    svc2, events2, _ = make(tmp_path)
    assert svc2.is_ready("small")
    svc2.start()
    assert svc2.wait_idle(10)
    (st,) = svc2.list()
    assert st["state"] == "failed" and st["error"] == "E_HASH_MISMATCH"
    assert not (d / "small.bin").exists()


def test_models_cache_is_used_and_survives_remove(tmp_path):
    cache = tmp_path / "cache"
    (cache / "small").mkdir(parents=True)
    (cache / "small" / "small.bin").write_bytes(BODY)
    dl = FakeDownload()
    svc, _, _ = make(tmp_path, dl, cache_dir=str(cache))
    assert svc.is_ready("small")
    assert svc.path("small") == cache / "small" / "small.bin"
    svc.download(["small"])
    assert svc.wait_idle(5) and dl.calls == []
    svc.remove("small")
    assert svc.is_ready("small") and (cache / "small" / "small.bin").exists()


def test_real_downloader_end_to_end_through_the_service(tmp_path):
    """The service with the real downloader on a fake connection: redirect to an hf.co CDN host, then ready."""
    from test_downloader import FakeNet, redirect, serve
    fn = FakeNet({("https", "huggingface.co", "/org/repo/resolve/0123/small.bin"): redirect("https://cas.xet.hf.co/b"),
                  ("https", "cas.xet.hf.co", "/b"): serve(BODY)})
    sched = Sched()
    svc, events, _ = make(tmp_path, functools.partial(D.download_file, connect=fn.connect), sched=sched)
    svc.download(["small"])
    assert svc.wait_idle(10)
    assert svc.is_ready("small") and sched.ready == ["small"]
    assert [r[1] for r in fn.requests] == ["huggingface.co", "cas.xet.hf.co"]


def test_stop_cancels_running_download(tmp_path):
    svc, events, _ = make(tmp_path, FakeDownload(chunk=1000, delay=0.01))
    svc.download(["small"])
    time.sleep(0.1)
    svc.stop()
    assert not svc.is_ready("small")
    assert svc.list()[0]["state"] in ("absent", "downloading")


def test_events_go_to_the_bus_when_no_publish_fn(tmp_path):
    got = []
    state = SimpleNamespace(services={}, bus=SimpleNamespace(publish=lambda t, d: got.append((t, d))))
    svc = ModelsService(state, manifest=manifest(), models_root=tmp_path / "m", cache_dir="",
                        download_file=FakeDownload())
    svc.download(["small"])
    assert svc.wait_idle(10)
    assert got and got[-1][0] == "models" and got[-1][1]["state"] == "ready"


# ------------------------------------------------------------------------------------------------- RPC
def test_rpc_methods_through_dispatch(tmp_path):
    from sift.server import dispatch
    svc, events, state = make(tmp_path)
    state.services["models"] = svc
    handlers = dispatch.discover()
    for m in ("listModels", "downloadModels", "cancelDownload", "removeModel"):
        assert m in handlers
    assert dispatch.call(state, "listModels", [], handlers)[0]["state"] == "absent"
    assert dispatch.call(state, "downloadModels", [["bundle"]], handlers) is None
    assert svc.wait_idle(10)
    assert dispatch.call(state, "listModels", [], handlers)[0]["state"] == "ready"
    assert dispatch.call(state, "cancelDownload", ["small"], handlers) is None
    assert dispatch.call(state, "removeModel", ["small"], handlers) is None
    assert dispatch.call(state, "listModels", [], handlers)[0]["state"] == "absent"
    for method, args, code in (("downloadModels", [["nope"]], "E_BAD_REQUEST"), ("downloadModels", [], "E_BAD_REQUEST"),
                               ("cancelDownload", [5], "E_BAD_REQUEST"), ("removeModel", ["nope"], "E_NOT_FOUND")):
        with pytest.raises(SiftError) as ei:
            dispatch.call(state, method, args, handlers)
        assert ei.value.code == code
    state.services.pop("models")
    with pytest.raises(SiftError) as ei:
        dispatch.call(state, "listModels", [], handlers)
    assert ei.value.code == "E_INTERNAL"


def test_register_installs_the_service(tmp_path, monkeypatch):
    import sift.media as media
    from sift.stages import video
    monkeypatch.setenv("SIFT_MODELS_CACHE", "")
    settings = SimpleNamespace(get=lambda k, d=None: False if k == "reading.videoTextAuto" else d)
    state = SimpleNamespace(services={}, bus=None, settings=settings)
    try:
        media.register(state)
        assert isinstance(state.services["models"], ModelsService)
        assert video.video_text_auto() is False
    finally:
        video.set_settings_source(None)
    assert video.video_text_auto() is True
