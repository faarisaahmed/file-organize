"""Search service of the Mac engine (docs/SPEC.md §8.2–§8.9, §6.8). Owner: P05.

`core.search_flow` does all the work over a tiny synchronous adapter (`db.all(sql, params)`, `db.check()`); this
module runs it on the read-only reader pool (never on the writer) and implements supersession:

- every `search`/`facets` call carries a `channel` (default 'main'); supersession is keyed on (method, channel):
  a newer `search` on a channel abandons older `search` calls on it, a newer `facets` abandons older `facets`
  calls, and the two never cancel each other (§8.9);
- each key has a sequence number; `db.check()` (called by search_flow before every statement after the first)
  raises `E_SUPERSEDED` when a newer call on the key started, and a statement that is still running on an older
  call's reader connection is interrupted with `conn.interrupt()`;
- `pending` task counts (§8.2 step 6) are cached for 2 s.

Also serves the read-only RPCs that need the same adapter: home, matches, getText, getFile.
"""
from __future__ import annotations

import os
import sqlite3
import threading
import time
from typing import Any, Callable, Optional

from sift.core import categories as _cats
from sift.core import plan as _plan
from sift.core import search_flow as _sf
from sift.core import shared as _shared
from sift.errors import E_BAD_REQUEST, E_NOT_FOUND, E_SUPERSEDED, SiftError

PENDING_TTL_S = 2.0
TEXT_COLS = ("content", "ocr", "transcript")
STAGE_NAMES = {0: "queued", 1: "running", 2: "done", 3: "failed", 4: "skipped", 5: "blocked"}
DEEP_STAGES = ("ocr", "speech", "video", "labels")
_PENDING_SQL = _plan.plan_pending()[0]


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

    def run(self, fn: Callable[[_Adapter], Any], key: Optional[tuple[str, str]] = None) -> Any:
        """Run `fn(db)` on a reader. With `key` = (method, channel) the call supersedes older calls on that key
        and is itself abandoned (E_SUPERSEDED) as soon as a newer one starts."""
        if key is None:
            with self.readers.read() as conn:
                return fn(_Adapter(conn, lambda: None, self))
        seq = self._begin(key)

        def check() -> None:
            if not self._is_current(key, seq):
                raise _superseded()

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
        if opts.get("sort") not in (None, "relevance", "newest"):
            raise SiftError(E_BAD_REQUEST, "sort must be 'relevance' or 'newest'")
        # hard limits (§8.10: limit <= 200, offset + limit <= 1000) are applied by search_flow's clamp, exactly as in
        # the browser engine; here only the types are checked
        offset = _num_opt(opts, "offset", 0)
        limit = _num_opt(opts, "limit", 0)
        channel = _channel(opts)
        sopts = {"mode": opts.get("mode") or "submit", "sort": opts.get("sort") or "relevance", "offset": offset,
                 "limit": limit, "noCorrect": bool(opts.get("noCorrect")), "home": self.home}
        now = self.clock()
        return self.run(lambda db: _sf.run_search(db, q, sopts, now, self.shared), ("search", channel))

    def facets(self, q: str, opts: Optional[dict] = None) -> dict:
        q, opts = _check_q(q), _check_opts(opts, ("channel",))
        channel = _channel(opts)
        now = self.clock()
        return self.run(lambda db: _sf.run_facets(db, q, now, self.shared, {"home": self.home}), ("facets", channel))

    def home_(self) -> dict:
        now = self.clock()
        settings = self._settings()
        return self.run(lambda db: _sf.run_home(db, now, self.shared, settings, home=self.home))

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
        return "This file is in the Trash."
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
