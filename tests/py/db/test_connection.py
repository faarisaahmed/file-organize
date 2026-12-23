"""The index opens wherever the user's folder is: '#', '%' and '?' in a folder name are part of the name."""
from __future__ import annotations

import pytest

from engine_helper import WINDOWS
from sift.db import connection


@pytest.mark.parametrize("name", ["C# notes", "100% mine", "50%25", "a%20b", "Zoë & co"] + ([] if WINDOWS else ["why?"]))
def test_reader_opens_the_same_file_as_the_writer(tmp_path, name):
    p = tmp_path / name / "index.sqlite3"
    p.parent.mkdir()
    w = connection.open_writer(p)
    w.execute("CREATE TABLE t(x)")
    w.execute("INSERT INTO t VALUES (7)")
    r = connection.open_reader(p)
    try:
        assert r.execute("SELECT x FROM t").fetchone() == {"x": 7}
        assert sorted(f.name for f in tmp_path.iterdir()) == [name]
    finally:
        r.close()
        w.close()
