"""The real Mac window (docs/V2-PLAN.md §8, W3-MAC): vibrancy behind the sidebar, light and dark, and the 760 px drawer.

Opens the app the way the launcher does (no --headless) with a small library in a temporary folder, over a backing window
that is first orange and then blue. Real window material takes the colour of what is behind it, so the sidebar's pixels must
differ between the two pictures; the content's must not, and its top corners never more than the sidebar's (a hole in the
window). It takes over the screen for some seconds, so it runs only with SIFT_WINDOW_TEST=1 (set in CI).
macOS draws no material while "Reduce transparency" is on (it is on GitHub's Mac images): the sidebar is then a plain colour
and everything else must hold as well. CI runs both: as the image is, and with the setting off and SIFT_WINDOW_MATERIAL=1,
which makes a Mac without material a failure. Pictures and numbers: test-results/mac-window/{plain,material}/.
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
sys.path.insert(0, str(ROOT / "tests" / "py"))
MATERIAL = os.environ.get("SIFT_WINDOW_MATERIAL") == "1"
OUT = ROOT / "test-results" / "mac-window" / ("material" if MATERIAL else "plain")
# (name, appearance, width, height); the first view is the default size
VIEWS = [("light-1200", "NSAppearanceNameAqua", 1200, 800), ("dark-1200", "NSAppearanceNameDarkAqua", 1200, 800),
         ("light-760", "NSAppearanceNameAqua", 760, 480), ("dark-760", "NSAppearanceNameDarkAqua", 760, 480)]
BACKS = ("orange", "blue")
LOOK = """(() => {
  const css = (el) => el ? getComputedStyle(el).backgroundColor : null;
  const box = (el) => { const r = el && el.getBoundingClientRect(); return r ? [r.left, r.top, r.right, r.bottom] : null; };
  const app = document.querySelector('#app');
  return JSON.stringify({ ready: Boolean(app && !app.hidden && document.querySelector('#view-sidebar .sb')),
    vibrancy: document.documentElement.classList.contains('mac-vibrancy'), width: innerWidth, body: css(document.body),
    sidebar: css(document.querySelector('#view-sidebar')), content: css(document.querySelector('.app-window')),
    welcome: Boolean(document.querySelector('.p12-scrim, .sheet-scrim')),
    sidebarBox: box(document.querySelector('#view-sidebar')), contentBox: box(document.querySelector('.app-window')),
    fullscreen: Boolean(document.fullscreenEnabled && HTMLVideoElement.prototype.requestFullscreen),
    dark: matchMedia('(prefers-color-scheme: dark)').matches });
})()"""
CLEAR = "rgba(0, 0, 0, 0)"
TINT = 6                            # a material change that is seen, out of 255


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
            back.orderFront_(None)
            AppKit.NSApp.activateIgnoringOtherApps_(True)
            window.native.makeKeyAndOrderFront_(None)
            return back
        back = run_on_main(backing)
        colours = {"orange": AppKit.NSColor.systemOrangeColor(), "blue": AppKit.NSColor.systemBlueColor()}
        seen["reduceTransparency"] = bool(AppKit.NSWorkspace.sharedWorkspace().accessibilityDisplayShouldReduceTransparency())
        seen["screen"] = run_on_main(lambda: list(AppKit.NSScreen.mainScreen().frame().size))
        for name, appearance, w, h in VIEWS:
            def arrange():
                AppKit.NSApp.setAppearance_(AppKit.NSAppearance.appearanceNamed_(appearance))
                window.native.setFrame_display_(AppKit.NSMakeRect(40, 40, w, h), True)

            def place():                                  # where the page is on the screen, from its top left corner
                f, page = window.native.frame(), view.frame()
                return {"left": f.origin.x, "top": AppKit.NSScreen.mainScreen().frame().size.height - f.origin.y - page.size.height,
                        "active": bool(AppKit.NSApp.isActive() and window.native.isKeyWindow())}
            run_on_main(arrange)
            time.sleep(1.5)
            seen["views"][name] = {**js(view, LOOK), **run_on_main(place)}
            for back_name in BACKS:
                run_on_main(lambda: back.setBackgroundColor_(colours[back_name]))
                time.sleep(1.0)
                subprocess.run(["/usr/sbin/screencapture", "-x", str(out / f"{name}-{back_name}.png")], check=True,
                               capture_output=True, timeout=30)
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


def _library(tmp_path: Path) -> Path:
    """A data folder with one small folder added and indexed, so that Welcome does not cover the window."""
    from e2e_mac_helper import MacApp
    lib = tmp_path / "Library"
    lib.mkdir()
    for name, text in (("Lease.txt", "The tenant pays the rent on the first of each month."), ("Lasagne.md", "# Lasagne\n\nBake for forty minutes."),
                       ("report.py", "def total(rows):\n    return sum(rows)\n")):
        (lib / name).write_text(text, encoding="utf-8")
    app = MacApp(tmp_path / "data")
    try:
        app.add_root(lib)
        app.wait_idle(timeout=120)
    finally:
        app.stop()
    return tmp_path / "data"


class Shots:
    """The two pictures of one view; `change(box)` is how much the box (page px) differs between them, 0-255."""

    def __init__(self, name: str, v: dict, screen: list) -> None:
        from PIL import Image
        self.v, self.im = v, [Image.open(OUT / f"{name}-{b}.png").convert("RGB") for b in BACKS]
        self.scale = self.im[0].width / screen[0]

    def change(self, left: float, top: float, right: float, bottom: float) -> int:
        """The largest channel difference of the box's median colours; for a small box that is the colour itself."""
        from PIL import ImageStat
        box = [round(n * self.scale) for n in (self.v["left"] + left, self.v["top"] + top, self.v["left"] + right, self.v["top"] + bottom)]
        assert 0 <= box[0] < box[2] <= self.im[0].width and 0 <= box[1] < box[3] <= self.im[0].height, box
        a, b = (ImageStat.Stat(im.crop(box)).median for im in self.im)
        return max(abs(x - y) for x, y in zip(a, b))


@pytest.mark.skipif(sys.platform != "darwin" or os.environ.get("SIFT_WINDOW_TEST") != "1",
                    reason="opens a window on the screen: SIFT_WINDOW_TEST=1")
def test_the_window_shows_material_behind_the_sidebar_only(tmp_path):
    OUT.mkdir(parents=True, exist_ok=True)
    (OUT / "window.json").unlink(missing_ok=True)
    p = subprocess.run([sys.executable, __file__, str(_library(tmp_path)), str(OUT)], capture_output=True, text=True, timeout=240)
    assert (OUT / "window.json").exists(), p.stderr[-3000:]
    seen = json.loads((OUT / "window.json").read_text())
    assert "error" not in seen, (seen, p.stderr[-3000:])
    assert list(seen["views"]) == [v[0] for v in VIEWS]
    if MATERIAL:
        assert seen["supported"] and not seen["reduceTransparency"], "this Mac draws no window material"
    material = seen["supported"] and not seen["reduceTransparency"]
    changes = {}
    for name, _, w, _ in VIEWS:
        v = seen["views"][name]
        assert v["dark"] is name.startswith("dark"), (name, v)
        assert v["width"] == w and v["active"] and not v["welcome"], (name, v)
        assert v["vibrancy"] is seen["supported"], (name, v)
        assert v["fullscreen"], (name, v)                             # the video player's Full screen button
        assert v["content"].startswith("rgb("), (name, v)             # opaque: text never sits on the desktop
        if seen["supported"]:
            assert v["body"] == CLEAR, (name, v)
            assert (v["sidebar"] == CLEAR) is (w >= 1000), (name, v)  # the drawer keeps its own background
        shots, x = Shots(name, v, seen["screen"]), v["contentBox"][0]
        changes[name] = c = {"content": shots.change(x + 4, 60, x + 8, 400), "corner": max(shots.change(2, y, 22, y + 1) for y in range(5))}
        if w >= 1000:
            c["sidebar"] = shots.change(3, 60, 7, 400)                # the margin beside the rows
        else:
            c["corner"] = max(c["corner"], *(shots.change(w - 22, y, w - 2, y + 1) for y in range(5)))
    (OUT / "changes.json").write_text(json.dumps(changes, indent=1))
    for name, c in changes.items():
        assert c["content"] <= 2, changes
        if "sidebar" in c:
            assert not material or c["sidebar"] >= TINT, changes      # the colour behind the window comes through
        assert c["corner"] <= c.get("sidebar", 0) + 4, changes        # as material, never as a hole in the window
    assert p.returncode == 0, p.stderr[-3000:]


if __name__ == "__main__":
    sys.exit(_main(*sys.argv[1:3]))
