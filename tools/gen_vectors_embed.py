#!/usr/bin/env python3
"""Generate tests/vectors/embed.json, the meaning-search core vectors (docs/V2-PLAN.md §7.4). Owner: W1-ENGINE.

    python tools/gen_vectors_embed.py            write tests/vectors/embed.json
    python tools/gen_vectors_embed.py --check    regenerate in memory; exit 1 if the committed file differs

Self-contained: a synthetic vocabulary (about 200 tokens) and a synthetic int8 table built here, so CI downloads no
model. mac/sift/core/embed.py is the source of truth; site/app/engine/core/embed.js must reproduce every `out`.

Encodings (shared with tests/js/core/embed.test.mjs and tests/py/core/test_embed.py):
- "table": base64 of the SIFTE8 file built from "vocab" (rows = len(vocab), dims = DIMS here).
- f32 vectors: base64 of little-endian float32; f16 vectors: base64 of little-endian float16; "f64": base64 of
  little-endian float64 (so infinities and NaN survive JSON).
- quantize cases carry the input matrix as f32 and the expected table file as base64 ("safetensors" cases carry a
  whole safetensors file; Python only, the browser never quantises).
"""
from __future__ import annotations

import argparse
import base64
import json
import math
import struct
import sys
from array import array
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "mac"))

from sift.core import embed  # noqa: E402

OUT = ROOT / "tests" / "vectors" / "embed.json"
DIMS = 16


def b64(b: bytes) -> str:
    return base64.b64encode(bytes(b)).decode()


def f32b(vals) -> str:
    return b64(array("f", vals).tobytes())


def f64b(vals) -> str:
    return b64(struct.pack(f"<{len(vals)}d", *vals))


def dumps(obj) -> str:
    return json.dumps(obj, sort_keys=True, indent=1, ensure_ascii=False) + "\n"


# --------------------------------------------------------------------------------------------------- inputs
def make_vocab() -> list[str]:
    v = ["[PAD]", "[UNK]", "[CLS]", "[SEP]", "[MASK]"]
    v += list("!\"#$%&'()*+,-./:;<=>?@[\\]^_`{|}~")
    v += list("0123456789")
    v += list("abcdefghijklmnopqrstuvwxyz")
    v += ["##" + c for c in "abcdefghijklmnopqrstuvwxyz"]
    v += ["##" + c for c in "0123456789"]
    v += ["the", "a", "of", "and", "to", "in", "is", "for", "on", "with", "from", "at", "by", "my", "your",
          "invoice", "bill", "plumb", "##er", "##ing", "##s", "##ed", "##ly", "water", "pipe", "leak", "repair",
          "rent", "##al", "contract", "lease", "agree", "##ment", "draft", "harbor", "harbour", "ferry", "time",
          "##table", "photo", "dog", "beach", "receipt", "cafe", "resume", "naive", "uber", "stra", "##ße",
          "東", "京", "日", "本", "def", "function", "return", "parse", "##_", "self", "import", "meeting", "notes",
          "budget", "q", "##3", "2024", "tax", "##es", "call", "said", "screen", "record", "##ings", "light",
          "##house", "keeper", "storm", "storms", "wrote", "about", "un", "##know", "##n", "word", "##piece",
          "token", "##izer", "über", "é", "ab", "##c", "abc", "##abc", "x", "##x", "##xx", "##xxx", "hello",
          "world", "café", "zoë", "gr", "##üß", "naïve", "e", "##e", "mail", "@", "dot", "com", "http", "https"]
    seen: set[str] = set()
    out = []
    for t in v:
        if t not in seen:
            seen.add(t)
            out.append(t)
    return out


def synth_matrix(rows: int, dims: int) -> list[float]:
    """Deterministic float32 values in about [-1, 1]; row 0 ([PAD]) is all zero, row 2 has exact .5 ties."""
    vals: list[float] = []
    x = 12345
    for r in range(rows):
        for d in range(dims):
            if r == 0:
                vals.append(0.0)
                continue
            x = (x * 1103515245 + 12345) & 0x7FFFFFFF
            v = ((x >> 8) % 20001 - 10000) / 10000.0 * (1.0 + (r % 7) / 3.0)
            vals.append(v)
    # row 2: max 127 -> scale 1, so |x| = k + 0.5 sits exactly on a rounding tie (floor(|x| + 0.5) rounds up)
    tie = [127.0, -0.5, 0.5, 1.5, -2.5, 3.25, -126.5, 126.5, 0.0, -0.0, 64.5, -64.5, 10.0, -10.0, 0.49999997, 99.5]
    vals[2 * dims:3 * dims] = (tie * dims)[:dims]
    return [struct.unpack("<f", struct.pack("<f", v))[0] for v in vals]


def safetensors_bytes(vals: list[float], rows: int, dims: int, dtype: str = "F32") -> bytes:
    if dtype == "F32":
        data = array("f", vals).tobytes()
    else:
        data = embed.to_f16(vals)
    header = {"__metadata__": {"format": "pt"},
              "embeddings": {"dtype": dtype, "shape": [rows, dims], "data_offsets": [0, len(data)]}}
    h = json.dumps(header, separators=(",", ":")).encode()
    h += b" " * ((8 - len(h) % 8) % 8)
    return struct.pack("<Q", len(h)) + h + data


TOKENIZE_TEXTS = [
    "", "   ", "the", "The Plumber's invoice", "Bill from the plumber!", "plumbing, pipes & water-leak repair.",
    "Rental contract (draft 2)", "lease agreement", "Harbour ferry timetable 2024", "Café naïve Zoë Über straße",
    "東京は日本", "def parse_invoice(self): return x", "e-mail: me@example.com http://x.com",
    "tab\tseparated\nnew line\r\nand\u00a0nbsp\u2028sep", "zero\u200bwidth joiner\u200dhere", "bell\x07char",
    "unknownword zzz qqq", "x" * 100, "x" * 101, "abcabcabc", "ab abc abcd", "😀 emoji token", "MiXeD CaSe WoRdS",
    "a.b,c;d:e!f?g", "  leading and trailing  ", "Q3 budget meeting notes", "said on screen recordings",
    "\u0065\u0301t\u00e9", "\ufffdreplacement", "lighthouse keeper wrote about storms", "un known wordpiece tokenizer",
    "[CLS] hello [SEP] world [UNK] [PAD]x", "foo[MASK]bar", "[[CLS]]", "[cls] lower case is not special",
]


EMBED_TEXTS = [
    "", "zzz qqq", "the", "Bill from the plumber", "plumbing invoice", "Rental contract (draft 2)",
    "lease agreement", "dog on the beach photo", "Q3 budget meeting notes", "東京 日本", "def parse(self): return",
    "café naïve über", "lighthouse keeper wrote about storms", " ".join(["water pipe leak repair"] * 200),
    "[PAD]",
]


CHUNK_DOCS = [
    ({"title": "Lease agreement Draft 2", "content": "This lease is between the landlord and the tenant.\n\n"
      "The rent is due on the first day of every month. Late payment adds a fee.\n\n"
      "Either party may end the lease with sixty days notice in writing."}, {"chunkChars": 80, "maxChunks": 64}),
    ({"title": "IMG 0001", "ocr": "TOTAL 12.50\nCARD ****1234\nThank you for shopping with us today"},
     {"chunkChars": 40, "maxChunks": 64}),
    ({"content": "One sentence here. Another sentence follows it. A third one ends the paragraph? Yes it does! "
      "And then more words without any end at all just words and words and words"}, {"chunkChars": 50, "maxChunks": 64}),
    ({"content": "averyveryveryverylongtokenwithoutanyspacesthatgoesonandonandonforeverandever more words here ok"},
     {"chunkChars": 30, "maxChunks": 64}),
    ({"content": "東京は日本の首都です。大阪は西にあります。京都は古い都です。札幌は北にある大きな町です。"},
     {"chunkChars": 12, "maxChunks": 64}),
    ({"content": "😀 emoji first word then more words 😀😀 and astral 𝒳 letters count as one code point each fine"},
     {"chunkChars": 25, "maxChunks": 64}),
    ({"title": "Notes", "content": "a b c d e f g h i j k l m n o p q r s t u v w x y z " * 6,
      "ocr": "screen text one two three", "transcript": "we said hello to the world and then left"},
     {"chunkChars": 40, "maxChunks": 5}),
    ({"content": "   \n\n  \t  "}, {"chunkChars": 20, "maxChunks": 64}),
    ({"content": "Line one has words\nLine two has more words\n  \nLine four after a blank line with spaces\nend"},
     {"chunkChars": 45, "maxChunks": 64}),
    ({"transcript": "so we talked about the budget and the plan for next quarter and then we talked about hiring"},
     {"chunkChars": 1000, "maxChunks": 64}),
    ({"title": "", "content": "too short", "ocr": "x y", "transcript": "fine three words"},
     {"chunkChars": 1000, "maxChunks": 64}),
    ({"content": "Wait... what?! Really. Yes.\tTabs\tand\u00a0nbsp\u3000ideographic space also break words okay"},
     {"chunkChars": 20, "maxChunks": 64}),
]


F16_INPUTS = [0.0, -0.0, 1.0, -1.0, 0.1, -0.1, 0.5, 0.333333343267, 65504.0, 65519.99, 65520.0, 1e9, 1e-8, 6e-8,
              2.0 ** -24, 2.0 ** -25, 3 * 2.0 ** -25, 2.0 ** -14, 2.0 ** -14 - 2.0 ** -25, 1 + 2.0 ** -11,
              1 + 3 * 2.0 ** -11, 1 - 2.0 ** -12, 2047.5, 0.0625, -0.0625, math.inf, -math.inf, math.nan,
              0.70710678, -0.99999994, 1e-5, 6.1e-5]


def cosine_pairs(vocab, table):
    texts = ["Bill from the plumber", "plumbing invoice", "lease agreement", "Rental contract", "dog on the beach"]
    vecs = [embed.embed(t, vocab, table) for t in texts]
    out = []
    for i in range(len(vecs)):
        for j in range(i, len(vecs)):
            out.append((list(vecs[i]), list(vecs[j])))
    out.append(([0.0] * 4, [1.0, 0.0, 0.0, 0.0]))
    out.append(([1.0, 2.0, 3.0], [1.0, 2.0]))
    out.append(([1.0, -2.0, 3.5, 0.25], [-0.5, 2.0, 1.0, 4.0]))
    return out


# --------------------------------------------------------------------------------------------------- generate
def generate() -> str:
    tokens = make_vocab()
    vocab = embed.Vocab(tokens)
    rows = len(tokens)
    mat = synth_matrix(rows, DIMS)
    table = embed.quantize_rows(mat, rows, DIMS)
    table_bytes = table.to_bytes()
    assert embed.read_table(table_bytes).to_bytes() == table_bytes

    tokenize = []
    for t in TOKENIZE_TEXTS:
        tokenize.append({"text": t, "normalized": embed.normalize(t), "basic": embed.basic_tokenize(t),
                         "ids": embed.tokenize(t, vocab)})
    tokenize.append({"text": "the " * 600, "normalized": embed.normalize("the " * 600),
                     "basic": embed.basic_tokenize("the " * 600), "ids": embed.tokenize("the " * 600, vocab),
                     "note": "only the first 512 ids"})

    wordpiece = []
    for w in ["plumber", "plumbing", "plumbs", "unknown", "abcabc", "abcd", "zzz", "x" * 100, "x" * 101, "q3",
              "straße", "agreement", "timetable", "", "##s"]:
        wordpiece.append({"word": w, "ids": embed.wordpiece(w, vocab)})

    embeds = []
    for t in EMBED_TEXTS:
        v = embed.embed(t, vocab, table)
        embeds.append({"text": t, "ids": embed.tokenize(t, vocab),
                       "f32": None if v is None else f32b(v), "f16": None if v is None else b64(embed.to_f16(v))})
    embeds.append({"ids": [], "f32": None, "f16": None})
    embeds.append({"ids": [0, 0], "f32": None, "f16": None, "note": "all-zero rows give no vector"})
    embeds.append({"ids": [5, 9999, -1, 7], "f32": f32b(embed.embed_ids([5, 9999, -1, 7], table)),
                   "f16": b64(embed.to_f16(embed.embed_ids([5, 9999, -1, 7], table))), "note": "out of range ids skipped"})

    chunk_cases = []
    for doc, opts in CHUNK_DOCS:
        chunk_cases.append({"doc": doc, "opts": opts,
                            "out": embed.chunks(doc, chunk_chars=opts["chunkChars"], max_chunks=opts["maxChunks"])})

    quant = []
    small = [[0.1, -0.2, 0.3, -0.4], [0.0, 0.0, 0.0, 0.0], [1.0, -1.0, 0.5, -0.25], [3.0e-8, -1.0e-8, 2.0e-8, 0.0],
             [127.0, 0.5, 1.5, -2.5]]
    flat = [struct.unpack("<f", struct.pack("<f", v))[0] for r in small for v in r]
    quant.append({"rows": len(small), "dims": 4, "f32": f32b(flat), "table": b64(embed.quantize_rows(flat, len(small), 4).to_bytes())})
    quant.append({"rows": rows, "dims": DIMS, "f32": f32b(mat), "table": b64(table_bytes)})

    st = []
    st.append({"safetensors": b64(safetensors_bytes(flat, len(small), 4)),
               "table": b64(embed.quantize_safetensors(safetensors_bytes(flat, len(small), 4)).to_bytes())})
    st.append({"safetensors": b64(safetensors_bytes(mat, rows, DIMS, "F16")),
               "table": b64(embed.quantize_safetensors(safetensors_bytes(mat, rows, DIMS, "F16")).to_bytes())})

    f16 = []
    for v in F16_INPUTS:
        f16.append({"f64": f64b([v]), "bits": embed.f16_bits(v)})
    f16_back = []
    for h in [0x0000, 0x8000, 0x0001, 0x03FF, 0x0400, 0x3C00, 0xBC00, 0x3555, 0x7BFF, 0x7C00, 0xFC00]:
        f16_back.append({"bits": h, "f32": f32b([embed.f16_value(h)])})

    cos = []
    for a, b in cosine_pairs(vocab, table):
        cos.append({"a": f32b(a), "b": f32b(b), "out": embed.cosine(array("f", a), array("f", b))})

    doc = {
        "about": "core/embed vectors (docs/V2-PLAN.md section 7.4); generated by tools/gen_vectors_embed.py",
        "dims": DIMS, "vocab": tokens, "table": b64(table_bytes),
        "tokenize": tokenize, "wordpiece": wordpiece, "embed": embeds, "chunks": chunk_cases,
        "quantize": quant, "safetensors": st, "f16": f16, "f16Value": f16_back, "cosine": cos,
    }
    return dumps(doc)


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    ap.add_argument("--check", action="store_true", help="fail if the committed file differs from a fresh generation")
    a = ap.parse_args(argv)
    text = generate()
    if a.check:
        if not OUT.exists() or OUT.read_text(encoding="utf-8") != text:
            print("tests/vectors/embed.json is out of date (run python tools/gen_vectors_embed.py)", file=sys.stderr)
            return 1
        print("embed vectors up to date")
        return 0
    OUT.write_text(text, encoding="utf-8")
    print(f"wrote {OUT.relative_to(ROOT)}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
