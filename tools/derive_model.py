#!/usr/bin/env python3
"""Derived model files for site/app/shared/models-web.json (docs/V2-PLAN.md §7.4, §7.7). Owner: W1-INFRA.

    derive_model.py <op> --in <source file> --out <derived file> [--args '<json object>']

Build time only: tools/build-site.mjs runs it in node_modules/.cache/sift-derive-venv (requirements-build.txt,
hash-pinned) for every catalogue file with a "derive" entry, then checks the output against the pinned bytes and
SHA-256. Every op is deterministic for a pinned input and the pinned tool versions (no timestamps, no random ids,
fixed JSON formatting), so CI and a developer machine produce identical bytes.

Ops
  static-int8   args {"tensor": "embeddings"}: an F32 2-D tensor of a .safetensors file -> the Sift int8 table:
                little-endian; bytes 0-7 magic b"SIFTE8\\0\\0"; u32 version 1; u32 rows; u32 dims; u32 reserved 0;
                then f32 scale[rows]; then i8 q[rows*dims] (row-major).
                Per row: scale = f32(max|x| / 127) (1 when the row is all zero); q = sign(x) * floor(|x| / scale + 0.5)
                (round half away from zero) clamped to [-127, 127]. The division and rounding are evaluated in
                float64 with the stored f32 scale, exactly what JavaScript does with Math.fround(max / 127) and
                Math.floor(Math.abs(x) / scale + 0.5). Dequantised value = q * scale.
  onnx-extract  args {"inputs": [...], "outputs": [...]}: the sub-graph of an ONNX model that computes `outputs` from
                `inputs` (e.g. one tower of a two-tower CLIP export). Nodes keep their original order and attributes,
                initializers and value_info are copied unchanged (weights are not touched); model-level fields
                (IR version, opsets, producer, metadata) are kept. Fails if a requested name is missing or the
                outputs need a graph input that is not listed.
  onnx-meta     args {"key": "character", "format": "ppocr-chars" | "text"}: one metadata_props entry of an ONNX
                model. "ppocr-chars" writes the CTC alphabet of a PaddleOCR recognition model as compact UTF-8 JSON:
                ["" (blank), ...the model's characters (one per line in the metadata)..., " "] (PaddleOCR appends
                the space class); "text" writes the value as UTF-8.
"""
from __future__ import annotations

import argparse
import json
import struct
import sys
from pathlib import Path

MAGIC = b"SIFTE8\0\0"
VERSION = 1


# --- static-int8 -------------------------------------------------------------------------------------------------

def read_safetensors_tensor(data: bytes, name: str):
    """(dtype, shape, raw bytes) of one tensor of a .safetensors file (no safetensors package needed)."""
    if len(data) < 8:
        raise ValueError("not a safetensors file (too short)")
    (n,) = struct.unpack("<Q", data[:8])
    if n > len(data) - 8 or n > 100 * 1024 * 1024:
        raise ValueError("not a safetensors file (bad header length)")
    header = json.loads(data[8:8 + n].decode("utf-8"))
    if name not in header:
        raise KeyError(f"tensor {name!r} not in safetensors file (has {sorted(k for k in header if k != '__metadata__')})")
    t = header[name]
    start, end = t["data_offsets"]
    base = 8 + n
    raw = data[base + start:base + end]
    if len(raw) != end - start:
        raise ValueError(f"tensor {name!r} is truncated")
    return t["dtype"], list(t["shape"]), raw


def quantize_int8(x):
    """numpy float32 [rows, dims] -> (float32 scales [rows], int8 q [rows, dims]) by the rule in the module doc."""
    import numpy as np

    x = np.asarray(x, dtype=np.float32)
    if x.ndim != 2:
        raise ValueError(f"expected a 2-D tensor, got shape {x.shape}")
    if not np.all(np.isfinite(x)):
        raise ValueError("tensor has NaN or infinite values")
    maxabs = np.max(np.abs(x), axis=1) if x.shape[1] else np.zeros(x.shape[0], dtype=np.float32)
    scale = (maxabs.astype(np.float64) / 127.0).astype(np.float32)
    scale[maxabs == 0] = np.float32(1.0)
    mag = np.floor(np.abs(x).astype(np.float64) / scale.astype(np.float64)[:, None] + 0.5)
    mag = np.minimum(mag, 127.0)
    q = (np.sign(x).astype(np.float64) * mag).astype(np.int8)
    return scale, q


def int8_table_bytes(x) -> bytes:
    import numpy as np

    scale, q = quantize_int8(x)
    rows, dims = q.shape
    head = MAGIC + struct.pack("<IIII", VERSION, rows, dims, 0)
    return head + scale.astype("<f4").tobytes() + np.ascontiguousarray(q).tobytes()


def op_static_int8(src: bytes, args: dict) -> bytes:
    import numpy as np

    name = args.get("tensor", "embeddings")
    dtype, shape, raw = read_safetensors_tensor(src, name)
    if dtype != "F32":
        raise ValueError(f"tensor {name!r} is {dtype}; static-int8 needs F32")
    if len(shape) != 2:
        raise ValueError(f"tensor {name!r} has shape {shape}; static-int8 needs 2-D")
    x = np.frombuffer(raw, dtype="<f4").reshape(shape)
    return int8_table_bytes(x)


# --- onnx-extract ------------------------------------------------------------------------------------------------

def extract_subgraph(model, inputs: list[str], outputs: list[str]):
    """A new ModelProto computing `outputs` from `inputs` (see the module doc)."""
    import onnx

    g = model.graph
    if g.sparse_initializer:
        raise ValueError("sparse initializers are not supported")
    graph_inputs = {vi.name: vi for vi in g.input}
    graph_outputs = {vi.name: vi for vi in g.output}
    value_info = {vi.name: vi for vi in g.value_info}
    inits = {t.name: t for t in g.initializer}
    producer = {}
    for i, node in enumerate(g.node):
        for o in node.output:
            if o:
                producer[o] = i
    for name in inputs:
        if name not in graph_inputs:
            raise KeyError(f"input {name!r} is not a graph input (has {sorted(graph_inputs)})")
    for name in outputs:
        if name not in producer and name not in graph_inputs:
            raise KeyError(f"output {name!r} is not produced by the graph")

    def node_inputs(node):
        names = [n for n in node.input if n]
        # sub-graphs (If/Loop/Scan) may read outer-scope values
        for a in node.attribute:
            for sg in ([a.g] if a.type == onnx.AttributeProto.GRAPH else list(a.graphs)):
                local = {vi.name for vi in sg.input} | {t.name for t in sg.initializer}
                for sn in sg.node:
                    local.update(o for o in sn.output if o)
                for sn in sg.node:
                    names.extend(n for n in sn.input if n and n not in local)
        return names

    keep = set()
    needed_inputs = set()
    used_inits = set()
    stack = list(outputs)
    seen = set()
    while stack:
        name = stack.pop()
        if name in seen:
            continue
        seen.add(name)
        if name in inputs:
            needed_inputs.add(name)
            continue
        if name in inits:
            used_inits.add(name)
            continue
        if name in graph_inputs:
            raise ValueError(f"outputs {outputs} need graph input {name!r}, which is not in inputs {inputs}")
        if name not in producer:
            raise ValueError(f"value {name!r} has no producer")
        i = producer[name]
        if i in keep:
            continue
        keep.add(i)
        stack.extend(node_inputs(g.node[i]))

    nodes = [g.node[i] for i in sorted(keep)]
    produced = {o for n in nodes for o in n.output if o}
    out_vi = []
    for name in outputs:
        vi = graph_outputs.get(name) or value_info.get(name)
        out_vi.append(vi if vi is not None else onnx.helper.make_empty_tensor_value_info(name))
    new_graph = onnx.GraphProto()
    new_graph.name = g.name
    new_graph.doc_string = g.doc_string
    new_graph.node.extend(nodes)
    new_graph.input.extend(graph_inputs[n] for n in inputs)
    new_graph.output.extend(out_vi)
    new_graph.initializer.extend(t for t in g.initializer if t.name in used_inits)
    new_graph.value_info.extend(vi for vi in g.value_info if vi.name in produced and vi.name not in outputs)

    m = onnx.ModelProto()
    m.ir_version = model.ir_version
    m.opset_import.extend(model.opset_import)
    m.producer_name = model.producer_name
    m.producer_version = model.producer_version
    m.domain = model.domain
    m.model_version = model.model_version
    m.doc_string = model.doc_string
    m.metadata_props.extend(model.metadata_props)
    m.functions.extend(model.functions)
    m.graph.CopyFrom(new_graph)
    return m


def op_onnx_extract(src: bytes, args: dict) -> bytes:
    import onnx

    inputs = list(args.get("inputs") or [])
    outputs = list(args.get("outputs") or [])
    if not inputs or not outputs:
        raise ValueError("onnx-extract needs args.inputs and args.outputs")
    model = onnx.load_from_string(src)
    sub = extract_subgraph(model, inputs, outputs)
    onnx.checker.check_model(sub)
    return sub.SerializeToString(deterministic=True)


# --- onnx-meta ---------------------------------------------------------------------------------------------------

def op_onnx_meta(src: bytes, args: dict) -> bytes:
    import onnx

    key = args.get("key", "character")
    fmt = args.get("format", "text")
    model = onnx.load_from_string(src)
    meta = {p.key: p.value for p in model.metadata_props}
    if key not in meta:
        raise KeyError(f"metadata key {key!r} not in model (has {sorted(meta)})")
    value = meta[key]
    if fmt == "text":
        return value.encode("utf-8")
    if fmt == "ppocr-chars":
        chars = value.split("\n")
        if chars and chars[-1] == "":
            chars.pop()
        alphabet = [""] + chars + [" "]
        return json.dumps(alphabet, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
    raise ValueError(f"unknown onnx-meta format {fmt!r}")


OPS = {"static-int8": op_static_int8, "onnx-extract": op_onnx_extract, "onnx-meta": op_onnx_meta}


def derive(op: str, src: bytes, args: dict | None = None) -> bytes:
    if op not in OPS:
        raise ValueError(f"unknown op {op!r} (ops: {', '.join(sorted(OPS))})")
    return OPS[op](src, dict(args or {}))


def main(argv: list[str] | None = None) -> int:
    p = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    p.add_argument("op", choices=sorted(OPS))
    p.add_argument("--in", dest="src", required=True)
    p.add_argument("--out", required=True)
    p.add_argument("--args", default="{}")
    a = p.parse_args(argv)
    args = json.loads(a.args)
    if not isinstance(args, dict):
        raise SystemExit("--args must be a JSON object")
    out = derive(a.op, Path(a.src).read_bytes(), args)
    dest = Path(a.out)
    dest.parent.mkdir(parents=True, exist_ok=True)
    tmp = dest.with_name(dest.name + ".part")
    tmp.write_bytes(out)
    tmp.replace(dest)
    print(f"derive_model: {a.op} -> {dest.name} ({len(out)} bytes)")
    return 0


if __name__ == "__main__":
    sys.exit(main())
