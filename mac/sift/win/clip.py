"""Photo search and photo labels with TinyCLIP-39M on ONNX Runtime: the rules and numbers of site/app/engine/web/ml/clip.js in numpy,
so a photo gets the same labels and answers the same searches as in the browser app.

One pinned file holds both halves of the model; `only_execute_path_to_fetches` runs the one that is asked for.
"""
from __future__ import annotations

import json
import re
import threading
import unicodedata
from functools import lru_cache
from pathlib import Path
from typing import Any, Optional, Sequence

import numpy as np

MODEL_ID = "tinyclip-39m"
TAG = "tinyclip-39m@3db5c5bb"                    # written with every image vector (clip.js CLIP_TAG)
MODEL_FILE, TOKENIZER_FILE = "model_quantized.onnx", "tokenizer.json"
DIM, SIDE, MAX_TOKENS = 512, 224, 77
MEAN = np.array([0.48145466, 0.4578275, 0.40821073], np.float32)
STD = np.array([0.26862954, 0.26130258, 0.27577711], np.float32)
START, END = 49406, 49407
WEAK_COS, SURE_COS, LOGIT_SCALE = 0.17, 0.22, 100.0
ALSO = {"invoice": "document"}
MIN_COS, MARGIN = 0.25, 0.02                     # when a photo answers a search (clip.js SEARCH)
_SPLIT = re.compile(r"'s|'t|'re|'ve|'m|'ll|'d|[^\W\d_]+|\d|(?:[^\s\w]|_)+")


# ------------------------------------------------------------------------------------------------ text -> tokens
@lru_cache(maxsize=1)
def _byte_letters() -> dict[int, str]:
    """The printable letter that stands for each byte (GPT-2's table)."""
    keep = [*range(33, 127), *range(161, 173), *range(174, 256)]
    out, n = {b: chr(b) for b in keep}, 0
    for b in range(256):
        if b not in out:
            out[b] = chr(256 + n)
            n += 1
    return out


class Tokenizer:
    def __init__(self, doc: dict) -> None:
        m = doc["model"]
        self.vocab: dict[str, int] = m["vocab"]
        self.rank = {tuple(x if isinstance(x, list) else x.split(" ")): i for i, x in enumerate(m["merges"])}
        self._cache: dict[str, list[int]] = {}

    def _word(self, w: str) -> list[int]:
        if w in self._cache:
            return self._cache[w]
        t = _byte_letters()
        parts = [t[b] for b in w.encode("utf-8")]
        parts[-1] += "</w>"
        while len(parts) > 1:
            best = min(((self.rank.get((a, b), 1 << 30), i) for i, (a, b) in enumerate(zip(parts, parts[1:]))))
            if best[0] == 1 << 30:
                break
            pair = (parts[best[1]], parts[best[1] + 1])
            out, i = [], 0
            while i < len(parts):
                if i + 1 < len(parts) and (parts[i], parts[i + 1]) == pair:
                    out.append(parts[i] + parts[i + 1])
                    i += 2
                else:
                    out.append(parts[i])
                    i += 1
            parts = out
        ids = [self.vocab.get(p, END) for p in parts]
        if len(self._cache) < 5000:
            self._cache[w] = ids
        return ids

    def ids(self, text: str) -> list[int]:
        s = re.sub(r"\s+", " ", unicodedata.normalize("NFC", text)).lower()
        out = [i for w in _SPLIT.findall(s) for i in self._word(w)]
        return [START, *out[:MAX_TOKENS - 2], END]


# ------------------------------------------------------------------------------------------------ picture -> numbers
def pixels(rgb: np.ndarray) -> np.ndarray:
    """H x W x 3 uint8 -> 1 x 3 x 224 x 224: the short side becomes 224, the middle square is kept."""
    from PIL import Image
    h, w = rgb.shape[:2]
    s = SIDE / min(w, h)
    im = Image.fromarray(rgb).resize((max(SIDE, round(w * s)), max(SIDE, round(h * s))), Image.BICUBIC)
    x, y = (im.width - SIDE) // 2, (im.height - SIDE) // 2
    a = np.asarray(im.crop((x, y, x + SIDE, y + SIDE)), np.float32) / 255.0
    return ((a - MEAN) / STD).transpose(2, 0, 1)[None]


def unit(a: np.ndarray) -> np.ndarray:
    n = np.linalg.norm(a, axis=-1, keepdims=True)
    return (a / np.where(n > 0, n, 1)).astype(np.float32)


def _words() -> Path:
    from sift.win import models
    d = models.folder("clip-words")
    if d is None:
        raise FileNotFoundError("the photo model's word list is not installed")
    return d


# ------------------------------------------------------------------------------------------------ the model
class Clip:
    def __init__(self, folder: Any, threads: int = 0) -> None:
        import onnxruntime as ort
        if hasattr(ort, "disable_telemetry_events"):
            ort.disable_telemetry_events()
        o = ort.SessionOptions()
        o.intra_op_num_threads, o.inter_op_num_threads, o.log_severity_level = threads, 1, 3
        d = Path(folder)
        self._s = ort.InferenceSession((d / MODEL_FILE).read_bytes(), o, providers=["CPUExecutionProvider"])
        self._only = ort.RunOptions()
        self._only.only_execute_path_to_fetches = True
        self.tokens = Tokenizer(json.loads((_words() / TOKENIZER_FILE).read_text("utf-8")))

    def _run(self, out: str, ids: np.ndarray, mask: np.ndarray, px: np.ndarray) -> np.ndarray:
        return self._s.run([out], {"input_ids": ids, "attention_mask": mask, "pixel_values": px}, self._only)[0]

    def image(self, rgb: np.ndarray) -> np.ndarray:
        one = np.ones((1, 1), np.int64)
        return unit(self._run("image_embeds", one, one, pixels(rgb)))[0]

    def texts(self, texts: Sequence[str], batch: int = 32) -> np.ndarray:
        out, no_picture = [], np.zeros((1, 3, SIDE, SIDE), np.float32)
        for i in range(0, len(texts), batch):
            rows = [self.tokens.ids(t) for t in texts[i:i + batch]]
            n = max(map(len, rows))
            ids = np.array([r + [END] * (n - len(r)) for r in rows], np.int64)
            mask = np.array([[1] * len(r) + [0] * (n - len(r)) for r in rows], np.int64)
            out.append(unit(self._run("text_embeds", ids, mask, no_picture)))
        return np.concatenate(out)


_lock = threading.Lock()
_loaded: Optional[tuple[str, Clip, "Table"]] = None


class Table:
    """The label vocabulary: every prompt of labels.json (`mobileclip`) with its vector."""

    def __init__(self, clip: Clip) -> None:
        from sift.core import shared
        rows = [(p, c) for p, c in shared.load()["labels"]["mobileclip"].items() if c]
        self.labels = [c for _, c in rows]
        self.emb = clip.texts([f"a photo of {p}" for p, _ in rows])


def get(folder: Any) -> tuple[Clip, Table]:
    """The process's one model and vocabulary (about two seconds the first time)."""
    global _loaded
    with _lock:
        if _loaded is None or _loaded[0] != str(folder):
            from sift.win.models import threads
            c = Clip(folder, threads())
            _loaded = (str(folder), c, Table(c))
        return _loaded[1], _loaded[2]


def drop() -> None:
    global _loaded
    with _lock:
        _loaded = None


# ------------------------------------------------------------------------------------------------ labels
def rank(scores: np.ndarray, labels: Sequence[str], top: int = 8) -> list[dict]:
    """Cosines of a picture with every prompt -> [{label, confidence}] best first (clip.js rank)."""
    p = np.exp(LOGIT_SCALE * (scores - scores.max()))
    p = p / p.sum()
    by: dict[str, list[float]] = {}
    for share, cos, label in zip(p.tolist(), scores.tolist(), labels):
        for name in (label, ALSO.get(label)):
            if name:
                x = by.setdefault(name, [0.0, -1.0])
                x[0] += share
                x[1] = max(x[1], cos)
    out = [{"label": k, "confidence": round(min(1.0, s) * min(1.0, max(0.0, (c - WEAK_COS) / (SURE_COS - WEAK_COS))), 3)}
           for k, (s, c) in by.items()]
    return sorted(out, key=lambda x: (-x["confidence"], x["label"]))[:top]


def describes(text: str) -> bool:
    """Is there anything to look for? File names, numbers and one-letter words describe no picture."""
    return any(not re.search(r"[\d_]", w) and (re.search(r"[^\W\d_]{3,}", w) or re.search("[\u3040-\u30ff\u3400-\u9fff\uac00-\ud7af]", w))
               for w in str(text or "").split())
