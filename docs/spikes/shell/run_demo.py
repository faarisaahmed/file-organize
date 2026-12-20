#!/usr/bin/env python3
"""Sift shell demo: local server + native window (pywebview/WKWebView) with browser fallback.

    .venv/bin/python run_demo.py --index work/sample               # native window
    .venv/bin/python run_demo.py --index work/sample --browser      # default-browser fallback
    .venv/bin/python run_demo.py --index work/sample --no-window    # headless (tests)
    .venv/bin/python run_demo.py --auto-close 6 --evidence work/ev  # self-test run, writes evidence

Startup order (each step is a decision the implementers should keep):
  1. umask 077                         - everything we create is owner-only
  2. single-instance flock             - second launch pokes the first and exits
  3. bind 127.0.0.1:0                  - kernel picks the port; socket handed to uvicorn
  4. State (db 0600) + per-launch secrets (memory only)
  5. uvicorn in a thread, indexer in a thread
  6. window on the MAIN thread (Cocoa requirement) or browser + wait
  7. on close / SIGINT / SIGTERM / POST /api/quit: stop indexer -> stop server -> close db -> release lock
"""
from __future__ import annotations

import argparse
import json
import os
import signal
import sys
import threading
import time
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))

from sift_shell import native  # noqa: E402
from sift_shell.paths import data_dir, harden_process, mode_of  # noqa: E402
from sift_shell.server import ServerThread, State, bind_localhost  # noqa: E402
from sift_shell.single_instance import AlreadyRunning, SingleInstance  # noqa: E402


def log(*a):
    # Diagnostics go to stderr. NEVER print secrets, URLs with a query string,
    # file contents, extracted text or search queries.
    print("[sift]", *a, file=sys.stderr, flush=True)


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--data-dir", default=str(HERE / "work" / "appdata"))
    ap.add_argument("--index", action="append", default=[], help="folder to index at startup (demo)")
    ap.add_argument("--no-window", action="store_true", help="headless: server only")
    ap.add_argument("--browser", action="store_true", help="force the default-browser fallback")
    ap.add_argument("--auto-close", type=float, default=0, help="close the window after N seconds")
    ap.add_argument("--evidence", default="", help="dir to write render evidence into (self-test)")
    ap.add_argument("--print-bootstrap", action="store_true",
                    help="TEST ONLY: print {port, nonce, csrf-free} JSON on stdout for the test harness")
    ap.add_argument("--selftest-quit", default="", choices=["", "cmdq"], help="quit the way Cmd-Q does")
    ap.add_argument("--selftest-drop", action="store_true", help="synthetic drag-and-drop through WKWebView")
    ap.add_argument("--selftest-native", action="store_true",
                    help="exercise folder dialog / drag-drop / Quick Look panel programmatically")
    args = ap.parse_args()

    t_start = time.perf_counter()
    harden_process()
    os.environ["SIFT_DATA_DIR"] = args.data_dir
    ddir = data_dir()

    inst = SingleInstance(ddir)
    try:
        inst.acquire()
    except AlreadyRunning as e:
        poked = SingleInstance.poke(e.pid)
        log(f"already running (pid {e.pid}); asked it to come to front: {poked}")
        return 3

    sock = bind_localhost()
    port = sock.getsockname()[1]
    state = State(ddir, port, roots=[os.path.abspath(p) for p in args.index])
    server = ServerThread(state, sock)
    server.start()
    state.start_indexer()
    origin = f"http://127.0.0.1:{port}"
    log(f"listening on 127.0.0.1:{port}  data_dir mode {mode_of(ddir)}  db mode {mode_of(state.db_path)}"
        f"  startup {1000 * (time.perf_counter() - t_start):.0f} ms")

    def bootstrap_url() -> str:
        return f"{origin}/?t={state.secrets.mint_nonce()}"      # one-time, 60 s

    done = threading.Event()
    shutdown_ms: dict[str, float] = {}

    def shutdown():
        if done.is_set():
            return
        done.set()
        t0 = time.perf_counter()
        state.stop.set()                   # 1. indexer stops at its next file
        state.hub.close()                  # 2. SSE generators get "bye" and return, so uvicorn has
                                           #    no long-lived responses to wait for (2.3 s -> ~0.1 s)
        ok = server.stop()                 # 3. no new requests; bounded by timeout_graceful_shutdown
        state.shutdown()                   # 4. indexer joins, WAL checkpoint, db close
        inst.release()                     # 5. let the next launch in
        shutdown_ms["ms"] = 1000 * (time.perf_counter() - t0)
        log(f"clean shutdown in {shutdown_ms['ms']:.0f} ms (server stopped: {ok}, "
            f"threads left: {[t.name for t in threading.enumerate() if t is not threading.main_thread() and not t.daemon]})")

    # ------------------------------------------------------------ headless
    if args.no_window:
        stop = threading.Event()
        state.request_quit = stop.set
        signal.signal(signal.SIGTERM, lambda *_: stop.set())
        signal.signal(signal.SIGINT, lambda *_: stop.set())
        signal.signal(signal.SIGUSR1, lambda *_: log("poked by a second launch (headless: nothing to raise)"))
        if args.print_bootstrap:           # only after the handlers exist (a SIGTERM before that kills uncleanly)
            print(json.dumps({"port": port, "nonce": state.secrets.mint_nonce(), "pid": os.getpid(),
                              "more_nonces": [state.secrets.mint_nonce() for _ in range(4)]}), flush=True)
        while not stop.wait(0.2):
            pass
        shutdown()
        return 0

    # ------------------------------------------------------------ native window
    webview = None
    if not args.browser:
        try:
            import webview  # pywebview; on macOS pulls pyobjc-framework-WebKit
        except Exception as e:  # ImportError, or pyobjc missing/broken
            log(f"pywebview unavailable ({type(e).__name__}); falling back to the default browser")
            webview = None

    if webview is None:
        return run_in_browser(state, bootstrap_url, shutdown, args)

    return run_in_window(webview, state, bootstrap_url, shutdown, args)


# ---------------------------------------------------------------------------
def run_in_browser(state, bootstrap_url, shutdown, args) -> int:
    """Fallback: default browser. The process stays alive until SIGINT/SIGTERM
    or POST /api/quit (the UI needs a visible Quit button in this mode, because
    closing a tab tells us nothing)."""
    import webbrowser
    stop = threading.Event()
    state.request_quit = stop.set
    signal.signal(signal.SIGTERM, lambda *_: stop.set())
    signal.signal(signal.SIGINT, lambda *_: stop.set())
    # second launch -> open a fresh tab with a fresh one-time nonce
    signal.signal(signal.SIGUSR1, lambda *_: webbrowser.open(bootstrap_url()))
    # macOS webbrowser pipes an AppleScript to `osascript` on stdin, so the
    # nonce is not in any process's argv.
    webbrowser.open(bootstrap_url())
    log("opened default browser; Ctrl-C to quit")
    t0 = time.monotonic()
    while not stop.wait(0.2):
        if args.auto_close and time.monotonic() - t0 > args.auto_close:
            break
    shutdown()
    return 0


def run_in_window(webview, state, bootstrap_url, shutdown, args) -> int:
    import AppKit
    from Foundation import NSBundle
    from PyObjCTools import AppHelper, MachSignals

    # Menu-bar / Dock name: a non-bundled python shows as "Python". Patch the
    # in-memory Info.plist before NSApplication starts. (Unnecessary when
    # launched through the compiled Sift.app stub, see make_launcher.py.)
    info = NSBundle.mainBundle().localizedInfoDictionary() or NSBundle.mainBundle().infoDictionary()
    if info is not None and not info.get("CFBundleName"):
        info["CFBundleName"] = "Sift"

    # No "Resume" state on disk: registration-domain defaults live in memory only.
    from Foundation import NSUserDefaults
    NSUserDefaults.standardUserDefaults().registerDefaults_(
        {"ApplePersistenceIgnoreState": True, "NSQuitAlwaysKeepsWindows": False})

    evidence = Path(args.evidence).resolve() if args.evidence else None
    if evidence:
        evidence.mkdir(parents=True, exist_ok=True)

    window = webview.create_window("Sift", bootstrap_url(), width=980, height=700, min_size=(640, 420),
                                   text_select=True)
    state.window = window
    state.request_quit = window.destroy

    # Signals: the main thread sits in the Cocoa run loop (C code), so plain
    # signal.signal handlers would never run. MachSignals delivers on the run loop.
    MachSignals.signal(signal.SIGTERM, lambda signum: window.destroy())
    def come_to_front(signum):
        log("second launch detected: raising the existing window")
        window.restore()                     # un-minimise
        window.show()                        # un-hide + activateIgnoringOtherApps

    MachSignals.signal(signal.SIGUSR1, come_to_front)
    # SIGINT: pywebview already calls AppHelper.installMachInterrupt()

    # Drag and drop from Finder: real paths.
    # pywebview's documented route (window.dom.document.events.drop += ...) is
    # built on window.evaluate_js(), which wraps every script in JS eval() and is
    # therefore BLOCKED by our CSP (script-src 'self', no 'unsafe-eval').
    # CSP-safe route used here:
    #   1. tell pywebview's native WKWebView subclass to record dropped file URLs
    #      (it only does so while _dnd_state['num_listeners'] > 0);
    #   2. the page's own drop handler POSTs /api/dropped (no paths in the body);
    #   3. the server drains the natively captured paths.
    # The page never sees or supplies a filesystem path.
    from webview.dom import _dnd_state          # private, pinned: pywebview==6.2.1
    _dnd_state["num_listeners"] = 1
    dropped: list[str] = []

    def take_dropped() -> list[str]:
        items, _dnd_state["paths"][:] = list(_dnd_state["paths"]), []
        paths = [full for _name, full in items]
        dropped.extend(paths)
        return paths

    state.take_dropped = take_dropped

    from importlib.metadata import version as _v
    report: dict = {"python": sys.version.split()[0], "pywebview": _v("pywebview"),
                    "framework_build": bool(__import__("sysconfig").get_config_var("PYTHONFRAMEWORK"))}

    def after_start():
        """Runs on a worker thread once the GUI loop is up."""
        t0 = time.perf_counter()
        try:
            if window.events.shown.wait(15):
                # macOS "Resume" writes window state to ~/Library/Saved Application State/
                # <bundle id>.savedState/ for bundled apps (observed). A private-files app
                # should leave nothing there.
                run_on_main(lambda: window.native.setRestorable_(False))
            report["loaded"] = bool(window.events.loaded.wait(15))
            report["load_ms"] = round(1000 * (time.perf_counter() - t0))
            if evidence and report["loaded"]:
                try:
                    collect_evidence(webview, window, state, evidence, report, args, dropped)
                except Exception as e:      # evidence is best-effort
                    report["evidence_error"] = f"{type(e).__name__}: {e}"
            if args.selftest_quit == "cmdq":   # what the Quit menu item / Cmd-Q does
                import AppKit
                from PyObjCTools import AppHelper
                time.sleep(1.0)
                AppHelper.callAfter(lambda: AppKit.NSApp.terminate_(None))
                closed.wait(10)
            if args.auto_close:
                closed.wait(args.auto_close)   # interruptible: a non-daemon thread asleep here would keep
                                               # the process alive after the window is gone
        finally:
            if evidence:
                (evidence / "report.json").write_text(json.dumps(report, indent=2, default=str))
            if (args.auto_close or not report.get("loaded")) and not closed.is_set():
                window.destroy()            # ALWAYS reached: a crashed helper thread must not strand the window

    # Cmd-Q, the Quit menu item and Ctrl-C all end in NSApp.terminate_(), which
    # calls C exit(): webview.start() NEVER RETURNS and `finally`/atexit do not
    # run. The only hook that fires on every exit path is `closing`
    # (pywebview calls it from applicationShouldTerminate_ and windowShouldClose_),
    # so the real cleanup lives there; the `finally` below is just a backstop.
    window.events.closing += lambda: shutdown()
    closed = threading.Event()
    window.events.closed += closed.set       # fires on red button / Cmd-Q / destroy(); webview.start() then returns
    try:
        webview.start(after_start, private_mode=True, debug=False)
    finally:
        shutdown()
    return 0


def js(window, expression: str):
    """Evaluate a JS *expression* in the page and return its JSON value.

    Do NOT use window.evaluate_js(): pywebview wraps the script in eval(),
    which a strict CSP forbids. WKWebView.evaluateJavaScript itself is exempt
    from the page's CSP, so go one level down to pywebview's Cocoa BrowserView,
    whose evaluate_js() calls it directly.
    """
    from webview.platforms.cocoa import BrowserView
    bv = BrowserView.instances[window.uid]
    return bv.evaluate_js(f"JSON.stringify({expression})", True)


def collect_evidence(webview, window, state, evidence: Path, report: dict, args, dropped) -> None:
    import AppKit
    import WebKit
    from PyObjCTools import AppHelper

    # 1. the page really ran JS and talked to our API through the security layer
    for _ in range(50):
        ready = js(window, "window.__siftReady || null")
        if ready and ready.get("files"):
            break
        time.sleep(0.1)
    report["ready"] = ready
    report["js"] = js(window, """({
        title: document.title, ua: navigator.userAgent, href: location.href,
        sse: window.__siftSse || 0, csp: window.__siftCsp || [],
        cookieVisibleToJs: document.cookie,
        statusText: document.getElementById('status').textContent,
        video: (v => ({readyState: v.readyState, duration: v.duration, w: v.videoWidth, h: v.videoHeight,
                       err: v.error && v.error.code}))(document.getElementById('player')),
        img: (i => ({complete: i.complete, w: i.naturalWidth}))(document.getElementById('pic')),
        inlineBlocked: (() => { try { return eval('1+1') } catch (e) { return 'eval blocked: ' + e.name } })(),
    })""")
    (evidence / "marker.txt").write_text(json.dumps(report["js"]))
    try:
        window.evaluate_js("1+1")
        report["stock_evaluate_js"] = "works"
    except Exception as e:
        report["stock_evaluate_js"] = f"blocked: {type(e).__name__}: {str(e)[:160]}"

    # 2. it is a real WKWebView in a real NSWindow
    native_win = window.native
    report["nswindow_class"] = type(native_win).__name__ if native_win is not None else None
    info = {}

    def inspect():
        try:
            wv = native_win.contentView()
            found = []

            def walk(v, depth=0):
                found.append(v.className())
                for s in v.subviews() or []:
                    if depth < 4:
                        walk(s, depth + 1)
            walk(wv)
            info["views"] = [str(x) for x in found][:12]
            info["visible"] = bool(native_win.isVisible())
            info["frame"] = [native_win.frame().size.width, native_win.frame().size.height]
            info["app_name"] = str(AppKit.NSRunningApplication.currentApplication().localizedName())
            info["bundle_id"] = str(AppKit.NSBundle.mainBundle().bundleIdentifier())
            info["policy"] = int(AppKit.NSApp.activationPolicy())
        except Exception as e:
            info["error"] = repr(e)
        ev.set()

    ev = threading.Event()
    AppHelper.callAfter(inspect)
    ev.wait(5)
    report["native"] = info

    # 3. in-process snapshot of the rendered page (no Screen Recording permission needed)
    snap = threading.Event()

    def do_snapshot():
        try:
            from webview.platforms.cocoa import BrowserView
            bv = BrowserView.instances[window.uid]
            wk = bv.webview

            def handler(image, error):
                try:
                    if image is not None:
                        rep = AppKit.NSBitmapImageRep.imageRepWithData_(image.TIFFRepresentation())
                        png = rep.representationUsingType_properties_(AppKit.NSBitmapImageFileTypePNG, None)
                        png.writeToFile_atomically_(str(evidence / "window.png"), True)
                        report["snapshot"] = "window.png"
                    else:
                        report["snapshot_error"] = str(error)
                finally:
                    snap.set()
            wk.takeSnapshotWithConfiguration_completionHandler_(None, handler)
        except Exception as e:
            report["snapshot_error"] = repr(e)
            snap.set()

    AppHelper.callAfter(do_snapshot)
    snap.wait(8)

    # 4. media through the cookie-authenticated Range endpoint inside WKWebView
    js(window, "(v => { v.muted = true; v.play().catch(e => { window.__siftPlayErr = String(e) }); return 1 })"
               "(document.getElementById('player'))")
    time.sleep(2.0)
    report["media_playing"] = js(window, """(v => ({readyState: v.readyState, duration: v.duration,
        w: v.videoWidth, h: v.videoHeight, t: v.currentTime, paused: v.paused, err: v.error && v.error.code,
        playErr: window.__siftPlayErr || null,
        img: document.getElementById('pic').naturalWidth}))(document.getElementById('player'))""")
    js(window, "(v => { v.currentTime = 15; return 1 })(document.getElementById('player'))")   # forces a Range seek
    time.sleep(1.5)
    report["media_after_seek"] = js(window, """(v => ({t: v.currentTime, readyState: v.readyState, seeking: v.seeking,
        buffered: [...Array(v.buffered.length).keys()].map(i => [v.buffered.start(i), v.buffered.end(i)])}))
        (document.getElementById('player'))""")
    js(window, "(v => { v.pause(); return 1 })(document.getElementById('player'))")
    report["server_rejects"] = dict(state.rejects)
    report["server_range_requests"] = state.range_requests

    if args.selftest_native:
        selftest_native(webview, window, state, report, dropped, args)


def selftest_native(webview, window, state, report: dict, dropped, args) -> None:
    """Programmatic exercise of the pieces that normally need a human hand."""
    import AppKit
    from PyObjCTools import AppHelper

    # (a) folder dialog: open it, confirm an NSOpenPanel is up, cancel it.
    result = {}

    def open_dialog():
        t0 = time.perf_counter()
        result["value"] = window.create_file_dialog(webview.FileDialog.FOLDER)
        result["returned_after_ms"] = round(1000 * (time.perf_counter() - t0))

    th = threading.Thread(target=open_dialog, daemon=True)
    th.start()
    time.sleep(1.5)
    seen = {}
    ev = threading.Event()

    def cancel():
        try:
            mw = AppKit.NSApp.modalWindow()
            seen["modal_class"] = str(mw.className()) if mw is not None else None
            for w in AppKit.NSApp.windows():
                if isinstance(w, AppKit.NSOpenPanel):
                    seen["panel_visible"] = bool(w.isVisible())
                    seen["can_choose_dirs"] = bool(w.canChooseDirectories())
                    seen["can_choose_files"] = bool(w.canChooseFiles())
                    w.cancel_(None)
        except Exception as e:
            seen["error"] = repr(e)
        ev.set()

    AppHelper.callAfter(cancel)
    ev.wait(5)
    th.join(5)
    report["folder_dialog"] = {**seen, **result, "thread_finished": not th.is_alive()}


    # (b) Quick Look panel in-process (the real Finder-style panel, attached to our app).
    try:
        report["quicklook_panel"] = selftest_quicklook_panel(state)
    except Exception as e:
        report["quicklook_panel"] = {"error": repr(e)}

    # (c) drag and drop with a synthetic NSDraggingInfo: drives the same
    #     WKWebView entry points AppKit calls for a real Finder drag.
    if args.selftest_drop:
        try:
            report["drag_drop"] = selftest_drop(window, state, dropped)
        except Exception as e:
            report["drag_drop"] = {"error": repr(e)}


def run_on_main(fn, timeout=8.0):
    """Run fn on the Cocoa main thread and wait for its result."""
    from PyObjCTools import AppHelper
    box, ev = {}, threading.Event()

    def call():
        try:
            box["v"] = fn()
        except Exception as e:
            box["e"] = e
        ev.set()

    AppHelper.callAfter(call)
    if not ev.wait(timeout):
        raise TimeoutError("main thread did not run the call")
    if "e" in box:
        raise box["e"]
    return box.get("v")


_ql_keepalive = []


def quicklook_panel_show(paths: list[str]):
    """In-process Quick Look (QLPreviewPanel from Quartz, already installed as a
    pywebview dependency). MUST be called on the main thread. Nicer than
    `qlmanage -p`: it is our own app's panel, supports arrow-key paging through
    `paths`, and closes with the app."""
    import objc
    import Quartz
    from Foundation import NSURL, NSObject

    class _SiftQLSource(NSObject):
        def initWithPaths_(self, paths):
            self = objc.super(_SiftQLSource, self).init()
            self.urls = [NSURL.fileURLWithPath_(p) for p in paths]
            return self

        def numberOfPreviewItemsInPreviewPanel_(self, panel):
            return len(self.urls)

        def previewPanel_previewItemAtIndex_(self, panel, index):
            return self.urls[index]            # NSURL conforms to QLPreviewItem

    src = _SiftQLSource.alloc().initWithPaths_(paths)
    _ql_keepalive[:] = [src]                   # the panel does not retain its data source
    panel = Quartz.QLPreviewPanel.sharedPreviewPanel()
    panel.setDataSource_(src)
    panel.makeKeyAndOrderFront_(None)
    panel.reloadData()
    return panel


def selftest_quicklook_panel(state) -> dict:
    path = state.q("SELECT path FROM files WHERE path LIKE '%picture.png'")[0][0]
    t0 = time.perf_counter()
    panel = run_on_main(lambda: quicklook_panel_show([path]))
    out = {"show_ms": round(1000 * (time.perf_counter() - t0))}
    time.sleep(1.2)

    def inspect():
        item = panel.currentPreviewItem()
        r = {"visible": bool(panel.isVisible()), "class": str(panel.className()),
             "item": os.path.basename(str(item.path())) if item is not None else None}
        panel.orderOut_(None)
        return r

    out.update(run_on_main(inspect))
    return out


def selftest_drop(window, state, dropped) -> dict:
    import AppKit
    import objc
    from Foundation import NSURL, NSObject, NSMakePoint
    from webview.platforms.cocoa import BrowserView

    folder = state.roots[0]
    one_file = os.path.join(folder, "picture.png")
    wk = BrowserView.instances[window.uid].webview
    out: dict = {}

    class _FakeDrag(NSObject, protocols=[objc.protocolNamed("NSDraggingInfo")]):
        """Just enough NSDraggingInfo for WebKit: a pasteboard and a location."""
        pb = None
        win = None
        pt = None

        def draggingDestinationWindow(self): return self.win
        def draggingSourceOperationMask(self): return AppKit.NSDragOperationCopy | AppKit.NSDragOperationGeneric
        def draggingLocation(self): return self.pt
        def draggedImageLocation(self): return self.pt
        def draggedImage(self): return None
        def draggingPasteboard(self): return self.pb
        def draggingSource(self): return None            # None == drag came from another app (Finder)
        def draggingSequenceNumber(self): return 4242
        def slideDraggedImageTo_(self, p): pass
        def draggingFormation(self): return 0
        def setDraggingFormation_(self, v): pass
        def animatesToDestination(self): return False
        def setAnimatesToDestination_(self, v): pass
        def numberOfValidItemsForDrop(self): return 2
        def setNumberOfValidItemsForDrop_(self, v): pass
        def springLoadingHighlight(self): return 0
        def resetSpringLoading(self): pass
        def namesOfPromisedFilesDroppedAtDestination_(self, url): return None
        def enumerateDraggingItemsWithOptions_forView_classes_searchOptions_usingBlock_(self, a, b, c, d, e): pass

    def do():
        pb = AppKit.NSPasteboard.pasteboardWithUniqueName()
        pb.clearContents()
        pb.writeObjects_([NSURL.fileURLWithPath_(folder), NSURL.fileURLWithPath_(one_file)])
        info = _FakeDrag.alloc().init()
        info.pb, info.win = pb, wk.window()
        h = wk.window().contentView().frame().size.height
        info.pt = NSMakePoint(300, h - 110)              # inside the dashed drop zone
        out["entered_op"] = int(wk.draggingEntered_(info))
        out["updated_op"] = int(wk.draggingUpdated_(info))
        out["_info"] = info
        return True

    run_on_main(do)
    time.sleep(0.4)                                      # web process answers dragenter/dragover
    run_on_main(lambda: out.__setitem__("updated_op2", int(wk.draggingUpdated_(out["_info"]))))
    time.sleep(0.2)
    run_on_main(lambda: out.__setitem__("performed", bool(wk.performDragOperation_(out["_info"]))))
    time.sleep(1.2)
    out.pop("_info", None)
    out["js_drop_event"] = js(window, "window.__siftDrop || null")
    out["python_got_paths"] = [("dir " if os.path.isdir(p) else "file ") + os.path.relpath(p, os.path.dirname(folder))
                               for p in dropped]
    out["message_shown"] = js(window, "document.getElementById('dropped').textContent")
    return out


if __name__ == "__main__":
    sys.exit(main())
