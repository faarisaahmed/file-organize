"""On real Windows: a drive that is ejected and comes back, names Explorer spells or reads in another way, idle readers."""
from __future__ import annotations

import ctypes
import os
import subprocess
import time
import unicodedata
from ctypes import wintypes as W

import pytest

from sift.errors import SiftError
from sift.organize import fsops
from sift.win import native, recycle, wos, wpath
from test_win_sandbox import _row, app  # noqa: F401 (fixture)

POWERSHELL = r"C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe"


def I(p) -> str:                                                                    # noqa: E743
    return wpath.internal(str(p))


def raw(folder, name: str) -> str:
    """The \\\\?\\ path: the name reaches the disk as it is."""
    return "\\\\?\\" + str(folder) + "\\" + name


def put(folder, name: str, text: str) -> str:
    with open(raw(folder, name), "w", encoding="utf-8") as fh:
        fh.write(text)
    return I(folder) + "/" + name


# ---------------------------------------------------------------------------------------------------- names
def test_decomposed_names_work_in_every_action(tmp_path):
    folder = unicodedata.normalize("NFD", "Café")
    os.mkdir(raw(tmp_path, folder))
    name = unicodedata.normalize("NFD", "Größe.txt")
    put(raw(tmp_path, folder)[4:], name, "x")
    kept = unicodedata.normalize("NFC", I(tmp_path) + f"/{folder}/{name}")            # what the index has
    item = native.shell32.ILCreateFromPathW(native.shell_path(kept))                  # Open and Show in Explorer
    assert item
    native.shell32.ILFree(item)
    new = unicodedata.normalize("NFC", I(tmp_path) + f"/{folder}/Neu é.txt")
    fsops.rename_excl(kept, new)                                                      # a rename inside that folder
    assert os.listdir(tmp_path) == [folder] and wos.lstat(new).st_size == 1
    os.mkdir(tmp_path / "Out")
    fsops.rename_excl(new, I(tmp_path / "Out" / "back.txt"))
    fsops.rename_excl(I(tmp_path / "Out" / "back.txt"), new)                           # and a move into it
    assert wos.access(new, os.R_OK)
    there = native.to_trash(new)
    assert "/$recycle.bin/" in there.lower() and not wpath.lexists(new)
    fsops.rename_excl(there, new)
    assert wos.lstat(new).st_size == 1


def test_a_name_with_half_a_sign(tmp_path):
    """NTFS stores any 16-bit unit; the index cannot. The file is listed, read and moved all the same."""
    put(tmp_path, "odd \ud83d name.txt", "found")
    with wos.scandir(I(tmp_path)) as it:
        e = next(iter(it))
    e.path.encode("utf-8")
    assert e.name == "odd \ufffd name.txt" and wos.listdir(I(tmp_path)) == [e.name]
    fd = wos.open(e.path, os.O_RDONLY)
    assert os.read(fd, 9) == b"found"
    os.close(fd)
    fsops.rename_excl(e.path, I(tmp_path) + "/plain.txt")
    assert os.listdir(tmp_path) == ["plain.txt"]


def test_a_name_that_ends_in_a_dot_never_reaches_another_file(tmp_path):
    put(tmp_path, "report.pdf", "the wrong one")
    dotted = put(tmp_path, "report.pdf.", "the right one")
    os.mkdir(raw(tmp_path, "Acme Inc."))
    inside = put(raw(tmp_path, "Acme Inc.")[4:], "a.pdf", "x")
    for p in (dotted, inside):
        with pytest.raises(SiftError, match="ends in a dot"):
            native.to_trash(p)
        with pytest.raises(SiftError, match="ends in a dot"):
            native.open_default(p, "pdf")
        with pytest.raises(SiftError, match="ends in a dot"):
            native.reveal(p)
    assert {"report.pdf", "report.pdf."} <= set(os.listdir(tmp_path)) and wos.lstat(inside).st_size == 1


def test_another_file_in_the_bin_comes_back(tmp_path, monkeypatch):
    p = tmp_path / "a.txt"
    p.write_text("x")
    answers = [True, False]                                                           # before the move, after it
    monkeypatch.setattr(recycle, "_same", lambda a, b: answers.pop(0))
    with pytest.raises(OSError, match="back in its place"):
        native.to_trash(I(p))
    assert p.read_text() == "x" and not answers


def test_showing_a_file_that_is_not_there_says_so(tmp_path):
    with pytest.raises(SiftError, match="can't find"):
        native.reveal(I(tmp_path / "gone.pdf"))


# --------------------------------------------------------------------------------------------------- readers
def test_an_idle_reader_holds_nothing(app, tmp_path):  # noqa: F811
    from sift.pipeline import workers
    folder = tmp_path / "Project"
    folder.mkdir()
    f = folder / "note.txt"
    f.write_text("the harbour opens at nine")
    w = workers.LaneWorker("io", sandbox=True)
    try:
        info = {"settings": {}, "tmp_dir": str(app.tmp_dir()), "deadline": time.time() + 60, "models": {}}
        r = w.run_stage("sift.stages.text:STAGE", _row(f), None, info, 60)
        assert w.sandboxed is True and r.error is None, r
        os.rename(folder, tmp_path / "Renamed")                                       # refused while any handle is open below it
        broken = dict(_row(tmp_path / "Renamed" / "note.txt"), ext="docx", kind="document", name="note.docx")
        w.run_stage("sift.stages.text:STAGE", broken, None, info, 60)                 # after an error as well
        os.rename(tmp_path / "Renamed", folder)
    finally:
        w.close()


# ---------------------------------------------------------------------------------------------------- drives
def _ps(code: str) -> str:
    r = subprocess.run([POWERSHELL, "-NoProfile", "-Command", code], capture_output=True, text=True, timeout=180)
    assert r.returncode == 0, r.stderr[-1500:]
    return r.stdout.strip()


def _diskpart(tmp_path, *lines: str) -> str:
    s = tmp_path / "disk.txt"
    s.write_text("\n".join(lines) + "\n")
    r = subprocess.run(["diskpart", "/s", str(s)], capture_output=True, text=True, timeout=180)
    assert r.returncode == 0, r.stdout[-1500:]
    return r.stdout


def _make(tmp_path, vhd, letter: str) -> None:
    _diskpart(tmp_path, f'create vdisk file="{vhd}" maximum=64 type=expandable', f'select vdisk file="{vhd}"', "attach vdisk",
              "create partition primary", "format fs=ntfs quick label=Stick", f"assign letter={letter}")


@pytest.fixture
def drive(tmp_path):
    """A real drive of its own (a virtual disk) that can be ejected: (letter, its device id, attach again)."""
    if not ctypes.WinDLL("shell32").IsUserAnAdmin():
        pytest.skip("needs an administrator")
    letter, made = "S", [tmp_path / "stick.vhdx"]
    _make(tmp_path, made[0], letter)
    dev = _ps("(Get-CimInstance Win32_DiskDrive | ? Model -match 'Virtual Disk' | select -Last 1).PNPDeviceID")
    print("device:", dev)

    def again() -> None:
        """The drive is back under its letter: found by looking for new devices, or else a second disk stands in for it."""
        subprocess.run(["pnputil", "/scan-devices"], capture_output=True, timeout=120)
        end = time.monotonic() + 10
        while not os.path.isdir(f"{letter}:\\") and time.monotonic() < end:
            time.sleep(0.2)
        same = os.path.isdir(f"{letter}:\\")
        print("the same disk is back:", same)
        if not same:
            made.append(tmp_path / "stick2.vhdx")
            _make(tmp_path, made[-1], letter)
        os.makedirs(f"{letter}:\\Library", exist_ok=True)
    yield letter, dev, again
    for vhd in made:
        try:
            _diskpart(tmp_path, f'select vdisk file="{vhd}"', "detach vdisk")
        except AssertionError:                                                        # it is off already
            pass


def eject(dev: str) -> tuple[int, int, str]:
    """What "Eject" in Explorer asks Windows: (result, who refused, name). (0, 0, '') when the drive is free."""
    cfg = ctypes.WinDLL("cfgmgr32")
    node, veto, name = W.DWORD(), ctypes.c_int(), ctypes.create_unicode_buffer(512)
    assert cfg.CM_Locate_DevNodeW(ctypes.byref(node), ctypes.c_wchar_p(dev), 0) == 0, dev
    r = cfg.CM_Query_And_Remove_SubTreeW(node, ctypes.byref(veto), name, 512, 0)
    return r, veto.value, name.value


def test_a_watched_drive_can_be_ejected_and_is_watched_again(drive, monkeypatch):
    from sift.pipeline import watch
    from sift.win import eject as bell
    from sift.win.watcher import Emitter
    letter, dev, again = drive
    root = f"/{letter}:/Library"
    os.makedirs(f"{letter}:\\Library")
    monkeypatch.setattr(Emitter, "MIN_LIFE", 0.0)
    seen: list = []
    w = watch.DirtyDirWatcher(lambda rid, dirs: seen.append(set(dirs)), quiet_s=0.2, max_wait_s=1.0)
    w.start()
    try:
        with monkeypatch.context() as m:                                              # what the bell is for: a plain watch blocks the drive
            m.setattr(bell, "on_remove", lambda h, fn: None)
            assert w.watch(1, root) and eject(dev)[0] != 0 and w.watching() == [1]
        assert w.watch(1, root) and w.watching() == [1] and not w.lost(1)
        with open(f"{letter}:\\Library\\held.txt", "w"):                              # the test itself can tell "in use"
            assert eject(dev)[0] != 0
        end = time.monotonic() + 20                                                   # the refused attempt has ended the watch; so has the folder's
        while w.watching() and time.monotonic() < end:
            time.sleep(0.1)
        assert w.lost(1) and w.watch(1, root)
        res = (1, 0, "")
        for _ in range(10):                                                           # the virus scanner may still look at the new file
            res = eject(dev)
            if res[0] == 0:
                break
            time.sleep(1)
            if not w.watching():
                w.watch(1, root)
        assert res[0] == 0, res
        assert not os.path.isdir(f"{letter}:\\")
        end = time.monotonic() + 20
        while not (w.lost(1) and {""} in seen) and time.monotonic() < end:
            time.sleep(0.1)
        assert w.lost(1) and w.watching() == [] and {""} in seen                      # looked at once more: that finds it offline
        w.unwatch(1)
        again()
        assert w.watch(1, root) and w.watching() == [1]
        seen.clear()
        with open(f"{letter}:\\Library\\new.txt", "w") as fh:
            fh.write("x")
        end = time.monotonic() + 20
        while not seen and time.monotonic() < end:
            time.sleep(0.1)
        assert seen
    finally:
        w.stop()
