"""sift.win on real Windows: files, permissions, Recycle Bin, single instance."""
from __future__ import annotations

import ctypes
import os
import stat
import subprocess
import sys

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
    with wos.scandir(I(tmp_path)) as it:
        assert {e.name for e in it} == {"hidden.txt", "plain.txt"}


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
