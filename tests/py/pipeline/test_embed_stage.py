"""Meaning search on the Mac (docs/V2-PLAN.md §7.3, §7.4, §8; W3-MAC): the embed stage, its queue rules, the vector matrix,
the fused search, the model service around it, and the same vectors as the browser engine.

Most tests use a small made-up model (a few hundred words over a few topics, the file format of potion-base-8M), so they
need no download. The tests of the pinned model itself run when its three files are in $SIFT_MODELS_CACHE (the folder
layout of the app or a flat folder) or in $SIFT_TEST_POTION, and are skipped otherwise; with SIFT_REQUIRE_MODELS=1 (the
mac-e2e job of CI, after the app has downloaded the model) a missing model is a failure.

Every test runs with SIFT_DATA_DIR in a temporary folder (autouse fixture `private_data`), never on the user's own index."""
from __future__ import annotations

import base64
import hashlib
import json
import os
import random
import shutil
import struct
import subprocess
import sys
import threading
import time
from pathlib import Path
from types import SimpleNamespace

import pytest

from engine_helper import NOW, ROOT

sys.path.insert(0, str(ROOT / "tests" / "py" / "api"))
from api_helpers import add_file, add_root, make_state  # noqa: E402

from sift import capabilities, paths  # noqa: E402
from sift.core import embed as E  # noqa: E402
from sift.db import repo  # noqa: E402
from sift.media.models import ModelsService, load_manifest  # noqa: E402
from sift.pipeline import apply as A  # noqa: E402
from sift.search import service as S  # noqa: E402
from sift.stages import embed as ST  # noqa: E402
from sift.stages.base import FileRow, Stage, StageResult  # noqa: E402

np = pytest.importorskip("numpy")
M = ST.EMBEDDING_MODEL

TOPICS = {
    "home": "lease apartment flat tenancy landlord rent tenant agreement housing contract",
    "food": "lasagne pasta oven cheese recipe baking dinner tomato sauce dish",
    "trip": "flight boarding airport luggage passport hotel holiday travel ferry harbour",
    "money": "invoice payment tax bank receipt quarterly budget salary refund bill",
}
FILLER = "the of my for a and in with to on is notes about plan first second page"


@pytest.fixture(autouse=True)
def private_data(data_dir):
    assert paths.data_dir() == data_dir
    return data_dir


# ---------------------------------------------------------------------------------------------------- a small model
@pytest.fixture(scope="session")
def tiny_model(tmp_path_factory):
    """vocab.txt + model.safetensors: every word of a topic points mostly the topic's way."""
    d = tmp_path_factory.mktemp("tiny-potion")
    rnd = random.Random(7)
    unit = lambda: [rnd.gauss(0, 1) for _ in range(E.DIMS)]  # noqa: E731
    words, rows = list(E.SPECIALS), [[0.0] * E.DIMS] * len(E.SPECIALS)
    for text in TOPICS.values():
        base = unit()
        for w in text.split():
            words.append(w)
            rows.append([b + 0.45 * n for b, n in zip(base, unit())])
    for w in [*FILLER.split(), *"abcdefghijklmnopqrstuvwxyz", *(f"##{c}" for c in "abcdefghijklmnopqrstuvwxyz0123456789")]:
        if w not in words:
            words.append(w)
            rows.append([0.02 * x for x in unit()])
    data = b"".join(struct.pack(f"<{E.DIMS}f", *r) for r in rows)
    head = json.dumps({"embeddings": {"dtype": "F32", "shape": [len(rows), E.DIMS], "data_offsets": [0, len(data)]}}).encode()
    (d / ST.TABLE_FILE).write_bytes(struct.pack("<Q", len(head)) + head + data)
    (d / ST.VOCAB_FILE).write_text("\n".join(words) + "\n", encoding="utf-8")
    return d


def _real_model():
    """The folder with the pinned files, checked by size and SHA-256, or None."""
    spec = next(m for m in load_manifest()["models"] if m["id"] == ST.MODEL_ID)
    for var in ("SIFT_TEST_POTION", "SIFT_MODELS_CACHE"):
        base = os.environ.get(var)
        for d in (Path(base), Path(base) / ST.MODEL_ID) if base else ():
            if all((d / f["name"]).is_file() and (d / f["name"]).stat().st_size == f["bytes"]
                   and hashlib.sha256((d / f["name"]).read_bytes()).hexdigest() == f["sha256"] for f in spec["files"]):
                return d
    return None


class Models:
    """Stands in for the model service."""

    def __init__(self, folder, ready=True):
        self.folder, self.ready = folder, ready

    def is_ready(self, id):
        return self.ready and id == ST.MODEL_ID

    def path(self, id):
        return self.folder

    def list(self):
        return [{"id": ST.MODEL_ID, "feature": "meaning", "state": "ready" if self.ready else "absent"}]


class _Fake(Stage):
    def __init__(self, name, applies=True):
        self.name, self._applies, self.priority = name, applies, 1
        self.requires = () if name == "meta" else ("meta",)

    def applies(self, f):
        return self._applies


@pytest.fixture
def ctx(tiny_model):
    return SimpleNamespace(settings={}, model_path=lambda id: str(tiny_model), cancelled=lambda: False)


@pytest.fixture
def api(private_data, tiny_model, tmp_path):
    a = make_state(corpus=False)
    a.models = Models(tiny_model)
    a.state.services["models"] = a.models
    a.dir = tmp_path / "Docs"
    add_root(a, a.dir)
    a.env = A.Env(stages={"meta": _Fake("meta"), "text": _Fake("text"), "ocr": _Fake("ocr"), "embed": ST.STAGE},
                  now=lambda: NOW, model_ready=a.models.is_ready)
    a.search.attach_meaning(a.state)
    yield a
    a.search.meaning_model(False)
    a.close()


def _apply(api, fid, stage, result):
    def job(c):
        c.execute("INSERT INTO tasks(file_id, stage, state, priority, updated_at) VALUES (?, ?, 1, 1, ?) "
                  "ON CONFLICT(file_id, stage) DO UPDATE SET state = 1, updated_at = excluded.updated_at", (fid, stage, NOW))
        return A.apply_result(c, {"file_id": fid, "stage": stage, "claimed_at": NOW}, result, api.env)
    return api.write(job)


def _row(api, fid):
    return FileRow.from_row(api.q("SELECT * FROM files WHERE id = ?", (fid,))[0])


def _embed_all(api, ctx):
    """Run every queued embed task the way the io lane does; returns how many ran."""
    ids = [r["file_id"] for r in api.q("SELECT file_id FROM tasks WHERE stage = 'embed' AND state = 0 ORDER BY file_id")]
    for fid in ids:
        _apply(api, fid, "embed", ST.STAGE.run(_row(api, fid), ctx, None))
    if api.search.meaning is not None:
        api.search.meaning.flush()
    return len(ids)


def _file(api, name, text, title=None, **cols):
    fid = add_file(api, 10, api.dir, name, **cols)
    _apply(api, fid, "meta", StageResult(files={"embedded_title": title} if title else None))
    _apply(api, fid, "text", StageResult(doc={"content": text}))
    return fid


def _task(api, fid, stage="embed"):
    r = api.q("SELECT state, error FROM tasks WHERE file_id = ? AND stage = ?", (fid, stage))
    return (r[0]["state"], r[0]["error"]) if r else None


def _rows(api, fid):
    return api.q("SELECT col, char_start, char_end, model, length(vec) AS n, vec FROM embeddings WHERE file_id = ? ORDER BY id", (fid,))


# ---------------------------------------------------------------------------------------------------- the stage
def test_name_words_and_title_text():
    assert ST.name_words("HarbourPlan_v2-final.docx", "docx") == "Harbour Plan v2 final"
    assert ST.name_words("notes", "") == "notes"
    assert ST.name_words(".env", "env") == "env"
    assert ST.name_words("a.tar.gz", ".gz") == "a tar"
    assert ST.name_words("\u00c9t\u00e9\u00c0Paris.txt", "txt") == "\u00c9t\u00e9 \u00c0Paris"
    assert ST.title_text("IMG_4821.jpg", "jpg", 1, " Harbour ") == "Harbour"
    assert ST.title_text("rent.txt", "txt", 0, "Flat 4") == "rent Flat 4"


def test_stage_writes_float16_chunks_with_offsets_into_the_stored_text(api, ctx):
    text = "My lease agreement for the flat.\n\n" + "Rent is paid to the landlord on the first of the month. " * 60
    fid = _file(api, "tenancy.txt", text)
    assert _task(api, fid) == (0, None)
    assert _embed_all(api, ctx) == 1
    assert _task(api, fid) == (2, None)
    rows = _rows(api, fid)
    assert rows[0]["col"] == "title" and (rows[0]["char_start"], rows[0]["char_end"]) == (0, 0)
    body = [r for r in rows if r["col"] == "content"]
    assert len(body) >= 3 and body[0]["char_start"] == 0 and body[-1]["char_end"] <= len(text)
    for r in rows:
        assert r["model"] == M and r["n"] == 2 * E.DIMS
        assert abs(float(np.linalg.norm(np.frombuffer(r["vec"], "<f2").astype(np.float64))) - 1) < 1e-2
    e = ST.get_embedder(ctx.model_path(ST.MODEL_ID))
    want = E.embed(text[body[1]["char_start"]:body[1]["char_end"]], e.vocab, e.table)
    assert body[1]["vec"] == E.to_f16(want)                       # numpy's float16 is core/embed.to_f16


def test_embed_runs_again_only_when_its_text_changes(api, ctx):
    fid = _file(api, "a.txt", "the lease of my flat")
    _embed_all(api, ctx)
    before = _rows(api, fid)
    _apply(api, fid, "text", StageResult(doc={"content": "the lease of my flat", "symbols": "x", "meta": "y"}))
    assert _task(api, fid) == (2, None)                           # symbols and meta have no meaning vector
    _apply(api, fid, "ocr", StageResult(doc={"ocr": "boarding pass for the flight"}))
    assert _task(api, fid) == (0, None)
    _embed_all(api, ctx)
    assert "ocr" in {r["col"] for r in _rows(api, fid)}
    _apply(api, fid, "ocr", StageResult(doc={"ocr": ""}))
    _embed_all(api, ctx)
    assert [r["vec"] for r in _rows(api, fid)] == [r["vec"] for r in before]        # text gone, vectors gone
    api.write(lambda c: repo.move_file_row(c, fid, 10, "pasta recipe.txt", str(api.dir / "pasta recipe.txt")))
    assert _task(api, fid) == (0, None)                           # the name is part of the title chunk


def test_a_result_made_from_old_text_is_dropped(api, ctx):
    fid = _file(api, "a.txt", "the lease of my flat")
    api.write(lambda c: c.execute("UPDATE tasks SET state = 1, updated_at = ? WHERE file_id = ? AND stage = 'embed'", (NOW, fid)))
    stale = ST.STAGE.run(_row(api, fid), ctx, None)
    _apply(api, fid, "ocr", StageResult(doc={"ocr": "invoice"}))
    api.write(lambda c: A.apply_result(c, {"file_id": fid, "stage": "embed", "claimed_at": NOW}, stale, api.env))
    assert _rows(api, fid) == [] and _task(api, fid) == (0, None)


def test_private_files_have_no_vectors(api, ctx):
    fid = _file(api, "a.txt", "the lease of my flat")
    _embed_all(api, ctx)
    assert _rows(api, fid)
    _apply(api, fid, "text", StageResult(doc={"content": "-----BEGIN RSA PRIVATE KEY-----\nabc"}))
    assert _rows(api, fid) == []
    f = _row(api, fid)
    assert not ST.STAGE.applies(f) or ST.STAGE.run(f, ctx, None).embeddings == []


def test_without_the_model_embed_waits_and_old_libraries_are_backfilled(api, ctx):
    api.models.ready = False
    fid = _file(api, "a.txt", "the lease of my flat")
    assert _task(api, fid) == (5, f"needs_model:{ST.MODEL_ID}")
    old = _file(api, "b.txt", "pasta recipe")
    api.write(lambda c: c.execute("DELETE FROM tasks WHERE file_id = ? AND stage = 'embed'", (old,)))    # a v1 library
    n = api.write(lambda c: A.backfill_embed(c, api.env, NOW))
    assert n == 1 and _task(api, old) == (5, f"needs_model:{ST.MODEL_ID}")
    none = ST.STAGE.run(_row(api, fid), SimpleNamespace(settings={}, model_path=lambda id: None, cancelled=lambda: False), None)
    assert none.error and none.error["retry"]


def test_a_file_without_readable_text_is_embedded_by_its_name(api, ctx):
    fid = add_file(api, 10, api.dir, "easy lasagne recipe.pdf")
    _apply(api, fid, "meta", StageResult())
    _apply(api, fid, "text", StageResult(skip="encrypted"))
    assert _task(api, fid) == (0, None)
    _embed_all(api, ctx)
    assert [r["col"] for r in _rows(api, fid)] == ["title"]


# ---------------------------------------------------------------------------------------------------- the matrix
def _vec(rnd):
    v = np.array([rnd.gauss(0, 1) for _ in range(E.DIMS)], np.float32)
    return v / np.linalg.norm(v)


def _f2(v):
    return np.asarray(v, np.float32).astype("<f2").tobytes()


def test_matrix_scores_are_the_exact_cosines_and_survive_drops():
    rnd = random.Random(3)
    m = S.VectorMatrix()
    truth = {}
    for fid in range(1, 2501):
        truth[fid] = _vec(rnd)
        m.add([(fid, "content", 10 * fid, 10 * fid + 5, _f2(truth[fid]))])
    for fid in range(1, 2501, 3):
        m.drop(fid)
        del truth[fid]
    m.drop(99999)
    assert m.n == len(truth) and sorted(m.rows_of) == sorted(truth)
    q = _vec(rnd)
    got = m.search(q, top=20, min_cos=0.0)
    assert got[0]["id"] == max(truth, key=lambda f: float(truth[f] @ q)) and len(got) == 20
    for g in got:
        assert abs(g["score"] - float(truth[g["id"]] @ q)) < 4e-3 and g["charStart"] == 10 * g["id"]
    assert [g["score"] for g in got] == sorted((g["score"] for g in got), reverse=True)
    # not vectors: an unknown column, a wrong length, zeros
    assert m.add([(1, "image", 0, 0, _f2(q)), (1, "content", 0, 1, b"xx"), (1, "content", 0, 1, bytes(512))]) == 0


def test_matrix_floors_ties_and_the_title_rule():
    a = np.zeros(E.DIMS, np.float32)
    a[0] = 1
    mix = lambda c: _f2([c, (1 - c * c) ** .5] + [0] * (E.DIMS - 2))  # noqa: E731
    m = S.VectorMatrix()
    m.add([(1, "title", 0, 0, mix(.9)), (1, "content", 5, 9, mix(.5)), (1, "content", 20, 30, mix(.6)),
           (2, "title", 0, 0, mix(.8)), (2, "content", 0, 4, mix(.2)),
           (4, "content", 7, 8, mix(.7)), (4, "content", 1, 2, mix(.7)), (3, "content", 1, 2, mix(.7)),
           (5, "content", 0, 1, mix(.4))])
    got = m.search(a, top=50, min_cos=.32, rel_cos=.7)
    assert [(g["id"], g["col"], g["charStart"]) for g in got] == [(1, "content", 20), (2, "title", 0), (3, "content", 1),
                                                                 (4, "content", 1)]       # 5: under 0.7 of the best
    assert got[0]["score"] == pytest.approx(.9, abs=5e-3)         # the title's score, the passage's place
    assert [g["id"] for g in m.search(a, top=50, min_cos=.32)] == [1, 2, 3, 4, 5]
    assert len(m.search(a, top=2, min_cos=.32)) == 2 and m.search(np.zeros(E.DIMS), top=5, min_cos=.3) == []


def test_meaning_query():
    f = lambda q: S.meaning_query(q, NOW, None)  # noqa: E731
    assert f("rental contract") == ("rental contract", False)
    assert f("rental contract type:pdf") == ("rental contract", True)
    assert f("\u79df\u8d41") == ("\u79df\u8d41", False)
    for q in ("", "ab", "type:pdf", '"rental contract"', "rental -contract", "rental OR contract", "(rental contract)"):
        assert f(q) is None, q


# ---------------------------------------------------------------------------------------------------- searching
def _hits(api, q, **o):
    r = api.call("search", q, {"mode": "submit", "sort": "relevance", "limit": 20, **o})
    return [(h["id"], (h.get("reason") or {}).get("kind")) for h in r["hits"]]


def _ids(api, q, **o):
    return [i for i, _ in _hits(api, q, **o)]


def test_a_paraphrase_finds_the_file_and_follows_the_library(api, ctx):
    lease = _file(api, "scan 1.txt", "The landlord and the tenant: tenancy of the flat, rent and contract.")
    _file(api, "scan 2.txt", "Tomato sauce, cheese and pasta: bake the dish in the oven.")
    _embed_all(api, ctx)
    q = "apartment lease"
    assert _hits(api, q) == [(lease, "meaning")]
    assert _ids(api, q, mode="typing") == []                      # typing is keyword search
    assert _ids(api, q, sort="newest") == []
    assert _ids(api, '"apartment lease"') == []                   # operators ask for exactly that
    api.call("setSettings", {"search.meaning": False})
    assert _ids(api, q) == []
    api.call("setSettings", {"search.meaning": True})
    # new file, new text, deleted file
    more = _file(api, "scan 3.txt", "Housing contract, tenant and landlord.")
    _embed_all(api, ctx)
    assert set(_ids(api, q)) == {lease, more}
    _apply(api, lease, "text", StageResult(doc={"content": "Boarding pass, flight and luggage"}))
    _embed_all(api, ctx)
    assert _ids(api, q) == [more]
    api.write(lambda c: repo.delete_files(c, [more]))
    assert _ids(api, q) == []                                     # at once, whatever the matrix still holds
    assert api.search.meaning.flush() and more not in api.search.meaning.matrix.rows_of


def test_a_private_file_leaves_meaning_search_at_once(api, ctx):
    fid = _file(api, "scan 1.txt", "The landlord and the tenant: tenancy of the flat, rent and contract.")
    _embed_all(api, ctx)
    assert _ids(api, "apartment lease") == [fid]
    api.write(lambda c: A._make_private(c, fid))
    assert _ids(api, "apartment lease") == []


def test_model_removed_and_installed_again(api, ctx):
    fid = _file(api, "scan 1.txt", "The landlord and the tenant: tenancy of the flat, rent and contract.")
    _embed_all(api, ctx)
    assert _ids(api, "apartment lease") == [fid]
    api.models.ready = False
    api.search.meaning_model(False)
    assert api.search.meaning.matrix is None and ST._loaded is None
    assert _ids(api, "apartment lease") == []
    api.models.ready = True
    api.search.meaning_model(True)
    assert api.search.meaning.flush()
    assert _ids(api, "apartment lease") == [fid]


def test_the_model_comes_back_while_an_old_load_still_runs(api, ctx, monkeypatch):
    """Removed and ready again before the first load ended: that load is for nothing, and the next one follows by itself."""
    fid = _file(api, "scan 1.txt", "The landlord and the tenant: tenancy of the flat, rent and contract.")
    _embed_all(api, ctx)
    meaning = api.search.meaning
    api.search.meaning_model(False)
    assert not meaning.flush() and meaning._thread is None
    started, go, real, loads = threading.Event(), threading.Event(), ST.get_embedder, []

    def slow(folder):
        loads.append(folder)
        if len(loads) == 1:
            started.set()
            assert go.wait(10)
        return real(folder)

    monkeypatch.setattr(ST, "get_embedder", slow)
    api.search.meaning_model(True)
    assert started.wait(10)
    api.search.meaning_model(False)
    api.search.meaning_model(True)
    assert not meaning._settled.is_set()                          # a search now waits for the new load
    go.set()
    assert meaning.flush() and len(loads) == 2
    assert _ids(api, "apartment lease") == [fid]


def test_a_removed_model_is_not_loaded_again_by_an_old_load(api, ctx, monkeypatch):
    _file(api, "scan 1.txt", "The landlord and the tenant.")
    _embed_all(api, ctx)
    meaning = api.search.meaning
    api.search.meaning_model(False)
    started, go, real, loads = threading.Event(), threading.Event(), ST.get_embedder, []

    def slow(folder):
        loads.append(folder)
        started.set()
        assert go.wait(10)
        return real(folder)

    monkeypatch.setattr(ST, "get_embedder", slow)
    api.search.meaning_model(True)
    assert started.wait(10)
    api.search.meaning_model(False)                               # the app quits: the model itself is still there
    go.set()
    assert not meaning.flush() and meaning._thread is None and meaning.matrix is None and len(loads) == 1


def test_a_broken_table_never_breaks_a_search(api, ctx, tmp_path):
    fid = _file(api, "scan 1.txt", "Agreement with the landlord.")
    _embed_all(api, ctx)
    api.search.meaning_model(False)
    bad = tmp_path / "bad"
    bad.mkdir()
    (bad / ST.VOCAB_FILE).write_text("[PAD]\n")
    (bad / ST.TABLE_FILE).write_bytes(b"nothing useful")
    api.models.folder = bad
    t0 = time.monotonic()
    assert _ids(api, "landlord") == [fid]
    assert time.monotonic() - t0 < 4                              # a failed load ends the wait


# ---------------------------------------------------------------------------------------------------- service + capabilities
def test_manifest_offers_potion_in_the_consented_bundle():
    spec = {m["id"]: m for m in load_manifest()["models"]}[ST.MODEL_ID]
    web = {m["id"]: m for m in json.loads((ROOT / "site/app/shared/models-web.json").read_text())["models"]}[ST.MODEL_ID]
    assert spec["bundle"] is True and spec["licence"] == "MIT" and spec["feature"] == web["feature"] == "meaning"
    assert {f["name"] for f in spec["files"]} == {ST.TABLE_FILE, ST.VOCAB_FILE, "config.json"}
    for f in spec["files"]:
        assert "/bf8b056651a2c21b8d2565580b8569da283cab23/" in f["url"] and len(f["sha256"]) == 64
        # small files: /resolve/ redirects to huggingface.co itself, which the host rule refuses; /raw/ answers directly
        assert ("/raw/" if f["bytes"] < 1_000_000 else "/resolve/") in f["url"], f["url"]
    svc = ModelsService(None)
    try:
        assert svc.root().is_relative_to(paths.data_dir())
        for m in svc.list():
            assert m["auto"] is False and m["role"] in ("primary", "optional", "legacy") and m["feature"]
    finally:
        svc.stop()


def test_the_model_service_switches_the_capability_and_the_index(api, tiny_model, tmp_path, monkeypatch):
    monkeypatch.delenv("SIFT_MODELS_CACHE", raising=False)
    spec = {"id": ST.MODEL_ID, "label": "Meaning", "purpose": "t", "licence": "MIT", "feature": "meaning", "bundle": True,
            "host": "huggingface.co", "files": [
                {"name": n, "url": f"https://huggingface.co/x/{n}", "bytes": (tiny_model / n).stat().st_size,
                 "sha256": hashlib.sha256((tiny_model / n).read_bytes()).hexdigest()} for n in (ST.TABLE_FILE, ST.VOCAB_FILE)]}
    rule = {"exact": ["huggingface.co"], "suffixes": [], "maxRedirects": 3, "https": True}
    calls = []

    def fetch(url, final, *, on_verify=None, **kw):              # no network
        calls.append(url)
        Path(final).parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(tiny_model / Path(final).name, final)
        if on_verify:
            on_verify()
        return Path(final)

    svc = ModelsService(api.state, manifest={"schema": 1, "allowedHosts": rule, "models": [spec]},
                        models_root=tmp_path / "models", download_file=fetch)
    api.state.services["models"] = svc
    api.search.meaning = None
    sub = api.state.bus.subscribe()
    try:
        assert api.state.caps["semanticSearch"] is False
        svc.start()
        assert calls == [] and capabilities._meaning_ready(svc) is False          # nothing is fetched on its own
        svc.download([ST.MODEL_ID])
        deadline = time.monotonic() + 20
        while not api.state.caps["semanticSearch"] and time.monotonic() < deadline:
            time.sleep(0.02)
        assert api.state.caps["semanticSearch"] is True and api.state.caps["imageSearch"] is False
        assert len(calls) == 2
        assert Path(svc.path(ST.MODEL_ID)) == tmp_path / "models" / ST.MODEL_ID
        event = None
        while event is None and (ev := sub.get(2)) is not None:
            if ev[0] == "capabilities":
                event = ev[1]
        assert event == {"capabilities": dict(api.state.caps)}
        deadline = time.monotonic() + 10
        while (api.search.meaning is None or not api.search.meaning.flush()) and time.monotonic() < deadline:
            time.sleep(0.02)
        assert api.search.meaning.matrix is not None
        svc.remove(ST.MODEL_ID)
        assert api.state.caps["semanticSearch"] is False and api.search.meaning.matrix is None
    finally:
        sub.close()
        svc.stop()


# ---------------------------------------------------------------------------------------------------- Python == JavaScript
def _strings() -> list[str]:
    out = ["apartment lease", "How do I bake a lasagne?", "R\u00e9sum\u00e9 \u2014 Jos\u00e9 Mu\u00f1oz", "\u79df\u8d41\u5408\u540c 2024",
           "invoice #4821: \u20ac1,250.00 (paid)", "parseInvoice_v2.py", "\ud55c\uad6d\uc5b4 \ubb38\uc11c", "e\u0301te\u0301", "[SEP] [CLS] words", "x" * 120 + " rent",
           "\u041f\u0430\u0441\u043f\u043e\u0440\u0442 \u0438 \u0431\u0438\u043b\u0435\u0442", "caf\u00e9\u00a0flat\u200bshare", "don't stop", "line one\nline two\tthree", "\U0001f600 party photos"]
    words = " ".join(TOPICS.values()).split() + FILLER.split()
    rnd = random.Random(11)
    while len(out) < 50:
        out.append(" ".join(rnd.choice(words) for _ in range(rnd.randint(2, 90))))
    return out


JS = """
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
const [js, vocab, table] = process.argv.slice(-3);
const E = await import(pathToFileURL(js).href);
const v = E.loadVocab(readFileSync(vocab, 'utf8'));
const t = E.readTable(new Uint8Array(readFileSync(table)));
const out = JSON.parse(readFileSync(0, 'utf8')).map((s) => { const x = E.embed(s, v, t); return x && Buffer.from(E.toF16(x)).toString('base64'); });
process.stdout.write(JSON.stringify(out));
"""


def _agree(folder: Path, tmp: Path) -> None:
    strings = _strings()
    assert len(strings) == 50
    int8 = tmp / "table.int8.bin"
    int8.write_bytes(E.quantize_safetensors((folder / ST.TABLE_FILE).read_bytes()).to_bytes())
    r = subprocess.run(["node", "--input-type=module", "-e", JS, "--", str(ROOT / "site/app/engine/core/embed.js"),
                        str(folder / ST.VOCAB_FILE), str(int8)], input=json.dumps(strings), capture_output=True, text=True, timeout=120)
    assert r.returncode == 0, r.stderr[-2000:]
    e = ST.Embedder.load(folder)
    n = 0
    for s, js in zip(strings, json.loads(r.stdout)):
        v = e.embed(s)
        assert (v is None) == (js is None), s
        if v is None:
            continue
        js = base64.b64decode(js)
        a, b = np.asarray(v, np.float64), np.frombuffer(js, "<f2").astype(np.float64)
        assert float(a @ b / (np.linalg.norm(a) * np.linalg.norm(b))) >= 0.9999, s
        assert E.to_f16(v) == js, s                                # in fact the very same stored bytes
        n += 1
    assert n >= 40


needs_node = pytest.mark.skipif(shutil.which("node") is None, reason="node is not installed")
needs_potion = pytest.mark.skipif(_real_model() is None and os.environ.get("SIFT_REQUIRE_MODELS") != "1", reason="potion-base-8M files not in SIFT_MODELS_CACHE")


@needs_node
def test_python_and_javascript_vectors_agree_small_model(tiny_model, tmp_path):
    _agree(tiny_model, tmp_path)


@needs_node
@needs_potion
def test_python_and_javascript_vectors_agree_potion(tmp_path):
    assert _real_model(), "potion-base-8M files missing (SIFT_REQUIRE_MODELS=1)"
    _agree(_real_model(), tmp_path)


@needs_potion
def test_the_table_made_in_memory_is_the_browsers_published_table():
    assert _real_model(), "potion-base-8M files missing (SIFT_REQUIRE_MODELS=1)"
    table = E.quantize_safetensors((_real_model() / ST.TABLE_FILE).read_bytes()).to_bytes()
    web = next(m for m in json.loads((ROOT / "site/app/shared/models-web.json").read_text())["models"] if m["id"] == ST.MODEL_ID)
    assert hashlib.sha256(table).hexdigest() in {f["sha256"] for f in web["files"]}
