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
- Vibrancy (docs/V2-PLAN.md §8, macOS 13+): pywebview puts an NSVisualEffectView under the page (vibrancy=True);
  `apply_vibrancy` gives it the sidebar material, lets the web view stop drawing its own background and adds
  VIBRANCY_JS, a WKUserScript (the page's CSP does not apply to it), which sets class `mac-vibrancy` on <html> before
  the first paint and makes the page see-through behind the sidebar only. Whatever is missing or fails: the class is
  not set, the page paints its own backdrop and the sidebar keeps its CSS look.
"""
from __future__ import annotations

import json
import os
import platform
import subprocess
import threading
from typing import Any, Callable, Optional

from sift import log
from sift.shell import native

_LOG = log.get("window")
MIN_SIZE = (760, 480)               # docs/V2-PLAN.md §3.4: under 1,000 px the sidebar is a drawer
VIBRANCY_MACOS = 13
# Under 1,000 px the sidebar is a drawer over the content and keeps its own frosted background (shell.css).
VIBRANCY_CSS = (
    "html.mac-vibrancy,html.mac-vibrancy body{background:transparent!important}"
    "@media (min-width:1000px){html.mac-vibrancy #view-sidebar.app-sidebar"
    "{background:transparent;-webkit-backdrop-filter:none;backdrop-filter:none}}"
)
VIBRANCY_JS = """(() => {
  try {
    const sheet = new CSSStyleSheet();
    sheet.replaceSync(%s);
    document.adoptedStyleSheets = [...document.adoptedStyleSheets, sheet];
    document.documentElement.classList.add('mac-vibrancy');
  } catch { /* an older WebKit: the CSS look */ }
})();""" % json.dumps(VIBRANCY_CSS)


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


def vibrancy_supported() -> bool:
    try:
        import AppKit  # type: ignore
        import WebKit  # type: ignore
        return (int(platform.mac_ver()[0].split(".")[0]) >= VIBRANCY_MACOS and hasattr(AppKit, "NSVisualEffectView")
                and bool(WebKit.WKWebView.instancesRespondToSelector_("_setDrawsBackground:")))
    except Exception:  # noqa: BLE001
        return False


def apply_vibrancy(window: Any) -> bool:
    """`before_show` handler: runs on the main thread when the native window exists and before the page loads."""
    try:
        import AppKit  # type: ignore
        import WebKit  # type: ignore
        from webview.platforms.cocoa import BrowserView  # type: ignore
        view = BrowserView.instances[window.uid].webview
        effect = next(v for v in view.subviews() if v.isKindOfClass_(AppKit.NSVisualEffectView))
        effect.setMaterial_(AppKit.NSVisualEffectMaterialSidebar)
        effect.setState_(AppKit.NSVisualEffectStateFollowsWindowActiveState)
        script = WebKit.WKUserScript.alloc().initWithSource_injectionTime_forMainFrameOnly_(
            VIBRANCY_JS, WebKit.WKUserScriptInjectionTimeAtDocumentStart, True)
        view.setValue_forKey_(False, "drawsBackground")
        # The window itself stays opaque: behind-window material needs no hole in it, and a clear background shows the bare
        # desktop wherever the material or the page does not reach (the corners under the title bar on macOS 26).
        window.native.setBackgroundColor_(AppKit.NSColor.windowBackgroundColor())
        view.configuration().userContentController().addUserScript_(script)       # last: the class only when all worked
        return True
    except Exception as e:  # noqa: BLE001
        _LOG.info("window vibrancy unavailable: %s", type(e).__name__)
        return False


def allow_fullscreen(window: Any) -> None:
    """`before_show` handler: lets the video player's Full screen button work (macOS 12.3+; off in a WKWebView by default)."""
    try:
        from webview.platforms.cocoa import BrowserView  # type: ignore
        preferences = BrowserView.instances[window.uid].webview.configuration().preferences()      # shared with the view
        if preferences.respondsToSelector_("setElementFullscreenEnabled:"):
            preferences.setElementFullscreenEnabled_(True)
    except Exception as e:  # noqa: BLE001
        _LOG.info("full screen for videos unavailable: %s", type(e).__name__)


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
        kw = {"width": max(MIN_SIZE[0], int(geo.get("w", 1200))), "height": max(MIN_SIZE[1], int(geo.get("h", 800)))}
        if "x" in geo and "y" in geo:
            kw.update(x=int(geo["x"]), y=int(geo["y"]))
    vibrancy = vibrancy_supported()
    window = webview.create_window("Sift", url, min_size=MIN_SIZE, text_select=True, vibrancy=vibrancy, **kw)

    def fullscreen() -> None:                       # returns nothing: a False from a handler can mean "cancel"
        allow_fullscreen(window)
    window.events.before_show += fullscreen
    if vibrancy:
        def material() -> None:
            apply_vibrancy(window)
        window.events.before_show += material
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
