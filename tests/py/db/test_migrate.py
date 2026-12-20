"""Schema + migrations + FTS triggers (docs/SPEC.md §5, §14.1 P00)."""
from __future__ import annotations

import sqlite3

import pytest

from sift.core import shared as sh
from sift.db import connection, migrate
from sift.errors import SiftError

SCHEMA = sh.shared_dir() / "schema.sql"
JOURNAL = sh.shared_dir() / "journal.sql"
MIGS = sh.shared_dir() / "migrations"


def test_migrate_empty_db_to_current(tmp_path):
    conn = connection.open_writer(tmp_path / "index.sqlite3")
    assert migrate.user_version(conn) == 0
    assert migrate.migrate(conn, SCHEMA, MIGS) == migrate.SCHEMA_VERSION
    assert migrate.user_version(conn) == migrate.SCHEMA_VERSION
    names = {r["name"] for r in conn.execute("SELECT name FROM sqlite_master")}
    for t in ("roots", "files", "doc_text", "fts_docs", "fts_names", "segments", "vocab", "vocab_tri", "tasks",
              "tags", "file_tags", "file_labels", "saved_searches", "settings", "activity", "embeddings"):
        assert t in names, t
    row = conn.execute("SELECT value FROM settings WHERE key = 'schema.fts_tokenizer_version'").fetchone()
    assert row["value"] == "1"
    # idempotent
    assert migrate.migrate(conn, SCHEMA, MIGS) == migrate.SCHEMA_VERSION
    conn.close()


def test_newer_database_is_refused(tmp_path):
    conn = connection.open_writer(tmp_path / "index.sqlite3")
    migrate.migrate(conn, SCHEMA, MIGS)
    conn.execute("PRAGMA user_version = 99")
    with pytest.raises(SiftError) as ei:
        migrate.migrate(conn, SCHEMA, MIGS)
    assert ei.value.code == "E_READONLY_INDEX"


def test_failed_migration_rolls_back(tmp_path):
    conn = connection.open_writer(tmp_path / "index.sqlite3")
    migrate.migrate(conn, SCHEMA, MIGS)
    mdir = tmp_path / "migs"
    mdir.mkdir()
    (mdir / "002.sql").write_text("CREATE TABLE extra(x); THIS IS NOT SQL;")
    with pytest.raises(sqlite3.Error):
        migrate.migrate(conn, SCHEMA, mdir)
    assert migrate.user_version(conn) == 1
    assert conn.execute("SELECT count(*) AS n FROM sqlite_master WHERE name = 'extra'").fetchone()["n"] == 0


def test_numbered_migration_applies(tmp_path):
    conn = connection.open_writer(tmp_path / "index.sqlite3")
    mdir = tmp_path / "migs"
    mdir.mkdir()
    (mdir / "002.sql").write_text("CREATE TABLE extra(x);")
    assert migrate.migrate(conn, SCHEMA, mdir) == 2
    assert migrate.user_version(conn) == 2


def test_fts_triggers_follow_doc_text(db, fresh_root):
    db.execute("INSERT INTO files(id, root_id, rel_path, path, folder, name, name_key, ext, kind, size, mtime, best_date, "
               "first_seen) VALUES (1, 1, 'a.txt', '/Users/u/a.txt', '/Users/u', 'a.txt', 'a.txt', 'txt', 'text', 1, 0, 0, 0)")
    db.execute("INSERT INTO doc_text(file_id, name, content) VALUES (1, 'a txt', 'the zebracorn sails')")
    m = lambda q: [r["rowid"] for r in db.execute("SELECT rowid FROM fts_docs WHERE fts_docs MATCH ?", (q,))]  # noqa: E731
    assert m("zebracorn") == [1]
    db.execute("UPDATE doc_text SET content = 'the narwhal sails' WHERE file_id = 1")
    assert m("zebracorn") == [] and m("narwhal") == [1]
    assert [r["rowid"] for r in db.execute("SELECT rowid FROM fts_names WHERE fts_names MATCH '\"a.t\"'")] in ([1], [])
    db.execute("INSERT INTO fts_docs(fts_docs) VALUES ('integrity-check')")
    db.execute("DELETE FROM doc_text WHERE file_id = 1")
    assert m("narwhal") == []
    db.execute("INSERT INTO fts_docs(fts_docs) VALUES ('integrity-check')")


def test_deleting_a_file_cascades(db, fresh_root):
    from sift.db import repo
    fid = repo.upsert_file(db, dict(root_id=1, rel_path="x/a.txt", path="/Users/u/x/a.txt", name="a.txt", kind="text",
                                    ext="txt", mtime=1.0, size=3))
    repo.set_doc(db, fid, content="hello world")
    repo.set_segments(db, fid, "content", [{"char_start": 0, "char_end": 5, "page": 1}])
    repo.tag_files(db, [fid], ["t1"], now=1.0)
    repo.delete_files(db, [fid])
    for t in ("doc_text", "segments", "file_tags"):
        assert db.execute(f"SELECT count(*) AS n FROM {t}").fetchone()["n"] == 0, t
    assert db.execute("SELECT count(*) AS n FROM fts_docs WHERE fts_docs MATCH 'hello'").fetchone()["n"] == 0


def test_journal_prune_batch_referenced_by_undo_of(tmp_path):
    conn = connection.open_journal(tmp_path / "journal.sqlite3")
    migrate.migrate(conn, JOURNAL, None)
    conn.execute("INSERT INTO batches(id, op, state, plan_hash, title, created_at) VALUES ('A', 'rename', 'done', 'h', 't', 1)")
    conn.execute("INSERT INTO batches(id, op, state, plan_hash, title, undo_of, created_at) VALUES ('B', 'undo', 'done', 'h', 't', 'A', 2)")
    conn.execute("INSERT INTO ops(batch_id, seq, kind, src, pre_json) VALUES ('A', 1, 'rename', '/x', '{}')")
    conn.execute("DELETE FROM batches WHERE id = 'A'")
    assert conn.execute("SELECT undo_of FROM batches WHERE id = 'B'").fetchone()["undo_of"] is None
    assert conn.execute("SELECT count(*) AS n FROM ops").fetchone()["n"] == 0


def test_reader_is_read_only(tmp_path):
    p = tmp_path / "index.sqlite3"
    w = connection.open_writer(p)
    migrate.migrate(w, SCHEMA, MIGS)
    r = connection.open_reader(p)
    with pytest.raises(sqlite3.OperationalError):
        r.execute("INSERT INTO settings(key, value) VALUES ('x', '1')")
    assert isinstance(r.execute("SELECT 1 AS one").fetchone(), dict)
    pool = connection.ReaderPool(p, 2)
    with pool.read() as c:
        assert c.execute("SELECT count(*) AS n FROM files").fetchone()["n"] == 0
    pool.close()


def test_db_files_are_private(tmp_path):
    import stat
    p = tmp_path / "index.sqlite3"
    w = connection.open_writer(p)
    migrate.migrate(w, SCHEMA, MIGS)
    w.execute("INSERT INTO settings(key, value) VALUES ('x', '1')")
    for f in tmp_path.iterdir():
        if f.name.startswith("index.sqlite3"):
            assert stat.S_IMODE(f.stat().st_mode) == 0o600, f.name
