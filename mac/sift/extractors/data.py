"""Binary data files (owner P03; lifted from docs/spikes/formats/sift_extract.py x_sqlite).

SQLite databases: table/view names and their CREATE statements only (never row data), opened read-only AND
immutable so no -wal/-shm files are created next to the user's database. Other binary data formats (parquet,
npy, hdf5, arrow ...) are kind-only: they get E_UNSUPPORTED_FORMAT from the registry and stay findable by name.
"""
from __future__ import annotations

import sqlite3
from urllib.parse import quote

from sift import fsutil
from sift.extractors._common import Base, DetectInfo, Extracted, Limits, cap


class Sqlite(Base):
    name = "sqlite"
    exts = frozenset({"sqlite", "sqlite3", "db", "db3"})
    mimes = frozenset({"application/vnd.sqlite3", "application/x-sqlite3"})
    priority = 8

    def accepts(self, info: DetectInfo) -> bool:
        # .db is used by many binary formats: only a real SQLite header (detected mime) counts
        return (info.mime or "") in self.mimes

    def extract(self, path: str, info: DetectInfo, limits: Limits) -> Extracted:
        fsutil.lstat_ok(path)
        con = sqlite3.connect(f"file:{quote(path)}?mode=ro&immutable=1", uri=True, timeout=1)
        try:
            rows = con.execute("SELECT type, name, sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' "
                               "LIMIT 2000").fetchall()
        finally:
            con.close()
        text, t = cap("\n".join(f"{n}\n{s or ''}" for _ty, n, s in rows), limits)
        return Extracted(text=text, truncated=t, method="sqlite schema (ro, immutable)")


EXTRACTORS = [Sqlite()]
