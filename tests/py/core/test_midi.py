"""sift.core.midi against tests/vectors/midi.json (synthetic files, broken and hostile ones included). The JavaScript twin reads
the same file: tests/js/core/midi.test.mjs."""
from __future__ import annotations

import base64
import json
import sys
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parents[3]
sys.path.insert(0, str(ROOT / "tools"))
VECTORS = ROOT / "tests" / "vectors" / "midi.json"

from sift.core import midi  # noqa: E402


def _entries():
    return json.loads(VECTORS.read_text(encoding="utf-8"))["entries"]


def _bytes(e) -> bytes:
    return b"".join(base64.b64decode(b64) * n for b64, n in e["parts"])


def test_vectors_are_fresh():
    import gen_vectors_midi
    assert VECTORS.read_text(encoding="utf-8") == gen_vectors_midi.generate(), "run python tools/gen_vectors_midi.py"


def test_every_vector_and_no_file_takes_long():
    for e in _entries():
        data = _bytes(e)
        t0 = time.monotonic()
        info = midi.parse(data)
        assert time.monotonic() - t0 < 15, e["name"]
        assert info == e["out"], e["name"]
        assert (midi.meta_text(info) if info else None) == (e["text"] if info else None), e["name"]


def test_every_cut_of_a_file_is_read_or_refused():
    import gen_vectors_midi
    song = gen_vectors_midi.waltz()
    for n in range(len(song)):
        info = midi.parse(song[:n])
        assert info is None or (info["notes"] <= 52 and (info["durationMs"] or 0) <= 7200), n


def test_is_midi():
    assert midi.is_midi({"mime": "audio/midi", "ext": "x"})
    assert midi.is_midi({"mime": None, "ext": "mid"}) and midi.is_midi({"ext": "MIDI"})
    assert not midi.is_midi({"mime": "audio/mpeg", "ext": "mid"})          # an MP3 that only carries the name
    assert not midi.is_midi({"mime": None, "ext": "mp3"})
