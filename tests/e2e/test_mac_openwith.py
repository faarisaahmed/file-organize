"""Open with, for real (docs/SPEC.md §9.7): the Mac engine starts other apps with files, and the two system dialogs come up.

It starts apps on the screen, so it runs only with SIFT_LAUNCH_TEST=1 (set in CI), never on somebody's Mac. The apps: a small test
app made here with osacompile, which writes down the files it was given; TextEdit; QuickTime Player. The page part runs
tests/web/ui/openwith-real.spec.mjs in Playwright's Chromium. Pictures: test-results/mac-openwith/.
"""
from __future__ import annotations

import json
import os
import plistlib
import shutil
import subprocess
import sys
import time
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "py"))
from e2e_mac_helper import ROOT, MacApp  # noqa: E402

pytestmark = [pytest.mark.skipif(sys.platform != "darwin", reason="Mac engine"),
              pytest.mark.skipif(os.environ.get("SIFT_LAUNCH_TEST") != "1", reason="starts other apps: set SIFT_LAUNCH_TEST=1")]
OUT = ROOT / "test-results" / "mac-openwith"
NAME, BUNDLE = "Sift Test Receiver", "test.sift.receiver"
LSREGISTER = "/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister"
SCRIPT = """on open theFiles
	set out to ""
	repeat with f in theFiles
		set out to out & POSIX path of f & linefeed
	end repeat
	do shell script "printf %s " & quoted form of (out & "--" & linefeed) & " >> " & quoted form of "{log}"
end open
on run
end run
"""


def _run(*argv: str, check: bool = True) -> subprocess.CompletedProcess:
    return subprocess.run(argv, check=check, capture_output=True, text=True, timeout=60)


def _until(pred, seconds: float = 40.0):
    end = time.monotonic() + seconds
    while time.monotonic() < end:
        v = pred()
        if v:
            return v
        time.sleep(0.3)
    return pred()


@pytest.fixture(scope="module")
def receiver(tmp_path_factory):
    """The test app, in ~/Applications like any app: opens text and films. -> what it got, one tuple of paths per time."""
    tmp = tmp_path_factory.mktemp("receiver").resolve()
    log = tmp / "got.txt"
    (tmp / "s.applescript").write_text(SCRIPT.replace("{log}", str(log)), encoding="utf-8")
    app = Path.home() / "Applications" / f"{NAME}.app"
    assert not app.exists()
    app.parent.mkdir(exist_ok=True)
    _run("/usr/bin/osacompile", "-o", str(app), str(tmp / "s.applescript"))
    info = app / "Contents" / "Info.plist"
    d = plistlib.loads(info.read_bytes())
    d.update(CFBundleIdentifier=BUNDLE, CFBundleName=NAME, CFBundleDocumentTypes=[
        {"CFBundleTypeName": "Test", "CFBundleTypeRole": "Viewer", "LSItemContentTypes": ["public.plain-text", "public.movie"]}])
    info.write_bytes(plistlib.dumps(d))
    _run("/usr/bin/codesign", "--force", "--sign", "-", str(app))
    _run(LSREGISTER, "-f", str(app))

    def got() -> list[tuple]:
        text = log.read_text(encoding="utf-8") if log.exists() else ""
        return [tuple(x for x in part.split("\n") if x) for part in text.split("--\n")[:-1]]
    yield got
    _run("/usr/bin/pkill", "-f", NAME, check=False)
    _run(LSREGISTER, "-u", str(app), check=False)
    shutil.rmtree(app)


@pytest.fixture(scope="module")
def sift(tmp_path_factory, receiver):
    lib = tmp_path_factory.mktemp("library").resolve() / "Papers"
    lib.mkdir()
    (lib / "page.txt").write_text("The harbour master keeps the lamp.", encoding="utf-8")
    (lib / "two.txt").write_text("A second page about rope.", encoding="utf-8")
    (lib / "tool.py").write_text("print('lamp')\n", encoding="utf-8")
    film = next(iter(sorted((ROOT / "tests" / "_generated" / "fixtures").rglob("*.mov"))), None)
    if film is not None:
        shutil.copy(film, lib / "film.mov")
    app = MacApp(tmp_path_factory.mktemp("data"))
    try:
        app.add_root(lib)
        app.wait_idle(timeout=300)
        ids = {h["name"]: h["id"] for h in app.rpc("folderFiles", app.rpc("status")["roots"][0]["id"], "", {})["hits"]}
        yield app, ids, lib
    finally:
        app.stop()


def _pick(app, ids, name):
    apps = app.rpc("openWithApps", ids)["apps"]
    return next((a["id"] for a in apps if a["name"] == name), None) or pytest.fail(f"{name} is not in {[a['name'] for a in apps]}")


def test_files_reach_the_chosen_app_together(sift, receiver):
    app, ids, lib = sift
    two = [ids["page.txt"], ids["two.txt"]]
    assert _until(lambda: any(a["name"] == NAME for a in app.rpc("openWithApps", two)["apps"]) or time.sleep(3))
    before = len(receiver())
    r = app.rpc("openWith", two, _pick(app, two, NAME))
    assert (r["opened"], r["app"]) == (2, NAME)
    got = _until(lambda: receiver()[before:])
    assert [sorted(g) for g in got] == [[str(lib / "page.txt"), str(lib / "two.txt")]]


def test_through_the_page(sift, receiver):
    app, _ids, lib = sift
    OUT.mkdir(parents=True, exist_ok=True)
    before = len(receiver())
    conn = {"port": app.port, "cookie": app.cookie, "out": str(OUT)}
    r = subprocess.run(["node", str(ROOT / "node_modules" / "playwright" / "cli.js"), "test", "tests/web/ui/openwith-real.spec.mjs",
                        "--retries", "0", "--reporter", "list", "--output", str(ROOT / "test-results" / "mac-openwith-run")],
                       cwd=str(ROOT), env=dict(os.environ, SIFT_OPENWITH_PAGE=json.dumps(conn)), capture_output=True, text=True, timeout=240)
    assert r.returncode == 0 and "1 passed" in r.stdout, f"{r.stdout[-6000:]}\n{r.stderr[-2000:]}\n{app.stderr()}"
    # once from the menu, once by the plain Open that follows the choice
    assert _until(lambda: len(receiver()) >= before + 2)
    assert receiver()[before:] == [(str(lib / "page.txt"),)] * 2
    app.rpc("forgetOpenWith", "txt")


def _running(bundle: str) -> bool:
    out = _run("/usr/bin/lsappinfo", "find", f"bundleid={bundle}", check=False).stdout
    return "ASN" in out


@pytest.mark.parametrize("name,bundle,file", [("TextEdit", "com.apple.TextEdit", "page.txt"),
                                              ("QuickTime Player", "com.apple.QuickTimePlayerX", "film.mov")])
def test_apples_own_apps_start(sift, name, bundle, file):
    app, ids, _lib = sift
    if file not in ids:
        pytest.skip(f"no {file}: the fixtures were not made")
    OUT.mkdir(parents=True, exist_ok=True)
    _run("/usr/bin/pkill", "-x", name, check=False)
    assert _until(lambda: not _running(bundle))
    assert app.rpc("openWith", [ids[file]], _pick(app, [ids[file]], name))["opened"] == 1
    assert _until(lambda: _running(bundle)), f"{name} did not start"
    time.sleep(3)
    _run("/usr/sbin/screencapture", "-x", str(OUT / f"launched-{bundle}.png"), check=False)
    _run("/usr/bin/pkill", "-x", name, check=False)


def test_a_script_is_refused_without_a_window_to_ask_in(sift):
    from e2e_mac_helper import RpcError
    app, ids, _lib = sift
    apps = app.rpc("openWithApps", [ids["tool.py"]])["apps"]
    if not apps:
        pytest.skip("no app for .py here")
    with pytest.raises(RpcError) as e:
        app.rpc("openWith", [ids["tool.py"]], apps[0]["id"])
    assert e.value.code == "E_UNSUPPORTED"


# ------------------------------------------------------------------------------------------------ the dialogs
def _dialogs(out: Path) -> dict:
    """In a process of its own, with a Cocoa run loop like the window's: ask, look, press."""
    import threading
    import AppKit
    from PyObjCTools import AppHelper
    sys.path.insert(0, str(ROOT / "mac"))
    from sift.shell import native, openwith
    ns = AppKit.NSApplication.sharedApplication()
    ns.setActivationPolicy_(AppKit.NSApplicationActivationPolicyRegular)
    native._window = object()
    seen: dict = {}

    def buttons(view) -> list:
        return ([view] if view.isKindOfClass_(AppKit.NSButton) else []) + [b for v in view.subviews() for b in buttons(v)]

    def press(name: str, what) -> None:
        for _ in range(100):
            time.sleep(0.2)
            if ns.modalWindow() is not None:
                break
        time.sleep(2)
        subprocess.run(["/usr/sbin/screencapture", "-x", str(out / f"dialog-{name}.png")], capture_output=True, timeout=30)
        AppHelper.callAfter(what)

    def drive() -> None:
        try:
            def click(title):
                return lambda: next(b for b in buttons(ns.modalWindow().contentView()) if str(b.title()) == title).performClick_(None)
            for name, title in (("open", "Open"), ("cancel", "Cancel")):
                threading.Thread(target=press, args=(f"confirm-{name}", click(title)), daemon=True).start()
                seen[f"confirm-{name}"] = openwith.confirm("Open “run.sh” with Terminal?", "It can contain code that runs when it is opened.")
            threading.Thread(target=press, args=("other", lambda: ns.modalWindow().cancel_(None)), daemon=True).start()
            seen["other"] = openwith.pick_app("Choose an app to open “page.txt”.")
        except Exception as e:  # noqa: BLE001 - reported to the test
            seen["error"] = f"{type(e).__name__}: {e}"
        (out / "dialogs.json").write_text(json.dumps(seen))
        os._exit(0)
    threading.Thread(target=drive, daemon=True).start()
    AppHelper.runEventLoop()
    return seen


def test_the_system_dialogs():
    OUT.mkdir(parents=True, exist_ok=True)
    (OUT / "dialogs.json").unlink(missing_ok=True)
    p = subprocess.run([sys.executable, __file__, str(OUT)], capture_output=True, text=True, timeout=150)
    assert (OUT / "dialogs.json").exists(), p.stderr[-3000:]
    assert json.loads((OUT / "dialogs.json").read_text()) == {"confirm-open": True, "confirm-cancel": False, "other": None}


if __name__ == "__main__":
    _dialogs(Path(sys.argv[1]))
