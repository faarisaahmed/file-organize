"""The native window (docs/SPEC.md §9.6, §9.8): pywebview 6.2.1 / WKWebView, lifted from
docs/spikes/shell/run_demo.py. Blocks the main thread in the Cocoa run loop.

- private_mode=True, no evaluate_js (blocked by the CSP); devtools only with SIFT_DEV=1.
- Drag-and-drop: pywebview's native WKWebView subclass records dropped file URLs while
  `webview.dom._dnd_state['num_listeners'] > 0`; the page's drop handler calls the `droppedPaths` RPC and the
  roots service drains them through `state.take_dropped()`. The page never supplies a path.
- Closing the window while the queue is busy hides it (decision 28). Risk R13 (pywebview reports ⌘Q and the
  close button through the same `closing` event): a quit is recognised from the current Apple event ('quit',
  Dock -> Quit) or a ⌘Q key event; everything else is a window close. Dock-icon clicks re-show the window via an
  `applicationShouldHandleReopen:hasVisibleWindows:` method added to pywebview's app delegate.
- No window-state restore files (ApplePersistenceIgnoreState, setRestorable_(False)).
"""
from __future__ import annotations

import os
import subprocess
import threading
from typing import Any, Callable, Optional

from sift import log
from sift.shell import native

_LOG = log.get("window")


def open_browser(url: str) -> None:
    """Default browser via /usr/bin/open (argv list, no shell)."""
    subprocess.run(["/usr/bin/open", url], capture_output=True, timeout=15, stdin=subprocess.DEVNULL)


def run_on_main(fn: Callable[[], Any], timeout: float = 8.0) -> Any:
    from PyObjCTools import AppHelper  # type: ignore
    box: dict = {}
    ev = threading.Event()

    def call() -> None:
        try:
            box["v"] = fn()
        except Exception as e:  # noqa: BLE001
            box["e"] = e
        ev.set()

    AppHelper.callAfter(call)
    if not ev.wait(timeout):
        raise TimeoutError("main thread did not run the call")
    if "e" in box:
        raise box["e"]
    return box.get("v")


def _is_quit_event() -> bool:
    try:
        import AppKit  # type: ignore
        from Foundation import NSAppleEventManager  # type: ignore
        ae = NSAppleEventManager.sharedAppleEventManager().currentAppleEvent()
        if ae is not None and ae.eventID() == int.from_bytes(b"quit", "big"):
            return True
        ev = AppKit.NSApp.currentEvent()
        if ev is not None and ev.type() == AppKit.NSEventTypeKeyDown:
            if ev.modifierFlags() & AppKit.NSEventModifierFlagCommand and (ev.charactersIgnoringModifiers() or "").lower() == "q":
                return True
    except Exception:
        pass
    return False


def _install_reopen(on_reopen: Callable[[], None]) -> None:
    try:
        import objc  # type: ignore
        from webview.platforms.cocoa import BrowserView  # type: ignore

        def applicationShouldHandleReopen_hasVisibleWindows_(self: Any, app: Any, flag: bool) -> bool:
            on_reopen()
            return True

        sel = objc.selector(applicationShouldHandleReopen_hasVisibleWindows_,
                            selector=b"applicationShouldHandleReopen:hasVisibleWindows:", signature=b"Z@:@Z")
        objc.classAddMethods(BrowserView.AppDelegate, [sel])
    except Exception as e:  # noqa: BLE001
        _LOG.info("dock reopen hook unavailable: %s", type(e).__name__)


def run_window(url: str, state: Any) -> None:
    import webview  # type: ignore
    from Foundation import NSBundle, NSUserDefaults  # type: ignore

    info = NSBundle.mainBundle().localizedInfoDictionary() or NSBundle.mainBundle().infoDictionary()
    if info is not None and not info.get("CFBundleName"):
        info["CFBundleName"] = "Sift"
    NSUserDefaults.standardUserDefaults().registerDefaults_(
        {"ApplePersistenceIgnoreState": True, "NSQuitAlwaysKeepsWindows": False})

    geo = None
    try:
        geo = state.settings.get("ui.window")
    except Exception:
        pass
    kw: dict = {"width": 1200, "height": 800}
    if isinstance(geo, dict):
        kw = {"width": int(geo.get("w", 1200)), "height": int(geo.get("h", 800))}
        if "x" in geo and "y" in geo:
            kw.update(x=int(geo["x"]), y=int(geo["y"]))
    window = webview.create_window("Sift", url, min_size=(720, 480), text_select=True, **kw)
    state.window = window
    native.set_window(window)

    from webview.dom import _dnd_state  # type: ignore  # private, pinned: pywebview==6.2.1
    _dnd_state["num_listeners"] = 1

    def take_dropped() -> list[str]:
        items = list(_dnd_state["paths"])
        _dnd_state["paths"][:] = []
        return [full for _name, full in items]

    state.take_dropped = take_dropped

    def show() -> None:
        def _do() -> None:
            window.restore()
            window.show()
        try:
            _do()
        except Exception:
            pass

    state.show_window = show
    _install_reopen(show)

    def request_quit() -> None:
        state.quitting = True
        try:
            window.destroy()
        except Exception:
            state.shutdown()

    state.request_quit = request_quit
    from sift.shell import signals
    signals.install(request_quit, cocoa=True)

    def busy() -> bool:
        sched = (getattr(state, "services", {}) or {}).get("scheduler")
        if sched is None:
            return False
        try:
            st = sched.status()
            return any((l.get("queued", 0) or 0) + (l.get("running", 0) or 0) > 0 for l in st.get("lanes", {}).values())
        except Exception:
            return False

    def on_closing() -> Optional[bool]:
        if not getattr(state, "quitting", False) and not _is_quit_event() and busy():
            try:
                window.hide()
            except Exception:
                return None
            state.hidden_once = True
            return False
        try:
            state.settings.update({"ui.window": {"w": int(window.width), "h": int(window.height),
                                                 "x": int(window.x), "y": int(window.y)}})
        except Exception:
            pass
        state.quitting = True
        state.shutdown()
        return True

    window.events.closing += on_closing

    def after_start() -> None:
        if window.events.shown.wait(15):
            try:
                run_on_main(lambda: window.native.setRestorable_(False))
            except Exception:
                pass

    webview.start(after_start, private_mode=True, debug=os.environ.get("SIFT_DEV") == "1")
