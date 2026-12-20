"""The user's own data: tags, favorites, saved searches, dismissed labels (docs/SPEC.md §5.2, §5.4, §5.6, §11.1).
Owner: P05. Registered as `services['userdata']` (§6.6):

- `export() -> dict`: the §5.6 document (`format: sift-userdata`, version 1); `save_export()` writes it to
  `~/Downloads/Sift tags YYYY-MM-DD.sift.json` (` (2)` suffix on conflict) for `exportUserData({save:true})`.
- `import_(doc) -> {matched, pending}`: matches each file entry by (1) exact `path`, (2) `rootName` + `relPath`,
  (3) `size` + `quickHash`; never overwrites (tags unioned, favorite OR-ed, dismissed labels added, saved searches
  added only when the name is free, settings applied only where still at their default); unmatched entries go to
  the internal settings key `import.pending` (`origin: 'import'`, `at`) and are retried after each scan for 30
  days.
- `retry_pending()`: called by the pipeline (P02) after each scan.
- `add_pending(entries, origin='organize')`: organize moves outside every root (§11.6 `outside_root`) park the
  moved files' entries here with their new `path`; `organize` entries never expire.
- `snapshot()`: rewrites the journal `userdata` row and today's `userdata/YYYY-MM-DD.json` (14 kept);
  `schedule()` runs it `userdata.snapshotDebounceSec` (5 s) after the last change.
- `restore_if_needed()`: at startup, after the index was rebuilt (notice `index_rebuilt`) or is brand new while
  the journal still holds a userdata row, re-imports that row (§5.4).
"""
from __future__ import annotations

import datetime as _dt
import json
import os
import re
import threading
import time
import unicodedata
from pathlib import Path
from typing import Any, Callable, Optional

from sift import constants, log, paths
from sift.db import repo
from sift.errors import E_BAD_REQUEST, SiftError

_LOG = log.get("search.userdata")
FORMAT = "sift-userdata"
VERSION = 1
PENDING_KEY = "import.pending"
PENDING_DAYS = 30
DAY_S = 86400.0
MAX_FILES = 200000
MAX_PENDING = 100000
DAILY_RE = re.compile(r"^\d{4}-\d{2}-\d{2}\.json$")
# settings that describe the user's choices (exported); machine/session state is not
EXPORT_SETTINGS = ("ui.sort", "home.examplesDismissed", "reading.ocrLanguages", "reading.pauseOnBattery",
                   "reading.videoTextAuto", "privacy.sensitiveDefaults", "helpers.cardDismissed", "history.keepDays",
                   "backup.autoExport")
ENTRY_KEYS = ("relPath", "rootName", "path", "size", "quickHash", "contentHash", "tags", "favorite",
              "dismissedLabels")


def downloads_dir() -> Path:
    """~/Downloads (SPEC-GAP: sift.paths has no helper for it; SIFT_DOWNLOADS_DIR overrides it for tests)."""
    o = os.environ.get("SIFT_DOWNLOADS_DIR")
    return Path(o) if o else Path.home() / "Downloads"


def unique_path(folder: Path, stem: str, ext: str) -> Path:
    """`folder/stem.ext`, or `stem (2).ext`, `stem (3).ext`, ... when taken."""
    p = folder / f"{stem}{ext}"
    n = 2
    while os.path.lexists(p):
        p = folder / f"{stem} ({n}){ext}"
        n += 1
    return p


def write_new_file(folder: Path, stem: str, ext: str, data: bytes) -> Path:
    """Create a new file (never overwriting anything) and write `data` into it."""
    folder.mkdir(parents=True, exist_ok=True)
    for _ in range(1000):
        p = unique_path(folder, stem, ext)
        try:
            fd = os.open(p, os.O_WRONLY | os.O_CREAT | os.O_EXCL | getattr(os, "O_NOFOLLOW", 0), 0o600)
        except FileExistsError:
            continue
        with os.fdopen(fd, "wb") as fh:
            fh.write(data)
        return p
    raise SiftError(E_BAD_REQUEST, "could not choose a file name")


def _iso(ts: float) -> str:
    return _dt.datetime.fromtimestamp(ts, _dt.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def _local_day(ts: float) -> str:
    return time.strftime("%Y-%m-%d", time.localtime(ts))


def _nfc(s: Any) -> Any:
    return unicodedata.normalize("NFC", s) if isinstance(s, str) else s


# ---------------------------------------------------------------------------------------------- reading

def export_doc(conn: Any, settings: Optional[dict], pending: Optional[list] = None, now: Optional[float] = None) -> dict:
    """Build the §5.6 document from an index connection (reader or writer)."""
    now = time.time() if now is None else now
    tags = [{"name": r["name"], "createdAt": float(r["created_at"])} for r in conn.execute(
        "SELECT name, created_at FROM tags ORDER BY created_at, name COLLATE NOCASE")]
    saved = [{"name": r["name"], "query": r["query"], "pinned": bool(r["pinned"])} for r in conn.execute(
        "SELECT name, query, pinned FROM saved_searches ORDER BY created_at, id")]
    rows = conn.execute(
        "SELECT f.id, f.path, f.rel_path, r.name AS root_name, f.size, f.quick_hash, f.content_hash, f.favorite "
        "FROM files f JOIN roots r ON r.id = f.root_id WHERE f.favorite = 1 "
        "OR EXISTS (SELECT 1 FROM file_tags ft WHERE ft.file_id = f.id) "
        "OR EXISTS (SELECT 1 FROM file_labels fl WHERE fl.file_id = f.id AND fl.dismissed = 1) ORDER BY f.id").fetchall()
    ftags: dict[int, list[str]] = {}
    for r in conn.execute("SELECT ft.file_id, t.name FROM file_tags ft JOIN tags t ON t.id = ft.tag_id "
                          "ORDER BY ft.file_id, ft.added_at, t.name COLLATE NOCASE"):
        ftags.setdefault(int(r["file_id"]), []).append(r["name"])
    fdis: dict[int, list[str]] = {}
    for r in conn.execute("SELECT file_id, label FROM file_labels WHERE dismissed = 1 ORDER BY file_id, label"):
        fdis.setdefault(int(r["file_id"]), []).append(r["label"])
    files = []
    for r in rows:
        fid = int(r["id"])
        files.append({"relPath": r["rel_path"], "rootName": r["root_name"], "path": r["path"],
                      "size": int(r["size"] or 0), "quickHash": r["quick_hash"], "contentHash": r["content_hash"],
                      "tags": ftags.get(fid, []), "favorite": bool(r["favorite"]), "dismissedLabels": fdis.get(fid, [])})
    # entries waiting for their file (import / organize) are user data too: keep them in every export
    for e in pending or []:
        files.append({k: e[k] for k in (*ENTRY_KEYS, "origin", "at") if k in e})
    sv = {k: settings[k] for k in EXPORT_SETTINGS if settings and k in settings}
    return {"format": FORMAT, "version": VERSION, "exportedAt": _iso(now), "engine": "mac", "tags": tags,
            "savedSearches": saved, "files": files, "settings": sv}


def _clean_entry(e: Any) -> Optional[dict]:
    if not isinstance(e, dict):
        return None
    out: dict[str, Any] = {}
    for k in ("relPath", "rootName", "path", "quickHash", "contentHash"):
        v = e.get(k)
        if isinstance(v, str) and 0 < len(v) <= 4096:
            out[k] = _nfc(v)
    size = e.get("size")
    if isinstance(size, (int, float)) and not isinstance(size, bool) and size >= 0:
        out["size"] = int(size)
    tags = e.get("tags")
    out["tags"] = [_nfc(t) for t in tags if isinstance(t, str)][:200] if isinstance(tags, list) else []
    out["favorite"] = e.get("favorite") is True
    dis = e.get("dismissedLabels")
    out["dismissedLabels"] = [d for d in dis if isinstance(d, str) and 0 < len(d) <= 100][:200] \
        if isinstance(dis, list) else []
    if isinstance(e.get("origin"), str) and e["origin"] in ("import", "organize"):
        out["origin"] = e["origin"]
    if isinstance(e.get("at"), (int, float)) and not isinstance(e.get("at"), bool):
        out["at"] = float(e["at"])
    if not (out["tags"] or out["favorite"] or out["dismissedLabels"]):
        return None
    if not (out.get("path") or (out.get("rootName") and out.get("relPath")) or (out.get("size") and out.get("quickHash"))):
        return None
    return out


def validate_doc(doc: Any) -> dict:
    if not isinstance(doc, dict) or doc.get("format") != FORMAT:
        raise SiftError(E_BAD_REQUEST, "This is not a Sift backup file.")
    v = doc.get("version")
    if isinstance(v, bool) or not isinstance(v, int) or v < 1:
        raise SiftError(E_BAD_REQUEST, "This Sift backup file is damaged.")
    if v > VERSION:
        raise SiftError(E_BAD_REQUEST, "This backup was made by a newer version of Sift.")
    for k in ("tags", "savedSearches", "files"):
        if k in doc and not isinstance(doc[k], list):
            raise SiftError(E_BAD_REQUEST, "This Sift backup file is damaged.", {"key": k})
    if len(doc.get("files") or []) > MAX_FILES:
        raise SiftError(E_BAD_REQUEST, "This backup has too many files.")
    if "settings" in doc and not isinstance(doc["settings"], dict):
        raise SiftError(E_BAD_REQUEST, "This Sift backup file is damaged.", {"key": "settings"})
    return doc


# ---------------------------------------------------------------------------------------------- matching

def match_entry(conn: Any, e: dict) -> Optional[int]:
    """(1) exact path, (2) rootName + relPath, (3) size + quickHash; live rows first."""
    order = "ORDER BY (f.status = 'ok') DESC, (f.status <> 'trashed') DESC, f.id LIMIT 1"
    if e.get("path"):
        r = conn.execute(f"SELECT f.id FROM files f WHERE f.path = ? {order}", (e["path"],)).fetchone()
        if r:
            return int(r["id"])
    if e.get("rootName") and e.get("relPath"):
        r = conn.execute(f"SELECT f.id FROM files f JOIN roots r ON r.id = f.root_id WHERE r.name = ? "
                         f"AND f.rel_path = ? {order}", (e["rootName"], e["relPath"])).fetchone()
        if r:
            return int(r["id"])
    if e.get("size") and e.get("quickHash"):
        r = conn.execute(f"SELECT f.id FROM files f WHERE f.size = ? AND f.quick_hash = ? {order}",
                         (int(e["size"]), e["quickHash"])).fetchone()
        if r:
            return int(r["id"])
    return None


def apply_entry(conn: Any, fid: int, e: dict, created: Optional[dict[str, float]] = None, now: Optional[float] = None) -> None:
    """Union the entry's user data into file `fid` (never removes anything)."""
    names = []
    for t in e.get("tags") or []:
        try:
            names.append(repo.validate_tag(t))
        except SiftError:
            continue
    if names:
        before = {r["name"].casefold() for r in conn.execute("SELECT name FROM tags")}
        repo.tag_files(conn, [fid], names, now)
        for n in names:     # a tag this import created keeps the creation time it had in the backup
            if n.casefold() not in before and created and n.casefold() in created:
                conn.execute("UPDATE tags SET created_at = min(created_at, ?) WHERE name = ? COLLATE NOCASE",
                             (created[n.casefold()], n))
    if e.get("favorite"):
        repo.set_favorite(conn, [fid], True)
    for lab in e.get("dismissedLabels") or []:
        repo.dismiss_label(conn, fid, lab)


def _entry_key(e: dict) -> tuple:
    return (e.get("path"), e.get("rootName"), e.get("relPath"), e.get("size"), e.get("quickHash"))


def merge_pending(old: list[dict], new: list[dict]) -> list[dict]:
    """Add entries; an entry for the same file (same identity keys) is merged (tags unioned, favorite OR-ed)."""
    out = [dict(e) for e in old]
    index = {_entry_key(e): i for i, e in enumerate(out)}
    for e in new:
        k = _entry_key(e)
        if k in index:
            cur = out[index[k]]
            cur["tags"] = list(dict.fromkeys([*(cur.get("tags") or []), *(e.get("tags") or [])]))
            cur["dismissedLabels"] = list(dict.fromkeys([*(cur.get("dismissedLabels") or []),
                                                         *(e.get("dismissedLabels") or [])]))
            cur["favorite"] = bool(cur.get("favorite")) or bool(e.get("favorite"))
            if e.get("origin") == "organize":
                cur["origin"] = "organize"
            cur["at"] = max(float(cur.get("at") or 0), float(e.get("at") or 0))
        else:
            index[k] = len(out)
            out.append(dict(e))
    return out[-MAX_PENDING:]


def _expired(e: dict, now: float) -> bool:
    return e.get("origin", "import") != "organize" and float(e.get("at") or 0) < now - PENDING_DAYS * DAY_S


def retry_pending_in(conn: Any, now: float) -> tuple[int, int]:
    """Writer job: match what can be matched, drop expired import entries. Returns (matched, still pending)."""
    pending = repo.get_setting(conn, PENDING_KEY, []) or []
    if not isinstance(pending, list) or not pending:
        return 0, 0
    keep, matched = [], 0
    for e in pending:
        if not isinstance(e, dict):
            continue
        fid = match_entry(conn, e)
        if fid is not None:
            apply_entry(conn, fid, e, None, now)
            matched += 1
        elif not _expired(e, now):
            keep.append(e)
    if matched or len(keep) != len(pending):
        repo.set_setting(conn, PENDING_KEY, keep)
    return matched, len(keep)


def import_in(conn: Any, doc: dict, now: float) -> dict:
    """Writer job for importUserData (doc already validated)."""
    created = {}
    for t in doc.get("tags") or []:
        if isinstance(t, dict) and isinstance(t.get("name"), str) and isinstance(t.get("createdAt"), (int, float)):
            created[_nfc(t["name"]).strip().casefold()] = float(t["createdAt"])
    for s in doc.get("savedSearches") or []:
        if not isinstance(s, dict) or not isinstance(s.get("name"), str) or not isinstance(s.get("query"), str):
            continue
        name = _nfc(s["name"].strip())
        if not name or conn.execute("SELECT 1 FROM saved_searches WHERE name = ? COLLATE NOCASE", (name,)).fetchone():
            continue
        try:
            sid = repo.saved_create(conn, name, s["query"], now)
        except SiftError:
            continue
        if s.get("pinned") is False:
            conn.execute("UPDATE saved_searches SET pinned = 0 WHERE id = ?", (sid,))
    matched, unmatched = 0, []
    for raw in doc.get("files") or []:
        e = _clean_entry(raw)
        if e is None:
            continue
        fid = match_entry(conn, e)
        if fid is not None:
            apply_entry(conn, fid, e, created, now)
            matched += 1
        else:
            e["origin"] = e.get("origin") or "import"
            e["at"] = now if e["origin"] == "import" else float(e.get("at") or now)
            unmatched.append(e)
    if unmatched:
        old = repo.get_setting(conn, PENDING_KEY, []) or []
        repo.set_setting(conn, PENDING_KEY, merge_pending(old if isinstance(old, list) else [], unmatched))
    return {"matched": matched, "pending": len(unmatched)}


# ---------------------------------------------------------------------------------------------- service

class UserData:
    def __init__(self, state: Any, *, clock: Callable[[], float] = time.time) -> None:
        self.state = state
        self.clock = clock
        self._timer: Optional[threading.Timer] = None
        self._tlock = threading.Lock()
        self._snap_lock = threading.Lock()
        self.snapshots = 0
        self.disabled = False             # set by wipeAll: nothing may be written any more

    # -- plumbing -----------------------------------------------------------------------------
    def _read(self, fn: Callable[[Any], Any]) -> Any:
        with self.state.readers.read() as conn:
            conn.execute("BEGIN")
            try:
                return fn(conn)
            finally:
                conn.execute("COMMIT")

    def _write(self, fn: Callable[[Any], Any], timeout: float = 120.0) -> Any:
        return self.state.writer.submit(fn, urgent=True).result(timeout)

    def _settings(self) -> dict:
        s = getattr(self.state, "settings", None)
        try:
            return dict(s.all()) if s is not None else {}
        except Exception:  # noqa: BLE001
            return {}

    # -- API ----------------------------------------------------------------------------------
    def export(self) -> dict:
        settings = self._settings()
        now = self.clock()

        def go(conn: Any) -> dict:
            pending = repo.get_setting(conn, PENDING_KEY, []) or []
            return export_doc(conn, settings, pending if isinstance(pending, list) else [], now)
        return self._read(go)

    def save_export(self) -> dict:
        doc = self.export()
        data = json.dumps(doc, ensure_ascii=False, indent=1).encode("utf-8")
        p = write_new_file(downloads_dir(), f"Sift tags {_local_day(self.clock())}", ".sift.json", data)
        return {"path": str(p)}

    def import_(self, doc: Any) -> dict:
        doc = validate_doc(doc)
        now = self.clock()
        res = self._write(lambda c: import_in(c, doc, now))
        self._apply_settings(doc.get("settings") or {})
        self.schedule()
        return res

    def _apply_settings(self, incoming: dict) -> None:
        """Settings from a backup are applied only where the current value is still the default."""
        s = getattr(self.state, "settings", None)
        if s is None or not incoming:
            return
        from sift import settings as settings_mod
        cur = self._settings()
        patch = {}
        for k in EXPORT_SETTINGS:
            if k in incoming and k in cur and cur[k] == settings_mod.DEFAULTS.get(k) and incoming[k] != cur[k]:
                try:
                    settings_mod.validate({k: incoming[k]})
                except SiftError:
                    continue
                patch[k] = incoming[k]
        if patch:
            try:
                s.update(patch)
            except SiftError as e:
                _LOG.warning("backup settings not applied: %s", e.code)

    def retry_pending(self) -> int:
        if getattr(self.state, "readonly", False):
            return 0
        now = self.clock()
        matched, _ = self._write(lambda c: retry_pending_in(c, now))
        if matched:
            self.schedule()
        return matched

    def add_pending(self, entries: list[dict], origin: str = "organize") -> int:
        """Park user data of files that left every root (organize `outside_root`, §5.6). Returns the count kept."""
        now = self.clock()
        clean = []
        for raw in entries or []:
            e = _clean_entry(raw)
            if e is None:
                continue
            e["origin"] = origin if origin in ("import", "organize") else "organize"
            e["at"] = now
            clean.append(e)
        if not clean:
            return 0

        def job(c: Any) -> None:
            old = repo.get_setting(c, PENDING_KEY, []) or []
            repo.set_setting(c, PENDING_KEY, merge_pending(old if isinstance(old, list) else [], clean))
        self._write(job)
        self.schedule()
        return len(clean)

    def pending(self) -> list[dict]:
        with self.state.readers.read() as conn:
            p = repo.get_setting(conn, PENDING_KEY, []) or []
        return p if isinstance(p, list) else []

    # -- snapshots ----------------------------------------------------------------------------
    def schedule(self, delay: Optional[float] = None) -> None:
        """Debounced snapshot: `userdata.snapshotDebounceSec` after the LAST change (§5.2)."""
        if self.disabled or getattr(self.state, "readonly", False):
            return
        d = float(constants.get("userdata.snapshotDebounceSec", 5) if delay is None else delay)
        with self._tlock:
            if self._timer is not None:
                self._timer.cancel()
            t = threading.Timer(d, self._fire)
            t.daemon = True
            self._timer = t
            t.start()

    def _fire(self) -> None:
        with self._tlock:
            self._timer = None
        try:
            self.snapshot()
        except Exception as e:  # noqa: BLE001
            _LOG.warning("userdata snapshot failed: %s", log.exc_summary(e))

    def flush(self) -> None:
        """Run a scheduled snapshot now (shutdown, tests)."""
        with self._tlock:
            t, self._timer = self._timer, None
        if t is not None:
            t.cancel()
            self.snapshot()

    def cancel(self) -> None:
        with self._tlock:
            t, self._timer = self._timer, None
        if t is not None:
            t.cancel()

    def snapshot(self) -> dict:
        """Write the journal `userdata` row and today's daily file; keep the newest `userdata.dailyKeep` files."""
        if self.disabled or getattr(self.state, "readonly", False):
            return {}
        with self._snap_lock:
            if self.disabled:
                return {}
            doc = self.export()
            text = json.dumps(doc, ensure_ascii=False, separators=(",", ":"))
            now = self.clock()
            journal = getattr(self.state, "journal", None)
            if journal is not None:
                lock = getattr(self.state, "journal_lock", None) or threading.Lock()
                with lock:
                    journal.execute("INSERT INTO userdata(id, at, doc) VALUES (1, ?, ?) ON CONFLICT(id) DO UPDATE "
                                    "SET at = excluded.at, doc = excluded.doc", (now, text))
            folder = paths.userdata_dir()
            day = folder / f"{_local_day(now)}.json"
            tmp = folder / f".{day.name}.tmp"
            paths.ensure_private_file(tmp)
            with open(tmp, "w", encoding="utf-8") as fh:
                fh.write(text)
            os.replace(tmp, day)              # Sift's own data dir (userdata/), never a user file
            keep = int(constants.get("userdata.dailyKeep", 14))
            daily = sorted(p.name for p in folder.iterdir() if DAILY_RE.match(p.name))
            for name in daily[:-keep] if keep > 0 else []:
                try:
                    os.unlink(folder / name)  # pruning Sift's own snapshots (§5.5: keep 14)
                except OSError:
                    pass
            self.snapshots += 1
            return doc

    def journal_doc(self) -> Optional[dict]:
        journal = getattr(self.state, "journal", None)
        if journal is None:
            return None
        lock = getattr(self.state, "journal_lock", None) or threading.Lock()
        with lock:
            r = journal.execute("SELECT doc FROM userdata WHERE id = 1").fetchone()
        if not r:
            return None
        try:
            doc = json.loads(r["doc"] if isinstance(r, dict) else r[0])
        except (ValueError, TypeError):
            return None
        return doc if isinstance(doc, dict) else None

    def restore_if_needed(self) -> Optional[dict]:
        """§5.4: after a rebuild (or with a brand-new index) re-import the journal's userdata row."""
        if getattr(self.state, "readonly", False):
            return None
        notices = getattr(self.state, "notices", None) or {}
        rebuilt = "index_rebuilt" in notices
        if not rebuilt:
            def empty(conn: Any) -> bool:
                for t in ("roots", "files", "tags", "saved_searches"):
                    if conn.execute(f"SELECT 1 FROM {t} LIMIT 1").fetchone():
                        return False
                return repo.get_setting(conn, PENDING_KEY, None) is None
            if not self._read(empty):
                return None
        doc = self.journal_doc()
        if not doc or not (doc.get("files") or doc.get("savedSearches")):
            return None
        try:
            validate_doc(doc)
        except SiftError:
            return None
        now = self.clock()
        res = self._write(lambda c: import_in(c, doc, now))
        self._apply_settings(doc.get("settings") or {})
        _LOG.info("user data restored from the journal: %d matched, %d pending", res["matched"], res["pending"])
        return res
