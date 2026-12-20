"""FSEvents as a hint (§7.6): events mark parent directories dirty, debounced; skipped dirs and bundles ignored;
the roots service turns dirty sets into partial reconciles."""
from __future__ import annotations

import os
import threading
import time
from pathlib import Path

import pytest

from pl_helpers import make_pipeline, q1, wait_until, write
from pl_helpers import pstate, lib  # noqa: F401 (fixtures)
from sift.pipeline.watch import DirtyDirWatcher, ignored, rel_of


def test_rel_of_and_ignored():
    assert rel_of("/a/b", "/a/b") == ""
    assert rel_of("/a/b/", "/a/b/c/d.txt") == "c/d.txt"
    assert rel_of("/a/b", "/a/bc/d") is None
    assert rel_of("/a/b", "/a/b/Cafe\u0301") == "Caf\u00e9"
    assert ignored("node_modules/x/y.js") and ignored(".git") and ignored("Thing.app/Contents/x")
    assert not ignored("docs/readme.md") and not ignored("")


def test_debounced_dirty_sets(tmp_path):
    got = []
    ev = threading.Event()

    def on_dirty(rid, dirs):
        got.append((rid, set(dirs)))
        ev.set()
    w = DirtyDirWatcher(on_dirty, quiet_s=0.1, max_wait_s=1.0)
    w.start()
    try:
        root = str(tmp_path)
        w.mark(7, "a", False, root)
        w.mark(7, "a/b", False, root)
        w.mark(7, "a", False, root)
        assert ev.wait(3)
        assert got[0] == (7, {"a", "a/b"})
    finally:
        w.stop()


@pytest.mark.skipif(not os.path.exists("/System/Library/Frameworks/CoreServices.framework"), reason="macOS only")
def test_fsevents_drive_partial_reconcile(pstate, lib):
    write(lib / "sub" / "old.txt", "old")
    sched, roots = make_pipeline(pstate, {})
    roots._watch_enabled = True
    roots._watcher = DirtyDirWatcher(roots.on_dirty, quiet_s=0.2, max_wait_s=1.0)
    roots._watcher.start()
    roots.add({"source": "path", "path": str(lib)})
    roots.run_pending()
    time.sleep(0.5)                                 # let the FSEvents stream settle
    write(lib / "sub" / "new.txt", "new")
    write(lib / "node_modules" / "x.js", "ignored")

    def seen():
        roots.run_pending()
        return q1(pstate, "SELECT id FROM files WHERE rel_path = 'sub/new.txt'")
    assert wait_until(seen, timeout=15)
    assert q1(pstate, "SELECT id FROM files WHERE rel_path LIKE 'node_modules/%'") is None
    roots._watcher.stop()
    assert Path(lib).exists()
