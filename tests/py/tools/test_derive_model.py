"""tools/derive_model.py (docs/V2-PLAN.md §7.4, §7.7). Owner: W1-INFRA.

static-int8 golden bytes on a synthetic .safetensors file (no model download), an independent pure-Python reference
of the quantisation rule, and the ONNX ops on tiny generated graphs (skipped when the onnx package is absent: it is a
build-time dependency from requirements-build.txt, not part of requirements.lock.txt).
"""
from __future__ import annotations

import importlib.util
import json
import math
import random
import struct
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[3]
_spec = importlib.util.spec_from_file_location("derive_model", ROOT / "tools" / "derive_model.py")
dm = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(dm)

np = pytest.importorskip("numpy")


def safetensors(tensors: dict) -> bytes:
    header, blobs, off = {}, [], 0
    for name, (dtype, arr) in tensors.items():
        raw = arr.tobytes()
        header[name] = {"dtype": dtype, "shape": list(arr.shape), "data_offsets": [off, off + len(raw)]}
        blobs.append(raw)
        off += len(raw)
    h = json.dumps(header).encode()
    return struct.pack("<Q", len(h)) + h + b"".join(blobs)


SYNTH = np.array([[0.5, -1.0, 0.25, 0.0],      # 0.5 / f32(1/127) is just above 63.5 -> 64
                  [0.0, 0.0, 0.0, 0.0],        # all-zero row: scale 1, q 0
                  [2.54, -1.27, 0.01, -0.635]],  # halves round away from zero: -63.5 -> -64, 0.5 -> 1
                 dtype="<f4")
GOLDEN = bytes.fromhex(
    "5349465445380000"            # b"SIFTE8\0\0"
    "01000000" "03000000" "04000000" "00000000"   # version 1, rows 3, dims 4, reserved 0
    "0402013c" "0000803f" "0ad7a33c"              # f32 scales: 1/127, 1, 0.02
    "4081200000000000" "7fc001e0"                 # i8: 64 -127 32 0 | 0 0 0 0 | 127 -64 1 -32
)


def test_static_int8_golden_bytes():
    src = safetensors({"embeddings": ("F32", SYNTH), "other": ("F32", np.ones((2, 2), dtype="<f4"))})
    out = dm.derive("static-int8", src, {"tensor": "embeddings"})
    assert out == GOLDEN
    assert len(out) == 24 + 3 * 4 + 3 * 4


def f32(v: float) -> float:
    return struct.unpack("<f", struct.pack("<f", v))[0]


def reference(rows):
    """The §7.4 rule in plain Python (as the JavaScript port computes it)."""
    scales, qs = [], []
    for row in rows:
        m = max((abs(v) for v in row), default=0.0)
        s = f32(m / 127) if m else 1.0
        scales.append(s)
        for v in row:
            q = min(math.floor(abs(v) / s + 0.5), 127)
            qs.append(-q if v < 0 else q)
    return struct.pack(f"<{len(scales)}f", *scales) + struct.pack(f"<{len(qs)}b", *qs)


def test_static_int8_matches_plain_python_reference():
    rnd = random.Random(7)
    rows = [[f32(rnd.gauss(0, 0.3)) for _ in range(16)] for _ in range(40)]
    rows[3] = [f32(1 / 254 * k) for k in range(16)]       # many exact .5 boundaries
    rows[5] = [0.0] * 16
    x = np.array(rows, dtype="<f4")
    out = dm.derive("static-int8", safetensors({"embeddings": ("F32", x)}), {"tensor": "embeddings"})
    assert out[:8] == b"SIFTE8\0\0"
    assert struct.unpack("<IIII", out[8:24]) == (1, 40, 16, 0)
    assert out[24:] == reference(x.tolist())
    scales = np.frombuffer(out[24:24 + 160], dtype="<f4")
    q = np.frombuffer(out[24 + 160:], dtype=np.int8).reshape(40, 16)
    assert np.all(np.abs(q * scales[:, None] - x) <= scales[:, None] / 2 + 1e-7)
    assert set(np.abs(q).max(axis=1)[[i for i in range(40) if i != 5]]) == {127}


def test_static_int8_refuses_bad_input():
    with pytest.raises(KeyError):
        dm.derive("static-int8", safetensors({"x": ("F32", SYNTH)}), {"tensor": "embeddings"})
    with pytest.raises(ValueError, match="F32"):
        dm.derive("static-int8", safetensors({"embeddings": ("F16", SYNTH.astype("<f2"))}), {})
    with pytest.raises(ValueError, match="2-D"):
        dm.derive("static-int8", safetensors({"embeddings": ("F32", np.ones(4, dtype="<f4"))}), {})
    bad = SYNTH.copy()
    bad[0, 0] = np.nan
    with pytest.raises(ValueError, match="NaN"):
        dm.derive("static-int8", safetensors({"embeddings": ("F32", bad)}), {})
    with pytest.raises(ValueError, match="unknown op"):
        dm.derive("nope", b"", {})


def test_cli_writes_the_file(tmp_path):
    src = tmp_path / "model.safetensors"
    src.write_bytes(safetensors({"embeddings": ("F32", SYNTH)}))
    out = tmp_path / "sub" / "embeddings.int8.bin"
    assert dm.main(["static-int8", "--in", str(src), "--out", str(out), "--args", '{"tensor":"embeddings"}']) == 0
    assert out.read_bytes() == GOLDEN
    assert not (tmp_path / "sub" / "embeddings.int8.bin.part").exists()


# --- ONNX ops (build-time dependency) ----------------------------------------------------------------------------

def two_tower():
    onnx = pytest.importorskip("onnx")
    from onnx import TensorProto, helper, numpy_helper

    a = helper.make_tensor_value_info("a", TensorProto.FLOAT, ["n", 2])
    b = helper.make_tensor_value_info("b", TensorProto.FLOAT, ["n", 2])
    ya = helper.make_tensor_value_info("ya", TensorProto.FLOAT, ["n", 2])
    yb = helper.make_tensor_value_info("yb", TensorProto.FLOAT, ["n", 2])
    s = helper.make_tensor_value_info("s", TensorProto.FLOAT, ["n", 2])
    wa = numpy_helper.from_array(np.array([[1, 2], [3, 4]], dtype=np.float32), "wa")
    wb = numpy_helper.from_array(np.array([[5, 6], [7, 8]], dtype=np.float32), "wb")
    nodes = [
        helper.make_node("MatMul", ["a", "wa"], ["ma"], name="mma"),
        helper.make_node("MatMul", ["b", "wb"], ["mb"], name="mmb"),
        helper.make_node("Relu", ["ma"], ["ya"], name="ra"),
        helper.make_node("Relu", ["mb"], ["yb"], name="rb"),
        helper.make_node("Add", ["ya", "yb"], ["s"], name="sum"),
    ]
    g = helper.make_graph(nodes, "towers", [a, b], [s, ya, yb], [wa, wb])
    g.value_info.extend([helper.make_tensor_value_info("ma", TensorProto.FLOAT, ["n", 2]),
                         helper.make_tensor_value_info("mb", TensorProto.FLOAT, ["n", 2])])
    m = helper.make_model(g, opset_imports=[helper.make_opsetid("", 13)], producer_name="test")
    m.metadata_props.add(key="character", value="a\nb\nc\n")
    return onnx, m


def test_onnx_extract_keeps_one_tower_unchanged():
    onnx, m = two_tower()
    src = m.SerializeToString()
    out = dm.derive("onnx-extract", src, {"inputs": ["a"], "outputs": ["ya"]})
    assert out == dm.derive("onnx-extract", src, {"inputs": ["a"], "outputs": ["ya"]})   # deterministic
    sub = onnx.load_from_string(out)
    assert [n.name for n in sub.graph.node] == ["mma", "ra"]
    assert [i.name for i in sub.graph.input] == ["a"]
    assert [o.name for o in sub.graph.output] == ["ya"]
    assert [t.name for t in sub.graph.initializer] == ["wa"]
    assert sub.graph.initializer[0] == m.graph.initializer[0]          # weights untouched
    assert [v.name for v in sub.graph.value_info] == ["ma"]
    assert sub.opset_import == m.opset_import and sub.producer_name == "test"
    with pytest.raises(ValueError, match="need graph input 'b'"):
        dm.derive("onnx-extract", src, {"inputs": ["a"], "outputs": ["s"]})
    with pytest.raises(KeyError):
        dm.derive("onnx-extract", src, {"inputs": ["zz"], "outputs": ["ya"]})
    with pytest.raises(KeyError):
        dm.derive("onnx-extract", src, {"inputs": ["a"], "outputs": ["nope"]})


def test_onnx_meta_ppocr_alphabet():
    _, m = two_tower()
    src = m.SerializeToString()
    assert dm.derive("onnx-meta", src, {"key": "character", "format": "ppocr-chars"}) == b'["","a","b","c"," "]'
    assert dm.derive("onnx-meta", src, {"key": "character", "format": "text"}) == b"a\nb\nc\n"
    with pytest.raises(KeyError):
        dm.derive("onnx-meta", src, {"key": "missing"})
