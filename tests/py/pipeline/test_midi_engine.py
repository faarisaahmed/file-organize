"""MIDI files in the real engine (`python -m sift --headless`): found by a track name and by a lyric, never sent to speech; and an
index made before MIDI files were read: only they are read again."""
from __future__ import annotations

import sqlite3
import sys
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parents[3]
sys.path.insert(0, str(ROOT / "tools"))

from e2e_mac_helper import MacApp  # noqa: E402

import gen_vectors_midi as G  # noqa: E402


def _names(app, q):
    return sorted(h["name"] for h in app.rpc("search", q, {"mode": "submit"})["hits"])


def _tasks(db: Path, sql: str, *args):
    c = sqlite3.connect(f"file:{db}?mode=ro", uri=True)
    try:
        return c.execute(sql, args).fetchall()
    finally:
        c.close()


def _until(fn, timeout=60.0):
    end = time.monotonic() + timeout
    while not fn():
        assert time.monotonic() < end, "timed out"
        time.sleep(0.2)


def test_read_found_never_heard_and_read_again_after_an_update(tmp_path):
    lib = tmp_path / "Songs"
    lib.mkdir()
    (lib / "tune.mid").write_bytes(G.waltz())
    (lib / "tune two.midi").write_bytes(G.rmid(G.waltz()))
    (lib / "broken.mid").write_bytes(G.waltz()[:40])
    (lib / "no midi.mid").write_bytes(b"MThd" + bytes(200))
    (lib / "note.txt").write_text("a plain note about the harbour")
    data = tmp_path / "data"
    db = data / "index.sqlite3"
    both = ["tune two.midi", "tune.mid"]
    app = MacApp(data)
    try:
        app.add_root(lib)
        app.wait_idle(timeout=120)
        assert _names(app, "glockenspiel lead") == both                 # a track name
        assert _names(app, '"silver lantern"') == both                  # a lyric
        assert _names(app, "is:music") == ["broken.mid", "no midi.mid", *both]
        hit = next(h for h in app.rpc("search", "glockenspiel", {"mode": "submit"})["hits"] if h["name"] == "tune.mid")
        f = app.rpc("getFile", hit["id"])
        assert f["duration"] == 7.2 and f["mime"] == "audio/midi" and "speech" not in f["stages"]
        ids = [i for (i,) in _tasks(db, "SELECT id FROM files WHERE kind = 'audio'")]
        assert len(ids) == 4
        app.rpc("prioritize", ids, {"include": ["speech"]})             # not even when asked for
        assert not any("whisper" in k for k in app.rpc("status")["queue"]["blockedByReason"])
        assert _tasks(db, "SELECT * FROM tasks WHERE stage = 'speech'") == []
    finally:
        app.stop()

    # the index as the version before left it
    c = sqlite3.connect(str(db))
    c.execute("UPDATE tasks SET version = 1, updated_at = 5 WHERE stage = 'meta'")
    c.execute("UPDATE files SET duration = NULL, embedded_title = NULL WHERE kind = 'audio'")
    c.execute("INSERT INTO tasks(file_id, stage, state, priority, version, error, updated_at) "
              "SELECT id, 'speech', 5, 5, 1, 'needs_model:whisper-base', 5 FROM files WHERE kind = 'audio'")
    c.commit()
    c.close()
    app = MacApp(data)
    try:
        _until(lambda: _tasks(db, "SELECT count(*) FROM tasks WHERE stage = 'meta' AND state = 2 AND version = 2")[0][0] == 5)
        again = _tasks(db, "SELECT f.name FROM tasks t JOIN files f ON f.id = t.file_id WHERE t.stage = 'meta' AND t.updated_at > 5 ORDER BY 1")
        assert [n for (n,) in again] == ["broken.mid", "no midi.mid", *both]          # not note.txt
        assert _tasks(db, "SELECT duration, embedded_title FROM files WHERE name = 'tune.mid'") == [(7.2, "Harbour Waltz")]
        assert _tasks(db, "SELECT * FROM tasks WHERE stage = 'speech'") == []
        assert not any("whisper" in k for k in app.rpc("status")["queue"]["blockedByReason"])
    finally:
        app.stop()
