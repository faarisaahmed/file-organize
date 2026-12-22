"""Index repository helpers (docs/SPEC.md §6.6). Every function takes a connection; write helpers run inside a
writer job (sift.db.writer) or a test transaction, read helpers on any connection.

`set_flags(conn, file_id)` is the ONLY writer of derived values (files.best_date, has_*, cats, junk_name,
smart_title; doc_text.title and doc_text.labels). It is called by every helper that changes one of its inputs.
"""
from __future__ import annotations

import json
import os
import re
import time
import unicodedata
from typing import Any, Iterable, Optional

from sift.core import derive as _derive
from sift.core import identifiers as _ids
from sift.core import naming as _naming
from sift.core import shared as _shared
from sift.errors import E_BAD_REQUEST, E_CONFLICT, E_NOT_FOUND, SiftError
from sift.stages.base import FILE_COLUMNS, FileRow

DOC_COLUMNS = ("name", "title", "tags", "labels", "path", "symbols", "meta", "content", "ocr", "transcript")
DERIVED_DOC = frozenset({"title", "labels", "tags"})
SEGMENT_COLS = ("content", "ocr", "transcript", "symbol")
SEG_FIELDS = ("char_start", "char_end", "t_start", "t_end", "page", "line", "box", "symbol")
LABEL_SOURCES = ("vision", "mobileclip", "rule")
_TAG_BAD = re.compile(r'["\x00-\x1f\x7f]')
_UPSERT_COLS = tuple(c for c in FILE_COLUMNS if c not in ("id", "folder", "name_key", "best_date", "first_seen",
                                                           "has_text", "has_ocr", "has_speech", "cats",
                                                           "smart_title", "junk_name"))
_tz: Optional[str] = None


def set_timezone(tz: Optional[str]) -> None:
    """IANA zone used for smart-title dates (sift.app sets the system zone; tests set Europe/Lisbon)."""
    global _tz
    _tz = tz


def _now() -> float:
    return time.time()


def _qs(n: int) -> str:
    return ", ".join("?" * n)


def _strip_markers(s: Any) -> Any:
    return s.replace("\x02", "").replace("\x03", "") if isinstance(s, str) else s


def _folder_of(path: str) -> str:
    d = path.rsplit("/", 1)[0] if "/" in path else ""
    return d or "/"


def _rel_folder(rel_path: str) -> str:
    return rel_path.rsplit("/", 1)[0] if "/" in rel_path else ""

# --------------------------------------------------------------------------- files


def upsert_file(conn, rec: dict) -> int:
    """Insert or update a files row keyed by (root_id, rel_path). rec: any files columns (root_id, rel_path, path,
    name, kind, mtime required for a new row). Computes folder and name_key, writes doc_text.name/path and calls
    set_flags. Returns the id."""
    rec = dict(rec)
    for k in ("root_id", "rel_path"):
        if k not in rec:
            raise SiftError(E_BAD_REQUEST, f"upsert_file needs {k}")
    rec["rel_path"] = unicodedata.normalize("NFC", rec["rel_path"])
    row = conn.execute("SELECT id, name, rel_path FROM files WHERE root_id = ? AND rel_path = ?",
                       (rec["root_id"], rec["rel_path"])).fetchone()
    cols = {k: rec[k] for k in _UPSERT_COLS if k in rec}
    if "path" in cols:
        cols["folder"] = _folder_of(cols["path"])
    if "name" in cols:
        cols["name_key"] = _naming.name_key(cols["name"])
    if row is None:
        for k in ("path", "name", "kind", "mtime"):
            if k not in cols:
                raise SiftError(E_BAD_REQUEST, f"upsert_file needs {k} for a new row")
        cols.setdefault("ext", "")
        cols["first_seen"] = rec.get("first_seen", _now())
        cols["best_date"] = _derive.best_date(cols)
        names = list(cols)
        cur = conn.execute(f"INSERT INTO files({', '.join(names)}) VALUES ({_qs(len(names))})",
                           [cols[n] for n in names])
        fid = int(cur.lastrowid)
    else:
        fid = int(row["id"])
        upd = {k: v for k, v in cols.items() if k not in ("root_id", "rel_path")}
        if upd:
            conn.execute(f"UPDATE files SET {', '.join(f'{k} = ?' for k in upd)} WHERE id = ?",
                         list(upd.values()) + [fid])
    f = conn.execute("SELECT name, rel_path FROM files WHERE id = ?", (fid,)).fetchone()
    if row is None or row["name"] != f["name"] or row["rel_path"] != f["rel_path"]:
        _write_doc(conn, fid, {"name": _ids.name_text(f["name"]), "path": _ids.path_text(_rel_folder(f["rel_path"]))})
    set_flags(conn, fid)
    return fid


def insert_file(conn, rec: dict) -> tuple[int, dict]:
    """upsert_file for a file the scan found for the first time: the same row, text row and derived values, written
    with one INSERT each instead of a dozen statements (a big folder adds 100,000+ rows). Raises sqlite3.IntegrityError
    when the path already has a row. -> (id, the row's columns)."""
    rel = unicodedata.normalize("NFC", rec["rel_path"])
    f = {k: rec[k] for k in _UPSERT_COLS if k in rec}
    f.update(rel_path=rel, folder=_folder_of(rec["path"]), name_key=_naming.name_key(rec["name"]),
             first_seen=rec.get("first_seen", _now()))
    f.setdefault("ext", "")
    out = _derive.derive(f, {}, {}, [], None, _tz)
    f.update({k: out[k] for k in ("best_date", "has_text", "has_ocr", "has_speech", "cats", "junk_name", "smart_title")})
    fid = int(conn.execute(f"INSERT INTO files({', '.join(f)}) VALUES ({_qs(len(f))})", list(f.values())).lastrowid)
    conn.execute("INSERT INTO doc_text(file_id, name, path, title, labels) VALUES (?, ?, ?, ?, ?)",
                 (fid, _ids.name_text(f["name"]), _ids.path_text(_rel_folder(rel)), out["doc_title"], out["doc_labels"]))
    return fid, f


def _write_doc(conn, file_id: int, cols: dict) -> None:
    names = list(cols)
    conn.execute(f"INSERT INTO doc_text(file_id, {', '.join(names)}) VALUES (?, {_qs(len(names))}) "
                 f"ON CONFLICT(file_id) DO UPDATE SET {', '.join(f'{n} = excluded.{n}' for n in names)}",
                 [file_id] + [cols[n] for n in names])


def set_doc(conn, file_id: int, **cols: str) -> None:
    """Set stage-owned doc_text columns (name, path, symbols, meta, content, ocr, transcript). Raises for the
    derived columns title, labels, tags. Markers \\x02/\\x03 are removed. Calls set_flags."""
    bad = set(cols) & DERIVED_DOC
    if bad:
        raise ValueError(f"set_doc may not write derived columns {sorted(bad)}")
    unknown = set(cols) - set(DOC_COLUMNS)
    if unknown:
        raise ValueError(f"unknown doc_text columns {sorted(unknown)}")
    if not cols:
        return
    _write_doc(conn, file_id, {k: _strip_markers(v or "") for k, v in cols.items()})
    set_flags(conn, file_id)


def set_segments(conn, file_id: int, col: str, segs: list[dict]) -> None:
    if col not in SEGMENT_COLS:
        raise ValueError(f"unknown segment col {col!r}")
    conn.execute("DELETE FROM segments WHERE file_id = ? AND col = ?", (file_id, col))
    rows = []
    for s in segs or []:
        box = s.get("box")
        if isinstance(box, (list, tuple)):
            box = json.dumps([round(float(x), 6) for x in box])
        rows.append((file_id, col, int(s["char_start"]), int(s["char_end"]), s.get("t_start"), s.get("t_end"),
                     s.get("page"), s.get("line"), box, s.get("symbol")))
    conn.executemany("INSERT OR REPLACE INTO segments(file_id, col, char_start, char_end, t_start, t_end, page, line, "
                     "box, symbol) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)", rows)
    set_flags(conn, file_id)


def set_labels(conn, file_id: int, labels: list[dict], source: str) -> None:
    """Replace `source`'s labels of the file (top labels.maxPerFile by confidence); keeps `dismissed`."""
    if source not in LABEL_SOURCES:
        raise ValueError(f"unknown label source {source!r}")
    max_n = int(_shared.C(None, "labels.maxPerFile", 8))
    conn.execute("DELETE FROM file_labels WHERE file_id = ? AND source = ? AND dismissed = 0", (file_id, source))
    best: dict[str, float] = {}
    for l in labels or []:
        lab = str(l["label"])
        best[lab] = max(best.get(lab, 0.0), float(l["confidence"]))
    top = sorted(best.items(), key=lambda kv: (-kv[1], kv[0]))[:max_n]
    for lab, conf in top:
        conn.execute("INSERT INTO file_labels(file_id, label, confidence, source, dismissed) VALUES (?, ?, ?, ?, 0) "
                     "ON CONFLICT(file_id, label) DO UPDATE SET confidence = excluded.confidence, "
                     "source = excluded.source", (file_id, lab, conf, source))
    set_flags(conn, file_id)


def derive_inputs(conn, file_id: int) -> Optional[tuple[dict, dict, dict, list]]:
    f = conn.execute("SELECT * FROM files WHERE id = ?", (file_id,)).fetchone()
    if f is None:
        return None
    f = dict(f)
    d = conn.execute("SELECT content, ocr, transcript FROM doc_text WHERE file_id = ?", (file_id,)).fetchone()
    doc = dict(d) if d else {"content": "", "ocr": "", "transcript": ""}
    segs: dict[str, list] = {}
    for s in conn.execute("SELECT col, char_start, char_end, t_start, t_end, page, line, box, symbol FROM segments "
                          "WHERE file_id = ? AND col IN ('ocr', 'symbol') ORDER BY col, char_start", (file_id,)):
        segs.setdefault(s["col"], []).append(dict(s))
    labels = [dict(r) for r in conn.execute("SELECT label, confidence, source, dismissed FROM file_labels "
                                            "WHERE file_id = ?", (file_id,))]
    sp = conn.execute("SELECT 1 FROM tasks WHERE file_id = ? AND stage = 'speech' AND state = 2",
                      (file_id,)).fetchone()
    f["speech_done"] = sp is not None
    return f, doc, segs, labels


def set_flags(conn, file_id: int) -> None:
    """Recompute and write every derived value of one file (pure computation: core.derive.derive)."""
    inp = derive_inputs(conn, file_id)
    if inp is None:
        return
    f, doc, segs, labels = inp
    out = _derive.derive(f, doc, segs, labels, None, _tz)
    conn.execute("UPDATE files SET best_date = ?, has_text = ?, has_ocr = ?, has_speech = ?, cats = ?, junk_name = ?, "
                 "smart_title = ? WHERE id = ?",
                 (out["best_date"], out["has_text"], out["has_ocr"], out["has_speech"], out["cats"], out["junk_name"],
                  out["smart_title"], file_id))
    exists = conn.execute("SELECT title, labels FROM doc_text WHERE file_id = ?", (file_id,)).fetchone()
    if exists is None:
        _write_doc(conn, file_id, {"name": _ids.name_text(f["name"]), "path": _ids.path_text(_rel_folder(f["rel_path"])),
                                   "title": out["doc_title"], "labels": out["doc_labels"]})
    elif exists["title"] != out["doc_title"] or exists["labels"] != out["doc_labels"]:
        conn.execute("UPDATE doc_text SET title = ?, labels = ? WHERE file_id = ?",
                     (out["doc_title"], out["doc_labels"], file_id))


def enqueue(conn, file_id: int, stages: dict[str, int], args: Optional[dict[str, dict]] = None,
            reset: bool = False, blocked: Optional[dict[str, str]] = None) -> None:
    """stage -> priority. New rows are queued (or blocked with `blocked[stage]` as the reason). Existing rows:
    reset to queued (attempts 0, no back-off delay) when `reset` (file content changed) or the stage version
    changed; otherwise a queued/blocked
    row gets the lower priority and new args; done/failed/skipped rows are left alone."""
    versions = _shared.C(None, "stageVersions", {})
    f = conn.execute("SELECT best_date FROM files WHERE id = ?", (file_id,)).fetchone()
    if f is None:
        return
    now = _now()
    for stage, prio in stages.items():
        a = (args or {}).get(stage)
        aj = json.dumps(a, sort_keys=True) if a is not None else None
        state = 5 if blocked and stage in blocked else 0
        err = blocked.get(stage) if blocked and stage in blocked else None
        ver = int(versions.get(stage, 1))
        conn.execute(
            "INSERT INTO tasks(file_id, stage, state, priority, args, version, attempts, not_before, cost, sort_key, "
            "error, updated_at) VALUES (?, ?, ?, ?, ?, ?, 0, 0, 1, ?, ?, ?) "
            "ON CONFLICT(file_id, stage) DO UPDATE SET "
            "state = CASE WHEN ? OR tasks.version <> excluded.version THEN excluded.state ELSE tasks.state END, "
            "priority = CASE WHEN ? OR tasks.version <> excluded.version THEN excluded.priority "
            "  WHEN tasks.state IN (0, 5) THEN min(tasks.priority, excluded.priority) ELSE tasks.priority END, "
            "args = CASE WHEN ? OR tasks.version <> excluded.version OR tasks.state IN (0, 5) "
            "  THEN coalesce(excluded.args, tasks.args) ELSE tasks.args END, "
            "attempts = CASE WHEN ? OR tasks.version <> excluded.version THEN 0 ELSE tasks.attempts END, "
            "error = CASE WHEN ? OR tasks.version <> excluded.version THEN excluded.error ELSE tasks.error END, "
            "not_before = CASE WHEN ? OR tasks.version <> excluded.version THEN 0 ELSE tasks.not_before END, "
            "version = excluded.version, sort_key = excluded.sort_key, updated_at = excluded.updated_at",
            (file_id, stage, state, int(prio), aj, ver, -float(f["best_date"] or 0), err, now,
             int(reset), int(reset), int(reset), int(reset), int(reset), int(reset)))


def size_collisions(conn, file_id: int) -> list[int]:
    return [int(r["id"]) for r in conn.execute(
        "SELECT o.id FROM files o JOIN files f ON f.id = ? WHERE o.size = f.size AND o.size > 0 AND o.id <> f.id "
        "AND o.status = 'ok' AND o.content_hash IS NULL ORDER BY o.id", (file_id,))]


def mark_missing(conn, ids: Iterable[int], at: float) -> None:
    ids = list(ids)
    if ids:
        conn.execute(f"UPDATE files SET status = 'missing', missing_since = coalesce(missing_since, ?) "
                     f"WHERE id IN ({_qs(len(ids))})", [at] + ids)


def delete_files(conn, ids: Iterable[int]) -> None:
    ids = list(ids)
    if ids:
        conn.execute(f"DELETE FROM files WHERE id IN ({_qs(len(ids))})", ids)


def move_file_row(conn, file_id: int, root_id: int, rel_path: str, path: str, status: str = "ok") -> None:
    rel_path = unicodedata.normalize("NFC", rel_path)
    name = rel_path.rsplit("/", 1)[-1]
    conn.execute("UPDATE files SET root_id = ?, rel_path = ?, path = ?, folder = ?, name = ?, name_key = ?, status = ?, "
                 "missing_since = CASE WHEN ? = 'ok' THEN NULL ELSE missing_since END WHERE id = ?",
                 (root_id, rel_path, path, _folder_of(path), name, _naming.name_key(name), status, status, file_id))
    _write_doc(conn, file_id, {"name": _ids.name_text(name), "path": _ids.path_text(_rel_folder(rel_path))})
    set_flags(conn, file_id)


def file_row(conn, id: int) -> FileRow:
    r = conn.execute("SELECT f.*, r.kind AS root_kind FROM files f JOIN roots r ON r.id = f.root_id WHERE f.id = ?",
                     (id,)).fetchone()
    if r is None:
        raise SiftError(E_NOT_FOUND, "no such file", {"id": id})
    return FileRow.from_row(dict(r))

# --------------------------------------------------------------------------- tags


def validate_tag(name: Any) -> str:
    if not isinstance(name, str):
        raise SiftError(E_BAD_REQUEST, "tag names must be strings")
    n = unicodedata.normalize("NFC", name.strip())
    if not 1 <= len(n) <= 40 or n.startswith("#") or _TAG_BAD.search(n):
        raise SiftError(E_BAD_REQUEST, "tags are 1-40 characters, without quotes or a leading #", {"name": name})
    return n


def _refresh_doc_tags(conn, ids: Iterable[int]) -> None:
    for fid in set(ids):
        names = [r["name"] for r in conn.execute(
            "SELECT t.name FROM file_tags ft JOIN tags t ON t.id = ft.tag_id WHERE ft.file_id = ? "
            "ORDER BY ft.added_at, t.name COLLATE NOCASE", (fid,))]
        conn.execute("UPDATE doc_text SET tags = ? WHERE file_id = ? AND tags <> ?", (" ".join(names), fid, " ".join(names)))


def _tag_id(conn, name: str, create: bool, now: float) -> Optional[int]:
    r = conn.execute("SELECT id FROM tags WHERE name = ? COLLATE NOCASE", (name,)).fetchone()
    if r:
        return int(r["id"])
    if not create:
        return None
    return int(conn.execute("INSERT INTO tags(name, created_at) VALUES (?, ?)", (name, now)).lastrowid)


def tag_files(conn, ids: list[int], names: list[str], now: Optional[float] = None) -> None:
    """Add tags to files. Unknown file ids are skipped silently; a tag that ends up on no file is not kept
    (§11.1: a tag with 0 files is deleted)."""
    now = _now() if now is None else now
    clean = [validate_tag(n) for n in names]
    ids = [int(i) for i in ids]
    for n in clean:
        tid = _tag_id(conn, n, True, now)
        for fid in ids:
            conn.execute("INSERT OR IGNORE INTO file_tags(file_id, tag_id, added_at) "
                         "SELECT ?, ?, ? WHERE EXISTS (SELECT 1 FROM files WHERE id = ?)", (fid, tid, now, fid))
    _drop_empty_tags(conn)
    _refresh_doc_tags(conn, ids)


def _drop_empty_tags(conn) -> None:
    conn.execute("DELETE FROM tags WHERE NOT EXISTS (SELECT 1 FROM file_tags ft WHERE ft.tag_id = tags.id)")


def untag_files(conn, ids: list[int], names: list[str]) -> None:
    ids = [int(i) for i in ids]
    for n in names:
        tid = _tag_id(conn, unicodedata.normalize("NFC", str(n).strip()), False, 0)
        if tid is None:
            continue
        conn.execute(f"DELETE FROM file_tags WHERE tag_id = ? AND file_id IN ({_qs(len(ids))})", [tid] + ids)
    _drop_empty_tags(conn)
    _refresh_doc_tags(conn, ids)


def list_tags(conn) -> list[dict]:
    return [{"id": int(r["id"]), "name": r["name"], "count": int(r["n"])} for r in conn.execute(
        "SELECT t.id, t.name, count(ft.file_id) AS n FROM tags t LEFT JOIN file_tags ft ON ft.tag_id = t.id "
        "GROUP BY t.id ORDER BY t.name COLLATE NOCASE")]


def rename_tag(conn, old: str, new: str) -> None:
    new = validate_tag(new)
    oid = _tag_id(conn, unicodedata.normalize("NFC", str(old).strip()), False, 0)
    if oid is None:
        raise SiftError(E_NOT_FOUND, "no such tag", {"name": old})
    files = [int(r["file_id"]) for r in conn.execute("SELECT file_id FROM file_tags WHERE tag_id = ?", (oid,))]
    tid = _tag_id(conn, new, False, 0)
    if tid is None or tid == oid:
        conn.execute("UPDATE tags SET name = ? WHERE id = ?", (new, oid))
    else:
        conn.execute("INSERT OR IGNORE INTO file_tags(file_id, tag_id, added_at) "
                     "SELECT file_id, ?, added_at FROM file_tags WHERE tag_id = ?", (tid, oid))
        conn.execute("DELETE FROM tags WHERE id = ?", (oid,))
    _refresh_doc_tags(conn, files)


def delete_tag(conn, name: str) -> None:
    tid = _tag_id(conn, unicodedata.normalize("NFC", str(name).strip()), False, 0)
    if tid is None:
        return
    files = [int(r["file_id"]) for r in conn.execute("SELECT file_id FROM file_tags WHERE tag_id = ?", (tid,))]
    conn.execute("DELETE FROM tags WHERE id = ?", (tid,))
    _refresh_doc_tags(conn, files)


def set_favorite(conn, ids: list[int], on: bool) -> None:
    ids = [int(i) for i in ids]
    if ids:
        conn.execute(f"UPDATE files SET favorite = ? WHERE id IN ({_qs(len(ids))})", [1 if on else 0] + ids)


def dismiss_label(conn, file_id: int, label: str) -> None:
    """Hide a tag suggestion: an existing label row gets dismissed = 1; a rule/folder suggestion name is stored as
    a source='rule' row with confidence 0."""
    label = str(label)
    cur = conn.execute("UPDATE file_labels SET dismissed = 1 WHERE file_id = ? AND label = ?", (file_id, label))
    if cur.rowcount == 0:
        conn.execute("INSERT OR IGNORE INTO file_labels(file_id, label, confidence, source, dismissed) "
                     "VALUES (?, ?, 0, 'rule', 1)", (file_id, label))
    set_flags(conn, file_id)


def dismissed_labels(conn, file_id: int) -> list[str]:
    return [r["label"] for r in conn.execute("SELECT label FROM file_labels WHERE file_id = ? AND dismissed = 1 "
                                             "ORDER BY label", (file_id,))]

# --------------------------------------------------------------------------- saved searches


def _saved_name(name: Any) -> str:
    if not isinstance(name, str) or not 1 <= len(name.strip()) <= 80:
        raise SiftError(E_BAD_REQUEST, "saved search names are 1-80 characters")
    return unicodedata.normalize("NFC", name.strip())


def saved_list(conn) -> list[dict]:
    return [{"id": int(r["id"]), "name": r["name"], "query": r["query"], "pinned": bool(r["pinned"])}
            for r in conn.execute("SELECT id, name, query, pinned FROM saved_searches ORDER BY created_at, id")]


def saved_create(conn, name: str, query: str, now: Optional[float] = None) -> int:
    name = _saved_name(name)
    if not isinstance(query, str) or len(query) > 2000:
        raise SiftError(E_BAD_REQUEST, "invalid query")
    if conn.execute("SELECT 1 FROM saved_searches WHERE name = ? COLLATE NOCASE", (name,)).fetchone():
        raise SiftError(E_CONFLICT, "a saved search with that name exists", {"name": name})
    return int(conn.execute("INSERT INTO saved_searches(name, query, pinned, created_at) VALUES (?, ?, 1, ?)",
                            (name, query, _now() if now is None else now)).lastrowid)


def saved_rename(conn, id: int, name: str) -> None:
    name = _saved_name(name)
    r = conn.execute("SELECT id FROM saved_searches WHERE name = ? COLLATE NOCASE", (name,)).fetchone()
    if r and int(r["id"]) != int(id):
        raise SiftError(E_CONFLICT, "a saved search with that name exists", {"name": name})
    if conn.execute("UPDATE saved_searches SET name = ? WHERE id = ?", (name, int(id))).rowcount == 0:
        raise SiftError(E_NOT_FOUND, "no such saved search", {"id": id})


def saved_delete(conn, id: int) -> None:
    conn.execute("DELETE FROM saved_searches WHERE id = ?", (int(id),))

# --------------------------------------------------------------------------- settings / activity


def get_setting(conn, key: str, default: Any = None) -> Any:
    r = conn.execute("SELECT value FROM settings WHERE key = ?", (key,)).fetchone()
    if r is None:
        return default
    try:
        return json.loads(r["value"])
    except ValueError:
        return default


def set_setting(conn, key: str, value: Any) -> None:
    conn.execute("INSERT INTO settings(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
                 (key, json.dumps(value)))


def all_settings(conn) -> dict[str, Any]:
    out = {}
    for r in conn.execute("SELECT key, value FROM settings"):
        try:
            out[r["key"]] = json.loads(r["value"])
        except ValueError:
            pass
    return out


def add_activity(conn, kind: str, file_id: Optional[int], data: Optional[dict] = None,
                 at: Optional[float] = None) -> int:
    return int(conn.execute("INSERT INTO activity(at, kind, file_id, data) VALUES (?, ?, ?, ?)",
                            (_now() if at is None else at, kind, file_id, json.dumps(data or {}))).lastrowid)


def prune_activity(conn, keep: int = 2000) -> None:
    conn.execute("DELETE FROM activity WHERE id NOT IN (SELECT id FROM activity ORDER BY at DESC, id DESC LIMIT ?)",
                 (keep,))
