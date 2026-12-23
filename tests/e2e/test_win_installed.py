"""The installer and the installed program on real Windows, in the order a person does it (docs/WINDOWS-APP.md §6): install, the fixture
end-to-end run against the installed Sift.exe, then the real window in the real profile (Welcome sheet, search, menu, dark), quit, uninstall
(keeping the data), install again, uninstall (deleting it). Pictures and logs: test-results/.

Changes the PC it runs on: only with SIFT_WIN_INSTALL=1 or on GitHub's machines. Needs setup/Sift-Setup-*.exe.
"""
from __future__ import annotations

import json
import os
import re
import shutil
import sqlite3
import subprocess
import sys
import threading
import time
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[2]
sys.path[:0] = [str(ROOT / "tests" / "py"), str(ROOT / "tests" / "win")]
from pulse import Pulse, page_shown  # noqa: E402

pytestmark = pytest.mark.skipif(sys.platform != "win32" or not (os.environ.get("GITHUB_ACTIONS") or os.environ.get("SIFT_WIN_INSTALL")),
                                reason="installs a program: GitHub's Windows machines, or SIFT_WIN_INSTALL=1")
if sys.platform == "win32":
    import winreg
    LOCAL = Path(os.environ["LOCALAPPDATA"])
    APP, DATA = LOCAL / "Programs" / "Sift", LOCAL / "Sift"
    EXE, UNINSTALL = APP / "Sift.exe", APP / "unins000.exe"
    LINK = Path(os.environ["APPDATA"]) / "Microsoft/Windows/Start Menu/Programs/Sift.lnk"
OUT = ROOT / "test-results"
KEY = r"Software\Microsoft\Windows\CurrentVersion\Uninstall\{6F0B0E0C-6E5B-4E3F-9C57-7D1E5B1F2A61}_is1"
SYSTEM_ONLY = {k: v for k, v in os.environ.items() if not k.startswith("SIFT_")}
POWERSHELL = r"C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe"
SYSTEM_ONLY["PATH"] = r"C:\Windows\System32;C:\Windows"                # no Python and no FFmpeg of this machine


def ps(code: str, timeout: float = 60) -> str:
    r = subprocess.run([POWERSHELL, "-NoProfile", "-Command", code], capture_output=True, text=True, timeout=timeout)
    return r.stdout.strip()


def gui(action: str, pid: int, text: str = "", seconds: int = 40, check: bool = True) -> str:
    t0 = time.monotonic()
    r = subprocess.run(["pwsh", "-NoProfile", "-File", str(ROOT / "tests/win/gui.ps1"), action, str(pid), text, str(seconds)], capture_output=True,
                       text=True, timeout=seconds + 60)
    out = (r.stdout + r.stderr).strip()
    print(f"[{action} {text}] {time.monotonic() - t0:.1f} s: {out[:1500 if action == 'probe' else 600]}")
    assert r.returncode == 0 or not check, out
    return out


def shot(name: str, pid: int = 0) -> None:
    OUT.mkdir(exist_ok=True)
    gui("shot" if pid else "desktop", pid, str(OUT / f"{name}.png"), check=False)


def setup(*args: str, log: str = "install.log") -> int:
    exe = next((ROOT / "setup").glob("Sift-Setup-*.exe"))
    OUT.mkdir(exist_ok=True)
    return subprocess.run([str(exe), "/VERYSILENT", "/SUPPRESSMSGBOXES", "/NORESTART", f"/LOG={OUT / log}", *args], timeout=400).returncode


def install() -> float:
    t0 = time.monotonic()
    assert setup() == 0
    return round(time.monotonic() - t0, 1)


def uninstall(*args: str) -> None:
    subprocess.run([str(UNINSTALL), "/VERYSILENT", "/SUPPRESSMSGBOXES", "/NORESTART", f"/LOG={OUT / ('uninstall-all.log' if args else 'uninstall.log')}", *args], timeout=200)
    end = time.monotonic() + 60
    while (APP.exists() or args and DATA.exists()) and time.monotonic() < end:                                 # its last step runs from a copy of itself
        time.sleep(0.5)


@pytest.fixture(scope="module", autouse=True)
def end():
    yield
    subprocess.run(["taskkill", "/F", "/IM", "Sift.exe"], capture_output=True)


def test_install_for_this_user_only():
    secs = install()
    size = sum(f.stat().st_size for f in APP.rglob("*") if f.is_file())
    print(f"installed in {secs} s, {size / 1e6:.0f} MB, {sum(1 for _ in APP.rglob('*'))} files")
    assert EXE.is_file() and UNINSTALL.is_file() and LINK.is_file()
    assert (APP / "licenses" / "FFmpeg.txt").is_file() and (APP / "licenses" / "README.txt").is_file()
    with winreg.OpenKey(winreg.HKEY_CURRENT_USER, KEY) as k:
        assert winreg.QueryValueEx(k, "DisplayName")[0] == "Sift"
    for flag in (winreg.KEY_WOW64_64KEY, winreg.KEY_WOW64_32KEY):
        with pytest.raises(OSError):
            winreg.OpenKey(winreg.HKEY_LOCAL_MACHINE, KEY, 0, winreg.KEY_READ | flag)
    assert not DATA.exists(), "the installer must not make the data folder"


def test_fixtures_with_the_installed_program():
    """The whole of test_win_e2e.py: content, previews, rename and Recycle Bin with undo, sandbox, watcher, no network."""
    env = dict(os.environ, SIFT_WIN_EXE=str(EXE), PATH=SYSTEM_ONLY["PATH"])
    env.pop("SIFT_SANDBOX_GRANT", None)
    r = subprocess.run([sys.executable, "-m", "pytest", str(ROOT / "tests/e2e/test_win_e2e.py"), "-q", "-rs", "-p", "no:cacheprovider", "--timeout", "900"],
                       env=env, cwd=ROOT, capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=1300)
    print(r.stdout[-6000:], r.stderr[-1500:])
    if (OUT / "win-e2e-summary.json").exists():
        (OUT / "win-e2e-summary.json").replace(OUT / "win-e2e-installed.json")
    assert r.returncode == 0


class Online(threading.Thread):
    """Every connection of Sift and its web view, asked twice a second, that is not inside this PC."""

    def __init__(self) -> None:
        super().__init__(daemon=True)
        self.seen: set[str] = set()
        self.rounds, self.done = 0, False

    def run(self) -> None:
        p = subprocess.Popen([POWERSHELL, "-NoProfile", "-Command", r"""
while ($true) {
  $all = Get-CimInstance Win32_Process -Property ProcessId,ParentProcessId,Name
  $mine = @($all | ? Name -eq 'Sift.exe' | % ProcessId)
  do { $more = @($all | ? { $mine -contains $_.ParentProcessId -and $mine -notcontains $_.ProcessId } | % ProcessId); $mine += $more } while ($more)
  Get-NetTCPConnection -ErrorAction SilentlyContinue | ? { $mine -contains $_.OwningProcess -and $_.RemoteAddress -notin '127.0.0.1','::1','0.0.0.0','::' } |
    % { $n = $_.OwningProcess; "$(($all | ? ProcessId -eq $n).Name) $($_.RemoteAddress):$($_.RemotePort) $($_.State)" }
  "round $($mine.Count)"; [Console]::Out.Flush(); Start-Sleep -Milliseconds 400
}"""], stdout=subprocess.PIPE, text=True)
        for line in p.stdout:                                                       # type: ignore[union-attr]
            if self.done:
                break
            if line.startswith("round"):
                self.rounds += 1
            else:
                self.seen.add(line.strip())
        p.kill()


def _waiting() -> tuple[int, int]:
    """(files, tasks not finished) of the real index."""
    c = sqlite3.connect(f"file:/{(DATA / 'index.sqlite3').as_posix()}?mode=ro", uri=True, timeout=5)
    try:
        return c.execute("SELECT count(*) FROM files").fetchone()[0], c.execute("SELECT count(*) FROM tasks WHERE state IN (0, 1)").fetchone()[0]
    finally:
        c.close()


def _theme(light: int) -> None:
    subprocess.run(["reg", "add", r"HKCU\Software\Microsoft\Windows\CurrentVersion\Themes\Personalize", "/v", "AppsUseLightTheme", "/t",
                    "REG_DWORD", "/d", str(light), "/f"], check=True, capture_output=True)


def _open(**env: str) -> subprocess.Popen:
    return subprocess.Popen([str(EXE)], env={**SYSTEM_ONLY, **env})


def _quit(p: subprocess.Popen) -> int:
    subprocess.run([str(EXE), "--quit"], env=SYSTEM_ONLY, timeout=60)
    return p.wait(30)


def test_window_like_a_person():
    docs = Path(os.environ["USERPROFILE"]) / "Documents"
    shutil.copytree(ROOT / "tests/_generated/fixtures", docs / "Library", dirs_exist_ok=True, symlinks=False,
                    ignore=shutil.ignore_patterns("manifest.json", "links", "net", "private"), ignore_dangling_symlinks=True)
    online = Online()
    online.start()
    _theme(1)
    t0 = time.monotonic()
    p = _open()
    pulse = Pulse(p.pid, t0)
    pulse.start()
    try:
        while not page_shown(p.pid):                                    # what a person sees, on the very first start
            assert time.monotonic() - t0 < 30, "no welcome page to see"
            time.sleep(0.2)
        print("the welcome page is there after", round(time.monotonic() - t0, 1), "s")
        assert not pulse.slow(limit=2.0), pulse.slow()                  # so far nobody but a person has looked at the window
        print("window:", gui("window", p.pid, seconds=90), round(time.monotonic() - t0, 1), "s")
        gui("wait", p.pid, "^Start$", 30)
        shot("1-welcome", p.pid)
        gui("press", p.pid, "^Also understand")                         # off: no helper is downloaded, so there may be no connection at all
        time.sleep(0.5)
        shot("1-welcome-no-helpers", p.pid)
        gui("press", p.pid, "^Start$")
        time.sleep(3)
        shot("2-after-start", p.pid)
        end = time.monotonic() + 300
        while time.monotonic() < end:
            n, left = _waiting()
            if n > 30 and left == 0:
                break
            time.sleep(1)
        print("files, tasks left:", _waiting())
        gui("names", p.pid, check=False)
        shot("3-indexed", p.pid)
        gui("keys", p.pid, "{ESC}")
        for i, q in enumerate(("wifi password", "total vat", "quota exceeded"), 4):
            gui("keys", p.pid, "^k")
            gui("keys", p.pid, "^a" + q)
            time.sleep(2)
            shot(f"{i}-search-{q.replace(' ', '-')}", p.pid)
            names = gui("names", p.pid, check=False)
            assert re.search({"wifi password": "IMG_4821", "total vat": "scan0007", "quota exceeded": "Screenshot 2024-05-01"}[q], names)
        gui("keys", p.pid, "{ENTER}")                                   # closes the suggestions
        time.sleep(1)
        gui("keys", p.pid, "{DOWN}")
        gui("keys", p.pid, "+{F10}")
        time.sleep(1)
        names = gui("names", p.pid, check=False)
        shot("7-menu", p.pid)
        assert "Show in Explorer" in names and "Recycle Bin" in names and "Finder" not in names, names
        gui("keys", p.pid, "{ESC}")
        gui("keys", p.pid, "^,")
        time.sleep(1.5)
        names = gui("names", p.pid, check=False)
        shot("8-settings", p.pid)
        assert str(docs) in names and "/C:/" not in names, names        # paths as Windows writes them
        gui("keys", p.pid, "{ESC}")
        lines = ps("Get-CimInstance Win32_Process -Filter \"Name='msedgewebview2.exe'\" | % CommandLine")
        main = next(x for x in lines.splitlines() if "--type=" not in x and "sift" in x.lower())
        assert "--disable-background-networking" in main and "NOTFOUND" in main and "allow-file-access" not in main, main
        acl = ps(f"(Get-Acl '{DATA}').Access | % {{ \"$($_.IdentityReference) $($_.FileSystemRights)\" }}")
        print("data folder:", acl)
        assert "Everyone" not in acl and "BUILTIN\\Users" not in acl and "Authenticated Users" not in acl
        second = _open()                                                # starting it again shows the window that is there
        assert second.wait(30) == 0
        ps(f"(Get-Process -Id {p.pid}).CloseMainWindow()")             # the X in the corner; nothing is being read any more
        assert p.wait(40) == 0
        print("slow answers of the window:", pulse.slow(), "of", len(pulse.beats))
        # with the test's tools at work: their first question alone can hold a window for seconds; from 5 s on Windows says "not responding"
        assert not pulse.slow(limit=5.0) and len(pulse.beats) > 50
    finally:
        pulse.done = True
        shot("9-end")
        online.done = True
        if p.poll() is None:
            p.kill()
        for f in (DATA / "logs").glob("*.log"):
            print(f.name, f.read_text("utf-8", "replace")[-5000:])
    print("connections outside this PC:", online.seen, "in", online.rounds, "rounds")
    assert online.rounds > 20 and not online.seen


def test_dark_window():
    _theme(0)
    p = _open()
    try:
        gui("window", p.pid, seconds=60)
        time.sleep(4)
        shot("10-dark", p.pid)
        assert _quit(p) == 0
    finally:
        _theme(1)
        if p.poll() is None:
            p.kill()


def test_without_webview2_it_works_in_the_browser():
    p = _open(SIFT_NO_WEBVIEW2="1")
    try:
        gui("window", p.pid, seconds=60)
        time.sleep(6)
        shot("11-without-webview2")
        names = gui("names", p.pid, check=False)
        assert "WebView2" in names
        gui("keys", p.pid, "{ENTER}")                                   # opens the browser, on top of the second message
        time.sleep(6)
        shot("12-in-the-browser")
        ps(f"(Get-Process -Id {p.pid}).CloseMainWindow()")
        assert p.wait(40) == 0
    finally:
        if p.poll() is None:
            p.kill()


def _windows(pid: int) -> list[int]:
    """Sift's own window, hidden or not."""
    import ctypes
    from ctypes import wintypes as W
    u, found = ctypes.WinDLL("user32"), []
    text = ctypes.create_unicode_buffer(64)

    def one(h: int, _l: int) -> bool:
        n = W.DWORD()
        u.GetWindowThreadProcessId(W.HWND(h), ctypes.byref(n))
        u.GetWindowTextW(W.HWND(h), text, 64)
        if n.value == pid and text.value == "Sift":
            found.append(h)
        return True
    u.EnumWindows(ctypes.WINFUNCTYPE(W.BOOL, W.HWND, W.LPARAM)(one), 0)
    return found


def _send(h: int, msg: int, w: int = 0, l: int = 0, ms: int = 20000) -> tuple[bool, int]:   # noqa: E741
    import ctypes
    from ctypes import wintypes as W
    u, res = ctypes.WinDLL("user32"), ctypes.c_size_t()
    u.SendMessageTimeoutW.argtypes = [W.HWND, W.UINT, ctypes.c_size_t, ctypes.c_ssize_t, W.UINT, W.UINT, ctypes.POINTER(ctypes.c_size_t)]
    return bool(u.SendMessageTimeoutW(h, msg, w, l, 0, ms, ctypes.byref(res))), res.value


def _clean() -> bool:
    c = sqlite3.connect(f"file:/{(DATA / 'index.sqlite3').as_posix()}?mode=ro", uri=True, timeout=5)
    try:
        return str(c.execute("SELECT value FROM settings WHERE key = 'session.clean'").fetchone()[0]) == "1"
    finally:
        c.close()


def test_sift_never_holds_up_a_shutdown():
    """While it reads files the X only hides the window; Windows' shutdown and sign-out (the messages Windows sends then) and Task
    Manager's "End task" get their way at once, and Sift ends in order."""
    import ctypes
    u = ctypes.WinDLL("user32")
    more = Path(os.environ["USERPROFILE"]) / "Documents/Library/many"
    more.mkdir(parents=True, exist_ok=True)
    for i in range(6000):
        (more / f"note {i}.txt").write_text(f"note number {i} about the harbour\n" * 40)

    def start() -> tuple[subprocess.Popen, int]:
        p = _open()
        gui("window", p.pid, seconds=60)
        end = time.monotonic() + 90
        while _waiting()[1] < 500:                                  # reading
            assert time.monotonic() < end, _waiting()
            time.sleep(0.2)
        hwnd = _windows(p.pid)
        assert len(hwnd) == 1, hwnd
        return p, hwnd[0]
    p, h = start()
    try:
        _send(h, 0x0112, 0xF060)                                    # WM_SYSCOMMAND SC_CLOSE: the X
        time.sleep(1)
        assert p.poll() is None and not u.IsWindowVisible(h) and _waiting()[1] > 100
        assert _send(h, 0x0011) == (True, 1)                        # WM_QUERYENDSESSION: "may I?" - yes
        _send(h, 0x0016, 0)                                         # WM_ENDSESSION: another program said no; Sift goes on
        time.sleep(1)
        assert p.poll() is None
        assert _send(h, 0x0011) == (True, 1)
        t0 = time.monotonic()
        _send(h, 0x0016, 1)                                         # now it is meant
        assert p.wait(15) == 0
        print("ended", round(time.monotonic() - t0, 1), "s after the shutdown;", _waiting()[1], "tasks left for the next start")
        assert _clean()
        p, h = start()
        u.PostMessageW(h, 0x0010, 0, 0)                             # WM_CLOSE without the X: Task Manager
        assert p.wait(20) == 0 and _clean()
    finally:
        if p.poll() is None:
            p.kill()
        shutil.rmtree(more, ignore_errors=True)


def test_uninstall_asks_a_running_sift_to_quit_and_keeps_the_data():
    p = _open()
    gui("window", p.pid, seconds=60)
    uninstall()
    assert p.wait(30) == 0
    assert not APP.exists() and not LINK.exists(), list(APP.rglob("*"))[:20]
    with pytest.raises(OSError):
        winreg.OpenKey(winreg.HKEY_CURRENT_USER, KEY)
    assert (DATA / "index.sqlite3").is_file() and (DATA / "journal.sqlite3").is_file()
    assert not (LOCAL / "Packages" / "sift.reader").exists()


def _tree(d: Path) -> dict:
    return {str(f.relative_to(d)): f.read_bytes() for f in d.rglob("*") if f.is_file()}


def test_a_folder_with_other_files_is_left_alone():
    """/DIR= is the one way to another folder. Somebody's own "models" there is not Sift's, whatever else the folder has."""
    ai = LOCAL / "AI things"
    for name, text in {"models/llama.gguf": "years of downloads", "licenses/README.txt": "mine", "ffmpeg/ffmpeg.exe": "my build"}.items():
        (ai / name).parent.mkdir(parents=True, exist_ok=True)
        (ai / name).write_text(text)
    before = _tree(ai)
    assert setup(f"/DIR={ai}", log="install-foreign.log") != 0
    assert _tree(ai) == before
    (ai / "Sift.exe").write_text("another program of that name")
    before = _tree(ai)
    assert setup(f"/DIR={ai}", log="install-foreign-2.log") != 0
    assert _tree(ai) == before
    with pytest.raises(OSError):
        winreg.OpenKey(winreg.HKEY_CURRENT_USER, KEY)
    shutil.rmtree(ai)


def test_an_update_and_the_uninstall_delete_only_what_is_sifts():
    own = LOCAL / "Tools" / "Search"
    own.mkdir(parents=True)                                         # an empty folder is fine
    assert setup(f"/DIR={own}", log="install-own.log") == 0
    assert (own / "Sift.exe").is_file() and not APP.exists()
    mine = {own / "models" / "llama.gguf": "years of downloads", own / "licenses" / "mine.txt": "x", own / "notes.txt": "y"}
    for f, text in mine.items():
        f.write_text(text)
    stale = own / "_internal" / "stale.dll"                         # a file of the version before that the new one does not have
    stale.write_text("old")
    listed = own / "sift-files.txt"
    listed.write_text(listed.read_text("ascii") + "_internal\\stale.dll\n..\\outside.txt\n", "ascii")
    outside = own.parent / "outside.txt"
    outside.write_text("z")
    assert setup(log="update-own.log") == 0                         # an update finds the folder by itself
    assert not APP.exists() and (own / "Sift.exe").is_file() and not stale.exists()
    assert all(f.read_text() == text for f, text in mine.items()) and outside.exists()
    subprocess.run([str(own / "unins000.exe"), "/VERYSILENT", "/SUPPRESSMSGBOXES", "/NORESTART", f"/LOG={OUT / 'uninstall-own.log'}"], timeout=200)
    end = time.monotonic() + 60
    while (own / "unins000.exe").exists() and time.monotonic() < end:
        time.sleep(0.5)
    time.sleep(2)
    assert sorted(_tree(own)) == sorted(str(f.relative_to(own)) for f in mine)
    shutil.rmtree(own.parent)


def test_install_again_and_delete_everything():
    install()
    assert (DATA / "journal.sqlite3").is_file()
    uninstall("/DeleteData=yes")
    assert not APP.exists() and not DATA.exists()
    assert (Path(os.environ["USERPROFILE"]) / "Documents/Library/photos/IMG_4821.jpg").is_file()          # the user's files stay
    (OUT / "installed.json").write_text(json.dumps({"ok": True}))
