"""mac/sift/core/embed.py against tests/vectors/embed.json, plus unit checks (docs/V2-PLAN.md §7.4). Owner: W1-ENGINE.

The vectors come from tools/gen_vectors_embed.py over this very module, so these tests pin behaviour; the JS twin
(tests/js/core/embed.test.mjs) must reproduce the same file.
"""
from __future__ import annotations

import base64
import json
import math
import random
import struct
import sys
from array import array
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[3]
sys.path.insert(0, str(ROOT / "tools"))

from sift.core import embed as E  # noqa: E402

V = json.loads((ROOT / "tests" / "vectors" / "embed.json").read_text(encoding="utf-8"))
VOCAB = E.Vocab(V["vocab"])
TABLE = E.read_table(base64.b64decode(V["table"]))


def b64(s: str) -> bytes:
    return base64.b64decode(s)


def f32(vals) -> bytes:
    return array("f", vals).tobytes()


def test_vectors_up_to_date():
    import gen_vectors_embed
    assert (ROOT / "tests" / "vectors" / "embed.json").read_text(encoding="utf-8") == gen_vectors_embed.generate()


def test_table_round_trip_and_refusals():
    raw = b64(V["table"])
    assert TABLE.rows == len(V["vocab"]) and TABLE.dims == V["dims"]
    assert TABLE.to_bytes() == raw
    with pytest.raises(ValueError, match="magic"):
        E.read_table(b"X" + raw[1:])
    with pytest.raises(ValueError, match="version"):
        E.read_table(raw[:8] + struct.pack("<I", 2) + raw[12:])
    with pytest.raises(ValueError, match="bytes"):
        E.read_table(raw[:-1])
    with pytest.raises(ValueError):
        E.read_table(b"")


def test_vocab_parsing():
    v = E.load_vocab("[PAD]\r\n[UNK]\nthe\n##s\n")
    assert v.tokens == ["[PAD]", "[UNK]", "the", "##s"] and v.unk_id == 1
    assert E.load_vocab(b"a\nb").index["b"] == 1
    assert E.Vocab(["a"]).unk_id is None


@pytest.mark.parametrize("c", V["tokenize"], ids=[repr(c["text"][:30]) for c in V["tokenize"]])
def test_tokenize(c):
    assert E.normalize(c["text"]) == c["normalized"]
    assert E.basic_tokenize(c["text"]) == c["basic"]
    assert E.tokenize(c["text"], VOCAB) == c["ids"]


def test_tokenize_caps_at_512():
    assert any(len(c["ids"]) == 512 for c in V["tokenize"])


@pytest.mark.parametrize("c", V["wordpiece"], ids=[c["word"][:20] for c in V["wordpiece"]])
def test_wordpiece(c):
    assert E.wordpiece(c["word"], VOCAB) == c["ids"]


@pytest.mark.parametrize("c", V["embed"], ids=[repr(c.get("text", c["ids"]))[:30] for c in V["embed"]])
def test_embed(c):
    v = E.embed(c["text"], VOCAB, TABLE) if "text" in c else E.embed_ids(c["ids"], TABLE)
    if c["f32"] is None:
        assert v is None
        return
    assert len(v) == V["dims"]
    assert v.tobytes() == b64(c["f32"])
    assert E.to_f16(v) == b64(c["f16"])
    assert abs(sum(x * x for x in v) - 1.0) < 1e-5


def test_embed_numpy_and_pure_python_agree(monkeypatch):
    texts = [c["text"] for c in V["embed"] if "text" in c and c["f32"]]
    fast = [E.embed(t, VOCAB, TABLE).tobytes() for t in texts]
    import builtins
    real = builtins.__import__

    def no_numpy(name, *a, **k):
        if name == "numpy":
            raise ImportError("no numpy")
        return real(name, *a, **k)

    monkeypatch.setattr(builtins, "__import__", no_numpy)
    table = E.read_table(b64(V["table"]))
    assert [E.embed(t, VOCAB, table).tobytes() for t in texts] == fast
    for c in V["quantize"]:
        vals = array("f")
        vals.frombytes(b64(c["f32"]))
        assert E.quantize_rows(vals, c["rows"], c["dims"]).to_bytes() == b64(c["table"])


@pytest.mark.parametrize("c", V["chunks"], ids=[str(i) for i in range(len(V["chunks"]))])
def test_chunks(c):
    got = E.chunks(c["doc"], chunk_chars=c["opts"]["chunkChars"], max_chunks=c["opts"]["maxChunks"])
    assert got == c["out"]
    for ch in got:
        assert "".join(list(c["doc"][ch["col"]])[ch["charStart"]:ch["charEnd"]]) == ch["text"]
        assert ch["charEnd"] - ch["charStart"] <= c["opts"]["chunkChars"]


def test_chunk_defaults_from_constants():
    long = {"content": "word " * 2000}
    assert len(E.chunks(long, shared={"constants": {"embed": {"chunkChars": 1000, "maxChunks": 3}}})) == 3
    assert len(E.chunks(long, shared={"constants": {}})) == 10


@pytest.mark.parametrize("c", V["quantize"], ids=[str(i) for i in range(len(V["quantize"]))])
def test_quantize(c):
    vals = array("f")
    vals.frombytes(b64(c["f32"]))
    t = E.quantize_rows(vals, c["rows"], c["dims"])
    assert t.to_bytes() == b64(c["table"])
    for r in range(t.rows):
        for d in range(t.dims):
            v = vals[r * t.dims + d]
            assert abs(t.q[r * t.dims + d] * t.scale[r] - v) <= t.scale[r] / 2 + 1e-6 * abs(v)


def test_quantize_rule_details():
    t = E.quantize_rows([0.0, 0.0, 0.0, 0.0, 127.0, -0.5, 0.5, 2.5, -126.5, 1.5, -0.0, 127.0], 3, 4)
    assert list(t.scale) == [1.0, 1.0, 1.0]
    assert list(t.q) == [0, 0, 0, 0, 127, -1, 1, 3, -127, 2, 0, 127]


@pytest.mark.parametrize("c", V["safetensors"], ids=["f32", "f16"])
def test_quantize_safetensors(c):
    assert E.quantize_safetensors(b64(c["safetensors"])).to_bytes() == b64(c["table"])


def test_safetensors_refusals():
    with pytest.raises(ValueError):
        E.quantize_safetensors(b"\x00" * 4)
    header = json.dumps({"other": {"dtype": "F32", "shape": [1, 1], "data_offsets": [0, 4]}}).encode()
    with pytest.raises(ValueError, match="no tensor"):
        E.quantize_safetensors(struct.pack("<Q", len(header)) + header + b"\x00" * 4)
    header = json.dumps({"embeddings": {"dtype": "I8", "shape": [1, 1], "data_offsets": [0, 1]}}).encode()
    with pytest.raises(ValueError, match="dtype"):
        E.quantize_safetensors(struct.pack("<Q", len(header)) + header + b"\x00")


@pytest.mark.parametrize("c", V["f16"], ids=[str(i) for i in range(len(V["f16"]))])
def test_f16_bits(c):
    (x,) = struct.unpack("<d", b64(c["f64"]))
    assert E.f16_bits(x) == c["bits"]


def test_f16_matches_struct_and_decodes():
    rng = random.Random(7)
    for _ in range(20000):
        x = rng.uniform(-70000, 70000) * rng.choice([1, 1e-3, 1e-6, 1e-9])
        try:
            want = struct.unpack("<H", struct.pack("<e", x))[0]
        except OverflowError:
            want = 0xFC00 if x < 0 else 0x7C00
        assert E.f16_bits(x) == want, x
    for c in V["f16Value"]:
        assert f32([E.f16_value(c["bits"])]) == b64(c["f32"])
    v = array("f", [0.5, -0.25, 1.0, 0.0])
    assert list(E.from_f16(E.to_f16(v))) == list(v)
    with pytest.raises(ValueError):
        E.from_f16(b"\x00\x00\x00")
    assert math.isnan(E.f16_value(0x7E00))


@pytest.mark.parametrize("c", V["cosine"], ids=[str(i) for i in range(len(V["cosine"]))])
def test_cosine(c):
    a = array("f")
    a.frombytes(b64(c["a"]))
    b = array("f")
    b.frombytes(b64(c["b"]))
    assert E.cosine(a, b) == c["out"]
