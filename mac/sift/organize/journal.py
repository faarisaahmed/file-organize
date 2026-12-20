"""The organize journal (docs/SPEC.md §5.2, §11.6, §11.8). Owner: P06.

The journal lives in its own database (`journal.sqlite3`, synchronous=FULL + fullfsync), so rebuilding or wiping
the index never loses undo history. `sift.app` opens one connection (`state.journal`) shared with the network log,
guarded by `state.journal_lock`; every write here is one short transaction under that lock and is durable when the
call returns (write-ahead: the batch and all its ops are committed before any file is touched, and each op's
exact final location is committed with state 'intent' before the file operation runs).
"""
from __future__ import annotations

import contextlib
import json
import os
import threading
import time
from typing import Any, Iterator, Optional

_CROCKFORD = "0123456789ABCDEFGHJKMNPQRSTVWXYZ"
OP_COLS = ("kind", "file_id", "src", "dst", "result_path", "temp_path", "pre_json", "post_json", "state", "error",
           "at")
BATCH_COLS = ("op", "state", "plan_hash", "title", "undo_of", "root_id", "created_at", "applied_at", "finished_at",
              "counts")


def ulid(now: Optional[float] = None) -> str:
    """26-char ULID: 48-bit millisecond time + 80 random bits, Crockford base32 (sortable by creation time)."""
    ms = int((time.time() if now is None else now) * 1000) & ((1 << 48) - 1)
    v = (ms << 80) | int.from_bytes(os.urandom(10), "big")
    out = []
    for _ in range(26):
        out.append(_CROCKFORD[v & 31])
        v >>= 5
    return "".join(reversed(out))


def _dumps(v: Any) -> Optional[str]:
    if v is None:
        return None
    return json.dumps(v, sort_keys=True, separators=(",", ":"), ensure_ascii=False)


def _loads(s: Optional[str], default: Any = None) -> Any:
    if s is None:
        return default
    try:
        return json.loads(s)
    except ValueError:
        return default


def _op_row(r: dict) -> dict:
    d = dict(r)
    d["pre"] = _loads(d.pop("pre_json", None), {}) or {}
    d["post"] = _loads(d.pop("post_json", None))
    return d


def _batch_row(r: dict) -> dict:
    d = dict(r)
    d["counts"] = _loads(d.get("counts"), {}) or {}
    return d


class Journal:
    def __init__(self, conn: Any, lock: Optional[threading.Lock] = None) -> None:
        self.conn = conn
        self.lock = lock if lock is not None else threading.Lock()

    @contextlib.contextmanager
    def tx(self) -> Iterator[Any]:
        with self.lock:
            self.conn.execute("BEGIN IMMEDIATE")
            try:
                yield self.conn
            except BaseException:
                self.conn.execute("ROLLBACK")
                raise
            self.conn.execute("COMMIT")

    def _all(self, sql: str, params: tuple | list = ()) -> list[dict]:
        with self.lock:
            return [dict(r) for r in self.conn.execute(sql, params).fetchall()]

    # ------------------------------------------------------------------ writes
    def insert_batch(self, batch: dict, ops: list[dict]) -> None:
        """One FULL-sync transaction: the batch (state 'applying') and every op (state 'pending'; items the plan
        already skipped are recorded as 'skipped' with their reason, so History can say "N left alone")."""
        with self.tx() as c:
            c.execute("INSERT INTO batches(id, op, state, plan_hash, title, undo_of, root_id, created_at, applied_at, "
                      "counts) VALUES (?, ?, ?, ?, ?, ?, NULL, ?, ?, ?)",
                      (batch["id"], batch["op"], batch.get("state", "applying"), batch["plan_hash"], batch["title"],
                       batch.get("undo_of"), batch["created_at"], batch.get("applied_at"),
                       _dumps(batch.get("counts") or {})))
            for o in ops:
                c.execute("INSERT INTO ops(batch_id, seq, kind, file_id, src, dst, result_path, temp_path, pre_json, "
                          "state, error) VALUES (?, ?, ?, ?, ?, ?, NULL, NULL, ?, ?, ?)",
                          (batch["id"], int(o["seq"]), o["kind"], o.get("file_id"), o["src"], o.get("dst"),
                           _dumps(o.get("pre") or {}), o.get("state", "pending"), o.get("error")))

    def reopen_batch(self, batch_id: str, plan_hash: str, seqs: list[int], applied_at: float) -> None:
        """'finish' of an interrupted batch: the same batch continues with its pending ops."""
        with self.tx() as c:
            c.execute("UPDATE batches SET state = 'applying', plan_hash = ?, applied_at = coalesce(applied_at, ?), "
                      "finished_at = NULL WHERE id = ?", (plan_hash, applied_at, batch_id))
            if seqs:
                c.execute(f"UPDATE ops SET state = 'pending', error = NULL WHERE batch_id = ? AND seq IN "
                          f"({', '.join('?' * len(seqs))}) AND state IN ('pending', 'skipped', 'failed')",
                          [batch_id] + [int(s) for s in seqs])

    def set_op(self, batch_id: str, seq: int, **cols: Any) -> None:
        if not cols:
            return
        sets, vals = [], []
        for k, v in cols.items():
            if k in ("pre", "post"):
                k, v = f"{k}_json", _dumps(v)
            if k not in OP_COLS:
                raise ValueError(f"unknown ops column {k}")
            sets.append(f"{k} = ?")
            vals.append(v)
        with self.tx() as c:
            c.execute(f"UPDATE ops SET {', '.join(sets)} WHERE batch_id = ? AND seq = ?", vals + [batch_id, int(seq)])

    def set_batch(self, batch_id: str, **cols: Any) -> None:
        if not cols:
            return
        sets, vals = [], []
        for k, v in cols.items():
            if k not in BATCH_COLS:
                raise ValueError(f"unknown batches column {k}")
            sets.append(f"{k} = ?")
            vals.append(_dumps(v) if k == "counts" else v)
        with self.tx() as c:
            c.execute(f"UPDATE batches SET {', '.join(sets)} WHERE id = ?", vals + [batch_id])

    def skip_pending(self, batch_id: str, error: str, at: float) -> int:
        with self.tx() as c:
            return c.execute("UPDATE ops SET state = 'skipped', error = ?, at = ? WHERE batch_id = ? "
                             "AND state = 'pending'", (error, at, batch_id)).rowcount

    def prune(self, older_than: float) -> list[str]:
        """Delete batches created before `older_than` (never one that is applying). Returns their ids; ops go with
        them (ON DELETE CASCADE) and `undo_of` references become NULL (ON DELETE SET NULL)."""
        with self.tx() as c:
            ids = [r["id"] for r in c.execute("SELECT id FROM batches WHERE created_at < ? AND state <> 'applying'",
                                              (older_than,)).fetchall()]
            if ids:
                c.execute(f"DELETE FROM batches WHERE id IN ({', '.join('?' * len(ids))})", ids)
        return ids

    # ------------------------------------------------------------------ reads
    def batch(self, batch_id: str) -> Optional[dict]:
        rows = self._all("SELECT * FROM batches WHERE id = ?", (batch_id,))
        return _batch_row(rows[0]) if rows else None

    def ops(self, batch_id: str) -> list[dict]:
        return [_op_row(r) for r in self._all("SELECT * FROM ops WHERE batch_id = ? ORDER BY seq", (batch_id,))]

    def op(self, batch_id: str, seq: int) -> Optional[dict]:
        rows = self._all("SELECT * FROM ops WHERE batch_id = ? AND seq = ?", (batch_id, int(seq)))
        return _op_row(rows[0]) if rows else None

    def batches(self, since: float, limit: int) -> list[dict]:
        return [_batch_row(r) for r in self._all(
            "SELECT * FROM batches WHERE created_at >= ? ORDER BY created_at DESC, id DESC LIMIT ?",
            (since, int(limit)))]

    def applying(self) -> list[dict]:
        return [_batch_row(r) for r in self._all("SELECT * FROM batches WHERE state = 'applying' ORDER BY created_at")]

    def undos_of(self, batch_id: str) -> list[dict]:
        return [_batch_row(r) for r in self._all(
            "SELECT * FROM batches WHERE undo_of = ? ORDER BY created_at DESC, id DESC", (batch_id,))]

    def op_counts(self, batch_id: str) -> dict:
        """{"total", "done", "skipped", "failed"} over the batch's file ops (mkdir ops are not counted)."""
        out = {"total": 0, "done": 0, "skipped": 0, "failed": 0}
        for r in self._all("SELECT state, count(*) AS n FROM ops WHERE batch_id = ? AND kind <> 'mkdir' "
                           "GROUP BY state", (batch_id,)):
            n = int(r["n"])
            out["total"] += n
            if r["state"] in ("done", "undone"):
                out["done"] += n
            elif r["state"] in ("skipped", "failed"):
                out[r["state"]] += n
        return out
