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
        self.unavailable = []

    def model_ready(self, id):
        self.ready.append(id)

    def model_unavailable(self, id):
        self.unavailable.append(id)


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
                  "auto": False, "role": "primary", "state": "absent"}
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
    t0 = time.monotonic()
    svc.download(["small"])
    assert svc.wait_idle(20)
    elapsed = time.monotonic() - t0                       # real time: sleep(0.002) takes longer on a loaded machine
    n = sum(1 for _, d in events if d["state"] == "downloading")
    assert n < max(1, len(BODY) // 1000) / 4              # far fewer events than progress callbacks
    assert n <= elapsed / 0.25 + 6                        # <= 4/s plus the state-change events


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
    sched = Sched()
    svc, events, _ = make(tmp_path, sched=sched)
    # right size but never hash-checked: 'verifying', NOT ready (speech tasks stay blocked) until start() checked it
    assert not svc.is_ready("small") and svc.list()[0]["state"] == "verifying"
    with pytest.raises(SiftError):
        svc.path("small")
    svc.start()
    assert svc.wait_idle(10)
    assert svc.is_ready("small") and sched.ready == ["small"] and sched.unavailable == []
    marker = json.loads((d / ".verified").read_text())
    assert marker["small.bin"]["sha256"] == SHA
    # the next launch: the marker still vouches for the unchanged file -> ready at once, no re-hash
    svc1, _, _ = make(tmp_path)
    assert svc1.is_ready("small")
    # same size, different content: caught by the startup verification (marker no longer matches mtime/ino)
    (d / "small.bin").unlink()
    bad = bytearray(BODY)
    bad[0] ^= 1
    (d / "small.bin").write_bytes(bytes(bad))
    sched2 = Sched()
    svc2, events2, _ = make(tmp_path, sched=sched2)
    assert not svc2.is_ready("small") and svc2.list()[0]["state"] == "verifying"
    svc2.start()
    assert svc2.wait_idle(10)
    (st,) = svc2.list()
    assert st["state"] == "failed" and st["error"] == "E_HASH_MISMATCH"
    assert not (d / "small.bin").exists()
    assert sched2.ready == [] and sched2.unavailable == ["small"]     # its tasks are re-blocked
    assert states(events2) == ["failed"]                               # never 'ready' on the way


def test_not_ready_while_the_hash_check_runs(tmp_path, monkeypatch):
    """A right-size model never unblocks speech tasks before its SHA-256 check finished."""
    d = tmp_path / "models" / "small"
    d.mkdir(parents=True)
    (d / "small.bin").write_bytes(BODY)
    gate, entered = threading.Event(), threading.Event()
    real = D.sha256_file

    def slow(p, cancelled=None):
        entered.set()
        gate.wait(5)
        return real(p, cancelled)
    monkeypatch.setattr(D, "sha256_file", slow)
    sched = Sched()
    svc, _, _ = make(tmp_path, sched=sched)
    svc.start()
    assert entered.wait(5)
    assert not svc.is_ready("small") and svc.list()[0]["state"] == "verifying" and sched.ready == []
    svc.cancel("small")                                   # the hash check is not a download: nothing to cancel
    svc.download(["small"])                               # nor is there anything to download meanwhile
    gate.set()
    assert svc.wait_idle(10)
    assert svc.is_ready("small") and sched.ready == ["small"]


def test_models_cache_is_used_and_survives_remove(tmp_path):
    cache = tmp_path / "cache"
    (cache / "small").mkdir(parents=True)
    (cache / "small" / "small.bin").write_bytes(BODY)
    dl = FakeDownload()
    svc, _, _ = make(tmp_path, dl, cache_dir=str(cache))
    assert not svc.is_ready("small")                      # hash-checked first
    svc.start()
    assert svc.wait_idle(10)
    assert svc.is_ready("small")
    assert svc.path("small") == cache / "small" / "small.bin"
    svc.download(["small"])
    assert svc.wait_idle(5) and dl.calls == []
    svc2, _, _ = make(tmp_path, FakeDownload(), cache_dir=str(cache))
    assert svc2.is_ready("small")                         # the marker covers the cache copy on the next launch
    svc.remove("small")
    assert svc.is_ready("small") and (cache / "small" / "small.bin").exists()


def _bad_cache(tmp_path):
    cache = tmp_path / "cache"
    (cache / "small").mkdir(parents=True)
    bad = bytearray(BODY)
    bad[123] ^= 0xFF
    (cache / "small" / "small.bin").write_bytes(bytes(bad))       # right size, wrong SHA-256
    return cache


def test_wrong_hash_cache_copy_is_never_marked_ready(tmp_path):
    cache = _bad_cache(tmp_path)
    dl = FakeDownload()
    sched = Sched()
    svc, events, _ = make(tmp_path, dl, sched=sched, cache_dir=str(cache))
    svc.start()
    assert svc.wait_idle(10)
    (st,) = svc.list()
    assert st["state"] == "failed" and st["error"] == "E_HASH_MISMATCH" and not svc.is_ready("small")
    assert (cache / "small" / "small.bin").exists()       # read-only cache: left alone, but never used again
    assert sched.unavailable == ["small"]
    assert st["downloadBytes"] == len(BODY)               # the bad copy does not count as installed
    svc.download(["small"])                               # the user's click: really downloads now
    assert svc.wait_idle(10)
    assert len(dl.calls) == 1 and dl.calls[0][1] == tmp_path / "models" / "small" / "small.bin"
    assert svc.is_ready("small") and sched.ready == ["small"]
    assert svc.path("small") == tmp_path / "models" / "small" / "small.bin"
    assert svc.path("small").read_bytes() == BODY
    assert states(events)[-1] == "ready" and "ready" not in states(events)[:-1]


def test_wrong_hash_cache_copy_clicked_before_start(tmp_path):
    """Download click with an unchecked cache copy (no startup check yet): hashed, rejected, downloaded."""
    cache = _bad_cache(tmp_path)
    dl = FakeDownload()
    svc, events, _ = make(tmp_path, dl, cache_dir=str(cache))
    with svc._lock:                                     # as if the startup check had not been scheduled
        e = svc._entries["small"]
        e.pending_verify, e.state = False, "absent"
    svc.download(["small"])
    assert svc.wait_idle(10)
    assert len(dl.calls) == 1 and svc.is_ready("small")
    assert svc.path("small") == tmp_path / "models" / "small" / "small.bin"


def test_bad_download_after_bad_cache_copy_stays_failed(tmp_path):
    cache = _bad_cache(tmp_path)
    bad = bytearray(BODY)
    bad[9] ^= 1
    dl = FakeDownload(body=bytes(bad))
    svc, _, _ = make(tmp_path, dl, cache_dir=str(cache))
    svc.start()
    assert svc.wait_idle(10)
    svc.download(["small"])
    assert svc.wait_idle(10)
    (st,) = svc.list()
    assert len(dl.calls) == 1 and st["state"] == "failed" and st["error"] == "E_HASH_MISMATCH"
    assert not svc.is_ready("small")


def test_failed_verification_reblocks_queued_speech_tasks(tmp_path):
    """Without scheduler.model_unavailable the service applies the scheduler's own start rule
    (apply.reblock_missing): queued needs_model rows -> blocked; running rows are left alone."""
    import sqlite3
    from sift.pipeline import apply as A
    from sift.stages.speech import STAGE as SPEECH

    conn = sqlite3.connect(":memory:", check_same_thread=False)
    conn.execute("CREATE TABLE tasks (file_id INTEGER, stage TEXT, state INTEGER, error TEXT, updated_at REAL)")
    conn.executemany("INSERT INTO tasks VALUES (?, ?, ?, NULL, 0)", [(1, "speech", 0), (2, "speech", 0), (3, "speech", 1)])

    class Writer:
        def run(self, fn, urgent=False, timeout=120.0):
            return fn(conn)

    d = tmp_path / "models" / "small"
    d.mkdir(parents=True)
    bad = bytearray(BODY)
    bad[0] ^= 1
    (d / "small.bin").write_bytes(bytes(bad))
    sched = SimpleNamespace(state=SimpleNamespace(writer=Writer()), woke=[])
    sched.wake = lambda: sched.woke.append(1)
    svc, _, state = make(tmp_path, sched=sched)
    stage = SimpleNamespace(needs_model="small", needs_ffmpeg=False)
    sched.env = A.Env(stages={"speech": stage}, model_ready=svc.is_ready, ffmpeg_ok=lambda: True)
    svc.start()
    assert svc.wait_idle(10)
    rows = conn.execute("SELECT file_id, state, error FROM tasks ORDER BY file_id").fetchall()
    assert rows == [(1, 5, "needs_model:small"), (2, 5, "needs_model:small"), (3, 1, None)]
    assert sched.woke
    assert SPEECH.needs_model == "whisper-base"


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


def test_remove_tells_the_scheduler_the_model_is_unavailable(tmp_path):
    """removeModel must re-block the model's queued tasks (needs_model:<id>), not leave them claimable so they
    fail with E_IO; a model that stays usable (verified cache copy) is not reported."""
    sched = Sched()
    svc, _, _ = make(tmp_path, sched=sched)
    svc.download(["small"])
    assert svc.wait_idle(10) and svc.is_ready("small")
    svc.remove("small")
    assert not svc.is_ready("small")
    assert sched.unavailable == ["small"]
