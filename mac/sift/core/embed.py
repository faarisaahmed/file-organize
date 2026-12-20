"""Meaning search core: BERT WordPiece tokenizer, static int8 embedding table, chunker, float16 (docs/V2-PLAN.md §7.4).

Twin: site/app/engine/core/embed.js. This module is the source of truth; tests/vectors/embed.json is generated from it
by tools/gen_vectors_embed.py and both ports must reproduce it exactly.

Model: potion-base-8M (model2vec static embeddings). An embedding is the mean of the table rows of a text's WordPiece
ids, L2-normalised. Matching the model2vec reference (StaticModel.encode): no [CLS]/[SEP], [UNK] ids are dropped,
then the first 512 ids are kept.

Determinism (so both ports give identical bits): every sum runs in IEEE double precision in a fixed order (tokens in
order, then dimensions in order); the stored float32 scale of a row is widened to double; the result is rounded to
float32 once at the end. Quantisation: per row scale = float32(max|x| / 127) (1 when the row is all zero), then
q = clamp(sign(x) * floor(|x| / scale + 0.5), -127, 127), computed in double from the float32 inputs.

Int8 table file (embeddings.int8.bin, little-endian): bytes 0-7 magic b"SIFTE8\\0\\0"; u32 version 1; u32 rows;
u32 dims; u32 reserved 0; then f32 scale[rows]; then i8 q[rows*dims].
"""
from __future__ import annotations

import json
import math
import struct
import unicodedata
from array import array
from typing import Any, Iterable, Optional, Sequence

from sift.core import shared as _shared

MAGIC = b"SIFTE8\x00\x00"
VERSION = 1
HEADER_BYTES = 24
DIMS = 256                    # potion-base-8M; the code itself works for any table width
MAX_TOKENS = 512
MAX_WORD_CHARS = 100
UNK = "[UNK]"
CONT = "##"
# The tokenizer's added tokens: matched in the raw text before normalisation (HF tokenizers), when in the vocab.
SPECIALS = ("[PAD]", "[UNK]", "[CLS]", "[SEP]", "[MASK]")
COLUMNS = ("title", "content", "ocr", "transcript")
DEFAULT_CHUNK_CHARS = 1000
DEFAULT_MAX_CHUNKS = 64
MIN_WORDS = 3

# --------------------------------------------------------------------------------------------------- characters
# Rust char::is_whitespace (White_Space), the set the HF BERT normalizer and pre-tokenizer use.
_RUST_WS = frozenset("\t\n\x0b\x0c\r \x85\xa0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009"
                     "\u200a\u2028\u2029\u202f\u205f\u3000")
# Chunker whitespace: a fixed list (Python str.isspace and JS \s disagree on a few code points).
_CHUNK_WS = frozenset("\t\n\x0b\x0c\r \xa0\u2028\u2029\u3000")
_SENTENCE_END = frozenset(".!?\u2026")
_CJK_SENTENCE_END = frozenset("\u3002\uff01\uff1f")


def _is_control(c: str) -> bool:
    if c in "\t\n\r":
        return False
    return unicodedata.category(c)[0] == "C"


def _is_cjk(cp: int) -> bool:
    return (0x4E00 <= cp <= 0x9FFF or 0x3400 <= cp <= 0x4DBF or 0x20000 <= cp <= 0x2A6DF or 0x2A700 <= cp <= 0x2B73F
            or 0x2B740 <= cp <= 0x2B81F or 0x2B920 <= cp <= 0x2CEAF or 0xF900 <= cp <= 0xFAFF
            or 0x2F800 <= cp <= 0x2FA1F)


def _is_punct(c: str) -> bool:
    o = ord(c)
    if 33 <= o <= 47 or 58 <= o <= 64 or 91 <= o <= 96 or 123 <= o <= 126:
        return True
    return unicodedata.category(c)[0] == "P"


# --------------------------------------------------------------------------------------------------- tokenizer
class Vocab:
    """vocab.txt: one token per line; the id of a token is its line number."""

    __slots__ = ("tokens", "index", "unk_id", "specials")

    def __init__(self, tokens: Sequence[str]):
        self.tokens = list(tokens)
        self.index: dict[str, int] = {}
        for i, t in enumerate(self.tokens):
            self.index.setdefault(t, i)
        self.unk_id = self.index.get(UNK)
        self.specials = [t for t in SPECIALS if t in self.index]

    def __len__(self) -> int:
        return len(self.tokens)


def load_vocab(text: str | bytes) -> Vocab:
    if isinstance(text, (bytes, bytearray)):
        text = bytes(text).decode("utf-8")
    lines = text.split("\n")
    if lines and lines[-1] == "":
        lines.pop()
    return Vocab([ln[:-1] if ln.endswith("\r") else ln for ln in lines])


def normalize(text: str) -> str:
    """HF BertNormalizer(clean_text, handle_chinese_chars, strip_accents=lowercase, lowercase)."""
    out: list[str] = []
    for c in text or "":
        o = ord(c)
        if o == 0 or o == 0xFFFD or _is_control(c):
            continue
        if c in _RUST_WS:
            out.append(" ")
        elif _is_cjk(o):
            out.append(" " + c + " ")
        else:
            out.append(c)
    s = unicodedata.normalize("NFD", "".join(out))
    s = "".join(c for c in s if unicodedata.category(c) != "Mn")
    return s.lower()


def basic_tokenize(text: str) -> list[str]:
    """Normalise, then split on whitespace and around every punctuation character (HF BertPreTokenizer)."""
    words: list[str] = []
    cur: list[str] = []
    for c in normalize(text):
        if c in _RUST_WS:
            if cur:
                words.append("".join(cur))
                cur = []
        elif _is_punct(c):
            if cur:
                words.append("".join(cur))
                cur = []
            words.append(c)
        else:
            cur.append(c)
    if cur:
        words.append("".join(cur))
    return words


def wordpiece(word: str, vocab: Vocab) -> Optional[list[int]]:
    """Greedy longest-match-first WordPiece with '##' continuations; None when the word is [UNK]."""
    chars = list(word)
    n = len(chars)
    if n > MAX_WORD_CHARS:
        return None
    out: list[int] = []
    start = 0
    while start < n:
        end = n
        cur = None
        while start < end:
            sub = "".join(chars[start:end])
            if start > 0:
                sub = CONT + sub
            i = vocab.index.get(sub)
            if i is not None:
                cur = i
                break
            end -= 1
        if cur is None:
            return None
        out.append(cur)
        start = end
    return out


def split_specials(text: str, vocab: Vocab) -> list[tuple[bool, str]]:
    """[(is_special, piece)]: the vocab's special tokens ([CLS], [SEP], ...) found literally in the raw text are
    pieces of their own (leftmost, then longest), as the HF tokenizer's added tokens are."""
    text = text or ""
    if not vocab.specials or "[" not in text:
        return [(False, text)]
    out: list[tuple[bool, str]] = []
    pos = 0
    while True:
        best = None
        for sp in vocab.specials:
            i = text.find(sp, pos)
            if i >= 0 and (best is None or i < best[0] or (i == best[0] and len(sp) > len(best[1]))):
                best = (i, sp)
        if best is None:
            out.append((False, text[pos:]))
            return out
        if best[0] > pos:
            out.append((False, text[pos:best[0]]))
        out.append((True, best[1]))
        pos = best[0] + len(best[1])


def tokenize(text: str, vocab: Vocab, max_tokens: int = MAX_TOKENS) -> list[int]:
    """Token ids of `text` (no [CLS]/[SEP] added): [UNK] dropped (model2vec), then the first `max_tokens`."""
    ids: list[int] = []
    for special, piece in split_specials(text, vocab):
        pieces = [[vocab.index[piece]]] if special else [wordpiece(w, vocab) for w in basic_tokenize(piece)]
        for p in pieces:
            if p is None:
                continue
            for i in p:
                if i == vocab.unk_id:
                    continue
                ids.append(i)
                if len(ids) >= max_tokens:
                    return ids
    return ids


# --------------------------------------------------------------------------------------------------- table
class Table:
    """The int8 embedding table: scale[rows] (float32 values) and q (rows*dims signed bytes, row-major)."""

    __slots__ = ("rows", "dims", "scale", "q", "_np")

    def __init__(self, rows: int, dims: int, scale: Sequence[float], q: Any):
        self.rows = int(rows)
        self.dims = int(dims)
        self.scale = array("f", scale)
        self.q = q if isinstance(q, array) and q.typecode == "b" else array("b", bytes(q))
        if len(self.scale) != self.rows or len(self.q) != self.rows * self.dims:
            raise ValueError("embedding table: sizes do not match")
        self._np = None

    def to_bytes(self) -> bytes:
        return write_table(self.scale, self.q, self.rows, self.dims)


def read_table(buf: bytes | bytearray | memoryview) -> Table:
    b = bytes(buf)
    if len(b) < HEADER_BYTES or b[:8] != MAGIC:
        raise ValueError("embedding table: bad magic")
    version, rows, dims, reserved = struct.unpack_from("<IIII", b, 8)
    if version != VERSION:
        raise ValueError(f"embedding table: unsupported version {version}")
    if reserved != 0 or rows <= 0 or dims <= 0:
        raise ValueError("embedding table: bad header")
    want = HEADER_BYTES + rows * 4 + rows * dims
    if len(b) != want:
        raise ValueError(f"embedding table: {len(b)} bytes, expected {want}")
    scale = array("f")
    scale.frombytes(b[HEADER_BYTES:HEADER_BYTES + rows * 4])
    if struct.pack("=I", 1) != struct.pack("<I", 1):
        scale.byteswap()
    q = array("b")
    q.frombytes(b[HEADER_BYTES + rows * 4:])
    return Table(rows, dims, scale, q)


def write_table(scale: Iterable[float], q: Any, rows: int, dims: int) -> bytes:
    s = array("f", scale)
    if struct.pack("=I", 1) != struct.pack("<I", 1):
        s.byteswap()
    qb = q.tobytes() if isinstance(q, array) else bytes(q)
    if len(s) != rows or len(qb) != rows * dims:
        raise ValueError("embedding table: sizes do not match")
    return MAGIC + struct.pack("<IIII", VERSION, rows, dims, 0) + s.tobytes() + qb


def _f32(x: float) -> float:
    return struct.unpack("<f", struct.pack("<f", x))[0]


def quantize_rows(values: Sequence[float], rows: int, dims: int) -> Table:
    """Quantise a row-major float32 matrix (any sequence of floats, read as float32) with the §7.4 rule."""
    try:
        import numpy as np
    except ImportError:  # pragma: no cover - numpy ships with the Mac app
        np = None
    if np is not None:
        x = np.asarray(values, dtype=np.float32).reshape(rows, dims).astype(np.float64)
        a = np.abs(x)
        m = a.max(axis=1)
        scale = (m / 127.0).astype(np.float32)
        scale[m == 0] = 1.0
        q = np.floor(a / scale.astype(np.float64)[:, None] + 0.5)
        q = np.minimum(q, 127.0) * np.sign(x)
        q = q.astype(np.int8)
        return Table(rows, dims, scale.tolist(), array("b", q.tobytes()))
    vals = array("f", values)
    scale_out: list[float] = []
    q_out = array("b")
    for r in range(rows):
        row = vals[r * dims:(r + 1) * dims]
        m = max(abs(v) for v in row) if dims else 0.0
        s = _f32(m / 127.0) if m != 0 else 1.0
        scale_out.append(s)
        for v in row:
            k = min(math.floor(abs(v) / s + 0.5), 127)
            q_out.append(-k if v < 0 else k)
    return Table(rows, dims, scale_out, q_out)


def parse_safetensors(buf: bytes, name: str = "embeddings") -> tuple[list[int], str, memoryview]:
    """(shape, dtype, raw bytes) of tensor `name` in a safetensors file."""
    b = memoryview(bytes(buf))
    if len(b) < 8:
        raise ValueError("safetensors: too short")
    (n,) = struct.unpack_from("<Q", b, 0)
    if n <= 0 or 8 + n > len(b):
        raise ValueError("safetensors: bad header length")
    header = json.loads(bytes(b[8:8 + n]).decode("utf-8"))
    t = header.get(name)
    if not isinstance(t, dict):
        raise ValueError(f"safetensors: no tensor {name!r}")
    start, end = t["data_offsets"]
    data = b[8 + n + start:8 + n + end]
    return list(t["shape"]), str(t["dtype"]), data


def quantize_safetensors(buf: bytes, name: str = "embeddings") -> Table:
    """Quantise the fp32 (or fp16) `embeddings` tensor of model.safetensors in memory (the Mac, wave 3)."""
    shape, dtype, data = parse_safetensors(buf, name)
    if len(shape) != 2:
        raise ValueError("safetensors: the embeddings tensor must be 2-D")
    rows, dims = int(shape[0]), int(shape[1])
    if dtype == "F32":
        vals = array("f")
        vals.frombytes(bytes(data))
        if struct.pack("=I", 1) != struct.pack("<I", 1):
            vals.byteswap()
    elif dtype == "F16":
        vals = array("f", from_f16(bytes(data)))
    else:
        raise ValueError(f"safetensors: unsupported dtype {dtype}")
    if len(vals) != rows * dims:
        raise ValueError("safetensors: tensor size does not match its shape")
    return quantize_rows(vals, rows, dims)


# --------------------------------------------------------------------------------------------------- embed
def embed_ids(ids: Sequence[int], table: Table) -> Optional[array]:
    """Mean of the dequantised rows of `ids`, L2-normalised, as float32 (array('f')); None when empty or zero."""
    ids = [int(i) for i in ids if 0 <= int(i) < table.rows]
    if not ids:
        return None
    dims = table.dims
    try:
        import numpy as np
    except ImportError:  # pragma: no cover
        np = None
    if np is not None:
        if table._np is None:
            table._np = (np.frombuffer(table.q.tobytes(), dtype=np.int8).reshape(table.rows, dims),
                         np.asarray(table.scale, dtype=np.float32).astype(np.float64))
        qm, sc = table._np
        acc = np.zeros(dims, dtype=np.float64)
        for i in ids:                       # one token at a time: the same additions, in the same order, as JS
            acc += qm[i].astype(np.float64) * sc[i]
        sums = acc.tolist()
    else:
        sums = [0.0] * dims
        q = table.q
        for i in ids:
            s = float(table.scale[i])
            base = i * dims
            for d in range(dims):
                sums[d] += q[base + d] * s
    n = float(len(ids))
    mean = [v / n for v in sums]
    ss = 0.0
    for v in mean:
        ss += v * v
    norm = math.sqrt(ss)
    if norm == 0.0:
        return None
    return array("f", [v / norm for v in mean])


def embed(text: str, vocab: Vocab, table: Table) -> Optional[array]:
    return embed_ids(tokenize(text, vocab), table)


# --------------------------------------------------------------------------------------------------- chunker
def _is_word_char(c: str) -> bool:
    return unicodedata.category(c)[0] in "LNM"


def count_words(chars: Sequence[str]) -> int:
    """Runs of letters, digits and marks; every CJK ideograph or kana counts as a word of its own."""
    n = 0
    inside = False
    for c in chars:
        o = ord(c)
        if _is_cjk(o) or 0x3040 <= o <= 0x30FF:
            n += 1
            inside = False
            continue
        w = _is_word_char(c)
        if w and not inside:
            n += 1
        inside = w
    return n


def _break_at(a: list[str], pos: int, limit: int, n: int, chunk_chars: int) -> int:
    """Where the chunk that starts at `pos` ends: the last paragraph break, else line break, else sentence end, else
    space in the second half of the window [pos, limit]; else a hard cut at `limit`."""
    lo = pos + max(1, chunk_chars // 2)
    # paragraph: '\n' followed (after spaces, tabs, CRs) by another '\n'; cut before the first '\n'
    for i in range(min(limit, n - 1), lo - 1, -1):
        if a[i] == "\n":
            j = i + 1
            while j < n and a[j] in " \t\r":
                j += 1
            if j < n and a[j] == "\n":
                return i
    for i in range(min(limit, n - 1), lo - 1, -1):
        if a[i] == "\n":
            return i
    for b in range(limit, lo - 1, -1):         # sentence end: cut after the punctuation
        i = b - 1
        if i < pos:
            break
        c = a[i]
        if c in _CJK_SENTENCE_END or (c in _SENTENCE_END and (b == n or a[b] in _CHUNK_WS)):
            return b
    for i in range(min(limit, n - 1), lo - 1, -1):
        if a[i] in _CHUNK_WS:
            return i
    return limit


def split_text(text: str, chunk_chars: int) -> list[tuple[int, int]]:
    """Code-point spans [start, end) of the pieces of `text` (each <= chunk_chars, trimmed of whitespace)."""
    a = list(text or "")
    n = len(a)
    out: list[tuple[int, int]] = []
    pos = 0
    chunk_chars = max(1, int(chunk_chars))
    while pos < n:
        while pos < n and a[pos] in _CHUNK_WS:
            pos += 1
        if pos >= n:
            break
        limit = pos + chunk_chars
        cut = n if limit >= n else _break_at(a, pos, limit, n, chunk_chars)
        if cut <= pos:
            cut = min(n, limit)
        end = cut
        while end > pos and a[end - 1] in _CHUNK_WS:
            end -= 1
        if end > pos:
            out.append((pos, end))
        pos = cut
    return out


def chunks(doc: dict, chunk_chars: Optional[int] = None, max_chunks: Optional[int] = None,
           shared: Optional[dict] = None) -> list[dict]:
    """[{col, charStart, charEnd, text}] over doc['title'] (one chunk), content, ocr and transcript. Pieces with
    fewer than 3 words are dropped; at most max_chunks per file; offsets in code points."""
    if chunk_chars is None:
        chunk_chars = int(_shared.C(shared, "embed.chunkChars", DEFAULT_CHUNK_CHARS))
    if max_chunks is None:
        max_chunks = int(_shared.C(shared, "embed.maxChunks", DEFAULT_MAX_CHUNKS))
    out: list[dict] = []
    for col in COLUMNS:
        text = (doc or {}).get(col) or ""
        if not isinstance(text, str) or not text:
            continue
        a = list(text)
        for s, e in split_text(text, chunk_chars):
            if len(out) >= max_chunks:
                return out
            piece = a[s:e]
            if count_words(piece) < MIN_WORDS:
                continue
            out.append({"col": col, "charStart": s, "charEnd": e, "text": "".join(piece)})
            if col == "title":
                break
    return out


# --------------------------------------------------------------------------------------------------- float16
def _round_even(v: float) -> int:
    f = math.floor(v)
    d = v - f
    if d > 0.5:
        return f + 1
    if d < 0.5:
        return f
    return f if f % 2 == 0 else f + 1


def f16_bits(x: float) -> int:
    """IEEE half bits of x, round to nearest even (overflow -> infinity)."""
    if x != x:
        return 0x7E00
    sign = 0x8000 if (x < 0 or (x == 0 and math.copysign(1.0, x) < 0)) else 0
    a = abs(x)
    if a == math.inf:
        return sign | 0x7C00
    if a < 2.0 ** -14:
        return sign | _round_even(a * 2.0 ** 24)          # subnormal (1024 becomes the smallest normal)
    m, e = math.frexp(a)                                   # a = m * 2**e, 0.5 <= m < 1
    e -= 1
    r = _round_even((m * 2.0 - 1.0) * 1024.0)
    if r == 1024:
        r = 0
        e += 1
    if e > 15:
        return sign | 0x7C00
    return sign | ((e + 15) << 10) | r


def f16_value(h: int) -> float:
    sign = -1.0 if h & 0x8000 else 1.0
    e = (h >> 10) & 0x1F
    m = h & 0x3FF
    if e == 0:
        return sign * m * 2.0 ** -24
    if e == 31:
        return sign * math.inf if m == 0 else math.nan
    return sign * (1.0 + m / 1024.0) * 2.0 ** (e - 15)


def to_f16(vec: Iterable[float]) -> bytes:
    """float16 little-endian bytes of a vector."""
    out = bytearray()
    for v in vec:
        out += struct.pack("<H", f16_bits(float(v)))
    return bytes(out)


def from_f16(b: bytes) -> array:
    """float32 values (array('f')) of float16 little-endian bytes."""
    bb = bytes(b)
    if len(bb) % 2:
        raise ValueError("float16 bytes must have an even length")
    return array("f", [f16_value(h) for (h,) in struct.iter_unpack("<H", bb)])


def cosine(a: Sequence[float], b: Sequence[float]) -> float:
    """Cosine similarity in double precision (sums in order); 0.0 when a vector is zero or the lengths differ."""
    if len(a) != len(b) or not len(a):
        return 0.0
    dot = na = nb = 0.0
    for x, y in zip(a, b):
        x = float(x)
        y = float(y)
        dot += x * y
        na += x * x
        nb += y * y
    if na == 0.0 or nb == 0.0:
        return 0.0
    return dot / (math.sqrt(na) * math.sqrt(nb))
