"""Photo search on Windows: "dog on a beach" finds the photo (twin of site/app/engine/web/providers/visual.js). The labels stage stores one
vector per photo; they are kept here as one matrix. sift.search.service asks `candidates` on submitted searches."""
from __future__ import annotations

import threading
from collections import OrderedDict
from typing import Any, Iterable, Optional

import numpy as np

from sift import log
from sift.win import clip

_LOG = log.get("win.photos")
TOP, FILTERED_TOP = 50, 400


class PhotoIndex:
    kind = "looks"
    model_id = clip.MODEL_ID

    def __init__(self, readers: Any, models: Any) -> None:
        self.readers, self.models = readers, models
        self._lock = threading.Lock()
        self._work_lock = threading.Lock()                       # one reader of the database at a time
        self._ids: Optional[np.ndarray] = None                   # None: not read yet
        self._emb = np.zeros((0, clip.DIM), np.float32)
        self._best = np.zeros(0, np.float32)                     # best vocabulary cosine of each photo
        self._changed: set[int] = set()
        self._queries: "OrderedDict[str, np.ndarray]" = OrderedDict()

    def start(self) -> None:
        """The helper is installed: load it now, the first search finds it warm."""
        threading.Thread(target=self._warm, name="sift-photos", daemon=True).start()

    def _warm(self) -> None:
        try:
            clip.get(self.models.path(clip.MODEL_ID))
            self._read()
        except Exception as e:  # noqa: BLE001 - the next search tries again
            _LOG.warning("photo search: %s", log.exc_summary(e))

    def stop(self) -> None:
        with self._lock:
            self._ids, self._emb, self._best = None, np.zeros((0, clip.DIM), np.float32), np.zeros(0, np.float32)
            self._queries.clear()
        clip.drop()

    def changed(self, ids: Iterable[int]) -> None:
        with self._lock:
            self._changed.update(ids)

    # ------------------------------------------------------------------ reading
    def _rows(self, where: str, args: list) -> tuple[np.ndarray, np.ndarray]:
        with self.readers.read() as c:
            rows = c.execute(f"SELECT file_id, vec FROM embeddings WHERE model = ? AND col = 'image' {where}", [clip.TAG, *args]).fetchall()
        rows = [r for r in rows if len(r["vec"]) == 2 * clip.DIM]
        emb = np.frombuffer(b"".join(r["vec"] for r in rows), "<f2").reshape(-1, clip.DIM)
        return np.array([r["file_id"] for r in rows], np.int64), clip.unit(emb.astype(np.float32)) if len(rows) else emb.astype(np.float32)

    def _read(self) -> None:
        with self._work_lock:
            table = clip.get(self.models.path(clip.MODEL_ID))[1].emb
            with self._lock:
                first, changed, self._changed = self._ids is None, self._changed, set()
            if first:
                ids, emb = self._rows("", [])
            elif changed:
                parts = [sorted(changed)[i:i + 500] for i in range(0, len(changed), 500)]
                got = [self._rows(f"AND file_id IN ({', '.join('?' * len(p))})", p) for p in parts]
                ids, emb = np.concatenate([g[0] for g in got]), np.concatenate([g[1] for g in got])
            else:
                return
            best = np.concatenate([(emb[i:i + 4096] @ table.T).max(axis=1) for i in range(0, len(ids), 4096)]) if len(ids) else np.zeros(0, np.float32)
            with self._lock:
                if not first and self._ids is not None:
                    keep = ~np.isin(self._ids, np.fromiter(changed, np.int64))
                    ids, emb, best = (np.concatenate(x) for x in ((self._ids[keep], ids), (self._emb[keep], emb), (self._best[keep], best)))
                self._ids, self._emb, self._best = ids, emb, best

    # ------------------------------------------------------------------ searching
    def _vector(self, text: str) -> np.ndarray:
        key = text.lower()
        with self._lock:
            v = self._queries.pop(key, None)
        if v is None:
            v = clip.unit(clip.get(self.models.path(clip.MODEL_ID))[0].texts([text, f"a photo of {text}"]).sum(axis=0))
        with self._lock:
            self._queries[key] = v
            while len(self._queries) > 50:
                self._queries.popitem(last=False)
        return v

    def candidates(self, text: str, filtered: bool) -> list[dict]:
        """[{id, score, col, charStart, charEnd}] best first."""
        if not clip.describes(text) or not self.models.is_ready(clip.MODEL_ID):
            return []
        self._read()
        v = self._vector(text)
        with self._lock:
            ids, emb, best = self._ids, self._emb, self._best
        if ids is None or not len(ids):
            return []
        s = emb @ v
        ok = np.flatnonzero((s >= clip.MIN_COS) & (s >= best - clip.MARGIN))
        ok = ok[np.lexsort((ids[ok], -s[ok]))][:FILTERED_TOP if filtered else TOP]
        return [{"id": int(ids[i]), "score": round(float(s[i]), 4), "col": "image", "charStart": 0, "charEnd": 0} for i in ok]


def model_changed(models: Any, search: Any, changed: Optional[str] = None) -> None:
    """The model service's hook, at the start and whenever a helper comes or goes."""
    if changed not in (None, clip.MODEL_ID) or not hasattr(search, "photos"):
        return
    ready, state = models.is_ready(clip.MODEL_ID), models.state
    if search.photos is None:
        search.photos = PhotoIndex(search.readers, models)
        writer = getattr(state, "writer", None)
        if hasattr(writer, "on_vectors"):
            writer.on_vectors(search.photos.changed)
    search.photos.start() if ready else search.photos.stop()
    caps = getattr(state, "caps", None)
    if isinstance(caps, dict) and caps and caps.get("imageSearch") is not ready:
        caps["imageSearch"] = caps["imageLabels"] = ready
        bus = getattr(state, "bus", None)
        if bus is not None:
            bus.publish("capabilities", {"capabilities": dict(caps)})
