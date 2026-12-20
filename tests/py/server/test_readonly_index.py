"""A newer-version index is opened read-only (docs/SPEC.md §5.4): reads work, every write and every settings change
that would be stored in the index answers E_READONLY_INDEX, nothing crashes with AttributeError/E_INTERNAL."""
from __future__ import annotations

import sqlite3

import pytest

from sift import app, events, paths, settings as settings_mod
from sift.db import connection, migrate
from sift.errors import SiftError
from sift.server import dispatch


@pytest.fixture
def ro_state(data_dir):
    paths.ensure_private_dir(paths.data_dir())
    w = connection.open_writer(paths.index_db())
    migrate.migrate(w, paths.shared_dir() / "schema.sql", paths.shared_dir() / "migrations")
    w.execute("INSERT INTO roots(id, kind, path, name, added_at) VALUES (1, 'path', '/Users/u', 'u', 0)")
    w.execute("INSERT INTO files(id, root_id, rel_path, path, folder, name, name_key, ext, kind, size, mtime, "
              "best_date, first_seen) VALUES (1, 1, 'a.txt', '/Users/u/a.txt', '/Users/u', 'a.txt', 'a.txt', 'txt', "
              "'text', 1, 0, 0, 0)")
    w.execute("INSERT INTO doc_text(file_id, name, content) VALUES (1, 'a.txt a txt', 'zebracorn')")
    w.execute("""INSERT INTO settings(key, value) VALUES ('ui.sort', '"newest"')""")
    w.execute("PRAGMA user_version = 99")
    w.execute("PRAGMA wal_checkpoint(TRUNCATE)")
    w.close()
    st = app.AppState()
    st.bus = events.EventBus()
    st.settings = settings_mod.Settings(bus=st.bus)
    app._open_index(st)
    app._attach_index(st)
    yield st
    st.readers.close()


def test_state_is_read_only_with_notice(ro_state):
    assert ro_state.readonly is True and ro_state.index_conn is None
    assert ro_state.notices["index_newer"]["code"] == "E_READONLY_INDEX"
    assert ro_state.writer is not None and ro_state.readers is not None


def test_reads_work(ro_state):
    ctx = dispatch.RpcContext(ro_state)
    with ctx.read() as c:
        assert c.execute("SELECT rowid FROM fts_docs WHERE fts_docs MATCH 'zebracorn'").fetchone()["rowid"] == 1
        with pytest.raises(sqlite3.OperationalError):
            c.execute("DELETE FROM files")
    assert ro_state.settings.get("ui.sort") == "newest"          # DB-backed settings are read


def test_writes_answer_readonly(ro_state):
    ctx = dispatch.RpcContext(ro_state)
    with pytest.raises(SiftError) as ei:
        ctx.write(lambda c: c.execute("DELETE FROM files"))
    assert ei.value.code == "E_READONLY_INDEX"
    with pytest.raises(SiftError) as ei:
        ro_state.writer.submit(lambda c: None, urgent=False).result(1)
    assert ei.value.code == "E_READONLY_INDEX"
    with pytest.raises(SiftError):
        ro_state.writer.run(lambda c: None)
    ro_state.writer.flush()
    ro_state.writer.stop()
    with ctx.read() as c:
        assert c.execute("SELECT count(*) AS n FROM files").fetchone()["n"] == 1


def test_settings_changes_refused_but_boot_keys_saved(ro_state):
    with pytest.raises(SiftError) as ei:
        ro_state.settings.update({"ui.sort": "relevance"})
    assert ei.value.code == "E_READONLY_INDEX"
    assert ro_state.settings.get("ui.sort") == "newest"          # not changed in memory either
    out = ro_state.settings.update({"log.level": "debug"})    # settings.json only
    assert out["log.level"] == "debug"


def test_index_file_untouched(ro_state):
    r = sqlite3.connect(paths.index_db())
    assert r.execute("PRAGMA user_version").fetchone()[0] == 99
    r.close()
