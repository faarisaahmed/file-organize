"""Search service of the Mac engine (docs/SPEC.md §8.2–§8.9, §6.8). Owner: P05.

`core.search_flow` does all the work over a tiny synchronous adapter (`db.all(sql, params)`, `db.check()`); this
module runs it on the read-only reader pool (never on the writer) and implements supersession:

- every `search`/`facets` call carries a `channel` (default 'main'); supersession is keyed on (method, channel):
  a newer `search` on a channel abandons older `search` calls on it, a newer `facets` abandons older `facets`
  calls, and the two never cancel each other (§8.9);
- each key has a sequence number; `db.check()` (called by search_flow before every statement after the first)
  raises `E_SUPERSEDED` when a newer call on the key started, and a statement that is still running on an older
  call's reader connection is interrupted with `conn.interrupt()`;
- `pending` task counts (§8.2 step 6) are cached for 2 s;
- the first Home of a session warms the index up in the background (`_warm`), so the first search is as fast as the next;
  an index over the names (NAME_INDEX_SQL, as in the browser engine) keeps one and two typed letters fast.

Also serves the read-only RPCs that need the same adapter: home, matches, getText, getFile.

Meaning search (docs/V2-PLAN.md §7.3, §8; W3-MAC). `MeaningIndex` keeps every stored vector as an int8 numpy matrix. A
submitted search by relevance with free text, while `search.meaning` is on and the potion-base-8M helper is installed,
asks it for the best chunk per file; the list goes to search_flow as `extra`, which fuses it with the keyword results
(the same floors, title rule and operator rule as engine/web/providers/semantic.js and ml/semantic-worker.js).
Typing never waits for it. sift.media.models calls `attach_meaning(state)` and `meaning_model(ready)`: this service is
built from the readers alone and knows no other service. The matrix follows the index through the writer's
`on_vectors` hook; one short-lived background thread loads and refreshes it, so no search and no write waits.
"""
from __future__ import annotations

import os
import re
import sqlite3
import threading
import time
from typing import Any, Callable, Iterable, Optional

from sift import log
from sift.core import categories as _cats
from sift.core import embed as _embed
from sift.core import plan as _plan
from sift.core import query_parser as _qp
from sift.core import search_flow as _sf
from sift.core import shared as _shared
from sift.errors import E_BAD_REQUEST, E_NOT_FOUND, E_SUPERSEDED, SiftError
from sift.stages import embed as _stage
from sift.words import say

_LOG = log.get("search")
PENDING_TTL_S = 2.0
# One or two letters match the starts of words in the names. Without an index SQLite walks the table that also holds every
# document's text. Twin: tuneIndex (engine/web/leader.js). It follows every write by itself.
NAME_INDEX_SQL = "CREATE INDEX IF NOT EXISTS doc_text_name ON doc_text(name)"
WARM_QUERY = "the"          # a word most libraries hold often: its search touches the word lists, the files and the names
TEXT_COLS = ("content", "ocr", "transcript")
STAGE_NAMES = {0: "queued", 1: "running", 2: "done", 3: "failed", 4: "skipped", 5: "blocked"}
DEEP_STAGES = ("ocr", "speech", "video", "labels")
_PENDING_SQL = _plan.plan_pending()[0]
FILTERED_TOP = 1000         # meaning candidates of a search with filter chips (search_flow filters, then keeps extraTop)
LOAD_PAGE = 4000            # vectors per page of the initial load
REFRESH_FILES = 400         # changed files re-read at once
SCORE_ROWS = 16384          # matrix rows scored at once


def _superseded() -> SiftError:
    return SiftError(E_SUPERSEDED, "a newer search started")


class _Adapter:
    """The `db` adapter of core.search_flow over one reader connection."""

    def __init__(self, conn: sqlite3.Connection, check: Callable[[], None], service: "SearchService") -> None:
        self.conn = conn
        self._check = check
        self._svc = service

    def all(self, sql: str, params: Any = ()) -> list[dict]:
        if sql == _PENDING_SQL:
            cached = self._svc._pending_cached()
            if cached is not None:
                return cached
        try:
            rows = self.conn.execute(sql, list(params or [])).fetchall()
        except sqlite3.OperationalError as e:
            if "interrupt" in str(e).lower():
                self._check()                 # superseded -> E_SUPERSEDED
            raise
        if sql == _PENDING_SQL:
            self._svc._pending_store(rows)
        return rows

    def check(self) -> None:
        self._check()


# ------------------------------------------------------------------------------------------------ meaning search

_CJK = re.compile("[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uac00-\ud7af]")
_WORDISH = re.compile(r"[^\W_]")
_OPERATORS = re.compile(r'["()]|(?:^|\s)-\S|(?:^|\s)(?:OR|AND|NOT)(?:\s|$)|(?:^|\s)[^\W\d_]+:\S')


def meaning_query(q: str, now: float, shared: Optional[dict], home: Optional[str] = None) -> Optional[tuple[str, bool]]:
    """(free text, has filter chips) of a query that meaning search answers, else None: no free text, one or two
    letters (they sit near everything), or operators ("exact phrase", -word, OR, brackets, said:, name:, ...), which ask
    for exactly that. Twin: providerQuery (engine/web/search.js) + searchable and plainWords (providers/semantic.js)."""
    try:
        cq = _qp.compile_query(_qp.parse(q, now=now, home=home, prefix_last=False, shared=shared))
    except Exception:  # noqa: BLE001 - run_search reports what is wrong with a query
        return None
    chars = list(q)
    chips = list(cq.chips or [])
    for c in chips:
        span = c.get("span")
        if span:
            for i in range(max(0, int(span[0])), min(len(chars), int(span[1]))):
                chars[i] = " "
    text = " ".join("".join(chars).split())
    if _OPERATORS.search(text) or not (_CJK.search(text) or len(_WORDISH.findall(text)) >= 3):
        return None
    return text, bool(chips)


class VectorMatrix:
    """Growable int8 matrix of L2-normalised vectors: several rows per file, the rows of a file replaced or dropped at
    once. Each vector is scaled by its largest component and the norm of the int8 row is kept, so a score is the true
    cosine of the query with the quantised row. Not thread-safe (MeaningIndex locks)."""

    def __init__(self, dims: int = _embed.DIMS) -> None:
        self.dims = dims
        self.n = 0                                  # rows in use: [0, n), without holes
        self.rows_of: dict[int, list[int]] = {}
        self._alloc(0)

    def _alloc(self, cap: int) -> None:
        import numpy as np
        old = getattr(self, "q", None)
        new = {"q": np.zeros((cap, self.dims), np.int8), "inv": np.zeros(cap, np.float32), "file": np.zeros(cap, np.int64),
               "col": np.zeros(cap, np.uint8), "start": np.zeros(cap, np.int64), "end": np.zeros(cap, np.int64)}
        for k, a in new.items():
            if old is not None:
                a[:self.n] = getattr(self, k)[:self.n]
            setattr(self, k, a)

    def add(self, rows: list[tuple[int, str, int, int, bytes]]) -> int:
        """rows: (file id, column, char start, char end, float16 LE vector). Rows with an unknown column, a wrong length
        or a zero or broken vector are left out. Returns how many were added."""
        import numpy as np
        size = self.dims * 2
        rows = [r for r in rows if r[1] in _embed.COLUMNS and len(r[4]) == size]
        if not rows:
            return 0
        v = np.frombuffer(b"".join(r[4] for r in rows), dtype="<f2").reshape(len(rows), self.dims).astype(np.float64)
        top = np.abs(v).max(axis=1)
        good = np.isfinite(top) & (top > 0)
        if not good.all():
            rows = [r for r, ok in zip(rows, good) if ok]
            v, top = v[good], top[good]
            if not rows:
                return 0
        q = np.floor(v * (127.0 / top)[:, None] + 0.5)
        k = len(rows)
        if self.n + k > len(self.q):
            self._alloc(max(1024, self.n + k, len(self.q) * 3 // 2))
        at = slice(self.n, self.n + k)
        self.q[at] = q.astype(np.int8)
        self.inv[at] = 1.0 / np.sqrt((q * q).sum(axis=1))
        self.file[at] = [r[0] for r in rows]
        self.col[at] = [_embed.COLUMNS.index(r[1]) for r in rows]
        self.start[at] = [r[2] for r in rows]
        self.end[at] = [r[3] for r in rows]
        for i, r in enumerate(rows, self.n):
            self.rows_of.setdefault(int(r[0]), []).append(i)
        self.n += k
        return k

    def drop(self, file_id: int) -> None:
        """Remove every row of a file; the last rows move into the holes."""
        for row in sorted(self.rows_of.pop(int(file_id), ()), reverse=True):
            self.n -= 1
            last = self.n
            if row == last:
                continue
            for k in ("q", "inv", "file", "col", "start", "end"):
                getattr(self, k)[row] = getattr(self, k)[last]
            own = self.rows_of[int(self.file[row])]
            own[own.index(last)] = row

    def _order(self, row: int) -> tuple:
        return int(self.col[row]), int(self.start[row])     # equal scores: earlier column, then earlier place

    def search(self, query: Any, *, top: int, min_cos: float, rel_cos: float = 0.0) -> list[dict]:
        """Best chunk per file, best first (ties: lower file id). min_cos: absolute floor; rel_cos: also at least this
        share of the best score (0: off). A file whose best chunk is its title reports its best passage above min_cos
        instead, if it has one: the result row already shows the title."""
        import numpy as np
        v = np.asarray(query, dtype=np.float32)
        norm = float(np.sqrt((v.astype(np.float64) ** 2).sum()))
        if not self.n or v.shape != (self.dims,) or not norm > 0:
            return []
        v = v / np.float32(norm)
        s = np.empty(self.n, np.float32)
        for a in range(0, self.n, SCORE_ROWS):
            b = min(self.n, a + SCORE_ROWS)
            s[a:b] = self.q[a:b].astype(np.float32) @ v
        s *= self.inv[:self.n]
        best: dict[int, int] = {}
        for row in np.flatnonzero(s >= min_cos).tolist():
            fid = int(self.file[row])
            cur = best.get(fid)
            if cur is None or s[row] > s[cur] or (s[row] == s[cur] and self._order(row) < self._order(cur)):
                best[fid] = row
        if not best:
            return []
        floor = max(float(s[r]) for r in best.values()) * rel_cos if rel_cos > 0 else -1.0
        ranked = sorted(((fid, row) for fid, row in best.items() if float(s[row]) >= floor),
                        key=lambda x: (-float(s[x[1]]), x[0]))
        out = []
        for fid, row in ranked[:max(0, top)]:
            score = round(float(s[row]), 6)
            if self.col[row] == 0:
                texts = [r for r in self.rows_of[fid] if self.col[r] != 0 and s[r] >= min_cos]
                row = min(texts, key=lambda r: (-float(s[r]), self._order(r)), default=row)
            out.append({"id": fid, "score": score, "col": _embed.COLUMNS[self.col[row]],
                        "charStart": int(self.start[row]), "charEnd": int(self.end[row])})
        return out


class MeaningIndex:
    """The table (sift.stages.embed) and the matrix of the index's vectors, while the model is installed."""

    def __init__(self, readers: Any, models: Any, shared: Optional[dict] = None) -> None:
        self.readers = readers
        self.models = models
        self.shared = shared
        self.matrix: Optional[VectorMatrix] = None
        self.embedder: Any = None
        self._changed: set[int] = set()
        self._lock = threading.Lock()               # guards matrix, embedder, _changed, _life and _thread
        self._ready = threading.Event()             # every stored vector is in the matrix
        self._settled = threading.Event()           # the load ended, well or not: a first search stops waiting
        self._life = 0                              # changes when the model goes away: a late load of an old life stops
        self._wanted = False                        # between start() and stop(): a thread of an old life starts a new one
        self._thread: Optional[threading.Thread] = None

    # ------------------------------------------------------------------ keeping up
    def start(self) -> None:
        """Load the table and the vectors in the background (the model is installed)."""
        with self._lock:
            self._wanted = True
            if not self._ready.is_set():
                self._settled.clear()               # also while a thread of an old life still runs: _end follows up
        self._kick()

    def stop(self) -> None:
        """The model was removed, or the app quits: free the memory. The vectors stay in the index."""
        with self._lock:
            self._wanted = False
            self._life += 1
            self.matrix = self.embedder = None
            self._changed.clear()
            self._ready.clear()
            self._settled.set()
        _stage.drop_embedder()

    def changed(self, ids: Iterable[int]) -> None:
        """These files have new vectors, or none any more (writer hook, after the commit)."""
        with self._lock:
            if self.matrix is None and self._thread is None:
                return                              # not loaded: the load reads the current rows
            self._changed.update(ids)
        self._kick()

    def flush(self, timeout: float = 30.0) -> bool:
        """Wait until the matrix shows every committed change (tests)."""
        end = time.monotonic() + timeout
        while (t := self._thread) is not None and (left := end - time.monotonic()) > 0:
            t.join(left)                            # another one may have taken over from a thread of an old life
        return self._thread is None and self._ready.is_set()

    def _kick(self) -> None:
        with self._lock:
            if self._thread is None:                # running: it looks at _changed and _life again before it ends
                self._spawn()

    def _spawn(self) -> None:
        """With the lock held."""
        if not self._ready.is_set():
            self._settled.clear()
        self._thread = threading.Thread(target=self._work, args=(self._life,), name="sift-meaning", daemon=True)
        self._thread.start()

    def _end(self, life: int) -> None:
        """With the lock held: the thread ends. When the model went away and came back while it ran, its load was for
        nothing and start() found it still running, so the load of the new life starts here."""
        self._thread = None
        if life != self._life and self._wanted:
            self._spawn()
        else:
            self._settled.set()

    def _work(self, life: int) -> None:
        try:
            if not self._ready.is_set():
                self._load(life)
                with self._lock:
                    if life == self._life:
                        self._settled.set()
            while True:
                with self._lock:
                    ids = [self._changed.pop() for _ in range(min(REFRESH_FILES, len(self._changed)))]
                    if not ids or life != self._life:
                        self._end(life)
                        return
                self._refresh(ids, life)
        except Exception as e:  # noqa: BLE001 - keyword search works without it; the next change or search tries again
            _LOG.warning("meaning index: %s", log.exc_summary(e))
            with self._lock:
                if life == self._life:
                    self.matrix = None
                    self._ready.clear()
                self._end(life)

    def _load(self, life: int) -> None:
        if not self.models.is_ready(_stage.MODEL_ID):
            return
        embedder = _stage.get_embedder(self.models.path(_stage.MODEL_ID))
        with self._lock:
            if life != self._life:
                return
            self.embedder, self.matrix = embedder, VectorMatrix(embedder.table.dims)
        last = 0
        while True:
            with self.readers.read() as c:
                rows = c.execute("SELECT id, file_id, col, char_start, char_end, vec FROM embeddings WHERE id > ? AND "
                                 "model = ? ORDER BY id LIMIT ?", (last, _stage.EMBEDDING_MODEL, LOAD_PAGE)).fetchall()
            with self._lock:
                if life != self._life or self.matrix is None:
                    return
                if not rows:
                    self._ready.set()
                    return
                self.matrix.add([_vector_row(r) for r in rows])
            last = rows[-1]["id"]

    def _refresh(self, ids: list[int], life: int) -> None:
        with self.readers.read() as c:
            rows = c.execute("SELECT file_id, col, char_start, char_end, vec FROM embeddings WHERE file_id IN "
                             f"({', '.join('?' * len(ids))}) AND model = ? ORDER BY id",
                             [*ids, _stage.EMBEDDING_MODEL]).fetchall()
        with self._lock:
            if life != self._life or self.matrix is None:
                return
            for i in ids:
                self.matrix.drop(i)
            self.matrix.add([_vector_row(r) for r in rows])

    # ------------------------------------------------------------------ searching
    def candidates(self, text: str, filtered: bool) -> list[dict]:
        """[{id, score, col, charStart, charEnd}] for the free text of a submitted search. The first search of a session
        waits for the load at most search.providerColdMs; until then it is a keyword search."""
        if not self._ready.is_set():
            if not self.models.is_ready(_stage.MODEL_ID):
                return []
            self.start()
            self._settled.wait(float(_shared.C(self.shared, "search.providerColdMs", 5000)) / 1000.0)
            if not self._ready.is_set():
                return []
        embedder = self.embedder
        v = embedder.embed(text) if embedder is not None else None
        if v is None:
            return []
        with self._lock:
            if self.matrix is None:
                return []
            items = self.matrix.search(
                v, top=FILTERED_TOP if filtered else int(_shared.C(self.shared, "search.extraTop", 50)),
                min_cos=float(_shared.C(self.shared, "semantic.minCos", 0.32)),
                rel_cos=0.0 if filtered else float(_shared.C(self.shared, "semantic.relCos", 0.7)))
        return self._current(items)

    def _current(self, items: list[dict]) -> list[dict]:
        """Without the files that have no vectors in the index any more (deleted with their folder, made private): the
        matrix may be a moment behind, and a file id can be given to a new file."""
        if not items:
            return items
        ids = [it["id"] for it in items]
        with self.readers.read() as c:
            have = {r["file_id"] for r in c.execute(
                f"SELECT DISTINCT file_id FROM embeddings WHERE file_id IN ({', '.join('?' * len(ids))})", ids)}
        gone = [i for i in ids if i not in have]
        if gone:
            self.changed(gone)
        return [it for it in items if it["id"] in have]


def _vector_row(r: dict) -> tuple[int, str, int, int, bytes]:
    return int(r["file_id"]), r["col"], int(r["char_start"]), int(r["char_end"]), r["vec"]


class SearchService:
    """`readers`: a sift.db.connection.ReaderPool (anything with `read()` lending a connection)."""

    def __init__(self, readers: Any, *, shared: Optional[dict] = None, home: Optional[str] = None,
                 clock: Callable[[], float] = time.time, settings: Any = None) -> None:
        self.readers = readers
        self.shared = _shared.get(shared)
        self.home = home if home is not None else os.path.expanduser("~")
        self.clock = clock
        self.settings = settings
        self._lock = threading.Lock()
        self._seq: dict[tuple[str, str], int] = {}
        self._running: dict[tuple[str, str], dict[int, sqlite3.Connection]] = {}
        self._pending: Optional[tuple[float, list[dict]]] = None
        self.interrupts = 0
        self.meaning: Optional[MeaningIndex] = None
        self.photos: Any = None                         # Windows: sift.win.photos (candidates, changed)
        self._warmed = False

    # ------------------------------------------------------------------ meaning search
    def attach_meaning(self, state: Any) -> None:
        """Called by the model service once every service is there (and again whenever its model changes)."""
        models = (getattr(state, "services", None) or {}).get("models")
        if self.meaning is not None or models is None:
            return
        self.meaning = MeaningIndex(self.readers, models, self.shared)
        writer = getattr(state, "writer", None)
        if hasattr(writer, "on_vectors"):
            writer.on_vectors(self.meaning.changed)
        if hasattr(writer, "submit"):
            writer.submit(lambda c: c.execute(NAME_INDEX_SQL) and None)     # an error stays in the future: slower, not wrong

    def meaning_model(self, ready: bool) -> None:
        """The potion-base-8M helper was installed (load it now, the first search finds it warm) or went away."""
        if self.meaning is not None:
            self.meaning.start() if ready else self.meaning.stop()

    def _extra(self, q: str, sopts: dict, now: float) -> Optional[dict]:
        """`extra` for run_search: the meaning and photo candidates, or None. Never fails a search."""
        lists = [x for x in (self._meaning_list(q, sopts, now), self._photo_list(q, sopts, now)) if x]
        return {"lists": lists} if lists else None

    def _photo_list(self, q: str, sopts: dict, now: float) -> Optional[dict]:
        if self.photos is None or sopts["mode"] == "typing" or sopts["sort"] != "relevance":
            return None
        try:
            mq = meaning_query(q, now, self.shared, self.home)
            items = self.photos.candidates(*mq) if mq else []
        except Exception as e:  # noqa: BLE001
            _LOG.warning("photo search failed: %s", log.exc_summary(e))
            return None
        return {"kind": "looks", "items": items} if items else None

    def _meaning_list(self, q: str, sopts: dict, now: float) -> Optional[dict]:
        if (self.meaning is None or sopts["mode"] == "typing" or sopts["sort"] != "relevance"
                or not self._settings().get("search.meaning", True)):
            return None
        try:
            mq = meaning_query(q, now, self.shared, self.home)
            items = self.meaning.candidates(*mq) if mq else []
        except Exception as e:  # noqa: BLE001
            _LOG.warning("meaning search failed: %s", log.exc_summary(e))
            return None
        return {"kind": "meaning", "items": items} if items else None

    # ------------------------------------------------------------------ supersession
    def _begin(self, key: tuple[str, str]) -> int:
        with self._lock:
            seq = self._seq.get(key, 0) + 1
            self._seq[key] = seq
            for old, conn in list(self._running.get(key, {}).items()):
                if old < seq:
                    try:
                        conn.interrupt()
                        self.interrupts += 1
                    except sqlite3.Error:
                        pass
            return seq

    def _is_current(self, key: tuple[str, str], seq: int) -> bool:
        with self._lock:
            return self._seq.get(key) == seq

    def run(self, fn: Callable[..., Any], key: Optional[tuple[str, str]] = None,
            before: Optional[Callable[[], Any]] = None) -> Any:
        """Run `fn(db)` on a reader. With `key` = (method, channel) the call supersedes older calls on that key
        and is itself abandoned (E_SUPERSEDED) as soon as a newer one starts. With `before` (work that needs no
        reader: the meaning candidates), `fn(db, before())` runs instead, unless a newer call started meanwhile."""
        if key is None:
            with self.readers.read() as conn:
                return fn(_Adapter(conn, lambda: None, self))
        seq = self._begin(key)

        def check() -> None:
            if not self._is_current(key, seq):
                raise _superseded()

        if before is not None:
            pre, body = before(), fn
            check()
            fn = lambda db: body(db, pre)  # noqa: E731
        with self.readers.read() as conn:
            with self._lock:
                if self._seq.get(key) != seq:
                    raise _superseded()
                self._running.setdefault(key, {})[seq] = conn
            try:
                return fn(_Adapter(conn, check, self))
            except sqlite3.OperationalError as e:
                if not self._is_current(key, seq):
                    raise _superseded() from None
                raise
            finally:
                with self._lock:
                    running = self._running.get(key)
                    if running is not None:
                        running.pop(seq, None)
                        if not running:
                            self._running.pop(key, None)

    # ------------------------------------------------------------------ pending cache (§8.2 step 6)
    def _pending_cached(self) -> Optional[list[dict]]:
        with self._lock:
            p = self._pending
        if p is not None and time.monotonic() - p[0] < PENDING_TTL_S:
            return [dict(r) for r in p[1]]
        return None

    def _pending_store(self, rows: list[dict]) -> None:
        with self._lock:
            self._pending = (time.monotonic(), [dict(r) for r in rows])

    # ------------------------------------------------------------------ RPC bodies
    def _settings(self) -> dict:
        if self.settings is None:
            return {}
        try:
            return dict(self.settings.all())
        except Exception:  # noqa: BLE001
            return {}

    def search(self, q: str, opts: Optional[dict] = None) -> dict:
        q, opts = _check_q(q), _check_opts(opts, ("mode", "sort", "offset", "limit", "channel", "noCorrect"))
        if opts.get("mode") not in (None, "typing", "submit"):
            raise SiftError(E_BAD_REQUEST, "mode must be 'typing' or 'submit'")
        if opts.get("sort") not in (None, *_plan.SORTS):
            raise SiftError(E_BAD_REQUEST, "sort must be one of " + ", ".join(_plan.SORTS))
        # hard limits (§8.10: limit <= 200, offset + limit <= 1000) are applied by search_flow's clamp, exactly as in
        # the browser engine; here only the types are checked
        offset = _num_opt(opts, "offset", 0)
        limit = _num_opt(opts, "limit", 0)
        channel = _channel(opts)
        sopts = {"mode": opts.get("mode") or "submit", "sort": opts.get("sort") or "relevance", "offset": offset,
                 "limit": limit, "noCorrect": bool(opts.get("noCorrect")), "home": self.home}
        now = self.clock()
        return self.run(lambda db, extra: _sf.run_search(db, q, sopts, now, self.shared, extra), ("search", channel),
                        before=lambda: self._extra(q, sopts, now))

    def facets(self, q: str, opts: Optional[dict] = None) -> dict:
        q, opts = _check_q(q), _check_opts(opts, ("channel",))
        channel = _channel(opts)
        now = self.clock()
        return self.run(lambda db: _sf.run_facets(db, q, now, self.shared, {"home": self.home}), ("facets", channel))

    def home_(self) -> dict:
        now = self.clock()
        settings = self._settings()
        out = self.run(lambda db: _sf.run_home(db, now, self.shared, settings, home=self.home))
        with self._lock:
            first, self._warmed = not self._warmed, True
        if first:
            threading.Thread(target=self._warm, name="sift-warm", daemon=True).start()
        return out

    def _warm(self) -> None:
        """The searches a user is about to make, once, on a reader of their own: SQLite opens the word lists and the
        system reads the index file. Nothing waits for it and nothing of it is kept."""
        now = self.clock()

        def go(db: _Adapter) -> None:
            for mode in ("typing", "submit"):
                _sf.run_search(db, WARM_QUERY, {"mode": mode, "limit": 50, "noCorrect": True, "home": self.home}, now, self.shared)
            _sf.run_facets(db, WARM_QUERY, now, self.shared, {"home": self.home})
        try:
            self.run(go)
        except Exception as e:  # noqa: BLE001 - the index is closing or being rebuilt: the first search warms it
            _LOG.debug("warm-up: %s", log.exc_summary(e))

    def matches(self, id: Any, q: str, opts: Optional[dict] = None) -> list[dict]:
        fid = check_id(id)
        q = _check_q(q)
        opts = _check_opts(opts, ("limit",))
        limit = _int_opt(opts, "limit", int(_shared.C(self.shared, "search.matchesLimit", 5)), 1, 50)
        now = self.clock()

        def go(db: _Adapter) -> list[dict]:
            if not db.all("SELECT id FROM files WHERE id = ?", [fid]):
                raise SiftError(E_NOT_FOUND, "no such file", {"id": fid})
            return _sf.run_matches(db, fid, q, limit, now, self.shared, home=self.home)
        return self.run(go)

    def get_text(self, id: Any, opts: Optional[dict] = None) -> dict:
        fid = check_id(id)
        opts = _check_opts(opts, ("col", "offset", "limit", "q"))
        col = opts.get("col") or "content"
        if col not in TEXT_COLS:
            raise SiftError(E_BAD_REQUEST, "col must be content, ocr or transcript", {"col": col})
        offset = _int_opt(opts, "offset", 0, 0, 1 << 40)
        limit = min(_int_opt(opts, "limit", 200000, 0, 1 << 53), 200000)   # clamped, like search's limits
        q = opts.get("q")
        if q is not None and not isinstance(q, str):
            raise SiftError(E_BAD_REQUEST, "q must be a string")
        now = self.clock()
        return self.run(lambda db: _sf.run_get_text(db, fid, col, offset, limit, q or None, now, self.shared,
                                                    home=self.home))

    def get_file(self, id: Any) -> dict:
        fid = check_id(id)
        return self.run(lambda db: file_detail(db, fid, self.shared))


# ---------------------------------------------------------------------------------------------- FileDetail

def _unavailable(f: dict) -> Optional[str]:
    """Why the original can't be opened or played (None = available). Shown as is by the preview (§3.6)."""
    status = f.get("status") or "ok"
    if status == "missing":
        return "This file was moved or deleted."
    if status == "trashed":
        return say("This file is in the Trash.")
    if status == "offline" or f.get("root_state") == "offline":
        vol = f.get("volume_name")
        return f"Connect {vol} to open this file." if vol else "The disk with this file is not connected."
    if f.get("root_state") == "removed":
        return "This folder is no longer in Sift."
    return None


def file_detail(db: Any, fid: int, shared: dict) -> dict:
    """FileDetail (§6.1) of one file, read through a search_flow-style adapter."""
    rows = db.all(
        "SELECT f.*, r.state AS root_state, r.volume_uuid AS volume_uuid, r.volume_name AS volume_name, "
        f"EXISTS (SELECT 1 FROM tasks t WHERE t.file_id = f.id AND {_plan.waiting_sql('t')} "
        f"AND t.stage IN ({', '.join(repr(s) for s in DEEP_STAGES)})) AS pending_deep "
        "FROM files f JOIN roots r ON r.id = f.root_id WHERE f.id = ?", [fid])
    if not rows:
        raise SiftError(E_NOT_FOUND, "no such file", {"id": fid})
    f = rows[0]
    stages = {r["stage"]: STAGE_NAMES.get(int(r["state"]), "queued") for r in db.all(
        "SELECT stage, state FROM tasks WHERE file_id = ? ORDER BY stage", [fid])}
    tags = [r["name"] for r in db.all(
        "SELECT t.name FROM file_tags ft JOIN tags t ON t.id = ft.tag_id WHERE ft.file_id = ? "
        "ORDER BY ft.added_at, t.name COLLATE NOCASE", [fid])]
    label_rows = db.all("SELECT label, confidence, source, dismissed FROM file_labels WHERE file_id = ? "
                        "ORDER BY confidence DESC, label", [fid])
    min_show = float(_shared.C(shared, "labels.minShowConfidence", 0.6))
    labels = [{"label": l["label"], "confidence": float(l["confidence"]), "source": l["source"]}
              for l in label_rows if not l["dismissed"] and l["source"] != "rule" and l["confidence"] >= min_show]
    dismissed = [l["label"] for l in label_rows if l["dismissed"]]
    folder_rows = db.all(
        "SELECT t.name AS name, count(DISTINCT ft.file_id) AS n FROM files o JOIN file_tags ft ON ft.file_id = o.id "
        "JOIN tags t ON t.id = ft.tag_id WHERE o.folder = ? AND o.id <> ? AND o.status = 'ok' GROUP BY t.id",
        [f["folder"], fid])
    count = db.all("SELECT count(*) AS n FROM files WHERE folder = ? AND id <> ? AND status = 'ok'",
                   [f["folder"], fid])[0]["n"]
    file_in = {k: f.get(k) for k in ("kind", "ext", "name", "mime", "width", "height", "camera", "taken_at",
                                     "duration", "audio_tags", "audio_track", "cats")}
    active = [{"label": l["label"], "confidence": l["confidence"]} for l in label_rows if not l["dismissed"]]
    suggested = _cats.suggest_tags(file_in, active, tags, dismissed,
                                   {"count": int(count or 0), "tags": {r["name"]: int(r["n"]) for r in folder_rows}},
                                   shared)
    symbols = [{"name": s["symbol"], "line": int(s["line"] or 0)} for s in db.all(
        "SELECT symbol, line FROM segments WHERE file_id = ? AND col = 'symbol' ORDER BY line, char_start", [fid])
        if s["symbol"]]
    dups: list[dict] = []
    if f.get("content_hash"):
        # exact duplicates, excluding the same physical file (same volume and inode, §11.4)
        dups = [{"id": int(d["id"]), "path": d["path"]} for d in db.all(
            "SELECT o.id, o.path FROM files o JOIN roots r ON r.id = o.root_id WHERE o.content_hash = ? AND o.id <> ? "
            "AND o.status = 'ok' AND NOT (o.inode IS NOT NULL AND o.inode = ? AND coalesce(r.volume_uuid, '') = ?) "
            "ORDER BY o.id", [f["content_hash"], fid, f.get("inode"), f.get("volume_uuid") or ""])]
    ts = db.all("SELECT length(content) AS content, length(ocr) AS ocr, length(transcript) AS transcript "
                "FROM doc_text WHERE file_id = ?", [fid])
    ts0 = ts[0] if ts else {}
    reason = _unavailable(f)
    out = _sf._hit(f, shared)            # the exact Hit shape search results use (§6.1)
    out.update({
        "path": f["path"], "mime": f.get("mime"), "ctime": f.get("ctime"), "takenAt": f.get("taken_at"),
        "pages": f.get("pages"), "gps": bool(f.get("gps")), "camera": f.get("camera"), "tags": tags,
        "labels": labels, "suggestedTags": suggested, "symbols": symbols,
        "categories": _cats.cat_names(int(f.get("cats") or 0)), "stages": stages, "duplicates": dups,
        "available": reason is None, "unavailableReason": reason,
        "textStats": {c: int(ts0.get(c) or 0) for c in TEXT_COLS},
    })
    return out


# ---------------------------------------------------------------------------------------------- arg checks

def check_id(v: Any) -> int:
    if isinstance(v, bool) or not isinstance(v, int) or not 0 < v < 2 ** 53:
        raise SiftError(E_BAD_REQUEST, "ids are positive integers")
    return int(v)


def check_ids(v: Any, max_n: int = 100000) -> list[int]:
    if not isinstance(v, list) or len(v) > max_n:
        raise SiftError(E_BAD_REQUEST, "ids must be a list of integers")
    return [check_id(x) for x in v]


def check_names(v: Any, max_n: int = 1000) -> list[str]:
    if not isinstance(v, list) or len(v) > max_n or not all(isinstance(x, str) for x in v):
        raise SiftError(E_BAD_REQUEST, "names must be a list of strings")
    return list(v)


def _check_q(q: Any) -> str:
    if q is None:
        return ""
    if not isinstance(q, str) or len(q) > 2000:
        raise SiftError(E_BAD_REQUEST, "the query must be a string of at most 2000 characters")
    return q


def _check_opts(opts: Any, allowed: tuple[str, ...]) -> dict:
    if opts is None:
        return {}
    if not isinstance(opts, dict):
        raise SiftError(E_BAD_REQUEST, "options must be an object")
    unknown = [k for k in opts if k not in allowed]
    if unknown:
        raise SiftError(E_BAD_REQUEST, f"unknown option {unknown[0]!r}", {"option": unknown[0]})
    return dict(opts)


def _int_opt(opts: dict, key: str, default: int, lo: int, hi: int) -> int:
    v = opts.get(key)
    if v is None:
        return default
    if isinstance(v, bool) or not isinstance(v, (int, float)) or v != int(v) or not lo <= int(v) <= hi:
        raise SiftError(E_BAD_REQUEST, f"{key} must be an integer from {lo} to {hi}", {"option": key})
    return int(v)


def _num_opt(opts: dict, key: str, default: int) -> int:
    v = opts.get(key)
    if v is None:
        return default
    if isinstance(v, bool) or not isinstance(v, (int, float)) or v != v or abs(v) > 1e12:
        raise SiftError(E_BAD_REQUEST, f"{key} must be a number", {"option": key})
    return int(v)


def _channel(opts: dict) -> str:
    ch = opts.get("channel")
    if ch is None:
        return "main"
    if not isinstance(ch, str) or not 0 < len(ch) <= 40:
        raise SiftError(E_BAD_REQUEST, "channel must be a short string")
    return ch
