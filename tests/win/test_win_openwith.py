"""Open with another app on Windows (sift.win.openwith): what Windows is asked, what its answers mean, and that its dialog comes up."""
from __future__ import annotations

import os
import subprocess
import sys
import time

import pytest

from sift.errors import SiftError
from sift.shell import openwith as shell
from sift.win import native, openwith, wpath


def test_the_engine_gets_the_windows_module():
    assert shell.__name__ == "sift.win.openwith" and shell.LIST is False and shell.has_dialogs()


def test_what_windows_is_asked(tmp_path, monkeypatch):
    p = tmp_path / "a b.txt"
    p.write_text("x")
    asked, answer = [], [0]
    monkeypatch.setattr(openwith, "_show", lambda hwnd, info: asked.append((info.pcszFile, info.pcszClass, info.oaifInFlags)) or answer[0])
    assert openwith.dialog(wpath.internal(str(p))) is True
    assert os.path.samefile(asked[0][0], p) and asked[0][1:] == (None, 0x24)       # start the app; no "always" box
    answer[0] = openwith.CANCELLED
    assert openwith.dialog(wpath.internal(str(p))) is False
    answer[0] = 0x80070002
    with pytest.raises(SiftError):
        openwith.dialog(wpath.internal(str(p)))


def test_through_the_engine(monkeypatch):
    from sift.rpc import openwith as OW
    assert OW.rule_for(None, "txt") is None                                       # no choices, no list
    for call in (lambda: OW.open_with_apps(None, [1]), lambda: OW.open_with(None, [1], "x"), lambda: OW.open_with(None, [1, 2], "other")):
        with pytest.raises(SiftError) as e:
            call()
        assert e.value.code == "E_UNSUPPORTED"
    assert OW.open_with_rules(None) == []
    monkeypatch.setattr(OW, "_files", lambda ctx, ids: [{"id": 1, "path": "/C:/a.txt"}])
    monkeypatch.setattr(OW, "_opened", lambda ctx, fs: None)
    for answer in (True, False):
        monkeypatch.setattr(openwith, "dialog", lambda p: answer)
        r = OW.open_with(None, [1], "other")
        assert (r["opened"], r["cancelled"], r["remembered"]) == (int(answer), not answer, False)


def test_the_dialog_comes_up(tmp_path):
    """Windows shows its dialog in a program of its own, OpenWith.exe; it is closed again, nothing is opened."""
    p = tmp_path / "a.siftdemo"
    p.write_text("x")

    def there() -> bool:
        return "openwith.exe" in subprocess.run(["tasklist", "/fi", "imagename eq OpenWith.exe"], capture_output=True, text=True).stdout.lower()
    assert not there()
    code = "import sys; sys.path.insert(0, sys.argv[1]); from sift.win import hook; hook.install(); from sift.win import openwith, wpath; " \
           "openwith.dialog(wpath.internal(sys.argv[2]))"
    mac = os.path.dirname(os.path.dirname(os.path.dirname(native.__file__)))
    q = subprocess.Popen([sys.executable, "-c", code, mac, str(p)], stderr=subprocess.PIPE, text=True)
    try:
        end = time.monotonic() + 40
        while not there() and time.monotonic() < end:
            time.sleep(0.5)
        assert there(), (q.poll(), q.stderr.read() if q.poll() is not None else "")
    finally:
        subprocess.run(["taskkill", "/f", "/im", "OpenWith.exe"], capture_output=True)
        q.kill()
