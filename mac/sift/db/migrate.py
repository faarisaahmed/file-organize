"""Schema migrations (docs/SPEC.md §5.4): PRAGMA user_version; schema.sql for 0 -> 1, then migrations/NNN.sql,
each in one transaction ending with PRAGMA user_version = N. Never downgrade."""
from __future__ import annotations

import re
import sqlite3
from pathlib import Path

from sift.errors import E_READONLY_INDEX, SiftError

SCHEMA_VERSION = 1


def user_version(conn: sqlite3.Connection) -> int:
    row = conn.execute("PRAGMA user_version").fetchone()
    return int(row["user_version"] if isinstance(row, dict) else row[0])


def _apply(conn: sqlite3.Connection, sql: str, version: int) -> None:
    script = "BEGIN;\n" + sql + f"\nPRAGMA user_version = {int(version)};\nCOMMIT;\n"
    try:
        conn.executescript(script)
    except BaseException:
        if conn.in_transaction:
            conn.execute("ROLLBACK")
        raise


def migrate(conn: sqlite3.Connection, sql_path: Path, migrations_dir: Path | None = None) -> int:
    """Bring `conn` to the newest version known to this build; returns the resulting user_version.
    Raises SiftError(E_READONLY_INDEX) if the database is newer than this build."""
    sql_path = Path(sql_path)
    migs: dict[int, Path] = {}
    if migrations_dir is not None and Path(migrations_dir).is_dir():
        for p in Path(migrations_dir).iterdir():
            m = re.fullmatch(r"(\d{3})\.sql", p.name)
            if m:
                migs[int(m.group(1))] = p
    newest = max([SCHEMA_VERSION, *migs.keys()])
    v = user_version(conn)
    if v > newest:
        raise SiftError(E_READONLY_INDEX, "This index was made by a newer version of Sift.",
                        {"userVersion": v, "known": newest})
    if v == 0:
        _apply(conn, sql_path.read_text("utf-8"), SCHEMA_VERSION)
        v = SCHEMA_VERSION
        if "fts_docs" in sql_path.read_text("utf-8"):
            conn.execute("INSERT OR IGNORE INTO settings(key, value) VALUES ('schema.fts_tokenizer_version', '1')")
    for n in sorted(k for k in migs if k > v):
        _apply(conn, migs[n].read_text("utf-8"), n)
        v = n
    return v
