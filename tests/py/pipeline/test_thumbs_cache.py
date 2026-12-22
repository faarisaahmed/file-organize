"""Cached renders never outlive their row or its content (docs/SPEC.md §7.1 rendering, §5.5, privacy): files.id
values are reused (INTEGER PRIMARY KEY without AUTOINCREMENT), so a thumbnail of a deleted row, of older content
or of a file that became names-only must never be served."""
from __future__ import annotations

import os
import time

import pipeline_fakes as F
from pl_helpers import add_and_scan, drain, make_pipeline, q, q1, write
from sift import paths
from sift.pipeline.render import RenderService, file_row_loader
from sift.stages.hash import STAGE as HASH
from pl_helpers import pstate, lib  # noqa: F401 (fixtures)

YEAR = 365 * 86400.0


class FakeRenderWorker:
    """Stands in for the sandboxed render worker: writes '<path>' as the 'image' so tests can tell renders apart."""

    def __init__(self) -> None:
        self.calls: list[tuple[int, str]] = []

    def render(self, ref, row, variant, out_path, timeout):
        self.calls.append((int(row["id"]), variant))
        with open(out_path, "wb") as fh:
            fh.write(("render of " + row["path"]).encode())
        return True

    def maybe_idle_kill(self):
        return False

    def kill(self):
        pass


def stages():
    return {"meta": F.FakeMeta(), "text": F.FakeText(), "hash": HASH}


def setup(pstate):
    worker = FakeRenderWorker()
    rs = RenderService(file_row_loader(pstate.readers), worker=worker)
    sched, roots = make_pipeline(pstate, stages(), render_service=rs)
    rs.start()
    return worker, rs, sched, roots


def fid(st, rel):
    return q1(st, "SELECT id FROM files WHERE rel_path = ?", (rel,))["id"]


def test_reused_id_never_serves_the_old_render(pstate, tmp_path):
    a, b = tmp_path / "A", tmp_path / "B"
    a.mkdir()
    b.mkdir()
    a, b = a.resolve(), b.resolve()
    write(a / "secret.png", b"\x89PNG-secret-a")
    write(b / "holiday.png", b"\x89PNG-holiday-b", mtime=time.time() - YEAR)   # an old file
    worker, rs, sched, roots = setup(pstate)
    try:
        ra = add_and_scan(roots, a)
        ida = fid(pstate, "secret.png")
        out = rs.render(ida, "s96")
        assert out is not None and out.read_bytes().endswith(b"A/secret.png")
        # removeRoot deletes the rows AND their renders
        roots.remove(ra["id"])
        assert not out.exists()
        # even a render left behind (e.g. by an older build) is not trusted for a NEW row of the same id
        out.write_bytes(b"render of a deleted file")
        os.utime(out, (time.time() - 60, time.time() - 60))
        add_and_scan(roots, b)
        idb = fid(pstate, "holiday.png")
        assert idb == ida                                              # the id was reused
        out2 = rs.render(idb, "s96")
        assert out2 is not None and out2.read_bytes().endswith(b"B/holiday.png")
        assert worker.calls == [(ida, "s96"), (idb, "s96")]
        assert rs.render(idb, "s96") == out2 and len(worker.calls) == 2   # a genuine cache hit still works
    finally:
        rs.stop()


def test_content_change_with_an_older_mtime_drops_the_render(pstate, lib):
    write(lib / "pic.png", b"\x89PNG-original-content")
    worker, rs, sched, roots = setup(pstate)
    try:
        r = add_and_scan(roots, lib)
        drain(sched)
        i = fid(pstate, "pic.png")
        out = rs.render(i, "s256")
        assert out is not None and len(worker.calls) == 1
        # replaced by an older copy with other bytes: its mtime is older than the cached render
        write(lib / "pic.png", b"\x89PNG-an-older-copy-with-other-bytes", mtime=time.time() - YEAR)
        roots.rescan(r["id"])
        roots.run_pending()
        assert q1(pstate, "SELECT id FROM files WHERE rel_path = 'pic.png'")["id"] == i
        assert not out.exists()                                        # dropped on the content change
        assert rs.render(i, "s256") is not None and len(worker.calls) == 2
    finally:
        rs.stop()


def test_names_only_and_purged_rows_lose_their_renders(pstate, lib):
    write(lib / "private" / "scan.png", b"\x89PNG-private-scan")
    write(lib / "gone.png", b"\x89PNG-gone")
    worker, rs, sched, roots = setup(pstate)
    try:
        r = add_and_scan(roots, lib)
        drain(sched)
        priv, gone = fid(pstate, "private/scan.png"), fid(pstate, "gone.png")
        p_out, g_out = rs.render(priv, "s96"), rs.render(gone, "s1024")
        assert p_out.exists() and g_out.exists()
        roots.set_settings(r["id"], {"namesOnly": ["private"]})
        roots.run_pending()
        assert q1(pstate, "SELECT sensitivity FROM files WHERE id = ?", (priv,))["sensitivity"] == 1
        assert not p_out.exists()
        os.unlink(lib / "gone.png")
        roots.rescan(r["id"])
        roots.run_pending()
        assert q1(pstate, "SELECT status FROM files WHERE id = ?", (gone,))["status"] == "missing"
        assert sched.maintenance.purge_missing(time.time() + 31 * 86400) == 1
        assert not q(pstate, "SELECT 1 FROM files WHERE id = ?", (gone,))
        assert not g_out.exists()
    finally:
        rs.stop()


def test_remove_thumbs_only_touches_that_ids_renders(data_dir):
    keep = [paths.thumb_path(257, "s96"), paths.thumb_path(11, "s96")]           # same shard / same prefix digit
    drop = [paths.thumb_path(1, v) for v in ("s96", "s256", "s512", "p2w800", "f1500")]
    for p in keep + drop:
        p.write_bytes(b"x")
    other = drop[0].parent / "1-notes.txt"                             # not a render name: left alone
    other.write_bytes(b"x")
    assert paths.remove_thumbs_of([1, 99999]) == 5
    assert not any(p.exists() for p in drop)
    assert all(p.exists() for p in keep) and other.exists()
    assert paths.remove_thumbs(424242) == 0                            # no shard dir: nothing created
    assert not (paths.cache_dir() / "thumbs" / f"{424242 % 256:02x}").exists()
