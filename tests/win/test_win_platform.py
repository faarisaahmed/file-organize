"""sift.win on real Windows: files, permissions, Recycle Bin, single instance."""
from __future__ import annotations

import ctypes
import os
import stat
import subprocess
import sys
import time

import pytest

from sift.organize import fsops
from sift.win import acl, native, recycle, wos, wpath


def I(p) -> str:                                                                    # noqa: E743
    return wpath.internal(str(p))


def test_shared_modules_get_the_windows_layer():
    from sift import fsutil
    from sift.formats import textutil
    from sift.shell import native as n
    assert fsutil.os is wos and n is native and textutil.__name__ == "sift.win.textutil"


def test_the_shared_modules_find_every_part_of_os_they_use():
    """A name that Windows' os lacks (O_NONBLOCK) breaks only when the line runs: look at all of them."""
    import re
    from pathlib import Path
    top = Path(fsops.__file__).resolve().parents[1]
    missing: dict = {}
    for f in top.rglob("*.py"):
        rel = f.relative_to(top).as_posix()
        if rel.startswith("win/"):
            continue
        text = f.read_text("utf-8")
        for name in set(re.findall(r"(?<![\w.])os\.(\w+)", text)) | {"path." + x for x in re.findall(r"(?<![\w.])os\.path\.(\w+)", text)}:
            at = wos.path if name.startswith("path.") else wos
            if not hasattr(at, name.removeprefix("path.")):
                missing.setdefault(name, []).append(rel)
    print("not on Windows:", missing)
    assert set(missing) <= {"set_blocking", "setxattr", "getuid"}, missing          # asked with hasattr, or only on a Mac


def test_stat_and_scandir_agree(tmp_path):
    (tmp_path / "a.txt").write_text("hello")
    (tmp_path / "sub").mkdir()
    (tmp_path / "Ünï – 日本.txt").write_text("x")
    with wos.scandir(I(tmp_path)) as it:
        es = {e.name: e for e in it}
    assert set(es) == {"a.txt", "sub", "Ünï – 日本.txt"}
    st, e = wos.lstat(I(tmp_path / "a.txt")), es["a.txt"].stat(follow_symlinks=False)
    assert (st.st_ino, st.st_size, st.st_mtime) == (e.st_ino, e.st_size, e.st_mtime) and st.st_ino > 0
    assert abs(st.st_birthtime - e.st_birthtime) < 1e-3
    assert es["sub"].is_dir(follow_symlinks=False) and not es["a.txt"].is_dir()
    assert es["a.txt"].path == I(tmp_path) + "/a.txt"
    assert (tmp_path / "a.txt").rename(tmp_path / "b.txt") and wos.lstat(I(tmp_path / "b.txt")).st_ino == st.st_ino


def test_many_files(tmp_path):
    for i in range(1500):
        (tmp_path / f"file number {i:05d}.txt").touch()
    with wos.scandir(I(tmp_path)) as it:
        assert len({e.name for e in it}) == 1500


def test_long_paths_and_odd_names(tmp_path):
    deep = I(tmp_path)
    for i in range(12):
        deep += "/" + f"folder with a long name {i:02d}"
        wos.mkdir(deep)
    f = deep + "/con.txt"
    fd = wos.open(f, wos.O_WRONLY | wos.O_CREAT, 0o600)
    os.write(fd, b"line\r\nend")
    os.close(fd)
    assert len(f) > 300 and wos.path.isfile(f)
    fd = wos.open(f, wos.O_RDONLY | wos.O_NOFOLLOW)
    assert wos.pread(fd, 4, 6) == b"end" and wos.pread(fd, 4, 100) == b""
    os.close(fd)
    assert [n for _d, _s, files in wos.walk(I(tmp_path)) for n in files] == ["con.txt"]
    assert wos.path.realpath(f) == f


def test_links_are_links_and_are_not_followed(tmp_path):
    (tmp_path / "real").mkdir()
    (tmp_path / "real" / "f.txt").write_text("x")
    subprocess.run(["cmd", "/c", "mklink", "/J", str(tmp_path / "junction"), str(tmp_path / "real")], check=True, capture_output=True)
    subprocess.run(["cmd", "/c", "mklink", "/J", str(tmp_path / "real" / "loop"), str(tmp_path)], check=True, capture_output=True)
    j = I(tmp_path / "junction")
    assert stat.S_ISLNK(wos.lstat(j).st_mode) and wos.path.islink(j) and wos.path.isdir(j)
    assert wos.path.realpath(j + "/f.txt") == I(tmp_path / "real" / "f.txt")
    files = [d + "/" + n for d, _s, fs in wos.walk(I(tmp_path)) for n in fs]
    assert I(tmp_path / "real" / "f.txt") in files and not any("/junction/f.txt" in p for p in files) and len(files) == 3
    with pytest.raises(OSError):
        wos.open(j, wos.O_RDONLY | wos.O_NOFOLLOW)


def test_a_file_another_program_holds_open(tmp_path):
    p = tmp_path / "doc.txt"
    p.write_text("shared")
    k = ctypes.WinDLL("kernel32", use_last_error=True)
    k.CreateFileW.restype = ctypes.c_void_p
    with open(p, "r+"):                                                 # as an editor does: shared
        fd = wos.open(I(p), wos.O_RDONLY)
        assert os.read(fd, 10) == b"shared"
        os.close(fd)
    h = k.CreateFileW(str(p), 0xC0000000, 0, None, 3, 0, None)          # nobody else may open it
    try:
        with pytest.raises(PermissionError):
            wos.open(I(p), wos.O_RDONLY)
        assert wos.lstat(I(p)).st_size == 6
    finally:
        k.CloseHandle(ctypes.c_void_p(h))


def test_online_only_files_are_never_opened(tmp_path):
    p = tmp_path / "cloud.txt"
    p.write_text("x")
    assert ctypes.WinDLL("kernel32").SetFileAttributesW(str(p), 0x1000)            # OFFLINE, as OneDrive's placeholders
    from sift import fsutil
    from sift.errors import E_DATALESS, SiftError
    assert wos.lstat(I(p)).st_flags & wos.SF_DATALESS
    with pytest.raises(SiftError) as e:
        fsutil.open_regular(I(p))
    assert e.value.code == E_DATALESS


def test_hidden_system_files_are_left_out(tmp_path):
    for n, a in (("desktop.ini", 6), ("hidden.txt", 2), ("plain.txt", 0x80)):
        (tmp_path / n).write_text("x")
        ctypes.WinDLL("kernel32").SetFileAttributesW(str(tmp_path / n), a)
    (tmp_path / "AppData").mkdir()
    ctypes.WinDLL("kernel32").SetFileAttributesW(str(tmp_path / "AppData"), 2)
    (tmp_path / ".git").mkdir()                                     # git hides it, and the scan has to see it (.gitignore, branch)
    ctypes.WinDLL("kernel32").SetFileAttributesW(str(tmp_path / ".git"), 2)
    with wos.scandir(I(tmp_path)) as it:
        assert {e.name for e in it} == {"hidden.txt", "plain.txt", ".git"}


def test_rename_never_replaces(tmp_path):
    (tmp_path / "a").write_text("a")
    (tmp_path / "b").write_text("b")
    with pytest.raises(FileExistsError):
        fsops.rename_excl(I(tmp_path / "a"), I(tmp_path / "b"))
    fsops.rename_excl(I(tmp_path / "a"), I(tmp_path / "A"))                          # only the case changes
    assert sorted(os.listdir(tmp_path)) == ["A", "b"]


def test_recycle_bin_there_and_back(tmp_path):
    p = tmp_path / "Letter to the bin.txt"
    p.write_text("keep me")
    before = wos.lstat(I(p))
    assert native.trash_supported(I(p))
    there = native.to_trash(I(p))
    assert not p.exists() and "/$recycle.bin/" in there.lower()
    assert wos.lstat(there).st_ino == before.st_ino
    note = wpath.join(wpath.dirname(there), "$I" + wpath.basename(there)[2:])
    assert wpath.isfile(note)                                                        # Explorer's own "Restore" works too
    assert any(wpath.dirname(there).lower() == d.lower() for d in recycle.dirs(I(p)))
    fsops.rename_excl(there, I(p))
    assert p.read_text() == "keep me" and not wpath.lexists(note)


def test_data_folder_is_private(data_dir):
    from sift import paths
    d = paths.data_dir()
    sddl = acl.describe(str(d))
    me = "LA" if acl.user_sid().endswith("-500") else acl.user_sid()                 # the runner's user is the built-in administrator
    assert sddl.startswith("D:P") and sddl.count("(") == 2 and f";;;{me})" in sddl and ";;;SY)" in sddl
    f = d / "x.txt"
    f.write_text("x")
    assert acl.describe(str(f)).count("(") == 2
    assert acl.describe(str(paths.models_dir())).count("(") == 2


def test_one_instance(data_dir):
    from sift.shell import single_instance as one
    code = ("import sys; sys.path.insert(0, sys.argv[1]); from sift.shell import single_instance as o; "
            "print(o.acquire()); o.notify_existing()")
    import threading
    shown = threading.Event()
    assert one.acquire()
    try:
        one.listen(shown.set)
        out = subprocess.run([sys.executable, "-c", code, str(wos.path.dirname(os.path.dirname(os.path.dirname(native.__file__))))],
                             capture_output=True, text=True, timeout=30)
        assert out.stdout.strip() == "False", out.stderr
        assert shown.wait(5)
    finally:
        one.release()
    assert one.acquire()
    one.release()


def test_risky_files_are_shown_not_opened(tmp_path):
    for n in ("a.exe", "a.BAT", "a.lnk", "a.js", "a.iso", "a.txt.scr", "noext"):
        (tmp_path / n).write_text("x")
        assert native.is_launch_risky(I(tmp_path / n)), n
    (tmp_path / "a.pdf").write_text("x")
    assert not native.is_launch_risky(I(tmp_path / "a.pdf"))


def test_volume_info(tmp_path):
    v = native.volume_info(I(tmp_path))
    assert v["uuid"] and v["local"] and not v["removable"] and not v["case_sensitive"]


def test_watcher_sees_new_files_folders_and_renames(tmp_path):
    from sift.pipeline import watch
    root = wpath.internal(str(tmp_path / "Library"))
    os.makedirs(tmp_path / "Library" / "docs")
    seen: set = set()
    w = watch.DirtyDirWatcher(lambda rid, dirs: seen.update(dirs), quiet_s=0.2, max_wait_s=1.0)
    w.start()
    try:
        assert w.watch(1, root) is True
        time.sleep(0.5)
        (tmp_path / "Library" / "docs" / "new.txt").write_text("x")
        (tmp_path / "Library" / "a" / "b").mkdir(parents=True)
        os.rename(tmp_path / "Library" / "docs", tmp_path / "Library" / "papers")
        end = time.monotonic() + 15
        while time.monotonic() < end and not {"", "docs", "papers"} <= seen:
            time.sleep(0.1)
        assert {"", "docs", "papers"} <= seen, seen
    finally:
        w.stop()


def test_watcher_knows_a_repository_that_comes_and_goes(tmp_path):
    """The scan rules of a folder change with its .git: the watcher needs "created" and "deleted", not only "something"."""
    from sift.pipeline import watch
    lib = tmp_path / "Library"
    (lib / "tree").mkdir(parents=True)
    seen: set = set()
    w = watch.DirtyDirWatcher(lambda rid, dirs: seen.update(dirs), quiet_s=0.2, max_wait_s=1.0)

    def wait(what: str) -> None:
        end = time.monotonic() + 15
        while time.monotonic() < end and what not in seen:
            time.sleep(0.1)
        assert what in seen, seen
        time.sleep(1.5)
        seen.clear()
    w.start()
    try:
        assert w.watch(1, wpath.internal(str(lib))) is True
        time.sleep(0.5)
        (lib / "tree" / ".git").write_text("gitdir: elsewhere")          # a worktree has a file
        wait("tree")
        (lib / "tree" / ".git").unlink()
        wait("tree")
    finally:
        w.stop()


def test_git_worktree_with_a_windows_path(tmp_path):
    """git writes 'gitdir: C:/...' into a worktree; its exclude file counts when it is inside the added folder."""
    import shutil
    from sift.pipeline import scan
    if shutil.which("git") is None:
        pytest.skip("git not installed")
    top = wpath.realpath(I(tmp_path))

    def git(*a: str) -> None:
        subprocess.run(["git", "-C", str(tmp_path / "repo"), "-c", "user.name=t", "-c", "user.email=t@example.com", *a], check=True, capture_output=True)
    (tmp_path / "repo").mkdir()
    git("init", "-q")
    git("commit", "-q", "--allow-empty", "-m", "x")
    git("worktree", "add", "-q", str(tmp_path / "tree"))
    text = (tmp_path / "tree" / ".git").read_text()
    link = scan._git_link(top, top + "/tree")
    assert link and link[".git/HEAD"].startswith("/") and link[".git/info/exclude"].endswith("/repo/.git/info/exclude"), (text, link)
    assert scan._git_link(top + "/tree", top + "/tree") is None                       # outside the added folder: not opened


def test_everything_sift_writes_is_for_this_user_only(data_dir):
    """The data folder's access list is inherited by what is made in it: no entry for other people."""
    from sift import paths
    from sift.db import connection
    connection.open_writer(paths.index_db()).close()
    from sift.win import acl
    for p in (paths.data_dir(), paths.index_db(), paths.tmp_dir(), paths.models_dir()):
        d = acl.describe(str(p))
        assert ";;;WD)" not in d and ";;;BU)" not in d and ";;;AU)" not in d, (p, d)          # Everyone, Users, Authenticated Users


def test_ffmpeg_gets_an_open_file_and_no_network(tmp_path):
    from sift import ffmpeg
    f = tmp_path / "in.wav"
    f.write_bytes(b"RIFF")
    cmd = ffmpeg.command_preview(["-f", "wav", "pipe:1"], input_path=str(f))
    assert "-nostdin" in cmd and cmd[cmd.index("-protocol_whitelist") + 1] == "fd"
    seen = []
    real = subprocess.Popen
    ffmpeg.subprocess.Popen = lambda c, **k: (seen.append(c), real(c, **k))[1]                       # what is really started
    try:
        ffmpeg.run(["-f", "null", "-"], input_path=str(f), timeout=20)
    finally:
        ffmpeg.subprocess.Popen = real
    assert seen and seen[0][seen[0].index("-i") + 1] == "fd:" and str(f) not in " ".join(seen[0]), seen


def test_folder_that_may_not_be_listed_is_reported(tmp_path):
    from sift.pipeline import scan
    (tmp_path / "keep").mkdir()
    (tmp_path / "keep" / "a.txt").write_text("a")
    (tmp_path / "locked").mkdir()
    user = os.environ["USERNAME"]
    subprocess.run(["icacls", str(tmp_path / "locked"), "/deny", f"{user}:(RD)"], check=True, capture_output=True)
    try:
        try:
            os.listdir(tmp_path / "locked")
            pytest.skip("this account may read every folder (backup privilege)")
        except PermissionError:
            pass
        res = scan.walk(wpath.internal(str(tmp_path)), {"exclude": [], "namesOnly": []}, True)
    finally:
        subprocess.run(["icacls", str(tmp_path / "locked"), "/remove:d", user], check=True, capture_output=True)
    assert "keep/a.txt" in {e.rel for e in res.entries} and "locked" in res.unlisted, res.unlisted


def test_standard_folders_are_where_windows_says():
    from sift.win import places
    for name in places.KNOWN:
        got = wpath.expanduser(f"~/{name}")
        assert got.startswith("/") and ":" in got and os.path.isdir(wpath.native(got)), (name, got)
        assert wpath.expanduser(f"~/{name}/sub/a.txt") == got + "/sub/a.txt"
    assert places.known_folder("Documents")


def test_the_standard_folders_come_from_windows_and_are_not_opened(monkeypatch):
    """The sidebar's Desktop, Documents … Videos (rpc/system.py places)."""
    from sift.rpc import system
    opened = []
    for name in ("listdir", "scandir", "open"):
        monkeypatch.setattr(wos, name, lambda *a, _n=name, **k: opened.append((_n, a)))
    got = system.places()
    monkeypatch.undo()
    assert opened == []
    assert [p["name"] for p in got] == ["Desktop", "Documents", "Downloads", "Pictures", "Videos", "Music"]
    for p in got:
        assert p["path"] == wos.path.expanduser(f"~/{p['name']}") and p["path"].startswith("/"), p
