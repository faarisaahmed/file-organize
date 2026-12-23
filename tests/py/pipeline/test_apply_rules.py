"""Writer-side rules of sift.pipeline.apply (docs/SPEC.md §6.7, §7.2, §7.4, §7.7): a private-key result from the
REAL text stage makes the file names-only, an empty labels list clears stale labels, prioritized files keep P0 for
the stages rule 2 adds later, and every Mac stage's version matches constants.json."""
from __future__ import annotations

import pipeline_fakes as F
import pytest

from sift import constants
from sift.db import repo
from sift.pipeline import apply as A
from sift.stages.base import StageResult

KEY_BLOCK = ("-----BEGIN OPENSSH " + "PRIVATE KEY-----\n"
             "b3BlbnNzaC1rZXktdjEAAAAABG5vbmUAAAAEbm9uZQAAAAAAAAABAAAAMwAAAAtzc2gtZW\n"
             "-----END OPENSSH " + "PRIVATE KEY-----\n")


@pytest.fixture
def env_db(db, data_dir):
    db.execute("INSERT INTO roots(id, kind, path, name, added_at) VALUES (1, 'path', '/Volumes/T/lib', 'lib', 0)")
    return db


def _file(db, rel, kind="text", ext="txt"):
    return repo.upsert_file(db, {"root_id": 1, "rel_path": rel, "path": "/Volumes/T/lib/" + rel, "name": rel,
                                 "kind": kind, "ext": ext, "mtime": 1_700_000_000.0, "size": 100, "first_seen": 1.0})


def _run(db, env, fid, stage, result):
    """Claim this file's `stage` task (enqueue it first if needed) and apply `result`."""
    if db.execute("SELECT 1 FROM tasks WHERE file_id = ? AND stage = ?", (fid, stage)).fetchone() is None:
        A.enqueue(db, fid, {stage: env.stages[stage].priority}, env)
    db.execute("UPDATE tasks SET not_before = 0 WHERE file_id = ?", (fid,))
    got = A.claim(db, [stage], env, limit=100)
    A.release(db, [c for c in got if c["file_id"] != fid], env.now())
    claims = [c for c in got if c["file_id"] == fid]
    assert claims, f"{stage} task of {fid} not claimable"
    if claims[0]["queued_at"] is not None:                  # reserved behind another claim: start it
        claims[0]["claimed_at"] = env.now()
        assert A.start_claim(db, claims[0])
    return A.apply_result(db, claims[0], result, env)


# ------------------------------------------------------------------------------------------------ private keys

def test_private_key_from_the_real_text_stage_makes_the_file_names_only(env_db):
    from sift.extractors.base import Extracted
    from sift.stages import text as T
    from sift.stages.text import STAGE as TEXT
    db = env_db
    changed = []
    env = A.Env(stages={"meta": F.FakeMeta(), "text": TEXT, "ocr": F.FakeOcr()}, on_changed=lambda f, d: changed.append(f))
    fid = _file(db, "notes.txt")
    repo.set_doc(db, fid, content="older searchable words")
    repo.set_segments(db, fid, "content", [{"char_start": 0, "char_end": 5, "page": 1}])
    _run(db, env, fid, "meta", StageResult(files={"mime": "text/plain"}, producer="m"))
    result = T.to_result(Extracted(text="my server notes\n" + KEY_BLOCK + "more notes"), "txt")
    assert result.skip == A.PRIVATE_SKIP                          # the stage blanked the doc already
    out = _run(db, env, fid, "text", result)
    assert out == {"applied": True, "state": A.DONE, "private": True}
    f = db.execute("SELECT sensitivity FROM files WHERE id = ?", (fid,)).fetchone()
    assert f["sensitivity"] == 1
    t = db.execute("SELECT state, error FROM tasks WHERE file_id = ? AND stage = 'text'", (fid,)).fetchone()
    assert (t["state"], t["error"]) == (A.DONE, A.PRIVATE_BY_CONTENT)
    assert db.execute("SELECT count(*) AS n FROM activity WHERE kind = 'kept_private' AND file_id = ?",
                      (fid,)).fetchone()["n"] == 1
    d = db.execute("SELECT content, symbols, meta, ocr, transcript FROM doc_text WHERE file_id = ?", (fid,)).fetchone()
    assert all(not d[c] for c in ("content", "symbols", "meta", "ocr", "transcript"))
    assert db.execute("SELECT count(*) AS n FROM segments WHERE file_id = ?", (fid,)).fetchone()["n"] == 0
    assert db.execute("SELECT count(*) AS n FROM files WHERE sensitivity = 1").fetchone()["n"] == 1   # is:private
    assert fid in changed
    assert not db.execute("SELECT 1 FROM tasks WHERE file_id = ? AND state IN (0, 1, 5)", (fid,)).fetchall()


def test_other_skips_are_still_plain_skips(env_db):
    db = env_db
    env = A.Env(stages={"meta": F.FakeMeta(), "text": F.FakeText()})
    fid = _file(db, "a.txt")
    _run(db, env, fid, "meta", StageResult(producer="m"))
    out = _run(db, env, fid, "text", StageResult(skip="E_UNSUPPORTED_FORMAT", producer="t"))
    assert out["state"] == A.SKIPPED
    assert db.execute("SELECT sensitivity FROM files WHERE id = ?", (fid,)).fetchone()["sensitivity"] == 0


# ------------------------------------------------------------------------------------------------ labels

def test_empty_labels_list_clears_stale_vision_labels(env_db):
    from sift.stages.labels import STAGE as LABELS
    db = env_db
    env = A.Env(stages={"meta": F.FakeMeta(), "labels": LABELS}, model_ready=lambda _id: True)
    fid = _file(db, "dog.jpg", kind="image", ext="jpg")
    repo.set_labels(db, fid, [{"label": "dog", "confidence": 0.9}], "vision")
    repo.dismiss_label(db, fid, "receipt")                         # user bookkeeping (source 'rule', dismissed)
    assert "dog" in db.execute("SELECT labels FROM doc_text WHERE file_id = ?", (fid,)).fetchone()["labels"]
    _run(db, env, fid, "meta", StageResult(producer="m"))
    out = _run(db, env, fid, "labels", StageResult(labels=[], producer="apple-vision-classify"))
    assert out["state"] == A.DONE
    assert db.execute("SELECT count(*) AS n FROM file_labels WHERE file_id = ? AND source = 'vision'",
                      (fid,)).fetchone()["n"] == 0
    assert not db.execute("SELECT labels FROM doc_text WHERE file_id = ?", (fid,)).fetchone()["labels"]
    assert repo.dismissed_labels(db, fid) == ["receipt"]          # never touched


def test_new_labels_replace_old_ones(env_db):
    from sift.stages.labels import STAGE as LABELS
    db = env_db
    env = A.Env(stages={"meta": F.FakeMeta(), "labels": LABELS}, model_ready=lambda _id: True)
    fid = _file(db, "pet.jpg", kind="image", ext="jpg")
    repo.set_labels(db, fid, [{"label": "dog", "confidence": 0.9}], "vision")
    _run(db, env, fid, "meta", StageResult(producer="m"))
    _run(db, env, fid, "labels", StageResult(labels=[{"label": "cat", "confidence": 0.8, "source": "vision"}],
                                             producer="apple-vision-classify"))
    assert [r["label"] for r in db.execute("SELECT label FROM file_labels WHERE file_id = ?", (fid,))] == ["cat"]


# ------------------------------------------------------------------------------------------------ prioritize

def test_prioritized_file_gets_followups_at_p0(env_db):
    db = env_db
    env = A.Env(stages={"meta": F.FakeMeta(), "text": F.FakeText(), "ocr": F.FakeOcr()})
    fid = _file(db, "fresh.txt")
    other = _file(db, "other.txt")
    A.queue_new_file(db, fid, env)
    A.queue_new_file(db, other, env)
    assert A.prioritize(db, [fid], None, env) == 1
    _run(db, env, fid, "meta", StageResult(producer="m"))
    _run(db, env, other, "meta", StageResult(producer="m"))
    prio = {r["file_id"]: r["priority"] for r in db.execute("SELECT file_id, priority FROM tasks WHERE stage = 'text'")}
    assert prio[fid] == 0                                          # §7.4: the previewed file stays P0
    assert prio[other] == F.FakeText.priority                      # everyone else: the stage's own priority


def test_p0_boost_expires(env_db):
    db = env_db
    clock = [1_800_000_000.0]
    env = A.Env(stages={"meta": F.FakeMeta(), "text": F.FakeText()}, now=lambda: clock[0])
    fid = _file(db, "old.txt")
    A.queue_new_file(db, fid, env)
    A.prioritize(db, [fid], None, env)
    _run(db, env, fid, "meta", StageResult(producer="m"))
    db.execute("DELETE FROM tasks WHERE file_id = ? AND stage = 'text'", (fid,))
    clock[0] += A.PRIORITIZE_WINDOW_S + 1
    assert A.enqueue_followups(db, fid, env) == ["text"]
    assert db.execute("SELECT priority FROM tasks WHERE file_id = ? AND stage = 'text'",
                      (fid,)).fetchone()["priority"] == F.FakeText.priority


# ------------------------------------------------------------------------------------------------ stage versions

def test_every_mac_stage_version_matches_constants():
    """repo.enqueue uses constants.json stageVersions, apply_result/requeue_versions use Stage.version: a bump in
    one place without the other must fail here."""
    from sift.pipeline.scheduler import discover_stages
    stages = discover_stages()
    assert {"hash", "meta", "text", "ocr", "labels", "video", "speech"} <= set(stages)
    versions = constants.get("stageVersions")
    for name, st in stages.items():
        assert name in versions, f"stage {name} has no stageVersions entry"
        assert int(st.version) == int(versions[name]), name
