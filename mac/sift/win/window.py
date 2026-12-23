"""The window on Windows (twin of sift.shell.window): pywebview 6.2.1 with Microsoft Edge WebView2, which is part of Windows 11 and of
every updated Windows 10.

- The page is only ever the local one: other addresses are not opened, host names do not resolve, permissions are refused, and WebView2's
  own services (address checks, password and form saving, component updates) are off. The profile is private and deleted at the end.
- Dropped files: a script posts them to the program, which learns their paths; the page never sees or supplies a path.
- Closing while Sift is still reading files hides the window and leaves an icon next to the clock (open again, quit). Shutting down,
  signing out and Task Manager are never held up.
- Without WebView2: Sift opens in the default browser and a message says so.
"""
from __future__ import annotations

import ctypes
import os
import threading
import time
import winreg
from typing import Any, Callable, Optional

from sift import log
from sift.win import native, wpath

_LOG = log.get("window")
MIN_SIZE = (760, 480)
SHUTDOWN, TASK_MANAGER = "WindowsShutDown", "TaskManagerClosing"         # System.Windows.Forms.CloseReason
APP_ID = "Sift.Sift"
ORIGIN = "http://127.0.0.1:"
ARGS = ("--disable-features=ElasticOverscroll,msSmartScreenProtection,AutofillServerCommunication,OptimizationHints,Translate,msEdgeShopping "
        "--disable-background-networking --disable-component-update --disable-domain-reliability --disable-sync --no-pings "
        "--disable-client-side-phishing-detection --disable-breakpad --no-first-run "
        '--host-resolver-rules="MAP * ~NOTFOUND , EXCLUDE 127.0.0.1"')
DROP_JS = """addEventListener('drop', (e) => {
  const f = e.dataTransfer && e.dataTransfer.files;
  if (f && f.length) chrome.webview.postMessageWithAdditionalObjects('FilesDropped', f);
}, true);"""
CLIENT = "{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}"
DOWNLOAD = "https://developer.microsoft.com/microsoft-edge/webview2/"


def open_browser(url: str) -> None:
    ctypes.WinDLL("shell32").ShellExecuteW(None, "open", ctypes.c_wchar_p(url), None, None, 1)


def webview2_version() -> Optional[str]:
    for root, key in ((winreg.HKEY_LOCAL_MACHINE, r"SOFTWARE\WOW6432Node\Microsoft\EdgeUpdate\Clients"),
                      (winreg.HKEY_LOCAL_MACHINE, r"SOFTWARE\Microsoft\EdgeUpdate\Clients"),
                      (winreg.HKEY_CURRENT_USER, r"Software\Microsoft\EdgeUpdate\Clients")):
        try:
            with winreg.OpenKey(root, key + "\\" + CLIENT) as k:
                v = str(winreg.QueryValueEx(k, "pv")[0])
                if v not in ("", "0.0.0.0"):
                    return v
        except OSError:
            continue
    return None


def dark() -> bool:
    try:
        with winreg.OpenKey(winreg.HKEY_CURRENT_USER, r"Software\Microsoft\Windows\CurrentVersion\Themes\Personalize") as k:
            return winreg.QueryValueEx(k, "AppsUseLightTheme")[0] == 0
    except OSError:
        return False


def _message(text: str) -> None:
    ctypes.WinDLL("user32").MessageBoxW(None, text, "Sift", 0x40 | 0x10000)          # information, in front


def _browser_instead(url: str, state: Any) -> None:
    """Serve until the program is asked to quit (Settings, the installer)."""
    from sift.shell import signals
    signals.install(lambda: state.stop_event.set())
    state.request_quit = lambda: state.stop_event.set()
    state.show_window = lambda: open_browser(state.bootstrap_url())

    def talk() -> None:                                 # the reason comes before the browser, which would open on top of it
        _message("Sift's window needs Microsoft Edge WebView2, which this PC does not have. Sift works in your browser instead, and your files "
                 f"still stay on this PC.\n\nTo get the window, install WebView2 from Microsoft:\n{DOWNLOAD}\n\nPress OK to open Sift in your browser.")
        open_browser(url)
        _message("Sift is open in your browser.\n\nPress OK to end Sift when you are done.")
        state.stop_event.set()

    threading.Thread(target=talk, daemon=True).start()
    state.stop_event.wait()                             # also set by Settings and the installer, whatever the message says


def _own_webview(dropped_js: str) -> None:
    """Replace pywebview's setup of the web view by a stricter one (private API, pinned: pywebview==6.2.1)."""
    from webview.platforms import edgechromium as ec  # type: ignore
    from Microsoft.Web.WebView2.Core import CoreWebView2PermissionState  # type: ignore

    def ready(self: Any, sender: Any, args: Any) -> None:
        if not args.IsSuccess:
            _LOG.error("WebView2 did not start")
            return
        core = sender.CoreWebView2
        debug = os.environ.get("SIFT_DEV") == "1"
        s = core.Settings
        s.AreBrowserAcceleratorKeysEnabled = debug
        s.AreDefaultContextMenusEnabled = debug
        s.AreDevToolsEnabled = debug
        s.IsStatusBarEnabled = False
        s.IsSwipeNavigationEnabled = False
        s.IsZoomControlEnabled = True
        s.IsPasswordAutosaveEnabled = False
        s.IsGeneralAutofillEnabled = False
        s.IsReputationCheckingRequired = False         # it would send addresses to Microsoft; only our own page is ever shown
        core.SourceChanged += self.on_source_changed
        core.DownloadStarting += self.on_download_starting

        def navigation(_s: Any, a: Any) -> None:
            if not str(a.Uri).startswith(ORIGIN):
                a.Cancel = True

        def new_window(_s: Any, a: Any) -> None:
            a.Handled = True
            uri = str(a.Uri)
            if uri.startswith("https://"):
                open_browser(uri)

        def permission(_s: Any, a: Any) -> None:
            clipboard = "Clipboard" in str(a.PermissionKind)
            a.State = CoreWebView2PermissionState.Allow if clipboard else CoreWebView2PermissionState.Deny

        core.NavigationStarting += navigation
        core.NewWindowRequested += new_window
        core.PermissionRequested += permission
        core.AddScriptToExecuteOnDocumentCreatedAsync(dropped_js)
        self.load_url(self.pywebview_window.real_url)

    ec.EdgeChrome.on_webview_ready = ready
    make = ec.WebView2

    def strict() -> Any:
        view = make()

        def placed(v: Any, _args: Any) -> None:         # pywebview has set its properties and has not started the web view yet
            v.CreationProperties.AdditionalBrowserArguments = ARGS
        view.ParentChanged += placed
        return view

    ec.WebView2 = strict


def _hear_why(state: Any, why: dict) -> None:
    """pywebview's close events come without the reason: keep it in `why`, and end Sift inside Windows' last message about a
    shutdown, because the process may be gone right after it."""
    from webview.platforms.winforms import BrowserView  # type: ignore
    form = BrowserView.BrowserForm
    on_closing, on_close = form.on_closing, form.on_close

    def closing(self: Any, sender: Any, args: Any) -> None:
        why["reason"] = str(args.CloseReason)
        on_closing(self, sender, args)

    def closed(self: Any, *a: Any) -> None:
        if why.get("reason") == SHUTDOWN:
            state.quitting = True
            state.shutdown()
        on_close(self, *a)

    form.on_closing, form.on_close = closing, closed


def _answer(reason: str, quitting: bool, busy: Callable[[], bool]) -> str:
    """What closing the window does: 'wait' (Windows asks whether it may shut down: yes, and the end comes with a second
    message, or not at all when another program refuses), 'hide' (go on reading in the background) or 'end'."""
    if reason == SHUTDOWN:
        return "wait"
    return "hide" if not quitting and reason != TASK_MANAGER and busy() else "end"


class _Tray:
    """The icon next to the clock while the window is hidden. Used on the window's thread only."""

    def __init__(self, form: Any, on_open: Callable[[], None], on_quit: Callable[[], None]) -> None:
        import System.Windows.Forms as F  # type: ignore
        self.icon = F.NotifyIcon()
        self.icon.Icon = form.Icon
        self.icon.Text = "Sift is reading your files"
        menu = F.ContextMenuStrip()
        menu.Items.Add("Open Sift").Click += lambda *_: on_open()
        menu.Items.Add("Quit Sift").Click += lambda *_: on_quit()
        self.icon.ContextMenuStrip = menu
        self.icon.MouseClick += lambda _s, a: on_open() if a.Button == F.MouseButtons.Left else None
        self.icon.Visible = True
        self.icon.ShowBalloonTip(5000, "Sift is still working", "It goes on reading your files. Click here to open it again.", F.ToolTipIcon.Info)

    def close(self) -> None:
        self.icon.Visible = False
        self.icon.Dispose()


def _geometry(state: Any) -> dict:
    """The last place of the window when it is still on a screen."""
    try:
        g = state.settings.get("ui.window")
    except Exception:  # noqa: BLE001
        g = None
    kw = {"width": 1200, "height": 800}
    if isinstance(g, dict):
        kw = {"width": max(MIN_SIZE[0], int(g.get("w", 1200))), "height": max(MIN_SIZE[1], int(g.get("h", 800)))}
        if "x" in g and "y" in g:
            u = ctypes.WinDLL("user32")
            x0, y0, w, h = (u.GetSystemMetrics(i) for i in (76, 77, 78, 79))         # the virtual screen
            if x0 - 50 <= int(g["x"]) <= x0 + w - 200 and y0 - 10 <= int(g["y"]) <= y0 + h - 100:
                kw.update(x=int(g["x"]), y=int(g["y"]))
    area = (ctypes.c_long * 4)()
    if "x" not in kw and ctypes.WinDLL("user32").SystemParametersInfoW(0x30, 0, ctypes.byref(area), 0):       # SPI_GETWORKAREA
        w, h = area[2] - area[0], area[3] - area[1]                                      # small laptops: never larger than the screen
        kw["width"], kw["height"] = min(kw["width"], w), min(kw["height"], h)
        kw.update(x=area[0] + (w - kw["width"]) // 2, y=area[1] + (h - kw["height"]) // 2)
    return kw


def run_window(url: str, state: Any) -> None:
    if webview2_version() is None or os.environ.get("SIFT_NO_WEBVIEW2") == "1":
        _LOG.warning("no WebView2: using the browser")
        _browser_instead(url, state)
        return
    ctypes.WinDLL("shell32").SetCurrentProcessExplicitAppUserModelID(ctypes.c_wchar_p(APP_ID))
    os.environ.pop("WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS", None)          # ours are given directly (_own_webview); this one is not always read
    import webview  # type: ignore
    window = webview.create_window("Sift", url, min_size=MIN_SIZE, text_select=True,
                                   background_color="#1c1c1e" if dark() else "#ffffff", **_geometry(state))
    state.window = window
    native.set_window(window)
    from webview.dom import _dnd_state  # type: ignore
    _dnd_state["num_listeners"] = 1

    def take_dropped() -> list[str]:
        end = time.monotonic() + 1.0                    # the page asks at once; the paths come through the window's thread
        while not _dnd_state["paths"] and time.monotonic() < end:
            time.sleep(0.02)
        items = list(_dnd_state["paths"])
        _dnd_state["paths"][:] = []
        return [wpath.internal(str(full)) for _name, full in items]

    state.take_dropped = take_dropped
    tray: list[_Tray] = []

    def on_form(fn: Callable[[], None]) -> None:
        from System import Action  # type: ignore
        window.native.BeginInvoke(Action(fn))

    def show() -> None:
        def go() -> None:
            import System.Windows.Forms as F  # type: ignore
            while tray:
                tray.pop().close()
            form = window.native
            form.Show()
            if form.WindowState == F.FormWindowState.Minimized:
                form.WindowState = F.FormWindowState.Normal
            form.Activate()
            ctypes.WinDLL("user32").SetForegroundWindow(ctypes.c_void_p(form.Handle.ToInt64()))
        try:
            on_form(go)
        except Exception as e:  # noqa: BLE001 - the window is closing
            _LOG.info("show: %s", type(e).__name__)

    def request_quit() -> None:
        state.quitting = True
        try:
            on_form(lambda: window.native.Close())
        except Exception:  # noqa: BLE001
            state.shutdown()

    state.show_window, state.request_quit = show, request_quit

    def busy() -> bool:
        sched = (getattr(state, "services", {}) or {}).get("scheduler")
        try:
            lanes = sched.status().get("lanes", {}) if sched is not None else {}
            return any((x.get("queued", 0) or 0) + (x.get("running", 0) or 0) > 0 for x in lanes.values())
        except Exception:  # noqa: BLE001
            return False

    def closing(sender: Any = None) -> Optional[bool]:
        does = _answer(why.get("reason", ""), getattr(state, "quitting", False), busy)
        if does == "hide":
            window.native.Hide()
            tray.append(_Tray(window.native, show, request_quit))
            state.hidden_once = True
            return False
        if does == "end":
            while tray:
                tray.pop().close()
        x, y, w, h = (int(v) for v in (window.x, window.y, window.width, window.height))
        if x > -30000 and w >= MIN_SIZE[0] // 2:        # not while minimised
            try:
                state.settings.update({"ui.window": {"w": w, "h": h, "x": x, "y": y}})
            except Exception:  # noqa: BLE001
                pass
        if does == "end":
            state.quitting = True
            state.shutdown()
        return True

    why: dict = {}
    window.events.closing += closing
    from sift.shell import signals
    signals.install(request_quit)

    from webview.guilib import initialize  # type: ignore
    initialize("edgechromium")                          # start() does it again; the web view's class must be there before
    _own_webview(DROP_JS)
    _hear_why(state, why)
    webview.start(gui="edgechromium", private_mode=True, debug=os.environ.get("SIFT_DEV") == "1")
