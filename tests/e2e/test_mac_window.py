"""The real Mac window (docs/V2-PLAN.md §8, W3-MAC): vibrancy behind the sidebar, light and dark, and the 760 px drawer.

Opens the app the way the launcher does (no --headless) with its data in a temporary folder, over a bright backing window
so that real window material shows its colours. Checks the class and the layout in the page and writes screenshots to
test-results/mac-window/ (uploaded by the mac-e2e job). It takes over the screen for some seconds, so it runs only with
SIFT_WINDOW_TEST=1 (set in CI).
"""
from __future__ import annotations

import json
import os
import subprocess
import sys
import threading
import time
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[2]
OUT = ROOT / "test-results" / "mac-window"
# (name, appearance, width, height); the first view is the default size
VIEWS = [("light-1200", "NSAppearanceNameAqua", 1200, 800), ("dark-1200", "NSAppearanceNameDarkAqua", 1200, 800),
         ("light-760", "NSAppearanceNameAqua", 760, 480), ("dark-760", "NSAppearanceNameDarkAqua", 760, 480)]
LOOK = """(() => {
  const css = (el) => el ? getComputedStyle(el).backgroundColor : null;
  const app = document.querySelector('#app');
  return JSON.stringify({ ready: Boolean(app && !app.hidden && document.querySelector('#view-sidebar .sb')),
    vibrancy: document.documentElement.classList.contains('mac-vibrancy'), width: innerWidth, body: css(document.body),
    sidebar: css(document.querySelector('#view-sidebar')), content: css(document.querySelector('.app-window')),
    dark: matchMedia('(prefers-color-scheme: dark)').matches });
})()"""
CLEAR = "rgba(0, 0, 0, 0)"


def _drive(state_of, out: Path) -> None:
    """Runs beside the app, in its process: waits for the page, walks through VIEWS, then quits like the menu does."""
    import AppKit
    from sift.shell.window import run_on_main

    seen: dict = {"supported": None, "views": {}}

    def js(view, src: str):
        box, done = {}, threading.Event()

        def answer(value, error):
            box.update(v=value, e=str(error) if error else None)
            done.set()
        run_on_main(lambda: view.evaluateJavaScript_completionHandler_(src, answer))
        if not done.wait(10):
            raise TimeoutError("the page did not answer")
        if box["e"]:
            raise RuntimeError(box["e"])
        return json.loads(box["v"])

    try:
        end = time.monotonic() + 90
        while state_of() is None and time.monotonic() < end:
            time.sleep(0.2)
        window = state_of()
        assert window.events.shown.wait(30), "the window never showed"
        from sift.shell.window import vibrancy_supported
        from webview.platforms.cocoa import BrowserView
        view = BrowserView.instances[window.uid].webview
        seen["supported"] = vibrancy_supported()
        while not js(view, LOOK)["ready"]:
            assert time.monotonic() < end, "the page never became ready"
            time.sleep(0.3)

        def backing():
            screen = AppKit.NSScreen.mainScreen().frame()
            back = AppKit.NSWindow.alloc().initWithContentRect_styleMask_backing_defer_(
                screen, AppKit.NSWindowStyleMaskBorderless, AppKit.NSBackingStoreBuffered, False)
            back.setReleasedWhenClosed_(False)
            back.setBackgroundColor_(AppKit.NSColor.systemOrangeColor())
            back.orderFront_(None)
            AppKit.NSApp.activateIgnoringOtherApps_(True)
            window.native.makeKeyAndOrderFront_(None)
            return back
        back = run_on_main(backing)
        for name, appearance, w, h in VIEWS:
            def arrange():
                AppKit.NSApp.setAppearance_(AppKit.NSAppearance.appearanceNamed_(appearance))
                window.native.setFrame_display_(AppKit.NSMakeRect(40, 40, w, h), True)
            run_on_main(arrange)
            time.sleep(1.5)
            seen["views"][name] = js(view, LOOK)
            shot = subprocess.run(["/usr/sbin/screencapture", "-x", str(out / f"{name}.png")], capture_output=True, timeout=30)
            seen["views"][name]["shot"] = shot.returncode == 0
        run_on_main(lambda: back.orderOut_(None))
    except Exception as e:  # noqa: BLE001 - reported to the test
        seen["error"] = f"{type(e).__name__}: {e}"
    (out / "window.json").write_text(json.dumps(seen, indent=1))
    window = state_of()
    if window is None:
        os._exit(3)
    window.destroy()


def _main(data: str, out: str) -> int:
    sys.path.insert(0, str(ROOT / "mac"))
    from sift import app
    from sift.shell import window as W
    held: dict = {}
    real = W.run_window

    def run_window(url, state):
        held["state"] = state
        real(url, state)
    W.run_window = run_window
    threading.Thread(target=_drive, args=(lambda: getattr(held.get("state"), "window", None), Path(out)), daemon=True).start()
    return app.main(["--data-dir", data])


@pytest.mark.skipif(sys.platform != "darwin" or os.environ.get("SIFT_WINDOW_TEST") != "1",
                    reason="opens a window on the screen: SIFT_WINDOW_TEST=1")
def test_the_window_shows_material_behind_the_sidebar_only(tmp_path):
    OUT.mkdir(parents=True, exist_ok=True)
    (OUT / "window.json").unlink(missing_ok=True)
    p = subprocess.run([sys.executable, __file__, str(tmp_path / "data"), str(OUT)], capture_output=True, text=True, timeout=240)
    assert (OUT / "window.json").exists(), p.stderr[-3000:]
    seen = json.loads((OUT / "window.json").read_text())
    assert "error" not in seen, (seen, p.stderr[-3000:])
    assert list(seen["views"]) == [v[0] for v in VIEWS]
    for name, _, w, _ in VIEWS:
        v = seen["views"][name]
        assert v["dark"] is name.startswith("dark"), (name, v)
        assert v["width"] == w, (name, v)
        assert v["vibrancy"] is seen["supported"], (name, v)
        assert v["content"].startswith("rgb("), (name, v)             # opaque: text never sits on the desktop
        if seen["supported"]:
            assert v["body"] == CLEAR, (name, v)
            assert (v["sidebar"] == CLEAR) is (w >= 1000), (name, v)  # the drawer keeps its own background
    assert p.returncode == 0, p.stderr[-3000:]


if __name__ == "__main__":
    sys.exit(_main(*sys.argv[1:3]))
