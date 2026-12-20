#!/usr/bin/env python3
"""Dump the `character` metadata (the CTC dictionary) embedded in RapidOCR's PP-OCR recognition ONNX files.
No onnx package needed: ModelProto.metadata_props is field 14 (repeated {key=1, value=2}).
Usage: onnx_meta.py model.onnx out.chars.json"""
import sys
def varint(b, i):
    v = s = 0
    while True:
        c = b[i]; i += 1; v |= (c & 0x7F) << s; s += 7
        if c < 0x80: return v, i
def fields(b):
    i = 0
    while i < len(b):
        tag, i = varint(b, i); f, wt = tag >> 3, tag & 7
        if wt == 0: v, i = varint(b, i)
        elif wt == 2: n, i = varint(b, i); v = b[i:i + n]; i += n
        elif wt == 5: v = b[i:i + 4]; i += 4
        elif wt == 1: v = b[i:i + 8]; i += 8
        else: raise ValueError(wt)
        yield f, wt, v
data = open(sys.argv[1], 'rb').read()
meta = {}
for f, wt, v in fields(data):
    if f == 14 and wt == 2:
        kv = {ff: vv for ff, _, vv in fields(v)}; meta[kv[1].decode()] = kv.get(2, b'').decode('utf-8')
print({k: (len(v), v[:40]) for k, v in meta.items()})
if 'character' in meta and len(sys.argv) > 2:
    import json
    chars = meta['character'].split('\n')
    if chars and chars[-1] == '': chars.pop()
    alphabet = [''] + chars + [' ']     # CTC classes: 0 = blank, the model's characters, then the space PaddleOCR appends
    json.dump(alphabet, open(sys.argv[2], 'w', encoding='utf-8'), ensure_ascii=False); print('wrote', len(alphabet), 'classes ->', sys.argv[2])
