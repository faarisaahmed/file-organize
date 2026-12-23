"""Test harness for P06 (Mac organize). Builds a real engine environment without the rest of the app:
index + journal databases in a private data dir (filled through sift.db.repo), the real Writer and ReaderPool,
a folder of real files registered as a root, and the Organizer service with a directory-backed Trash.

Also used by crash_child.py (fault injection runs in a separate process that is killed with os._exit)."""
from __future__ import annotations

import hashlib
import json
import os
import sys
import threading
import time
from pathlib import Path
from typing import Any, Optional

ROOT = Path(__file__).resolve().parents[3]
if str(ROOT / "mac") not in sys.path:
    sys.path.insert(0, str(ROOT / "mac"))

from sift import settings as settings_mod  # noqa: E402
from sift.core import shared as sh  # noqa: E402
from sift.db import connection, migrate, repo  # noqa: E402
from sift.db.writer import Writer  # noqa: E402


class Bus:
    def __init__(self) -> None:
        self.events: list[tuple[str, Any]] = []
        self.lock = threading.Lock()

    def publish(self, type_: str, data: Any) -> None:
        with self.lock:
            self.events.append((type_, data))

    def of(self, type_: str) -> list:
        with self.lock:
            return [d for t, d in self.events if t == type_]


class FakeSettings:
    def __init__(self, **over: Any) -> None:
        self.v = dict(settings_mod.DEFAULTS)
        self.v.update(over)

    def get(self, key: str) -> Any:
        return self.v[key]

    def all(self) -> dict:
        return dict(self.v)


class State:
    """The AppState fields organize uses."""

    def __init__(self) -> None:
        self.settings = FakeSettings()
        self.writer = None
        self.readers = None
        self.journal = None
        self.journal_lock = threading.Lock()
        self.bus = Bus()
        self.services: dict = {}
        self.notices: dict = {}
        self.index_conn = None

    def add_notice(self, n: dict) -> None:
        self.notices[str(n["id"])] = n


class FakeRoots:
    """What organize and the folder RPCs ask services['roots']."""

    def __init__(self, env: "Env") -> None:
        self.env = env

    def project_list(self, root_id: int) -> Optional[list]:
        return self.env.projects

    def list_folders(self, root_id: int, rel: str = "") -> list:
        d = os.path.join(self.env.root, rel)
        return [{"name": n, "rel": f"{rel}/{n}" if rel else n} for n in sorted(os.listdir(d))
                if os.path.isdir(os.path.join(d, n))] if root_id == 1 else []


class Env:
    """data/ (index + journal), files/ (the root), Trash/ (DirTrash)."""

    def __init__(self, base: Path, files_dir: Optional[Path] = None, trash_dir: Optional[Path] = None) -> None:
        self.base = Path(base)
        self.data = self.base / "data"
        self.files = Path(files_dir) if files_dir else self.base / "files"
        self.trash_dir = Path(trash_dir) if trash_dir else self.files.parent / (self.files.name + "-Trash")
        self.state: Optional[State] = None
        self.org = None
        self.root_id = 1
        self.projects: Optional[list] = []          # code projects of the folder: [{root, name, kind}]; None = not scanned

    # ------------------------------------------------------------------ lifecycle
    def open(self, trash: Any = None, register: bool = True, clock: Any = None) -> "Env":
        os.environ["SIFT_DATA_DIR"] = str(self.data)
        self.data.mkdir(parents=True, exist_ok=True)
        self.files.mkdir(parents=True, exist_ok=True)
        st = State()
        conn = connection.open_writer(self.data / "index.sqlite3")
        migrate.migrate(conn, sh.shared_dir() / "schema.sql", sh.shared_dir() / "migrations")
        st.index_conn = conn
        st.writer = Writer(conn)
        st.writer.start()
        st.readers = connection.ReaderPool(self.data / "index.sqlite3", 2)
        st.journal = connection.open_journal(self.data / "journal.sqlite3")
        migrate.migrate(st.journal, sh.shared_dir() / "journal.sql", None)
        self.state = st
        real = os.path.realpath(self.files)
        if not st.writer.run(lambda c: c.execute("SELECT 1 FROM roots WHERE id = 1").fetchone()):
            st.writer.run(lambda c: c.execute(
                "INSERT INTO roots(id, kind, path, name, added_at, settings) VALUES (1, 'path', ?, ?, 0, '{}')",
                (real, self.files.name)))
        if register:
            from sift.organize.service import Organizer
            from sift.organize.trash import DirTrash
            kw = {"clock": clock} if clock else {}
            self.org = Organizer(st, trash=trash if trash is not None else DirTrash(str(self.trash_dir)), **kw)
            st.services["organizer"] = self.org
            st.services["roots"] = FakeRoots(self)
        return self

    def close(self) -> None:
        st = self.state
        if st is None:
            return
        st.writer.flush()
        st.writer.stop()
        st.readers.close()
        st.index_conn.close()
        st.journal.close()
        self.state = None
        self.org = None

    # ------------------------------------------------------------------ data
    @property
    def root(self) -> str:
        return os.path.realpath(self.files)

    def path(self, rel: str) -> str:
        return os.path.join(self.root, rel)

    def add(self, rel: str, content: bytes | str = b"x", *, mtime: Optional[float] = None, **fields: Any) -> int:
        """Create a real file and its index row (repo.upsert_file); extra fields go to the files row."""
        p = self.path(rel)
        os.makedirs(os.path.dirname(p), exist_ok=True)
        data = content.encode() if isinstance(content, str) else content
        with open(p, "wb") as f:
            f.write(data)
        if mtime is not None:
            os.utime(p, (mtime, mtime))
        s = os.lstat(p)
        name = os.path.basename(rel)
        ext = name.rsplit(".", 1)[1].lower() if "." in name[1:] else ""
        rec = {"root_id": self.root_id, "rel_path": rel, "path": p, "name": name, "ext": ext,
               "kind": fields.pop("kind", "text"), "size": s.st_size, "mtime": s.st_mtime, "inode": s.st_ino}
        rec.update(fields)
        return self.state.writer.run(lambda c: repo.upsert_file(c, rec))

    def add_root(self, folder: str, rid: int, name: str, settings: Optional[dict] = None) -> None:
        self.state.writer.run(lambda c: c.execute(
            "INSERT INTO roots(id, kind, path, name, added_at, settings) VALUES (?, 'path', ?, ?, 0, ?)",
            (rid, os.path.realpath(folder), name, json.dumps(settings or {}))))

    def row(self, fid: int) -> Optional[dict]:
        return self.state.writer.run(lambda c: c.execute("SELECT * FROM files WHERE id = ?", (fid,)).fetchone())

    def tags(self, fid: int) -> list[str]:
        return self.state.writer.run(lambda c: [r["name"] for r in c.execute(
            "SELECT t.name FROM file_tags ft JOIN tags t ON t.id = ft.tag_id WHERE ft.file_id = ? ORDER BY t.name",
            (fid,))])

    def tag(self, ids: list[int], names: list[str]) -> None:
        self.state.writer.run(lambda c: repo.tag_files(c, ids, names))

    def setting(self, key: str) -> Any:
        return self.state.writer.run(lambda c: repo.get_setting(c, key))

    def plan(self, req: dict) -> dict:
        return self.org.plan(req)

    def apply(self, plan: dict, timeout: float = 30.0) -> dict:
        bid = self.org.apply(plan["planId"], plan["planHash"])
        b = self.org.wait(bid, timeout)
        self.state.writer.flush()
        return b

    def run(self, req: dict) -> tuple[dict, dict]:
        p = self.plan(req)
        return p, self.apply(p)

    def ops(self, bid: str) -> list[dict]:
        return self.org.journal.ops(bid)


def sha(path: str) -> str:
    with open(path, "rb") as f:
        return hashlib.sha256(f.read()).hexdigest()


def tree_hashes(*dirs: str) -> list[str]:
    """Multiset (sorted list) of SHA-256 of every regular file under the given dirs (no symlinks)."""
    out = []
    for d in dirs:
        for dp, dn, fn in os.walk(d):
            for n in fn:
                p = os.path.join(dp, n)
                if os.path.isfile(p) and not os.path.islink(p):
                    out.append(sha(p))
    return sorted(out)


def listing(d: str) -> list[str]:
    out = []
    for dp, dn, fn in os.walk(d):
        for n in fn:
            out.append(os.path.relpath(os.path.join(dp, n), d))
    return sorted(out)


def wait_for(pred, timeout: float = 10.0) -> bool:
    t0 = time.monotonic()
    while time.monotonic() - t0 < timeout:
        if pred():
            return True
        time.sleep(0.02)
    return False
