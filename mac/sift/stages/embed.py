"""The `embed` stage (docs/V2-PLAN.md §7.4, §8): meaning vectors of a file's title and text. Owner: W3-MAC.

Chunks the words of the file's name with its smart title, then content, on-screen/photo text and transcript
(core/embed.chunks), and embeds each chunk with the static potion-base-8M table: a mean of table rows, no model run, a
few milliseconds per file. The table is the pinned fp32 `model.safetensors`, quantised to int8 in memory with the rule
the browser's published table was made with, so both engines give the same vectors.

It runs in the io lane, after every other io stage (priority 8), in the engine process: it reads nothing but the index,
and the one table in memory also embeds the queries of sift.search.service. When: once per readable file after its
text stage (applies() below; apply.py covers files without readable text and files indexed before the stage existed),
and again whenever text, name or title change (repo.set_flags). Without the model its tasks wait as
`needs_model:potion-base-8M`.

Result: EmbedResult(embeddings=[{col, charStart, charEnd, vec}], embedding_model): the writer replaces every vector of
that file and model, so a file whose text went away loses its old ones. The title chunk is no slice of a stored
column: its offsets are 0, 0.
"""
from __future__ import annotations

import threading
import unicodedata
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Optional

from sift import paths
from sift.core import embed as E
from sift.media import stagekit as K
from sift.stages.base import FileRow, Stage, StageResult

MODEL_ID = "potion-base-8M"
EMBEDDING_MODEL = "potion-base-8M@bf8b0566"           # embeddings.model: the model at its pinned revision
TABLE_FILE = "model.safetensors"
VOCAB_FILE = "vocab.txt"
TEXT_COLS = tuple(c for c in E.COLUMNS if c != "title")
# JavaScript's \s (String.trim, RegExp), so both engines cut names the same way
_JS_WS = "\t\n\x0b\x0c\r \xa0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a\u2028\u2029" \
         "\u202f\u205f\u3000\ufeff"
_NAME_SEPARATORS = str.maketrans({c: " " for c in _JS_WS + "_.-()[]{},;:+&#@!~'\""})


# ---------------------------------------------------------------------------------------------------- the title chunk
def name_words(name: str, ext: str = "") -> str:
    """'HarbourPlan_v2-final.docx' -> 'Harbour Plan v2 final' (twin: nameWords in engine/web/providers/semantic.js)."""
    stem = str(name or "")
    e = str(ext or "").removeprefix(".")
    if e and len(stem) > len(e) + 1 and stem.lower().endswith("." + e.lower()):
        stem = stem[:-(len(e) + 1)]
    out: list[str] = []
    for c in " ".join(stem.translate(_NAME_SEPARATORS).split(" ")):
        if out and unicodedata.category(c) == "Lu" and unicodedata.category(out[-1]) == "Ll":
            out.append(" ")
        out.append(c)
    return " ".join(w for w in "".join(out).split(" ") if w)


def title_text(name: str, ext: str, junk_name: Any, title: Optional[str]) -> str:
    """The text of the title chunk: the words of the name (unless it is a junk name like IMG_4821) + doc_text.title."""
    words = "" if junk_name else name_words(name, ext)
    return f"{words} {str(title or '').strip(_JS_WS)}".strip(_JS_WS)


# ---------------------------------------------------------------------------------------------------- the model in memory
class Embedder:
    """Vocabulary + int8 table. Immutable once built: safe to use from several threads."""

    def __init__(self, vocab: E.Vocab, table: E.Table) -> None:
        if len(vocab) != table.rows:
            raise ValueError(f"{MODEL_ID}: {len(vocab)} words for {table.rows} rows")
        self.vocab = vocab
        self.table = table

    @classmethod
    def load(cls, folder: Any) -> "Embedder":
        d = Path(folder)
        return cls(E.load_vocab((d / VOCAB_FILE).read_bytes()), E.quantize_safetensors((d / TABLE_FILE).read_bytes()))

    def embed(self, text: str) -> Any:
        """The unit vector of `text` (array of float32), or None when no word of it is known."""
        return E.embed(text, self.vocab, self.table)

    def document(self, doc: dict, cancelled: Any = None) -> list[dict]:
        import numpy as np
        out = []
        for c in E.chunks(doc):
            if cancelled is not None and cancelled():
                break
            v = self.embed(c["text"])
            if v is None:
                continue
            title = c["col"] == "title"
            out.append({"col": c["col"], "charStart": 0 if title else c["charStart"],
                        "charEnd": 0 if title else c["charEnd"],
                        "vec": np.frombuffer(v, dtype=np.float32).astype("<f2").tobytes()})   # == E.to_f16(v)
        return out


_lock = threading.Lock()
_loaded: Optional[tuple[tuple, Embedder]] = None


def get_embedder(folder: Any) -> Embedder:
    """The process's one Embedder for the model in `folder` (built on first use, about a quarter of a second)."""
    global _loaded
    st = (Path(folder) / TABLE_FILE).stat()
    key = (str(folder), st.st_size, st.st_mtime_ns, st.st_ino)
    with _lock:
        if _loaded is None or _loaded[0] != key:
            _loaded = (key, Embedder.load(folder))
        return _loaded[1]


def drop_embedder() -> None:
    """Free the table (the model was removed)."""
    global _loaded
    with _lock:
        _loaded = None


# ---------------------------------------------------------------------------------------------------- the stage
@dataclass
class EmbedResult(StageResult):
    embeddings: Optional[list[dict]] = None
    embedding_model: Optional[str] = None


def read_doc(conn: Any, file_id: int) -> Optional[dict]:
    """What the file's vectors are made of. Only the part of each column that can end up in embed.maxChunks chunks."""
    cut = 2 * int(K.const("embed.chunkChars", E.DEFAULT_CHUNK_CHARS)) * int(K.const("embed.maxChunks", E.DEFAULT_MAX_CHUNKS))
    r = conn.execute(f"SELECT f.name, f.ext, f.junk_name, f.sensitivity, d.title, "
                     f"{', '.join(f'substr(d.{c}, 1, {cut}) AS {c}' for c in TEXT_COLS)} "
                     "FROM files f JOIN doc_text d ON d.file_id = f.id WHERE f.id = ?", (file_id,)).fetchone()
    if r is None or r["sensitivity"]:
        return None
    return {"title": title_text(r["name"], r["ext"], r["junk_name"], r["title"]), **{c: r[c] for c in TEXT_COLS}}


class EmbedStage(Stage):
    name = "embed"
    lane = "io"
    version = int(K.const("stageVersions.embed", 1))
    priority = 8
    requires = ("meta",)
    needs_model = MODEL_ID
    isolated = False

    def applies(self, f: FileRow) -> bool:
        from sift.stages.text import STAGE as TEXT
        return K.eligible(f) and (f.indexed_at is not None or not TEXT.applies(f))

    def cost(self, f: FileRow) -> float:
        return 0.01

    def timeout(self, f: FileRow) -> float:
        return 30.0

    def run(self, f: FileRow, ctx: Any, args: Optional[dict]) -> StageResult:
        from sift.db import connection
        from sift.errors import E_CANCELLED, E_IO
        folder = ctx.model_path(MODEL_ID) if hasattr(ctx, "model_path") else None
        if not folder:
            return K.error(E_IO, "meaning model not installed", True, MODEL_ID)      # apply.py parks it as blocked
        try:
            embedder = get_embedder(folder)
            conn = connection.open_reader(paths.index_db())
            try:
                doc = read_doc(conn, f.id)
            finally:
                conn.close()
            cancelled = K.cancel_fn(ctx)
            rows = embedder.document(doc, cancelled) if doc else []
            if cancelled():
                return K.error(E_CANCELLED, "stopped", True, MODEL_ID)
        except Exception as e:  # noqa: BLE001
            return K.from_exception(e, ctx, MODEL_ID)
        return EmbedResult(embeddings=rows, embedding_model=EMBEDDING_MODEL, producer=MODEL_ID)


STAGE = EmbedStage()
