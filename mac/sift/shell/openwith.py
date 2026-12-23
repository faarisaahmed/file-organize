"""Open files with an app the user picks (docs/SPEC.md §9.7): what macOS offers for a file, icons, the two system dialogs.

Rules: the system's own calls only, never a shell; every path of an app comes from macOS or from its dialog, never from the page.
Nothing here changes the Mac's default apps.
"""
from __future__ import annotations

import base64
import os
import threading
from typing import Any, Callable, Optional

from sift.errors import E_IO, E_TIMEOUT, SiftError

LIST = True                         # macOS can say which apps open a file; Windows only has a dialog (sift.win.openwith)
APPS = "/Applications"
ICON_PX = 32                        # shown at 16 points
START_WAIT = 15.0                   # an app that starts slowly: no answer by then is not a failure
DIALOG_WAIT = 900.0


def _url(path: str) -> Any:
    from Foundation import NSURL  # type: ignore
    return NSURL.fileURLWithPath_(path)


def _workspace() -> Any:
    from AppKit import NSWorkspace  # type: ignore
    return NSWorkspace.sharedWorkspace()


def describe(app: str) -> Optional[dict]:
    """{path, bundle, name, version} of an app bundle, or None when there is none at that path."""
    from Foundation import NSBundle, NSFileManager  # type: ignore
    if not app.lower().rstrip("/").endswith(".app") or not os.path.isdir(app):
        return None
    b = NSBundle.bundleWithURL_(_url(app))
    if b is None or not b.executablePath():
        return None
    name = str(NSFileManager.defaultManager().displayNameAtPath_(app))
    info = b.infoDictionary() or {}
    return {"path": app, "bundle": str(b.bundleIdentifier() or ""), "version": str(info.get("CFBundleShortVersionString") or ""),
            "name": name[:-4] if name.lower().endswith(".app") else name}


def default_app(path: str) -> Optional[str]:
    u = _workspace().URLForApplicationToOpenURL_(_url(path))
    return str(u.path()) if u is not None else None


def apps_for(path: str) -> list[dict]:
    """The apps macOS would offer for this file, each once."""
    import objc  # type: ignore
    out, seen = [], set()
    with objc.autorelease_pool():
        for u in _workspace().URLsForApplicationsToOpenURL_(_url(path)) or []:
            p = str(u.path())
            if "/.Trash/" in p or "/.Trashes/" in p:
                continue
            app = describe(p)
            key = app and (app["bundle"] or p)
            if app is None or key in seen:                       # an older copy of the same app
                continue
            seen.add(key)
            out.append(app)
    return out


def find(bundle: str, path: str) -> Optional[str]:
    """Where a remembered app is now: at its old place, or wherever macOS knows the same app; None when it is gone."""
    app = describe(path)
    if app is not None and app["bundle"] == bundle:
        return path
    u = _workspace().URLForApplicationWithBundleIdentifier_(bundle) if bundle else None
    p = str(u.path()) if u is not None else None
    return p if p and "/.Trash/" not in p and os.path.isdir(p) else None


def icon(app: str) -> Optional[str]:
    """The app's icon as a data: address (PNG). The first call for an app can take 50 ms."""
    import AppKit  # type: ignore
    import objc  # type: ignore
    with objc.autorelease_pool():
        img = _workspace().iconForFile_(app)
        make = "initWithBitmapDataPlanes_pixelsWide_pixelsHigh_bitsPerSample_samplesPerPixel_hasAlpha_isPlanar_" \
               "colorSpaceName_bytesPerRow_bitsPerPixel_"
        rep = getattr(AppKit.NSBitmapImageRep.alloc(), make)(None, ICON_PX, ICON_PX, 8, 4, True, False,
                                                            AppKit.NSCalibratedRGBColorSpace, 0, 0)
        gc = AppKit.NSGraphicsContext.graphicsContextWithBitmapImageRep_(rep) if rep is not None else None
        if img is None or gc is None:
            return None
        AppKit.NSGraphicsContext.saveGraphicsState()
        try:
            AppKit.NSGraphicsContext.setCurrentContext_(gc)
            img.drawInRect_fromRect_operation_fraction_(AppKit.NSMakeRect(0, 0, ICON_PX, ICON_PX), AppKit.NSZeroRect,
                                                       AppKit.NSCompositingOperationCopy, 1.0)
        finally:
            AppKit.NSGraphicsContext.restoreGraphicsState()
        data = rep.representationUsingType_properties_(AppKit.NSBitmapImageFileTypePNG, {})
        return "data:image/png;base64," + base64.b64encode(bytes(data)).decode("ascii") if data is not None else None


def open_files(paths: list[str], app: str) -> None:
    """Open the files together in the app at `app`. Raises E_IO when macOS refuses."""
    from AppKit import NSWorkspaceOpenConfiguration  # type: ignore
    box: dict = {}
    done = threading.Event()

    def answer(_running: Any, error: Any) -> None:
        box["failed"] = error is not None
        done.set()
    _workspace().openURLs_withApplicationAtURL_configuration_completionHandler_(
        [_url(p) for p in paths], _url(app), NSWorkspaceOpenConfiguration.configuration(), answer)
    if done.wait(START_WAIT) and box["failed"]:
        raise SiftError(E_IO, "The app did not open this.")


# ------------------------------------------------------------------------------------------------ dialogs
def has_dialogs() -> bool:
    """Only the app with its own window can show them (not --headless)."""
    from sift.shell import native
    return native._window is not None


def _on_main(fn: Callable[[], Any]) -> Any:
    from sift.shell.window import run_on_main
    try:
        return run_on_main(fn, DIALOG_WAIT)
    except TimeoutError:                                 # whatever is answered later is not used
        raise SiftError(E_TIMEOUT, "The dialog was not answered.") from None


def pick_app(message: str) -> Optional[str]:
    """The system's file dialog, in the Applications folder, for apps only."""
    def ask() -> Optional[str]:
        import AppKit  # type: ignore
        from UniformTypeIdentifiers import UTType  # type: ignore
        d = AppKit.NSOpenPanel.openPanel()
        d.setCanChooseFiles_(True)
        d.setCanChooseDirectories_(False)
        d.setAllowsMultipleSelection_(False)
        d.setAllowedContentTypes_([UTType.typeWithIdentifier_("com.apple.application-bundle")])
        d.setDirectoryURL_(_url(APPS))
        d.setMessage_(message)
        d.setPrompt_("Open")
        return str(d.URL().path()) if d.runModal() == AppKit.NSModalResponseOK and d.URL() is not None else None
    return _on_main(ask)


def confirm(title: str, text: str) -> bool:
    """A system alert with Cancel as the default. The page cannot answer it."""
    def ask() -> bool:
        import AppKit  # type: ignore
        a = AppKit.NSAlert.alloc().init()
        a.setAlertStyle_(AppKit.NSAlertStyleWarning)
        a.setMessageText_(title)
        a.setInformativeText_(text)
        a.addButtonWithTitle_("Cancel").setKeyEquivalent_("\r")
        a.addButtonWithTitle_("Open").setKeyEquivalent_("")
        return a.runModal() == AppKit.NSAlertSecondButtonReturn
    return bool(_on_main(ask))
