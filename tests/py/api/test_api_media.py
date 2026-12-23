"""P05 media routes (docs/SPEC.md §9.1, §9.5, §14.1 P05, §14.6): /media with Range (206/416), the Content-Type
allowlist (html/svg/xml as attachment), MEDIA_CSP, symlink and path escapes refused, names-only / missing / offline
rows, dataless -> 409; /thumb /frame /page through scheduler.render, including two concurrent /page requests on two
PDFs rendered outside the server process."""
from __future__ import annotations

from engine_helper import own
import asyncio
import os
import threading

import httpx
import pytest

from api_helpers import FakeScheduler, add_file, add_root
from sift import fsutil
from sift.server.media import parse_range
from sift.server.security import MEDIA_CSP


@pytest.fixture
def lib(api, tmp_path):
    root = tmp_path / "lib"
    root.mkdir()
    rid = add_root(api, root)
    data = os.urandom(3 * 1024 * 1024 + 123)
    (root / "photo.jpg").write_bytes(data)
    ids = {"photo": add_file(api, rid, root, "photo.jpg", kind="image", mime="image/jpeg", size=len(data))}
    for name, mime, body in (("page.html", "text/html", b"<script>alert(1)</script>"),
                             ("img.svg", "image/svg+xml", b"<svg xmlns='http://www.w3.org/2000/svg'><script/></svg>"),
                             ("data.xml", "application/xml", b"<?xml version='1.0'?><a/>"),
                             ("notes.txt", "text/plain", b"plain text"),
                             ("song.mp3", "audio/mpeg", b"ID3" + b"\0" * 64),
                             ("doc.pdf", "application/pdf", b"%PDF-1.4\n%%EOF\n"),
                             ("empty.bin", None, b""),
                             ("weird.bin", "application/x-unknown", b"\x00\x01")):
        (root / name).write_bytes(body)
        ids[name] = add_file(api, rid, root, name, kind="other", mime=mime, size=len(body))
    return {"root": root, "rid": rid, "ids": ids, "data": data}


def _common(r):
    assert r.headers["content-security-policy"] == MEDIA_CSP
    assert r.headers["x-content-type-options"] == "nosniff"
    assert r.headers["cache-control"] == "no-store"


def test_full_and_ranges(client, lib):
    fid, data = lib["ids"]["photo"], lib["data"]
    r = client.get(f"/media/{fid}")
    assert r.status_code == 200 and r.content == data
    assert r.headers["content-type"] == "image/jpeg" and r.headers["accept-ranges"] == "bytes"
    assert int(r.headers["content-length"]) == len(data) and "content-disposition" not in r.headers
    _common(r)
    r = client.get(f"/media/{fid}", headers={"Range": "bytes=0-99"})
    assert r.status_code == 206 and r.content == data[:100]
    assert r.headers["content-range"] == f"bytes 0-99/{len(data)}"
    _common(r)
    r = client.get(f"/media/{fid}", headers={"Range": f"bytes={len(data) - 10}-"})
    assert r.status_code == 206 and r.content == data[-10:]
    r = client.get(f"/media/{fid}", headers={"Range": "bytes=-5"})
    assert r.status_code == 206 and r.content == data[-5:]
    r = client.get(f"/media/{fid}", headers={"Range": f"bytes=1048570-{len(data) + 999}"})   # end clamped
    assert r.status_code == 206 and r.content == data[1048570:]
    assert r.headers["content-range"] == f"bytes 1048570-{len(data) - 1}/{len(data)}"
    for bad in ("bytes=50-10", f"bytes={len(data)}-", "bytes=-0", "bytes=0-1,5-6", "bytes=abc", "bytes=-"):
        r = client.get(f"/media/{fid}", headers={"Range": bad})
        assert r.status_code == 416, bad
        assert r.headers["content-range"] == f"bytes */{len(data)}"
    r = client.get(f"/media/{fid}", headers={"Range": "items=0-5"})      # other units are ignored
    assert r.status_code == 200 and len(r.content) == len(data)
    r = client.head(f"/media/{fid}")
    assert r.status_code == 200 and r.content == b"" and int(r.headers["content-length"]) == len(data)


def test_parse_range_unit():
    assert parse_range(None, 10) is None
    assert parse_range("bytes=0-0", 10) == (0, 0)
    assert parse_range("bytes=9-", 10) == (9, 9)
    assert parse_range("bytes=-20", 10) == (0, 9)
    assert parse_range("bytes=0-", 0) == "invalid"
    assert parse_range("bytes = 2 - 4", 10) == (2, 4)


def test_allowlist(client, lib):
    ids = lib["ids"]
    for name in ("page.html", "img.svg", "data.xml", "weird.bin", "empty.bin"):
        r = client.get(f"/media/{ids[name]}")
        assert r.status_code == 200, name
        assert r.headers["content-type"] == "application/octet-stream", name
        assert r.headers["content-disposition"] == "attachment", name
        _common(r)
    for name, ctype in (("notes.txt", "text/plain"), ("song.mp3", "audio/mpeg"), ("doc.pdf", "application/pdf")):
        r = client.get(f"/media/{ids[name]}")
        assert r.status_code == 200 and r.headers["content-type"] == ctype and "content-disposition" not in r.headers
        _common(r)


def test_symlinks_and_escapes_refused(api, client, lib, tmp_path):
    root, rid = lib["root"], lib["rid"]
    secret = tmp_path / "secret.jpg"
    secret.write_bytes(b"secret bytes")
    os.symlink(secret, root / "link.jpg")
    a = add_file(api, rid, root, "link.jpg", kind="image", mime="image/jpeg")
    (tmp_path / "outdir").mkdir()
    (tmp_path / "outdir" / "x.jpg").write_bytes(b"outside")
    os.symlink(tmp_path / "outdir", root / "sub")
    b = add_file(api, rid, root, "sub/x.jpg", kind="image", mime="image/jpeg")
    c = add_file(api, rid, root, "../secret.jpg", kind="image", mime="image/jpeg")
    # a row whose stored path points outside its root
    d = add_file(api, rid, root, "fake.jpg", kind="image", mime="image/jpeg")
    api.write(lambda conn: conn.execute("UPDATE files SET path = ? WHERE id = ?", (str(secret), d)))
    for fid in (a, b, c, d):
        r = client.get(f"/media/{fid}")
        assert r.status_code == 404, fid
        assert b"secret" not in r.content and b"outside" not in r.content


def test_folder_swapped_for_symlink_between_check_and_open_is_404(api, client, lib, tmp_path, monkeypatch):
    """TOCTOU: the containment check passes, then an intermediate folder is swapped for a symlink to a folder
    outside the root before the open. O_NOFOLLOW guards only the last component; the (st_dev, st_ino) check of the
    opened fd against the lstat taken during the check must refuse it."""
    from sift.server import media as media_mod
    root, rid = lib["root"], lib["rid"]
    (root / "sub").mkdir()
    (root / "sub" / "x.jpg").write_bytes(b"inside bytes")
    fid = add_file(api, rid, root, "sub/x.jpg", kind="image", mime="image/jpeg")
    outdir = tmp_path / "outdir"
    outdir.mkdir()
    (outdir / "x.jpg").write_bytes(b"outside secret")
    assert client.get(f"/media/{fid}").content == b"inside bytes"      # served normally before the swap

    expected = own(os.path.realpath(root / "sub" / "x.jpg"))
    real_open = fsutil.open_regular
    opened = []

    def swapping_open(path):
        if not opened:
            os.rename(root / "sub", root / "sub-old")
            os.symlink(outdir, root / "sub")
        opened.append(str(path))
        return real_open(path)

    monkeypatch.setattr(media_mod.fsutil, "open_regular", swapping_open)
    r = client.get(f"/media/{fid}")
    assert opened, "open_regular was not reached"
    assert opened[0] == expected                                       # the real path that passed the check
    assert r.status_code == 404
    assert b"outside" not in r.content and b"secret" not in r.content


def test_rows_that_may_not_be_served(api, client, lib):
    ids = lib["ids"]
    api.write(lambda c: c.execute("UPDATE files SET sensitivity = 1 WHERE id = ?", (ids["notes.txt"],)))
    assert client.get(f"/media/{ids['notes.txt']}").status_code == 404           # names-only
    api.write(lambda c: c.execute("UPDATE files SET status = 'missing' WHERE id = ?", (ids["song.mp3"],)))
    assert client.get(f"/media/{ids['song.mp3']}").status_code == 404
    api.write(lambda c: c.execute("UPDATE files SET status = 'trashed' WHERE id = ?", (ids["doc.pdf"],)))
    assert client.get(f"/media/{ids['doc.pdf']}").status_code == 404
    assert client.get("/media/987654").status_code == 404
    assert client.get(f"/media/{2 ** 62}").status_code == 404
    api.write(lambda c: c.execute("UPDATE roots SET state = 'offline' WHERE id = ?", (lib["rid"],)))
    r = client.get(f"/media/{ids['photo']}")
    assert r.status_code == 409 and r.json()["e"]["code"] == "E_OFFLINE"


def test_vanished_file_is_404(client, lib):
    os.unlink(lib["root"] / "photo.jpg")
    assert client.get(f"/media/{lib['ids']['photo']}").status_code == 404


def test_dataless_is_409(client, lib, monkeypatch):
    monkeypatch.setattr(fsutil, "is_dataless", lambda st: True)
    r = client.get(f"/media/{lib['ids']['photo']}")
    assert r.status_code == 409 and r.json()["e"]["code"] == "E_DATALESS"


def test_guard_still_applies(client, lib):
    fid = lib["ids"]["photo"]
    r = client.tc.get(f"/media/{fid}", headers={"Cookie": ""})
    assert r.status_code == 403
    r = client.get(f"/media/{fid}", headers={"Sec-Fetch-Site": "cross-site"})
    assert r.status_code == 403
    r = client.get(f"/thumb/{fid}?s=256", headers={"Origin": "http://evil.example"})
    assert r.status_code == 403


# ---------------------------------------------------------------------------------------------- renders

@pytest.fixture
def sched(api):
    s = FakeScheduler()
    api.state.services["scheduler"] = s
    yield s
    s.close()


def test_thumb_frame_page_variants(api, client, lib, sched):
    fid = lib["ids"]["photo"]
    r = client.get(f"/thumb/{fid}?s=256")
    assert r.status_code == 200 and r.headers["content-type"] == "image/webp" and r.content[8:12] == b"WEBP"
    _common(r)
    assert sched.calls[-1][:2] == (fid, "s256") and sched.calls[-1][2] == 10.0       # render.waitSec
    assert client.get(f"/thumb/{fid}?s=512").status_code == 200 and sched.calls[-1][1] == "s512"      # Retina grid tiles
    assert client.get(f"/thumb/{fid}?s=100").status_code == 400
    assert client.get(f"/thumb/{fid}").status_code == 400
    r = client.get(f"/frame/{fid}?t=12345")
    assert r.status_code == 200 and sched.calls[-1][1] == "f12300"                 # rounded to 100 ms
    assert client.get(f"/frame/{fid}?t=-1").status_code == 400
    r = client.get(f"/page/{fid}/3?w=600")
    assert r.status_code == 200 and sched.calls[-1][1] == "p3w600"
    client.get(f"/page/{fid}/2")
    assert sched.calls[-1][1] == "p2w1200"
    assert client.get(f"/page/{fid}/1?w=700").status_code == 400
    assert client.get(f"/page/{fid}/0?w=600").status_code == 400
    assert all(pid != os.getpid() for pid in sched.pids)


def test_render_none_or_foreign_path_is_404(api, client, lib, tmp_path):
    fid = lib["ids"]["photo"]
    api.state.services["scheduler"] = FakeScheduler(result=None)
    assert client.get(f"/thumb/{fid}?s=96").status_code == 404
    foreign = tmp_path / "x.webp"
    foreign.write_bytes(b"RIFF\0\0\0\0WEBPVP8 ")
    api.state.services["scheduler"] = FakeScheduler(result=foreign)
    assert client.get(f"/thumb/{fid}?s=96").status_code == 404
    api.state.services.pop("scheduler")
    assert client.get(f"/thumb/{fid}?s=96").status_code == 404


def test_frames_need_ffmpeg(api, client, lib, sched):
    api.state.caps["frameExtraction"] = False
    assert client.get(f"/frame/{lib['ids']['photo']}?t=100").status_code == 404
    assert sched.calls == []


def test_two_concurrent_page_requests_on_two_pdfs(api, client, lib):
    """Both /page requests wait for their render at the same time (the barrier only opens when both are inside
    scheduler.render), and the rendering happens in another process, never in the server process."""
    root, rid = lib["root"], lib["rid"]
    a = add_file(api, rid, root, "a.pdf", kind="pdf", mime="application/pdf")
    b = add_file(api, rid, root, "b.pdf", kind="pdf", mime="application/pdf")
    sched = FakeScheduler(barrier=threading.Barrier(2))
    api.state.services["scheduler"] = sched

    async def go():
        transport = httpx.ASGITransport(app=client.app)
        async with httpx.AsyncClient(transport=transport, base_url=client.base,
                                     headers={"Cookie": client.cookie}) as ac:
            return await asyncio.gather(ac.get(f"/page/{a}/1?w=1200"), ac.get(f"/page/{b}/2?w=1200"))
    try:
        ra, rb = asyncio.run(asyncio.wait_for(go(), 90))
    finally:
        sched.close()
    assert ra.status_code == 200 and rb.status_code == 200
    assert ra.content[8:12] == b"WEBP" and rb.content[8:12] == b"WEBP"
    assert sorted(v for _, v, _ in sched.calls) == ["p1w1200", "p2w1200"]
    assert len(sched.pids) == 2 and os.getpid() not in sched.pids
